import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { database } from './helpers/database.mjs';
import { handleMcp } from '../lib/probe.mjs';
const token = '0:' + 'synthetic'.repeat(5), secret = 'synthetic_webhook_secret_0123456789abcdef';
const receiverUrl = 'https://receiver.example.com/telegram/webhook', at = Math.floor(Date.now() / 1000);
function receipt(attachment = {}, changes = {}, signingSecret = secret) {
  const proof = { v: 1, bot_id: 90001, chat_id: 10001, sender_id: 10001, message_id: 701, update_id: 501, received_at: at, attachment: { kind: 'document', file_id: 'fixture_file_abc', file_name: '../../unsafe.txt', mime_type: 'text/plain', ...attachment }, ...changes };
  const encoded = Buffer.from(JSON.stringify(proof)).toString('base64url');
  return encoded + '.' + createHmac('sha256', signingSecret).update('telegram-attachment-receipt-v1.' + encoded).digest('base64url');
}
function fixture(t, options = {}) {
  const f = database(); t.after(() => f.sql.close());
  f.sql.prepare('INSERT INTO probe_owner VALUES (1,?)').run('owner-a');
  f.sql.prepare('INSERT INTO telegram_binding VALUES (1,?,?,?,?,?,?,?,?)').run('owner-a', 90001, 10001, 10001, 700, 500, '90001:500', at);
  f.sql.prepare('INSERT INTO telegram_bridge_config VALUES (1,?,?,?,?)').run('owner-a', receiverUrl, createHash('sha256').update(secret).digest('hex'), at);
  const calls = [], bytes = options.bytes ?? Buffer.from('A harmless UTF-8 document\n');
  const fetcher = async (url, init) => {
    calls.push({ url, init }); assert.equal(init.redirect, 'manual');
    if (url.endsWith('/getFile')) {
      assert.equal(JSON.parse(init.body).file_id, 'fixture_file_abc');
      return Response.json({ ok: true, result: { file_id: 'fixture_file_abc', file_path: options.path ?? 'documents/file_1.txt', ...(options.uniqueId ? {file_unique_id:options.uniqueId} : {}), ...(options.size !== undefined ? { file_size: options.size } : {}) } });
    }
    assert.equal(url, `https://api.telegram.org/file/bot${token}/documents/file_1.txt`);
    assert.equal(init.method, 'GET');
    return options.response ? options.response(init) : new Response(bytes);
  };
  return { ...f, calls, bytes, fetcher, call: async (proof = receipt(), extra = {}, user = 'owner-a') => {
    const response = await handleMcp(new Request('https://example.test/mcp', { method: 'POST', headers: { 'content-type': 'application/json', ...(user ? { 'oai-authenticated-user-id': user } : {}) }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'telegram_read_attachment', arguments: { attachment_receipt: proof, ...extra } } }) }), { DB: f.DB, TELEGRAM_BOT_TOKEN: token, TELEGRAM_WEBHOOK_SECRET: secret }, { bridge: { fetcher, receiverUrl } });
    return { status: response.status, body: await response.json() };
  } };
}
test('verified document bytes cross authenticated MCP without exposing the Telegram credential URL', async t => {
  const f = fixture(t), r = await f.call(), result = r.body.result;
  assert.equal(result?.structuredContent?.ok, true);
  const resource = result.content.find(c => c.type === 'resource').resource;
  assert.deepEqual(Buffer.from(resource.blob, 'base64'), f.bytes);
  assert.equal(result.structuredContent.sha256, createHash('sha256').update(f.bytes).digest('hex'));
  assert.equal(result.structuredContent.size_bytes, f.bytes.length);
  assert.equal(result.structuredContent.file_name, 'unsafe.txt');
  assert.equal(f.calls.length, 2);
  assert.ok(!JSON.stringify(r).includes(token)); assert.ok(!JSON.stringify(r).includes(secret)); assert.ok(!JSON.stringify(r).includes('api.telegram.org'));
});
test('photo bytes return genuine image content instead of a caption or URL', async t => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXxkAAAAASUVORK5CYII=', 'base64');
  const f = fixture(t, { bytes: png }), r = await f.call(receipt({ kind: 'photo', mime_type: 'image/png', file_name: 'photo.png' }));
  const image = r.body.result?.content.find(c => c.type === 'image');
  assert.equal(image?.mimeType, 'image/png'); assert.deepEqual(Buffer.from(image.data, 'base64'), png);
  assert.ok(!('data' in r.body.result.structuredContent));
});
test('anonymous, foreign, stale, tampered and arbitrary-selector attachment reads are rejected before network', async t => {
  const f = fixture(t);
  for (const user of [null, 'other']) assert.equal((await f.call(receipt(), {}, user)).status, user ? 403 : 401);
  for (const proof of [receipt({}, { chat_id: 10002 }), receipt({}, { received_at: at - 86401 }), receipt({}, {}, 'wrong_secret'), receipt({ file_id: '../arbitrary' })]) assert.equal((await f.call(proof)).body.result?.structuredContent?.ok, false);
  assert.equal((await f.call(receipt(), { url: 'https://evil.example' })).body.error.code, -32602);
  assert.equal(f.calls.length, 0);
});
test('reported sizes, streamed bytes, unsafe paths, redirects and MIME mismatches fail closed', async t => {
  for (const options of [{ size: 10485761 }, { bytes: Buffer.alloc(10485761) }, { path: '../private/file' }, { path: 'https://evil.example/x' }, { path: 'documents/a%2fb' }, { response: () => new Response(null, { status: 302, headers: { location: 'https://evil.example/' } }) }, { response: () => new Response('small', { headers: { 'content-length': '10485761' } }) }]) {
    const f = fixture(t, options), r = await f.call(); assert.equal(r.body.result?.structuredContent?.ok, false); assert.ok(f.calls.length <= 2); assert.ok(!JSON.stringify(r).includes(token));
  }
  const f = fixture(t); const r = await f.call(receipt({ kind: 'photo', mime_type: 'image/png' })); assert.equal(r.body.result?.structuredContent?.code, 'attachment_mime_mismatch');
});
test('signed original size over the bridge cap never calls getFile', async t => {
  const f = fixture(t), r = await f.call(receipt({ file_size: 10485761 }));
  assert.equal(r.body.result?.structuredContent?.code, 'attachment_too_large'); assert.equal(f.calls.length, 0);
});

