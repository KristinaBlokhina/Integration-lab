'use strict';
/* Наскрізний тест API: ролі, права, етапи заходу, пропозиції, конфлікти редагування. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const crypto = require('node:crypto');
const pg = require('pg');

const PORT = 3200 + Math.floor(Math.random() * 500), BASE = 'http://127.0.0.1:' + PORT;
/* Окрема змінна, щоб тести ніколи не зачепили справжню базу з DATABASE_URL. */
const ROOT = process.env.TEST_DATABASE_URL;
if (!ROOT) throw new Error('Задайте TEST_DATABASE_URL (тестовий PostgreSQL, не справжня база)');
const DB = 'il_test_' + crypto.randomBytes(4).toString('hex');
const dbUrl = (() => { const u = new URL(ROOT); u.pathname = '/' + DB; return u.href; })();
async function root(sql) { const c = new pg.Client({ connectionString: ROOT }); await c.connect(); try { await c.query(sql); } finally { await c.end(); } }
let proc, code = '';

class Client {
  constructor() { this.jar = {}; }
  async call(method, url, body, headers) {
    const res = await fetch(BASE + url, { method, headers: Object.assign({ 'X-IL': '1', 'Content-Type': 'application/json', Cookie: Object.entries(this.jar).map(([k, v]) => k + '=' + v).join('; ') }, headers), body: (body === undefined || method === 'GET') ? undefined : JSON.stringify(body) });
    (res.headers.getSetCookie() || []).forEach(c => { const [kv] = c.split(';'); const i = kv.indexOf('='); const k = kv.slice(0, i), v = kv.slice(i + 1); if (/Max-Age=0/.test(c)) delete this.jar[k]; else this.jar[k] = v; });
    let data = null; try { data = await res.json(); } catch (_) {}
    return { status: res.status, data };
  }
}

test.before(async () => {
  await root('CREATE DATABASE ' + DB);
  proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(__dirname, '..', 'server', 'index.js')], { env: Object.assign({}, process.env, { PORT, DATABASE_URL: dbUrl, HOST: '127.0.0.1' }) });
  await new Promise((res, rej) => { proc.stdout.on('data', d => { const s = String(d); const m = s.match(/configuration code|налаштування: (\w+)/); const c = s.match(/налаштування: (\w+)/); if (c) code = c[1]; if (/http:\/\/localhost/.test(s)) res(); }); proc.stderr.on('data', d => process.stderr.write(d)); proc.on('error', rej); setTimeout(() => rej(new Error('server start timeout')), 8000); });
});
test.after(async () => { proc.kill(); await root('DROP DATABASE ' + DB + ' WITH (FORCE)'); });

const admin = new Client(), fac = new Client(), p1 = new Client(), p2 = new Client(), anon = new Client();

