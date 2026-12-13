// Run the actual configured Worker bundles in a disposable release checkout.
// Only the Telegram, Sites and dot platform transports are simulated.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, createHmac, webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import vm from 'node:vm';
import receiver from '../../../receiver/dist/server/index.js';
import sender from '../../../sender/dist/server/index.js';
import { database as receiverDatabase } from '../../../receiver/tests/helpers/database.mjs';
import { database as senderDatabase } from '../../../sender/tests/helpers/database.mjs';

const senderDB = senderDatabase(process.argv[2], false);
const receiverDB = receiverDatabase();
const sql = new DatabaseSync(':memory:');
const owner = 'fixture-owner';
const chat = { id: 200000001, type: 'private' };
const bot = { id: 200000002, is_bot: true, has_topics_enabled: true, first_name: 'Fixture' };
const secret = 'synthetic_webhook_secret_0123456789abcdef';
const callbackKey = Buffer.alloc(32, 17);
const receiverEnv = { DB:receiverDB.DB, TELEGRAM_WEBHOOK_SECRET:secret };
const senderEnv = { DB:senderDB.DB, TELEGRAM_WEBHOOK_SECRET:secret,
  TELEGRAM_BOT_TOKEN:'0:'+'synthetic'.repeat(5), TGCLOUD_MANAGEMENT_TOKEN:'app123:fixture_only_management_secret' };
const nonce = JSON.parse(readFileSync('.configured.json', 'utf8')).bootstrap_nonce;
const callback = 'https://callback.example.com/events';
const origin = 'https://receiver.example.com';
const webhook = 'https://cloud.telegram.org/app123/webhook';
const messages = [], events = [], jobs = [], uploads = [];
let target = '', revision = 0, modules = {}, deploys = 0;
let hiddenAck = false, hiddenStatus = false, offset = 0;
class Clock extends Date { static now() { return Date.now()+offset; } }
const ok = result => Response.json({ ok:true, result });
globalThis.Cloudflare = {compatibilityFlags:{global_fetch_strictly_public:true}};

const db = {
  async get(query, params={}) { return sql.prepare(query).get(params) ?? null; },
  async all(query, params={}) { return sql.prepare(query).all(params); },
  async run(query, params={}) {
    const result = sql.prepare(query).run(params);
    return {rowsAffected:Number(result.changes),lastInsertRowid:Number(result.lastInsertRowid),rows:[]};
  },
};
const api = {
  async getMe() { return bot; },
  async setMessageReaction() { return true; },
  async sendMessage(params) {
    messages.push(structuredClone(params));
    return {message_id:70+messages.length,from:bot,date:Math.floor(Date.now()/1000),chat,
      message_thread_id:params.message_thread_id,is_topic_message:true,text:params.text};
  },
};
const tasks = {
  async enqueue(name, input, {delay}) {
    assert.ok(modules['tasks/'+name]);
    assert.ok(Number.isSafeInteger(delay) && delay >= 0 && delay <= 86400);
    const enqueued_at = Math.floor(Clock.now()/1000);
    jobs.push({name,input:structuredClone(input),enqueued_at,run_at:enqueued_at+delay});
  },
};

// A distinct module cache on each invocation catches accidental cross-run state.
async function execute(sources, entry, args, ctx) {
  const context = vm.createContext({crypto:webcrypto,Date:Clock});
  const sdk = new vm.SyntheticModule(['db','api','fetch','tasks','BotApiError'], function () {
    this.setExport('db',db);
    this.setExport('api',api);
    this.setExport('fetch',route);
    this.setExport('tasks',tasks);
    this.setExport('BotApiError',class extends Error {});
  }, {context});
  const cache = new Map([['sdk',sdk]]);
  function load(name) {
    if (!cache.has(name)) {
      assert.equal(typeof sources[name], 'string', 'Missing native module');
      cache.set(name,new vm.SourceTextModule(sources[name], {context,identifier:name}));
    }
    return cache.get(name);
  }
  const module = load(entry);
  await module.link((key,ref) => key==='sdk' ? sdk :
    load(new URL(key,'file:///'+ref.identifier+'.js').pathname.slice(1,-3)));
  await module.evaluate();
  return module.namespace.default(args,ctx);
}

