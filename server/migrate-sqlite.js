'use strict';
/* Одноразове перенесення старої бази SQLite у PostgreSQL:
   DATABASE_URL=... node server/migrate-sqlite.js шлях/до/lab.sqlite
   Працює лише з порожньою базою. Сеанси входу не переносяться: увійдіть заново. */
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const { q, tx, pool, initSchema } = require('./db');
const TABLES = ['users', 'participants', 'kv', 'sessions', 'activity', 'content', 'suggestions', 'audit'];
(async () => {
  const file = process.argv[2];
  if (!file || !fs.existsSync(file)) throw new Error('вкажіть файл lab.sqlite');
  const old = new DatabaseSync(file);
  await initSchema();
  await tx(async () => {
    for (const t of TABLES) if ((await q.get('SELECT COUNT(*) n FROM ' + t)).n) throw new Error('таблиця ' + t + ' не порожня, перенесення скасовано');
    for (const t of TABLES) {
      const rows = old.prepare('SELECT * FROM ' + t).all();
      for (const r of rows) {
        const cols = Object.keys(r);
        await q.run(`INSERT INTO ${t}(${cols.join(',')}) VALUES(${cols.map(() => '?').join(',')})`, ...Object.values(r));
      }
      const n = (await q.get('SELECT COUNT(*) n FROM ' + t)).n;
      if (n !== rows.length) throw new Error(t + ': кількість рядків не збігається');
      console.log(t + ': ' + n);
    }
    for (const t of ['users', 'audit']) await q.get(`SELECT setval(pg_get_serial_sequence('${t}','id'), (SELECT COALESCE(MAX(id),0)+1 FROM ${t}), false)`);
  });
  console.log('Готово.');
})().catch(e => { console.error('Помилка:', e.message); process.exitCode = 1; }).finally(() => pool.end());