test('CSRF-захист і перший запуск', async () => {
  const r = await fetch(BASE + '/api/join', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(r.status, 403);
  assert.equal((await anon.call('GET', '/api/me')).data.needsSetup, true);
  assert.equal((await anon.call('POST', '/api/setup', { code: 'wrong', username: 'boss', password: 'longpassword1' })).status, 403);
  const s = await admin.call('POST', '/api/setup', { code, username: 'boss', name: 'Boss', password: 'longpassword1' });
  assert.equal(s.status, 200); assert.equal(s.data.staff.role, 'admin');
  assert.equal((await anon.call('POST', '/api/setup', { code, username: 'x1x', password: 'longpassword1' })).status, 409);
});

test('учасник не має доступу до панелі фасилітатора', async () => {
  const j = await p1.call('POST', '/api/join', { nick: 'Оля', lang: 'uk' }); assert.equal(j.status, 200);
  for (const [m, u] of [['GET', '/api/state?full=1'], ['PUT', '/api/staff/session'], ['GET', '/api/staff/suggestions'], ['POST', '/api/staff/content'], ['GET', '/api/admin/users'], ['GET', '/api/admin/export']]) {
    const r = await p1.call(m, u, {}); assert.ok(r.status === 401 || r.status === 403, m + ' ' + u + ' -> ' + r.status);
  }
  assert.equal((await p1.call('GET', '/api/me')).data.staff, null);
});

test('вхід фасилітатора, створення акаунтів і ролі', async () => {
  assert.equal((await anon.call('POST', '/api/staff/login', { username: 'boss', password: 'bad' })).status, 401);
  assert.equal((await admin.call('POST', '/api/admin/users', { username: 'maria', name: 'Марія', password: 'short' })).status, 400);
  assert.equal((await admin.call('POST', '/api/admin/users', { username: 'maria', name: 'Марія', password: 'longpassword2' })).status, 200);
  assert.equal((await fac.call('POST', '/api/staff/login', { username: 'maria', password: 'longpassword2' })).status, 200);
  assert.equal((await fac.call('GET', '/api/admin/users')).status, 403);
  assert.equal((await fac.call('GET', '/api/state?full=1')).status, 200);
  const me = (await admin.call('GET', '/api/admin/users')).data.items.find(u => u.username === 'boss');
  assert.equal((await admin.call('PATCH', '/api/admin/users/' + me.id, { disabled: true })).status, 409);
});

test('хід заходу: етапи, відповіді, приватність до розкриття', async () => {
  await p2.call('POST', '/api/join', { nick: 'Ion', lang: 'ro' });
  assert.equal((await p1.call('POST', '/api/answer', { round: 1, debateId: 't1', choice: 'A', reason: 'one two three four five six seven eight nine ten' })).status, 409);
  assert.equal((await fac.call('PUT', '/api/staff/session', { stage: 'debate1', debateId: 't1' })).status, 200);
  assert.equal((await p1.call('POST', '/api/answer', { round: 1, debateId: 't1', choice: 'A', reason: 'занадто коротко' })).status, 400);
  const long = 'one two three four five six seven eight nine ten eleven';
  assert.equal((await p1.call('POST', '/api/answer', { round: 1, debateId: 't1', choice: 'A', reason: long })).status, 200);
  assert.equal((await p2.call('POST', '/api/answer', { round: 1, debateId: 't1', choice: 'B', reason: long + ' secret' })).status, 200);
  const s2 = (await p2.call('GET', '/api/state')).data;
  assert.equal(s2.answers.length, 1, 'до розкриття учасник бачить лише свою відповідь');
  assert.equal(s2.counts['1_t1'].A, 1);
  await fac.call('PUT', '/api/staff/session', { revealed: true });
  assert.equal((await p2.call('GET', '/api/state')).data.answers.length, 2);
  assert.equal((await p2.call('POST', '/api/answer', { round: 1, debateId: 't1', choice: 'A', reason: long })).status, 409);
});

test('станції, голосування, відгук (приватний)', async () => {
  await fac.call('PUT', '/api/staff/session', { stage: 'stations' });
  assert.equal((await p1.call('POST', '/api/entry', { kind: 'problem', theme: 't1', text: 'a b c d e f' })).status, 200);
  const sol = await p1.call('POST', '/api/entry', { kind: 'solution', theme: 't1', cardId: 't1c1', text: 'we can organise a weekly language cafe for everyone', help: 'FNT' });
  assert.equal(sol.status, 200);
  await fac.call('PUT', '/api/staff/session', { stage: 'finale' });
  assert.equal((await p2.call('POST', '/api/vote', { entryId: sol.data.id })).status, 200);
  assert.equal((await p2.call('POST', '/api/entry', { kind: 'feedback', rating: 5, text: 'privat' })).status, 200);
  const s1 = (await p1.call('GET', '/api/state')).data;
  assert.equal(s1.voteCounts[sol.data.id], 1);
  assert.ok(!s1.entries.some(e => e.kind === 'feedback'), 'чужий відгук не видно учасникам');
  const full = (await fac.call('GET', '/api/state?full=1')).data;
  assert.ok(full.entries.some(e => e.kind === 'feedback'));
});

test('контент: редагування фасилітатором, конфлікти версій, модерація пропозицій', async () => {
  const items = (await anon.call('GET', '/api/content')).data.items;
  const g = items.find(i => i.id === 'g_health');
  assert.ok(g && g.title.ro && g.title.uk && g.title.en);
  assert.equal((await p1.call('PUT', '/api/staff/content/g_health', { baseVersion: g.version, title: { uk: 'x' } })).status, 401);
  const ok = await fac.call('PUT', '/api/staff/content/g_health', { baseVersion: g.version, title: g.title, body: g.body, cat: 'health', links: g.links, verified: true });
  assert.equal(ok.status, 200);
  const stale = await admin.call('PUT', '/api/staff/content/g_health', { baseVersion: g.version, title: g.title, body: g.body });
  assert.equal(stale.status, 409); assert.ok(stale.data.current);
  assert.equal((await fac.call('PUT', '/api/staff/content/g_health', { baseVersion: ok.data.version, title: { uk: 'x' }, links: [{ url: 'javascript:alert(1)' }] })).status, 400);

  const sg = await p1.call('POST', '/api/suggestions', { itemId: 'g_health', kind: 'guide', lang: 'uk', title: 'Медична допомога (виправлено)', body: 'Новий текст', note: 'джерело' });
  assert.equal(sg.status, 200);
  assert.equal((await anon.call('POST', '/api/suggestions', { kind: 'guide', title: 'x', body: 'y' })).status, 401);
  assert.equal((await fac.call('GET', '/api/staff/suggestions')).data.items.length, 1);
  assert.equal((await p1.call('POST', '/api/staff/suggestions/' + sg.data.id + '/approve', {})).status, 401);
  assert.equal((await fac.call('POST', '/api/staff/suggestions/' + sg.data.id + '/approve', {})).status, 200);
  const after = (await anon.call('GET', '/api/content')).data.items.find(i => i.id === 'g_health');
  assert.equal(after.title.uk, 'Медична допомога (виправлено)');
  assert.ok(after.title.ro, 'інші мови збережено');

  const nw = await p2.call('POST', '/api/suggestions', { kind: 'guide', cat: 'work', lang: 'ro', title: 'Titlu nou', body: 'text' });
  assert.equal((await fac.call('POST', '/api/staff/suggestions/' + nw.data.id + '/reject', { reason: 'дубль' })).status, 200);
});

test('XSS-подібні дані зберігаються як текст; ліміти і вихід', async () => {
  const c = await fac.call('POST', '/api/staff/content', { kind: 'event', title: { uk: '<img src=x onerror=alert(1)>' }, body: {}, date: { uk: 'завтра' }, place: {} });
  assert.equal(c.status, 200);
  assert.equal((await fac.call('DELETE', '/api/staff/content/' + c.data.id)).status, 200);
  assert.equal((await fac.call('POST', '/api/staff/logout', {})).status, 200);
  assert.equal((await fac.call('GET', '/api/state?full=1')).status, 403);
  const exp = await admin.call('GET', '/api/admin/export'); assert.equal(exp.status, 200); assert.ok(exp.data.content.length > 20);
});

test('статичні файли і SPA-запасний маршрут', async () => {
  const r = await fetch(BASE + '/'); assert.equal(r.status, 200);
  assert.match(r.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal((await fetch(BASE + '/app.js')).status, 200);
  assert.equal((await fetch(BASE + '/..%2fserver%2fdb.js')).status, 404);
  assert.equal((await fetch(BASE + '/some/path')).status, 200);
});

test('сценарій і теми: редагує лише фасилітатор, правила етапів беруться з нього', async () => {
  const f = new Client(); await f.call('POST', '/api/staff/login', { username: 'maria', password: 'longpassword2' });
  const flow = (await anon.call('GET', '/api/session')).data.flow;
  assert.equal(flow.length, 5);
  assert.equal((await p1.call('PUT', '/api/staff/flow', { stages: flow })).status, 401);
  assert.equal((await f.call('PUT', '/api/staff/flow', { stages: [] })).status, 400);
  assert.equal((await f.call('PUT', '/api/staff/flow', { stages: [{ id: 'bad id', type: 'page', title: { uk: 'x' } }] })).status, 400);
  const custom = flow.concat([{ id: 'break', type: 'page', title: { uk: 'Перерва', en: 'Break' }, text: { uk: 'Кава' }, links: [] }, { id: 'debate3', type: 'debate', round: 1, title: { uk: 'Дебати III' } }]);
  assert.equal((await f.call('PUT', '/api/staff/flow', { stages: custom })).status, 200);
  assert.equal((await f.call('PUT', '/api/staff/session', { stage: 'nope' })).status, 400);
  await f.call('PUT', '/api/staff/session', { stage: 'break' });
  assert.equal((await p1.call('POST', '/api/entry', { kind: 'icebreaker', text: 'one two three' })).status, 409, 'на сторінці-перерві нічого приймати не можна');
  await f.call('PUT', '/api/staff/session', { stage: 'debate3', debateId: 't2', revealed: false });
  const long = 'one two three four five six seven eight nine ten eleven';
  assert.equal((await p1.call('POST', '/api/answer', { round: 1, debateId: 't2', choice: 'B', reason: long })).status, 200, 'нова дебатна сторінка приймає відповіді');
  const themes = (await anon.call('GET', '/api/session')).data.themes;
  const t2 = themes.concat([{ id: 'hnew', name: { uk: 'Нова тема' }, q: { uk: 'Питання?' }, a: { uk: 'Так' }, b: { uk: 'Ні' }, cards: [{ id: 'hnewc1', t: { uk: 'Проблема' } }] }]);
  assert.equal((await f.call('PUT', '/api/staff/themes', { themes: t2 })).status, 200);
  await f.call('PUT', '/api/staff/session', { stage: 'stations', open: ['hnew'] });
  assert.equal((await p1.call('POST', '/api/entry', { kind: 'solution', theme: 'hnew', cardId: 'hnewc1', text: 'one two three four five six seven eight nine' })).status, 200, 'нова тема й картка приймаються');
  assert.equal((await p1.call('POST', '/api/entry', { kind: 'solution', theme: 't1', cardId: 't1c1', text: 'one two three four five six seven eight nine' })).status, 409, 'закрита тема');
  assert.equal((await f.call('PUT', '/api/staff/themes', { themes: [{ id: 'x', name: { uk: 'a' }, cards: [{ id: 'dup', t: { uk: 'a' } }, { id: 'dup', t: { uk: 'b' } }] }] })).status, 400);
  await f.call('PUT', '/api/staff/flow', { stages: flow });
  assert.equal((await anon.call('GET', '/api/session')).data.sess.stage, 'stations');
});

test('тексти інтерфейсу: змінює лише фасилітатор, лише відомі ключі', async () => {
  const f = new Client(); await f.call('POST', '/api/staff/login', { username: 'maria', password: 'longpassword2' });
  assert.equal((await p1.call('PUT', '/api/staff/texts', { lang: 'uk', key: 'w_prompt', value: 'x' })).status, 401);
  assert.equal((await f.call('PUT', '/api/staff/texts', { lang: 'xx', key: 'w_prompt', value: 'x' })).status, 400);
  assert.equal((await f.call('PUT', '/api/staff/texts', { lang: 'uk', key: 'nope_key', value: 'x' })).status, 400);
  assert.equal((await f.call('PUT', '/api/staff/texts', { lang: 'uk', key: 'w_prompt', value: '<b>x</b>' })).status, 400);
  assert.equal((await f.call('PUT', '/api/staff/texts', { lang: 'uk', key: 'w_prompt', value: 'Нове питання?' })).status, 200);
  assert.equal((await anon.call('GET', '/api/session')).data.texts.uk.w_prompt, 'Нове питання?');
  assert.equal((await f.call('PUT', '/api/staff/texts', { lang: 'uk', key: 'w_prompt', value: '' })).status, 200);
  assert.equal((await anon.call('GET', '/api/session')).data.texts.uk.w_prompt, undefined);
});

test('одночасні запити не обходять ліміти', async () => {
  const f = new Client(); await f.call('POST', '/api/staff/login', { username: 'MARIA', password: 'longpassword2' });
  await f.call('PUT', '/api/staff/session', { stage: 'stations', open: ['t1'] });
  const ids = [];
  for (let i = 0; i < 6; i++) ids.push((await p1.call('POST', '/api/entry', { kind: 'solution', theme: 't1', cardId: 't1c1', text: 'one two three four five six seven eight nine ' + i })).data.id);
  await f.call('PUT', '/api/staff/session', { stage: 'finale' });
  const p = new Client(); await p.call('POST', '/api/join', { nick: 'Швидкий' });
  const r = await Promise.all(ids.map(entryId => p.call('POST', '/api/vote', { entryId })));
  assert.equal(r.filter(x => x.status === 200).length, 3, 'не більше трьох голосів');
  assert.equal(r.filter(x => x.status === 409).length, 3);
  const fb = await Promise.all([1, 2, 3].map(() => p.call('POST', '/api/entry', { kind: 'feedback', rating: 5 })));
  assert.deepEqual(fb.map(x => x.status).sort(), [200, 409, 409]);
});

test('живі оновлення приходять після запису', async () => {
  const f = new Client(); await f.call('POST', '/api/staff/login', { username: 'maria', password: 'longpassword2' });
  const ac = new AbortController(), res = await fetch(BASE + '/api/stream', { signal: ac.signal }), rd = res.body.getReader();
  await rd.read();
  await f.call('PUT', '/api/staff/session', { stage: 'welcome' });
  const m = await Promise.race([rd.read(), new Promise((_, rej) => setTimeout(() => rej(new Error('no SSE')), 3000))]);
  assert.match(Buffer.from(m.value).toString(), /"s":\d+/);
  ac.abort();
  assert.equal((await anon.call('GET', '/api/session')).data.sess.stage, 'welcome');
});

test('QR-код і видалення даних учасника', async () => {
  const f = new Client(); await f.call('POST', '/api/staff/login', { username: 'maria', password: 'longpassword2' });
  assert.equal((await p1.call('GET', '/api/staff/qr')).status, 401);
  const qr = (await f.call('GET', '/api/staff/qr')).data;
  assert.equal(qr.url, BASE + '/#activity'); assert.ok(qr.size >= 21 && qr.d.length > 100);

  const a = new Client(), b = new Client();
  const id = (await a.call('POST', '/api/join', { nick: 'Видалений' })).data.participant.id;
  const bid = (await b.call('POST', '/api/join', { nick: 'Інший' })).data.participant.id;
  await f.call('PUT', '/api/staff/session', { stage: 'stations', open: ['t1'] });
  const sol = await a.call('POST', '/api/entry', { kind: 'solution', theme: 't1', cardId: 't1c1', text: 'one two three four five six seven eight nine' });
  const sg = await a.call('POST', '/api/suggestions', { itemId: 'g_health', kind: 'guide', title: 'Нове', body: 'x' });
  await f.call('POST', '/api/staff/suggestions/' + sg.data.id + '/approve', {});
  await f.call('PUT', '/api/staff/session', { stage: 'finale' });
  assert.equal((await b.call('POST', '/api/vote', { entryId: sol.data.id })).status, 200);
  assert.equal((await b.call('DELETE', '/api/staff/participants/' + id, {})).status, 401);
  assert.equal((await a.call('DELETE', '/api/me/data', {})).status, 200);
  assert.equal((await a.call('GET', '/api/me')).data.participant, null);
  const raw = JSON.stringify((await admin.call('GET', '/api/admin/export')).data);
  assert.ok(!raw.includes(id) && !raw.includes('Видалений'), 'не лишилося жодного сліду');
  assert.ok((await anon.call('GET', '/api/content')).data.items.some(i => i.id === 'g_health' && i.title.uk === 'Нове'));
  assert.equal((await f.call('DELETE', '/api/staff/participants/' + bid, {})).status, 200);
  assert.equal((await b.call('GET', '/api/me')).data.participant, null);
  assert.equal((await f.call('DELETE', '/api/staff/participants/nope', {})).status, 404);
});

test('повна копія відновлює все, невдала нічого не змінює', async () => {
  const f = new Client(); await f.call('POST', '/api/staff/login', { username: 'maria', password: 'longpassword2' });
  await f.call('PUT', '/api/staff/texts', { lang: 'uk', key: 'w_prompt', value: 'З копії' });
  const strip = d => { const { exported_at, audit, ...r } = d; for (const k of Object.keys(r)) if (Array.isArray(r[k])) r[k] = r[k].map(x => JSON.stringify(x)).sort(); return r; };
  const dump = (await admin.call('GET', '/api/admin/export')).data;
  assert.ok(dump.flow.length && dump.themes.length && dump.users.length === 2 && dump.participants.length);
  assert.equal((await f.call('GET', '/api/admin/export')).status, 403);
  assert.equal((await f.call('POST', '/api/admin/restore', dump)).status, 403);
  /* зіпсувати все */
  await f.call('PUT', '/api/staff/texts', { lang: 'uk', key: 'w_prompt', value: 'Зіпсовано' });
  await f.call('PUT', '/api/staff/flow', { stages: [{ id: 'only', type: 'page', title: { uk: 'x' } }] });
  await f.call('DELETE', '/api/staff/content/g_health');
  for (const p of dump.participants) await f.call('DELETE', '/api/staff/participants/' + p.id, {});
  await admin.call('DELETE', '/api/admin/users/' + (await admin.call('GET', '/api/admin/users')).data.items.find(u => u.username === 'maria').id);
  const broken = (await admin.call('GET', '/api/admin/export')).data;
  /* погані файли */
  for (const bad of [{}, { ...dump, format: 1 }, { ...dump, flow: [] }, { ...dump, participants: [{ id: 'x' }] }, { ...dump, content: [{ ...dump.content[0], data: { links: [{ url: 'javascript:alert(1)' }] } }] }]) {
    assert.equal((await admin.call('POST', '/api/admin/restore', bad)).status, 400);
  }
  assert.deepEqual(strip((await admin.call('GET', '/api/admin/export')).data), strip(broken), 'після помилки дані ті самі');
  assert.equal((await admin.call('POST', '/api/admin/restore', dump)).status, 200);
  assert.deepEqual(strip((await admin.call('GET', '/api/admin/export')).data), strip(dump));
  assert.ok((await p1.call('GET', '/api/me')).data.participant, 'учасник лишився приєднаним');
  assert.equal((await new Client().call('POST', '/api/staff/login', { username: 'maria', password: 'longpassword2' })).status, 200);
});

test('група з однієї мережі може приєднатися', async () => {
  const r = await Promise.all(Array.from({ length: 80 }, () => new Client().call('POST', '/api/join', { nick: 'Гість' })));
  assert.ok(r.every(x => x.status === 200));
});