async function route(url, init={}) {
  const {origin:host,pathname} = new URL(url);
  if (host === origin) {
    const response = await receiver.fetch(new Request(url,init),receiverEnv);
    if ((!hiddenAck && pathname === '/bridge/serverless/events') ||
        (!hiddenStatus && pathname === '/bridge/serverless/delivery-status')) {
      if (pathname.endsWith('/events')) hiddenAck = true;
      else hiddenStatus = true;
      await response.body?.cancel();
      throw Error('Synthetic response lost after processing');
    }
    Object.defineProperty(response,'url',{value:url});
    return response;
  }
  const body = init.body instanceof FormData ? init.body : init.body ? JSON.parse(init.body) : {};
  if (url === callback) {
    const headers = new Headers(init.headers);
    const input = headers.get('webhook-id')+'.'+headers.get('webhook-timestamp')+'.'+init.body;
    assert.equal(headers.get('webhook-signature'), 'v1,'+createHmac('sha256',callbackKey).update(input).digest('base64'));
    if (body.type === 'verification') return Response.json({challenge:body.challenge});
    assert.equal(body.name,'telegram.message');
    events.push(body.data.event_id);
    return new Response(null,{status:204});
  }
  if (host === 'https://api.telegram.org') {
    const method = pathname.split('/').at(-1);
    if (method === 'getMe') return ok(bot);
    if (method === 'getWebhookInfo') return ok({url:target,pending_update_count:0});
    if (method === 'setWebhook') {
      assert.equal(body.drop_pending_updates,false);
      assert.equal(body.url,origin+'/telegram/webhook');
      target = body.url;
      return ok(true);
    }
    if (method === 'sendVoice' || method === 'sendMediaGroup') {
      assert.ok(body instanceof FormData);
      assert.equal(body.get('chat_id'),String(chat.id));
      assert.equal(body.get('message_thread_id'),'7');
      const reply = JSON.parse(body.get('reply_parameters'));
      assert.equal(reply.allow_sending_without_reply,false);
      const sent = {chat,from:bot,message_thread_id:7,date:Math.floor(Date.now()/1000),
        reply_to_message:{message_id:reply.message_id,message_thread_id:7,chat}};
      uploads.push({method,body,replyTo:reply.message_id});
      if (method === 'sendVoice') return ok({...sent,message_id:101,caption:body.get('caption'),
        voice:{file_id:'voice',duration:1,mime_type:'audio/ogg',file_size:body.get('voice').size}});
      const media = JSON.parse(body.get('media'));
      return ok([
        {...sent,message_id:102,media_group_id:'album',caption:media[0].caption,photo:[{file_id:'photo'}]},
        {...sent,message_id:103,media_group_id:'album',video:{file_id:'video',duration:1,mime_type:'video/mp4'}},
      ]);
    }
    assert.fail('Unexpected legacy Telegram operation');
  }
  assert.equal(host,'https://cloud.telegram.org');
  assert.equal(new Headers(init.headers).get('authorization'),'Bearer '+senderEnv.TGCLOUD_MANAGEMENT_TOKEN);
  switch (pathname) {
    case '/app123/manage/get': return ok({revision,canonical_modules:modules});
    case '/app123/manage/tasks': return ok({in_sync:true,queue:{pending:jobs.length,running:0},schedules:{}});
    case '/app123/manage/webhook/sync': target = webhook; return ok({in_sync:true});
    case '/app123/manage/webhook': return ok({url:target,in_sync:target===webhook,
      expected:{url:webhook,allowed_updates:['message','callback_query']},allowed_updates:['message','callback_query']});
    case '/app123/manage/deploy':
      assert.equal(revision,0);
      assert.equal(body.expected_revision,0);
      assert.ok(body.changed_sources['tasks/dotRecover']);
      modules = body.changed_sources;
      revision++;
      deploys++;
      return ok({revision,canonical_modules:modules});
    case '/app123/manage/run':
      return ok({result:await execute(body.sources,body.module,body.args,body.ctx)});
    default: assert.fail('Unexpected management operation');
  }
}
globalThis.fetch = route;