// Synthetic streaming bodies exercise the real MCP serialization, receipt verifier,
// downloader and hash. No live file IDs, tokens or recorded audio are involved.
function streamed(bytes, {chunkSize=65_537, headers={}}={}) {
 let offset=0,cancelled=false;
 const body=new ReadableStream({pull(controller){if(offset===bytes.length){controller.close();return;}const next=Math.min(bytes.length,offset+chunkSize);controller.enqueue(bytes.subarray(offset,next));offset=next;},cancel(){cancelled=true;}});
 return {response:()=>new Response(body,{headers}),get cancelled(){return cancelled;}};
}
for(const withLength of [true,false])test(`exact 10MiB signed v1 attachment crosses MCP with ${withLength?'declared':'unknown'} content length`,async t=>{
 const bytes=Buffer.alloc(10_485_760,0x41),stream=streamed(bytes,{headers:withLength?{'content-length':'10485760'}:{}});
 const f=fixture(t,{bytes,size:10_485_760,response:stream.response});
 const signed=receipt({file_size:10_485_760,file_unique_id:'stable_identity'}),r=await f.call(signed),result=r.body.result;
 assert.equal(result?.structuredContent?.ok,true);
 assert.equal(result.structuredContent.size_bytes,10_485_760);
 assert.equal(result.structuredContent.sha256,createHash('sha256').update(bytes).digest('hex'));
 assert.deepEqual(Buffer.from(result.content.find(c=>c.type==='resource').resource.blob,'base64'),bytes);
 assert.equal(result.content.find(c=>c.type==='resource').resource.blob.length,13_981_016);
 assert.equal(Object.hasOwn(result.structuredContent,'bytes_base64'),false);
 assert.equal(stream.cancelled,false);assert.equal(f.calls.length,2);
 for(const sensitive of [token,secret,'fixture_file_abc','stable_identity','api.telegram.org'])assert.equal(JSON.stringify(r).includes(sensitive),false);
});
test('unchanged signed v1 3MiB 154-second voice receipt remains readable as exact Ogg bytes',async t=>{
 const bytes=Buffer.alloc(3*1024*1024);bytes.write('OggS');
 const f=fixture(t,{bytes,size:bytes.length,uniqueId:'voice_identity'});
 const signed=receipt({kind:'voice',file_name:'voice.ogg',mime_type:'audio/ogg',file_size:bytes.length,duration:154,file_unique_id:'voice_identity'});
 const r=await f.call(signed),result=r.body.result;
 assert.equal(result.structuredContent.ok,true);assert.equal(result.structuredContent.mime_type,'audio/ogg');
 assert.deepEqual(Buffer.from(result.content.find(c=>c.type==='resource').resource.blob,'base64'),bytes);
});
test('actual chunk stream stops at 10MiB plus one even without or with misleading content length',async t=>{
 for(const headers of [{},{'content-length':'10485760'},{'content-length':'5'}]){
  let cancelled=false,reads=0;
  const body=new ReadableStream({pull(c){reads++;c.enqueue(Buffer.alloc(reads===1?10_485_760:1,65));},cancel(){cancelled=true;return new Promise(()=>{});}});
  const f=fixture(t,{response:()=>new Response(body,{headers})});
  const pending=f.call();const outcome=await Promise.race([pending,new Promise(resolve=>setTimeout(()=>resolve('hung'),100))]);
  assert.notEqual(outcome,'hung','oversize must not wait for cancellation acknowledgement');
  assert.equal(outcome.body.result.structuredContent.code,'attachment_too_large');assert.equal(cancelled,true);assert.ok(reads<=3);
 }
});
test('oversized content-length cancels without reading or waiting for cancellation acknowledgement',async t=>{
 let cancelled=false;
 const body=new ReadableStream({cancel(){cancelled=true;return new Promise(()=>{});}},{highWaterMark:0});
 const f=fixture(t,{response:()=>new Response(body,{headers:{'content-length':'10485761'}})});
 const pending=f.call();const outcome=await Promise.race([pending,new Promise(resolve=>setTimeout(()=>resolve('hung'),100))]);
 assert.notEqual(outcome,'hung');assert.equal(outcome.body.result.structuredContent.code,'attachment_too_large');assert.equal(cancelled,true);
});
test('identity, declared-size and MIME checks remain independent of the larger cap',async t=>{
 for(const [options,attachment,code] of [
  [{uniqueId:'other'},{file_unique_id:'signed_identity'},'attachment_identity_mismatch'],
  [{size:2},{},'attachment_size_mismatch'],
  [{},{file_size:2},'attachment_size_mismatch'],
  [{bytes:Buffer.from('OggS synthetic')},{mime_type:'image/png'},'attachment_mime_mismatch']
 ]){const f=fixture(t,options);assert.equal((await f.call(receipt(attachment))).body.result.structuredContent.code,code);}
});
for(const phase of ['fetch','body'])test(`30-second deadline aborts stalled ${phase} even when transport ignores abort`,async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 let entered,signal,cancelled=false;const ready=new Promise(resolve=>{entered=resolve;});
 const body=new ReadableStream({pull(){return new Promise(()=>{});},cancel(){cancelled=true;return new Promise(()=>{});}});
 const f=fixture(t,{response:init=>{signal=init.signal;entered();return phase==='fetch'?new Promise(()=>{}):new Response(body);}});
 const pending=f.call();await ready;
 await new Promise(resolve=>setImmediate(resolve));
 t.mock.timers.tick(30_001);
 const result=await Promise.race([pending,new Promise(resolve=>setImmediate(()=>resolve('still pending')))]);
 assert.notEqual(result,'still pending');assert.equal(result.body.result.structuredContent.code,'attachment_download_unavailable');
 assert.equal(signal.aborted,true);if(phase==='body')assert.equal(cancelled,true);
});

