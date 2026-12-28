'use strict';
const crypto = require('node:crypto');
const { q, tx } = require('./db');

const SCOOKIE = 'il_staff', PCOOKIE = 'il_part';
const STAFF_TTL = 7 * 86400 * 1000;
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const newToken = () => crypto.randomBytes(32).toString('base64url');

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(pw, salt, 64);
  return 'scrypt$' + salt.toString('base64') + '$' + h.toString('base64');
}
function checkPassword(pw, stored) {
  const [alg, s, h] = String(stored).split('$');
  if (alg !== 'scrypt') return false;
  const got = crypto.scryptSync(pw, Buffer.from(s, 'base64'), 64), want = Buffer.from(h, 'base64');
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}
const DUMMY = hashPassword('dummy-password-for-timing');

const fail = (m, status = 400) => { const e = new Error(m); e.status = status; throw e; };
function validatePassword(pw) {
  if (typeof pw !== 'string' || pw.length < 10) fail('password must be at least 10 characters');
  if (pw.length > 200) fail('password too long');
}
function validateUsername(u) {
  if (typeof u !== 'string' || !/^[A-Za-z0-9._@-]{3,60}$/.test(u)) fail('username: 3-60 chars, letters, digits, . _ - @');
}
const publicUser = u => ({ id: u.id, username: u.username, name: u.name, role: u.role, disabled: !!u.disabled, last_login: u.last_login, created_at: u.created_at });

let setupCode = null;
const needsSetup = async () => (await q.get('SELECT COUNT(*) n FROM users')).n === 0;

/* Перший адміністратор: або з ADMIN_USERNAME/ADMIN_PASSWORD, або через /setup із одноразовим кодом з консолі. */
async function bootstrap() {
  if (!await needsSetup()) return;
  const u = process.env.ADMIN_USERNAME, p = process.env.ADMIN_PASSWORD;
  if (u && p) {
    validateUsername(u); validatePassword(p);
    await q.run('INSERT INTO users(username,name,role,pass,created_at) VALUES(?,?,?,?,?)', u, u, 'admin', hashPassword(p), Date.now());
    console.log('Створено адміністратора з ADMIN_USERNAME/ADMIN_PASSWORD. Приберіть пароль зі змінних середовища.');
    return;
  }
  setupCode = crypto.randomBytes(5).toString('hex');
  console.log('\n=== ПЕРШИЙ ЗАПУСК ===\nВідкрийте сайт, перейдіть до «Вхід для фасилітатора» і створіть адміністратора.\nОдноразовий код налаштування: ' + setupCode + '\n=====================\n');
}
async function setupAdmin(b) {
  if (!await needsSetup()) fail('already configured', 409);
  const code = String(b.code || '');
  if (!setupCode || code.length !== setupCode.length || !crypto.timingSafeEqual(Buffer.from(code), Buffer.from(setupCode))) fail('invalid setup code', 403);
  validateUsername(b.username); validatePassword(b.password);
  const name = String(b.name || b.username).trim().slice(0, 80);
  const u = await q.get('INSERT INTO users(username,name,role,pass,created_at,last_login) VALUES(?,?,?,?,?,?) RETURNING *', b.username, name, 'admin', hashPassword(b.password), Date.now(), Date.now());
  return publicUser(u);
}

async function verifyLogin(username, password) {
  const u = await q.get('SELECT * FROM users WHERE lower(username)=lower(?)', String(username));
  const ok = checkPassword(String(password), u ? u.pass : DUMMY);
  if (!u || !ok || u.disabled) return null;
  await q.run('UPDATE users SET last_login=? WHERE id=?', Date.now(), u.id);
  return u;
}
async function createStaffSession(userId) {
  const token = newToken();
  await q.run('DELETE FROM staff_sessions WHERE expires < ?', Date.now());
  await q.run('INSERT INTO staff_sessions(token,user_id,expires) VALUES(?,?,?)', sha(token), userId, Date.now() + STAFF_TTL);
  return token;
}
async function destroyStaffSession(token) { await q.run('DELETE FROM staff_sessions WHERE token=?', sha(token)); }
async function staffFromToken(token) {
  if (!token) return null;
  const r = await q.get('SELECT u.*, s.expires FROM staff_sessions s JOIN users u ON u.id=s.user_id WHERE s.token=?', sha(token));
  if (!r || r.expires < Date.now() || r.disabled) return null;
  return r;
}
async function createParticipant(nick, lang) {
  const id = 'p_' + crypto.randomBytes(6).toString('hex'), token = newToken(), now = Date.now();
  await q.run('INSERT INTO participants(id,nick,token,lang,created_at,last_seen) VALUES(?,?,?,?,?,?)', id, nick, sha(token), lang, now, now);
  return { id, token };
}
async function participantFromToken(token) {
  if (!token) return null;
  const p = await q.get('SELECT id,nick,lang,last_seen FROM participants WHERE token=?', sha(token));
  if (p && Date.now() - p.last_seen > 60000) await q.run('UPDATE participants SET last_seen=? WHERE id=?', Date.now(), p.id);
  return p || null;
}
/* Повне видалення даних учасника з усіх заходів. Схвалені пропозиції лишаються на сайті, але без імені. */
async function deleteParticipant(id) {
  const p = await q.get('SELECT id,nick FROM participants WHERE id=?', id); if (!p) fail('not found', 404);
  const nicks = (await q.all("SELECT DISTINCT nick FROM suggestions WHERE participant_id=? AND status='approved' AND nick<>''", id)).map(r => r.nick);
  for (const n of nicks) await q.run('UPDATE content SET updated_by=replace(updated_by, ?, ?) WHERE updated_by LIKE ?', ' (від ' + n + ')', '', '% (від %)');
  await q.run("DELETE FROM activity WHERE uid=? OR (kind='vote' AND split_part(key,'~',1)=?)", id, id);
  await q.run('DELETE FROM suggestions WHERE participant_id=?', id);
  await q.run('DELETE FROM participants WHERE id=?', id);
}
function parseCookies(h) {
  const o = {}; String(h || '').split(';').forEach(p => { const i = p.indexOf('='); if (i > 0) o[p.slice(0, i).trim()] = p.slice(i + 1).trim(); });
  return o;
}

