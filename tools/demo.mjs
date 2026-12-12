// Exercise the real bridge code with local transports and temporary SQLite.
// Only display the scenario's diagnostics, never raw inputs, receipts or errors.
import { run } from 'node:test';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
if (Number(process.versions.node.split('.')[0]) < 24) {
  console.error('Для демонстрации нужен Node.js 24.');
  process.exit(1);
}
if (['.configured.json', '.bootstrap-config.json', 'config.local.json'].some(name => existsSync(new URL(name, root)))) {
  console.error('Запустите демо в чистой копии до настройки.');
  process.exit(1);
}
console.log('tg2dot  /  Локальное демо · Telegram и dot имитируются\n');
await import('../sender/scripts/build-serverless-bundle.mjs');
const name = 'tg2dot offline demo';
const events = run({
  files: [fileURLToPath(new URL('sender/serverless/tests/native-relay-e2e.test.mjs', root))],
  execArgv: ['--experimental-vm-modules', '--disable-warning=ExperimentalWarning'],
  testNamePatterns: [name],
});
let passed = false, failed = false;
for await (const { type, data } of events) {
  if (type === 'test:diagnostic' && /^0[1-7]  /.test(data.message)) console.log(data.message);
  if (type === 'test:pass' && data.name === name && !data.skip && !data.todo) passed = true;
  if (type === 'test:fail') failed = true;
}
if (!passed || failed) {
  console.error('Сценарий не завершён. Проверьте Node.js 24 и тест native-relay-e2e.');
  process.exitCode = 1;
}
