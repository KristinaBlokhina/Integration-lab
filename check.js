'use strict';
const path = require('node:path');
const { spawn } = require('node:child_process');

const PORT = 3999;
const BASE = `http://127.0.0.1:${PORT}`;
if (!process.env.TEST_DATABASE_URL) { console.error('Задайте TEST_DATABASE_URL (тестова база PostgreSQL, не справжня).'); process.exit(1); }

console.log('=== ПЕРЕВІРКА СЕРВЕРА ===\n');
console.log('Node.js:', process.versions.node);
if (parseInt(process.versions.node.split('.')[0]) < 22) {
  console.error('ПОТРІБЕН Node.js 22+ (у вас ' + process.versions.node + ')');
  process.exit(1);
}

console.log('Запуск сервера на порту ' + PORT + '...');
const proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(__dirname, 'server', 'index.js')], {
  env: { ...process.env, PORT, DATABASE_URL: process.env.TEST_DATABASE_URL, HOST: '127.0.0.1' },
  stdio: 'pipe'
});

let logs = '';
proc.stdout.on('data', d => { logs += d.toString(); process.stdout.write('[server] ' + d); });
proc.stderr.on('data', d => { logs += d.toString(); process.stderr.write('[server-err] ' + d); });
proc.on('exit', code => console.log('Сервер завершився з кодом:', code));

setTimeout(async () => {
  console.log('\n=== ПЕРЕВІРКА HTTP ===');
  const endpoints = [
    ['/api/health', 'GET'],
    ['/api/content', 'GET'],
    ['/api/state', 'GET'],
    ['/', 'GET'],
    ['/styles.css', 'GET'],
    ['/app.js', 'GET']
  ];
  
  let allOk = true;
  for (const [url, method] of endpoints) {
    try {
      const res = await fetch(BASE + url, { method });
      const text = await res.text();
      if (res.ok) {
        console.log('OK  ' + method + ' ' + url + ' -> ' + res.status);
      } else {
        console.log('FAIL ' + method + ' ' + url + ' -> ' + res.status + ' | ' + text.slice(0, 200));
        allOk = false;
      }
    } catch (e) {
      console.log('ERR  ' + method + ' ' + url + ' -> ' + e.message);
      allOk = false;
    }
  }

  console.log('\n=== РЕЗУЛЬТАТ ===');
  if (allOk) {
    console.log('ВСЕ ПРАЦЮЄ!');
  } else {
    console.log('Є ПОМИЛКИ. Дивіться логи вище.');
  }

  proc.kill();
  setTimeout(() => {
    process.exit(allOk ? 0 : 1);
  }, 500);
}, 3000);