/* керування користувачами */
const listUsers = async () => (await q.all('SELECT * FROM users ORDER BY created_at')).map(publicUser);
async function createUser(b) {
  validateUsername(b.username); validatePassword(b.password);
  const role = b.role === 'admin' ? 'admin' : 'facilitator';
  if (await q.get('SELECT 1 x FROM users WHERE lower(username)=lower(?)', b.username)) fail('username already exists', 409);
  const u = await q.get('INSERT INTO users(username,name,role,pass,created_at) VALUES(?,?,?,?,?) RETURNING *', b.username, String(b.name || b.username).trim().slice(0, 80), role, hashPassword(b.password), Date.now());
  return publicUser(u);
}
const validId = id => Number.isInteger(id) && id > 0 && id <= 2147483647;
async function activeAdmins(exceptId) { return (await q.get("SELECT COUNT(*) n FROM users WHERE role='admin' AND disabled=0 AND id<>?", exceptId || 0)).n; }
async function updateUser(id, b, selfId) {
  if (!validId(id)) fail('not found', 404);
  const u = await q.get('SELECT * FROM users WHERE id=?', id); if (!u) fail('not found', 404);
  const role = b.role ? (b.role === 'admin' ? 'admin' : 'facilitator') : u.role;
  const disabled = b.disabled != null ? (b.disabled ? 1 : 0) : u.disabled;
  if ((role !== 'admin' || disabled) && u.role === 'admin' && !u.disabled && await activeAdmins(u.id) === 0) fail('cannot remove the last active admin', 409);
  if (id === selfId && disabled) fail('cannot disable yourself', 409);
  let pass = u.pass;
  if (b.password) { validatePassword(b.password); pass = hashPassword(b.password); }
  await tx(async () => {
    await q.run('UPDATE users SET name=?, role=?, disabled=?, pass=? WHERE id=?', b.name != null ? String(b.name).trim().slice(0, 80) : u.name, role, disabled, pass, id);
    if (b.password || disabled || role !== u.role) await q.run('DELETE FROM staff_sessions WHERE user_id=?', id);
  });
  return publicUser(await q.get('SELECT * FROM users WHERE id=?', id));
}
async function deleteUser(id, selfId) {
  if (!validId(id)) fail('not found', 404);
  const u = await q.get('SELECT * FROM users WHERE id=?', id); if (!u) fail('not found', 404);
  if (id === selfId) fail('cannot delete yourself', 409);
  if (u.role === 'admin' && !u.disabled && await activeAdmins(u.id) === 0) fail('cannot remove the last active admin', 409);
  await q.run('DELETE FROM users WHERE id=?', id);
}
async function changeOwnPassword(id, oldPw, newPw, keepToken) {
  const u = await q.get('SELECT * FROM users WHERE id=?', id);
  if (!checkPassword(String(oldPw || ''), u.pass)) fail('wrong current password', 403);
  validatePassword(newPw);
  await tx(async () => { await q.run('UPDATE users SET pass=? WHERE id=?', hashPassword(newPw), id); await q.run('DELETE FROM staff_sessions WHERE user_id=? AND token<>?', id, sha(keepToken)); });
}

module.exports = { SCOOKIE, PCOOKIE, STAFF_TTL, needsSetup, bootstrap, setupAdmin, verifyLogin, createStaffSession, destroyStaffSession, staffFromToken, createParticipant, participantFromToken, deleteParticipant, parseCookies, listUsers, createUser, updateUser, deleteUser, changeOwnPassword, hashPassword, validatePassword };
