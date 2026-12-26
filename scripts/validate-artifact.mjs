import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';

const dist = new URL('../dist/', import.meta.url);
const read = path => readFile(new URL('.openai/' + path, dist), 'utf8');
const worker = (await import(new URL('server/index.js', dist))).default;
assert.equal(typeof worker.fetch, 'function');
const { project_id, ...hosting } = JSON.parse(await read('hosting.json'));
assert.ok(project_id === undefined || typeof project_id === 'string');
assert.deepEqual(hosting, { d1: 'DB', r2: null, capabilities: ['mcp'] });
const journal = JSON.parse(await read('drizzle/meta/_journal.json'));
const snapshot = JSON.parse(await read('drizzle/meta/0000_snapshot.json'));
const groupSnapshot = JSON.parse(await read('drizzle/meta/0001_snapshot.json'));
const imageSnapshot = JSON.parse(await read('drizzle/meta/0002_snapshot.json'));
const contextSnapshot = JSON.parse(await read('drizzle/meta/0003_snapshot.json'));
const intentSnapshot = JSON.parse(await read('drizzle/meta/0004_snapshot.json'));
const onboardingSnapshot=JSON.parse(await read('drizzle/meta/0005_snapshot.json'));
const historyImageSnapshot=JSON.parse(await read('drizzle/meta/0006_snapshot.json'));
assert.equal(historyImageSnapshot.prevId,onboardingSnapshot.id);
assert.equal(journal.entries[6].tag,'0006_group_history_images');
assert.equal(onboardingSnapshot.prevId,intentSnapshot.id);
assert.equal(journal.entries[5].tag,'0005_group_onboarding');
assert.equal(intentSnapshot.prevId,contextSnapshot.id);
assert.equal(journal.entries[4].tag,'0004_group_intent');
assert.equal(contextSnapshot.prevId,imageSnapshot.id);
assert.equal(journal.entries[3].tag,'0003_group_context');
assert.equal(imageSnapshot.prevId, groupSnapshot.id);
assert.equal(journal.entries[2].tag,'0002_group_image_claim');
assert.equal(groupSnapshot.prevId, snapshot.id);
assert.equal(journal.entries[1].tag,'0001_group_modes');
assert.equal(journal.dialect, 'sqlite');
assert.equal(journal.entries[0].tag, '0000_init');
assert.equal(journal.entries[0].idx, 0);
assert.equal(snapshot.dialect, 'sqlite');
assert.equal(snapshot.version, journal.entries[0].version);
const tables = ['approvals', 'installation', 'messages', 'outbox', 'subscription', 'topics'];
assert.deepEqual(Object.keys(snapshot.tables).sort(), tables);
const db = new DatabaseSync(':memory:');
try {
  db.exec(await read('drizzle/0000_init.sql'));
  db.exec(await read('drizzle/0001_group_modes.sql'));
  db.exec(await read('drizzle/0002_group_image_claim.sql'));
  db.exec(await read('drizzle/0003_group_context.sql'));
  db.exec(await read('drizzle/0004_group_intent.sql'));
  db.exec(await read('drizzle/0005_group_onboarding.sql'));
  db.exec(await read('drizzle/0006_group_history_images.sql'));
  for (const table of [...tables, 'group_policies','group_questions','group_history','nim_health','decision_attempts','decision_health','decision_provider_health','group_onboarding']) {
    const columns = db.prepare('PRAGMA table_info(' + table + ')').all().map(c => c.name);
    assert.deepEqual(columns, Object.keys(historyImageSnapshot.tables[table].columns));
  }
} finally {
  db.close();
}

const env = new Proxy({}, { get() { assert.fail('Anonymous discovery accessed the environment'); } });
const origin = 'https://bridge.example.org';
async function rpc(method) {
  const res = await worker.fetch(new Request(origin + '/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json', 'mcp-protocol-version': '2026-07-28' },
    body: JSON.stringify({ jsonrpc: '2.0', method, id: 1, params: { protocolVersion: '2026-07-28' } }),
  }), env, {});
  assert.equal(res.status, 200);
  return (await res.json()).result;
}
const init = await rpc('initialize');
assert.equal(init.protocolVersion, '2026-07-28');
assert.ok(!('resultType' in init));
const list = await rpc('tools/list');
assert.equal(list.resultType, 'complete');
assert.equal(list.ttlMs, 0);
assert.equal(list.cacheScope, 'private');
assert.equal(list.tools.length, 17);
assert.equal(new Set(list.tools.map(t => t.name)).size, 17);
function inspect(schema) {
  if (!schema || typeof schema !== 'object') return;
  for (const key of Object.keys(schema.properties ?? {})) {
    assert.ok(!['chat_id', 'thread_id', 'url', 'file_id', 'site_origin'].includes(key), 'Forbidden property ' + key);
  }
  for (const child of Object.values(schema)) inspect(child);
}
inspect(list.tools);
assert.deepEqual((await rpc('events/list')).events.map(e => e.name), ['telegram.message']);
const probe = await worker.fetch(new Request(origin + '/webhook', { method: 'HEAD' }), env, {});
assert.equal(probe.status, 405);
assert.equal(probe.headers.get('x-tg2dot-webhook'), '1');
console.log('Verified worker, hosting, D1 migration, anonymous MCP discovery and webhook probe.');