async function rpc(worker,method,params,admin=false) {
  const headers = {'content-type':'application/json','oai-authenticated-user-id':owner};
  const request = new Request('https://site.example.com/'+(admin?'mcp-admin':'mcp'),{
    method:'POST',headers,body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
  const response = await worker.fetch(request,worker===sender ? senderEnv : receiverEnv);
  const value = await response.json();
  assert.ok(!value.error, 'RPC failed: '+(params.name ?? method)+' '+value.error?.code);
  const result = value.result.structuredContent ?? value.result;
  assert.notEqual(result.ok,false,'Tool failed: '+(params.name ?? method)+' '+result.code);
  return result;
}
const call = (worker,name,args={},admin=false) => rpc(worker,'tools/call',{name,arguments:args},admin);
const migration = operation => call(sender,'telegram_serverless_native_migration',{operation},true);

// These short files are generated in memory and never leave this process.
function media(filename, mime_type, source, codec) {
  const bytes = execFileSync('ffmpeg',['-v','error','-nostdin','-f','lavfi','-i',source,
    '-t','1','-threads','1',...codec,'pipe:1'],{timeout:15000});
  return {filename,mime_type,data_base64:bytes.toString('base64')};
}

async function checkMedia(update) {
  const voice = media('voice.ogg','audio/ogg','sine=frequency=400',['-c:a','libopus','-f','ogg']);
  const photo = media('chart.png','image/png','testsrc=size=96x64',['-frames:v','1','-c:v','png','-f','image2pipe']);
  const video = media('video.mp4','video/mp4','testsrc2=size=96x64:rate=5',
    ['-c:v','libx264','-movflags','frag_keyframe+empty_moov','-f','mp4']);
  for (const [index,params] of [{...voice,caption:'Голосовой ответ'},
    {album:[photo,video],caption:'График и запись'}].entries()) {
    const next = structuredClone(update);
    next.update_id += 1+index;
    next.message.message_id += 1+index;
    next.message.text = index ? 'Пришли альбом.' : 'Ответь голосом.';
    await execute(modules,'handlers/message',next.message,{update:next});
    assert.equal(events.length,2+index);
    const {receipt} = await call(receiver,'read_bridge_message',{event_id:events.at(-1)});
    const send = () => call(sender,'telegram_send_artifact',{receipt,...params});
    const result = await send();
    assert.equal(result.status,'sent');
    assert.ok(Number.isSafeInteger(result.delivery_timing.elapsed_s));
    assert.equal((await send()).replayed,true);
    assert.equal(uploads.length,1+index);
    assert.equal(uploads[index].replyTo,next.message.message_id);
  }
  assert.deepEqual(uploads.map(u=>u.method),['sendVoice','sendMediaGroup']);
  assert.deepEqual(JSON.parse(uploads[1].body.get('media')),[
    {type:'photo',media:'attach://part0',caption:'График и запись'},
    {type:'video',media:'attach://part1'},
  ]);
  for (const [file,expected] of [[uploads[0].body.get('voice'),voice],
    [uploads[1].body.get('part0'),photo],[uploads[1].body.get('part1'),video]]) {
    assert.equal(file.type,expected.mime_type);
    assert.equal(file.name,expected.filename);
    assert.ok(Buffer.from(await file.arrayBuffer()).equals(Buffer.from(expected.data_base64,'base64')));
  }
  assert.equal((await call(sender,'connector_status')).reply_latency.samples,3);
  console.log('PASS: real Opus, PNG and H.264 files through the installed bridge, signed topic and one upload per receipt');
}

try {
  const bound = await call(receiver,'bootstrap_receiver_owner',{nonce});
  assert.equal(bound.bootstrap_sealed,true);
  const {resources:[resource]} = await rpc(receiver,'resources/list',{});
  const {contents:[item]} = await rpc(receiver,'resources/read',{uri:resource.uri});
  assert.equal(createHash('sha256').update(item.text).digest('hex'),resource._meta['tg2dot/sha256']);
  assert.equal(item.text,readFileSync('docs/AGENT-HANDOFF.md','utf8'));
  const subscription = await rpc(receiver,'events/subscribe',{name:'telegram.message',arguments:{},
    delivery:{mode:'webhook',url:callback,secret:'whsec_'+callbackKey.toString('base64')}});
  assert.ok(subscription.id);
  assert.equal((await call(receiver,'arm_receiver',{activate_approved:true})).ok,true);
  assert.equal((await call(sender,'telegram_activate_bridge',{activate_approved:true})).active,true);
  assert.equal((await call(sender,'connector_status')).telegram_bridge_active,true);
  const catalog = async admin => (await rpc(sender,'tools/list',{},admin)).tools.map(tool=>tool.name);
  assert.ok(!(await catalog(false)).includes('telegram_serverless_native_migration'));
  assert.ok((await catalog(true)).includes('telegram_serverless_native_migration'));
  const inspected = await call(sender,'telegram_serverless_maintenance',{operation:'inspect_runtime'},true);
  assert.equal(inspected.bot_identity_verified,true);
  const installed = await migration('install');
  assert.deepEqual(installed.completed,['prepare','deploy','activate']);
  assert.equal(installed.phase,'active');
  assert.equal(target,webhook);
  assert.equal((await migration('install')).replayed,true);
  assert.equal(deploys,1);
  const beforeReply = await call(sender,'connector_status');
  assert.equal(beforeReply.install_state.phase,'active');
  assert.equal(beforeReply.reply_latency.confirmed,0);
  assert.equal((await migration('status')).tasks.in_sync,true);
  assert.equal(messages.length,0);
  const update = {update_id:511,message:{message_id:18,date:Math.floor(Date.now()/1000),
    from:{id:chat.id,is_bot:false},chat,message_thread_id:7,is_topic_message:true,text:'Есть связь?'}};
  await execute(modules,'handlers/message',update.message,{update});
  assert.equal(jobs.length,1);
  assert.equal(events.length,1);
  assert.ok(hiddenAck && hiddenStatus);
  const phase = () => sql.prepare('SELECT phase FROM dot_bridge_delivery WHERE update_id=511').get().phase;
  assert.equal(phase(),'reconcile');
  const {name,input,enqueued_at,run_at} = jobs.shift();
  assert.equal(name,'dotRecover');
  assert.equal(run_at-enqueued_at,5);
  assert.deepEqual(Object.keys(input),['ticket']);
  offset = 20000;
  const wake = () => execute(modules,'tasks/'+name,input,{task:{name,enqueued_at,run_at}});
  await wake();
  assert.equal(phase(),'accepted');
  await wake();  // duplicate or stale task can have no effect
  assert.equal(events.length,1);
  const received = await call(receiver,'read_bridge_message',{event_id:events[0]});
  assert.equal(received.text,update.message.text);
  assert.deepEqual(received.route,{kind:'topic',thread_id:7});
  const reply = {receipt:received.receipt,text:'Да, ответ в той же теме.'};
  const result = await call(sender,'telegram_reply_to_bridge',reply);
  assert.equal(result.status,'sent');
  assert.ok(Number.isSafeInteger(result.delivery_timing.elapsed_s));
  assert.equal((await call(sender,'telegram_reply_to_bridge',reply)).replayed,true);
  const timing = (await call(sender,'connector_status')).reply_latency;
  assert.equal(timing.samples,1);
  assert.equal(timing.confirmed,1);
  assert.equal(timing.last_s,result.delivery_timing.elapsed_s);
  const home = await sender.fetch(new Request('https://site.example.com/',{
    headers:{'oai-authenticated-user-id':owner}}),senderEnv);
  const html = await home.text();
  assert.match(html,/Обмен подтверждён/);
  assert.ok(![secret,nonce,owner,reply.text,received.receipt].some(value=>html.includes(value)));
  assert.equal(messages.length,1);
  assert.equal(messages[0].message_thread_id,7);
  assert.equal(messages[0].chat_id,chat.id);
  assert.equal(messages[0].reply_parameters.message_id,update.message.message_id);
  assert.equal(messages[0].text,reply.text);
  const status = await call(receiver,'receiver_status');
  assert.equal(status.callback_http.samples,1);
  assert.equal(status.queue.accepted,1);
  assert.equal(status.queue.pending,0);
  if (spawnSync('ffmpeg',['-version']).status===0) await checkMedia(update);
  else console.log('SKIP: media exchange needs FFmpeg');
  console.log('PASS: configured Worker bundles, sealed owner, subscription, admin install, lost ACK recovery, one topic reply and replay (simulated platforms)');
} finally {
  senderDB.sql.close();
  receiverDB.sql.close();
  sql.close();
}