test('getFile size over 10MiB stops before a file download',async t=>{
 const f=fixture(t,{size:10_485_761}),r=await f.call();
 assert.equal(r.body.result.structuredContent.code,'attachment_too_large');assert.equal(f.calls.length,1);
});
test('locally bundled Worker serializes two concurrent 10MiB MCP resources without cross-request loss',async t=>{
 const {build}=await import('esbuild');
 const {bridgeReceiverUrl}=await import('../lib/telegram-bridge-config.mjs');
 const bundle=await build({entryPoints:[new URL('../worker/entry.mjs',import.meta.url).pathname],bundle:true,write:false,platform:'browser',format:'esm',target:'es2022',external:['node:crypto','node:buffer'],logLevel:'silent'});
 const worker=(await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].text).toString('base64'))).default;
 const bytes=Buffer.alloc(10_485_760,0x42),hash=createHash('sha256').update(bytes).digest('hex');
 const f=fixture(t,{bytes,size:10_485_760,response:()=>streamed(bytes).response()});
 f.sql.prepare('UPDATE telegram_bridge_config SET receiver_url=?').run(bridgeReceiverUrl);
 t.mock.method(globalThis,'fetch',f.fetcher);
 const signed=receipt({file_size:10_485_760});
 const start=performance.now(),before=process.memoryUsage();
 const results=await Promise.all([1,2].map(async id=>{
  const response=await worker.fetch(new Request('https://example.test/mcp',{method:'POST',headers:{'content-type':'application/json','oai-authenticated-user-id':'owner-a'},body:JSON.stringify({jsonrpc:'2.0',id,method:'tools/call',params:{name:'telegram_read_attachment',arguments:{attachment_receipt:signed}}})}),{DB:f.DB,TELEGRAM_BOT_TOKEN:token,TELEGRAM_WEBHOOK_SECRET:secret});
  assert.equal(response.status,200);
  const wire=await response.text(),body=JSON.parse(wire),result=body.result;
  assert.equal(body.id,id);assert.equal(result.structuredContent.size_bytes,10_485_760);assert.equal(result.structuredContent.sha256,hash);
  const decoded=Buffer.from(result.content.find(c=>c.type==='resource').resource.blob,'base64');
  assert.equal(decoded.length,10_485_760);assert.equal(createHash('sha256').update(decoded).digest('hex'),hash);
  for(const sensitive of [token,secret,'fixture_file_abc','api.telegram.org'])assert.equal(wire.includes(sensitive),false);
  return Buffer.byteLength(wire);
 }));
 const after=process.memoryUsage();
 assert.equal(f.calls.length,4);
 t.diagnostic(JSON.stringify({synthetic_only:true,concurrent_reads:2,response_json_bytes:results,elapsed_ms:Math.round(performance.now()-start),rss_before:before.rss,rss_after:after.rss,heap_used_before:before.heapUsed,heap_used_after:after.heapUsed,max_rss_kib:process.resourceUsage().maxRSS}));
});

test('verified video and video notes download as bounded resources, never as a disguised image', async t => {
  for (const kind of ['video','video_note']) {
    const bytes = Buffer.from('000000186674797069736f6d0000020069736f6d6d703432', 'hex');
    const f = fixture(t, { bytes });
    const proof = receipt({ kind, mime_type: 'video/mp4', duration: 2, file_size: bytes.length });
    const r = (await f.call(proof)).body.result;
    assert.equal(r.structuredContent.kind, kind);
    assert.equal(r.content[1].resource.mimeType, 'video/mp4');
    assert.equal(r.content[1].resource.blob, bytes.toString('base64'));
    const bad = fixture(t, { bytes: Buffer.alloc(bytes.length) });
    assert.equal((await bad.call(proof)).body.result.structuredContent.code, 'attachment_mime_mismatch');
    assert.equal((await f.call(receipt({ kind, file_size: 10485761 }))).body.result.structuredContent.code, 'attachment_too_large');
    assert.equal(f.calls.length, 2);
  }
});
