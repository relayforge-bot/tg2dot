import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash, createHmac} from 'node:crypto';
import {handleMcp} from '../lib/probe.mjs';
import {bridgeReceiverUrl} from '../lib/telegram-bridge-config.mjs';
import {serverlessRouting} from '../lib/serverless-runtime-router.mjs';
import {nativeSources} from '../lib/serverless-runtime-bundle.mjs';
import {nativeSourceHash} from '../lib/serverless-native-project.mjs';
import {createRuntime} from '../serverless/tgcloud/lib/dotBridge.js';
import {createApprovalHandler} from '../serverless/tgcloud/lib/approvals.js';
import {RELAY_SCHEMA} from '../serverless/tgcloud/lib/schema-init.js';
import {fixture as nativeFixture, binding} from '../serverless/tests/helpers/ux-outbound-fixture.mjs';
import {database} from './helpers/database.mjs';
const sha=text=>createHash('sha256').update(text).digest('hex');
async function setup(t,{ambiguous=false, onUpload, failEdit=false}={}) {
  const f=await nativeFixture(t);
  let stamp=Date.now(), keyboard, prompt, uploads=0;
  const now=()=>stamp;
  const secret='test-bridge-secret'.repeat(3);
  const token='90001:'+'s'.repeat(30);
  const proof={...f.proof,received_at:Math.floor(stamp/1000)};
  const body=Buffer.from(JSON.stringify(proof)).toString('base64url');
  const receipt=body+'.'+createHmac('sha256',secret).update('telegram-bridge-receipt-v2.'+body).digest('base64url');
  const site=database(); t.after(()=>site.sql.close());
  site.sql.prepare('INSERT INTO probe_owner VALUES(1,?)').run(binding.owner_id);
  site.sql.prepare('INSERT INTO telegram_binding VALUES(1,?,?,?,?,?,?,?,?)').run(binding.owner_id,binding.bot_id,binding.chat_id,binding.sender_id,1,1,'fixture',1);
  site.sql.prepare('INSERT INTO telegram_serverless_route_state VALUES(1,?,?)').run(binding.owner_id,'active');
  site.sql.prepare('INSERT INTO telegram_bridge_config VALUES(1,?,?,?,?)').run(binding.owner_id,bridgeReceiverUrl,sha(secret),1);
  const managementToken='app123:test';
  const sourceHash=nativeSourceHash(nativeSources);
  site.sql.prepare('INSERT INTO telegram_serverless_native_migration VALUES(1,?,?,?,?,NULL,?)').run(binding.owner_id,'active',sourceHash,1,'now');
  site.sql.prepare('INSERT INTO telegram_serverless_verification VALUES(1,?,?,?,?,NULL,?)').run(binding.owner_id,sha(managementToken),binding.bot_id,'verified','now');
  f.sql.exec(RELAY_SCHEMA);
  f.sql.prepare('INSERT INTO dot_bridge_relay_config VALUES(1,?,?,?,?,?,1)').run(binding.owner_id,binding.bot_id,binding.chat_id,binding.sender_id,'b'.repeat(64));
  const bot={id:binding.bot_id,is_bot:true};
  const message={chat:{type:'private',id:binding.chat_id},from:bot,message_id:1002,date:Math.floor(stamp/1000),message_thread_id:7};
  const ui={};
  const api={getMe:async()=>bot,sendMessage:async args=>{ui.question=args;keyboard=args.reply_markup.inline_keyboard[0];prompt={...message,text:args.text};return {...prompt,reply_markup:args.reply_markup};},answerCallbackQuery:async args=>{ui.ack=args;return true;},
    editMessageText:async args=>{ui.result=args;if(failEdit)throw Error('lost edit');return true;}};
  const native=createRuntime({db:f.db,api,now});
  const callback=createApprovalHandler({db:f.db,api,now});
  const decide=async(modify=()=>{},button=0,modifyArgument=()=>{})=>{
    const update={update_id:864,callback_query:{id:'click',from:{id:binding.sender_id,is_bot:false},message:structuredClone(prompt),data:keyboard[button].callback_data}};
    modify(update.callback_query);
    const argument=structuredClone(update.callback_query);
    modifyArgument(argument);
    return callback(argument,{update});
  };
  const project={revision:1,canonical_modules:nativeSources};
  const managementCalls=[];
  let afterRead;
  const runtime=serverlessRouting(managementToken,async(url,req)=>{
    managementCalls.push(url.split('/').pop());
    if(url.endsWith('/get')){
      if(afterRead)afterRead();
      return Response.json({ok:true,result:project});
    }
    const {args,ctx}=JSON.parse(req.body);
    return Response.json({ok:true,result:{result:await native(args,ctx)}});
  });
  const fetcher=async(url,req)=>{
    if(url.endsWith('/getMe'))return Response.json({ok:true,result:bot});
    const method=url.split('/').pop();assert.ok(['sendDocument','sendPhoto','sendVoice','sendVideo','sendMediaGroup'].includes(method));uploads++;
    const form=req.body;assert.equal(form.get('chat_id'),String(binding.chat_id));assert.equal(form.get('message_thread_id'),'7');
    assert.deepEqual(JSON.parse(form.get('reply_parameters')),{message_id:proof.message_id,allow_sending_without_reply:false});
    if(onUpload)return onUpload({method,form,message});
    const file=form.get(method==='sendDocument'?'document':'photo');
    if(ambiguous==='5xx')return Response.json({ok:false,error_code:500},{status:500});
    if(ambiguous)throw Error('timeout');
    return Response.json({ok:true,result:{...message,...(method==='sendPhoto'?{photo:[{file_id:'photo'}]}:{document:{file_name:file.name,file_size:file.size,mime_type:file.type}})}});
  };
  const call=async(name,args)=>{
    const body={jsonrpc:'2.0',method:'tools/call',id:1,params:{name,arguments:{receipt,...args}}};
    const req=new Request('https://test.local/mcp',{method:'POST',headers:{'Content-Type':'application/json','oai-authenticated-user-id':binding.owner_id},body:JSON.stringify(body)});
    const result=await (await handleMcp(req,{DB:site.DB,TELEGRAM_BOT_TOKEN:token,TELEGRAM_WEBHOOK_SECRET:secret},{bridge:{runtime,now,fetcher}})).json();return result.result?.structuredContent??result.error;
  };
  const description='Publish report 7 to the finance team';const action_hash=sha(description);
  return {call,decide,ui,project,managementCalls,site:site.sql,onProjectRead:fn=>afterRead=fn,sql:f.sql,tick:ms=>stamp+=ms,get uploads(){return uploads;},approve:(args={})=>call('telegram_request_approval',{action:'request',description,action_hash,ttl_seconds:60,...args}),status:()=>call('telegram_request_approval',{action:'status',action_hash}),consume:(args={})=>call('telegram_request_approval',{action:'consume',action_hash,...args})};
}
const pdf={filename:'report.pdf',mime_type:'application/pdf',data_base64:Buffer.from('%PDF-'+'.'.repeat(20000)).toString('base64')};
const photo={filename:'chart.png',mime_type:'image/png',data_base64:Buffer.from('89504e470d0a1a0a','hex').toString('base64')};
for(const args of [pdf,photo])test('multipart '+args.mime_type+' reaches the exact signed topic once',async t=>{
  const f=await setup(t);const send=changes=>f.call('telegram_send_artifact',{...args,...changes});
  assert.equal((await send({chat_id:202})).code,-32602);assert.equal((await send({mime_type:'text/html'})).code,-32602);
  assert.equal((await send({data_base64:Buffer.from('wrong type').toString('base64')})).code,-32602);
  assert.equal((await send({receipt:'f'.repeat(100)})).code,'invalid_bridge_receipt');
  assert.equal((await send()).status,'sent');assert.equal((await send()).replayed,true);assert.equal((await send({filename:'another.'+args.filename.split('.').pop()})).code,'artifact_mismatch');assert.equal(f.uploads,1);
});
test('a lost artifact ACK keeps the event fenced',async t=>{
  const f=await setup(t,{ambiguous:true});for(let i=0;i<2;i++)assert.equal((await f.call('telegram_send_artifact',pdf)).status,'ambiguous');assert.equal(f.uploads,1);
});
test('an interrupted upload can be inspected without sending its bytes again',async t=>{
  const f=await setup(t,{ambiguous:true});
  assert.equal((await f.call('telegram_send_artifact',pdf)).status,'ambiguous');
  const status=await f.call('telegram_bridge_request_status',{});
  assert.equal(status.local.transport.artifact_state,'ambiguous');
  assert.equal(status.automatic_retry_allowed,false);
  assert.equal(f.uploads,1);
});
test('native route must still be open to upload',async t=>{const f=await setup(t);f.sql.exec("UPDATE dot_bridge_topics SET state='closed'");assert.equal((await f.call('telegram_send_artifact',pdf)).ok,false);assert.equal(f.uploads,0);});
test('only a signed callback for the owner and exact prompt can authorize one consume',async t=>{
  const f=await setup(t);assert.equal((await f.approve({action_hash:'a'.repeat(64)})).code,-32602);assert.equal((await f.approve()).status,'sent');assert.equal((await f.consume()).code,'approval_pending');assert.equal((await f.status()).state,'pending');assert.equal((await f.status()).retry_after_seconds,5);
  for(const change of [q=>q.from.id++, q=>q.message.message_thread_id++, q=>q.message.message_id++, q=>q.message.forward_origin={}, q=>q.data=q.data.replace('.y.','.n.'), q=>q.message.text='Different action'])assert.equal((await f.decide(change)).ok,false);
  assert.equal((await f.decide(undefined,0,query=>{query.id='other callback';})).code,'unsupported_callback');
  assert.equal((await f.decide()).ok,true);assert.equal((await f.decide()).ok,false);assert.equal((await f.consume({action_hash:'f'.repeat(64)})).ok,false);
  assert.equal((await f.status()).state,'decided');assert.equal((await f.consume()).decision,'approve');assert.equal((await f.status()).state,'consumed');assert.equal((await f.consume()).code,'approval_consumed');
});
test('TTL bounds the callback and consumption even after owner approval',async t=>{
  for(const click of [false,true]){const f=await setup(t);await f.approve();if(click)assert.equal((await f.decide()).ok,true);f.tick(60000);assert.equal((await f.decide()).ok,false);assert.equal((await f.consume()).code,'approval_expired');}
});

test('an HTTP 500 is fenced and a denied action cannot authorize work',async t=>{
  const first=await setup(t,{ambiguous:'5xx'});
  assert.equal((await first.call('telegram_send_artifact',pdf)).status,'ambiguous');
  assert.equal((await first.call('telegram_send_artifact',pdf)).status,'ambiguous');assert.equal(first.uploads,1);
  const f=await setup(t);await f.approve();assert.equal((await f.decide(undefined,1)).ok,true);assert.equal((await f.consume()).decision,'deny');assert.equal((await f.consume()).code,'approval_consumed');
});
test('artifact type, byte budget, and canonical encoding are enforced by the MCP entry',async t=>{
  const f=await setup(t);
  for(const changes of [{data_base64:pdf.data_base64+'===='},{data_base64:Buffer.alloc(1048577).toString('base64')},{filename:'../report.pdf'},{mime_type:['application/pdf']}])assert.equal((await f.call('telegram_send_artifact',{...pdf,...changes})).code,-32602);
  assert.equal(f.uploads,0);
});

test('receipt actions require the exact reviewed revision, sources, credential and active journal',async t=>{
  const cases=[
    [f=>f.project.revision++,['get']],
    [f=>f.project.canonical_modules={...nativeSources,'lib/approvals':'export default true'},['get']],
    [f=>f.site.exec("UPDATE telegram_serverless_native_migration SET phase='uncertain'"),[]],
    [f=>f.site.exec("UPDATE telegram_serverless_native_migration SET result_code='pending'"),[]],
    [f=>f.site.exec("UPDATE telegram_serverless_verification SET secret_hash='other'"),[]],
    [f=>f.site.exec("UPDATE telegram_serverless_native_migration SET source_hash='other'"),[]],
    [f=>f.onProjectRead(()=>f.site.exec("UPDATE telegram_serverless_native_migration SET phase='paused'")),['get']],
  ];
  for(const [change,expected] of cases){
    const f=await setup(t);await f.approve();assert.equal((await f.decide()).ok,true);
    f.managementCalls.length=0;change(f);
    assert.equal((await f.consume()).code,'native_project_pin_mismatch');
    assert.deepEqual(f.managementCalls,expected);
    assert.equal(f.sql.prepare('SELECT consumed FROM dot_bridge_approvals').get().consumed,0);
  }
  const f=await setup(t);f.project.revision++;
  assert.equal((await f.call('telegram_send_artifact',pdf)).code,'native_project_pin_mismatch');assert.equal(f.uploads,0);
});

function mediaFile(filename, mime_type, bytes) {
  return { filename, mime_type, data_base64: bytes.toString('base64') };
}
function box(type, data) {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + data.length);
  header.write(type, 4);
  return Buffer.concat([header, data]);
}
const clip = mediaFile('reply.mp4', 'video/mp4', Buffer.concat([
  box('ftyp', Buffer.from('isom0000')), box('moov', box('trak', box('mdia', box('hdlr', Buffer.concat([Buffer.alloc(8), Buffer.from('vide')]))))),
  box('mdat', Buffer.from('synthetic')),
]));

test('ordered photo/video album has one durable identity, one upload and no caller-selected target', async t => {
  const f = await setup(t, { onUpload: async ({ method, form, message }) => {
    assert.equal(method, 'sendMediaGroup');
    assert.deepEqual(JSON.parse(form.get('media')), [
      { type: 'photo', media: 'attach://part0' }, { type: 'video', media: 'attach://part1' },
    ]);
    assert.equal(form.get('part0').name, photo.filename);
    assert.equal(form.get('part1').name, clip.filename);
    return Response.json({ ok: true, result: [
      { ...message, media_group_id: 'group', photo: [{ file_id: 'image' }] },
      { ...message, message_id: 1003, media_group_id: 'group', video: { file_id: 'clip', duration: 1 } },
    ] });
  }});
  const send = album => f.call('telegram_send_artifact', { album });
  for (const bad of [[photo], Array(11).fill(photo), [pdf, photo], [clip, {...photo,chat_id:1}], [clip,null]]) {
    assert.equal((await send(bad)).code, -32602);
  }
  assert.equal((await send([photo, clip])).status, 'sent');
  assert.equal((await send([photo, clip])).replayed, true);
  assert.equal((await send([clip, photo])).code, 'artifact_mismatch');
  assert.equal(f.uploads, 1);
});

test('partial album and wrong-topic outcomes are fenced across replay', async t => {
  for (const fault of ['missing', 'topic', 'group', 'id']) {
    const f = await setup(t, { onUpload: async ({ message }) => {
      const first = { ...message, media_group_id: 'g', photo: [{ file_id: 'photo' }] };
      const last = { ...first, message_id: fault === 'id' ? first.message_id : 1004,
        message_thread_id: fault === 'topic' ? 8 : 7, media_group_id: fault === 'group' ? 'other' : 'g' };
      return Response.json({ok:true,result:fault==='missing' ? [first] : [first,last]});
    }});
    for (let i = 0; i < 2; i++)
      assert.equal((await f.call('telegram_send_artifact', {album:[photo, photo]})).status, 'ambiguous');
    assert.equal(f.uploads, 1);
  }
});

test('the whole album shares the 1 MiB budget, and malformed streams fail before authorization', async t => {
  const f = await setup(t);
  const big = mediaFile('large.png', 'image/png', Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),Buffer.alloc(524281)]));
  for (const input of [
    {album:[big,big]}, {...clip, album:[photo,photo]}, mediaFile('a.ogg','audio/ogg',Buffer.from('OggSOpusHead')),
    mediaFile('a.mp4','video/mp4',box('ftyp',Buffer.from('isom0000'))),
  ]) assert.equal((await f.call('telegram_send_artifact', input)).code, -32602);
  assert.equal(f.uploads, 0);
  assert.deepEqual(f.managementCalls, []);
});

test('a video handler must belong to the media box of a real track', async t => {
  const f = await setup(t);
  const audio = box('hdlr', Buffer.concat([Buffer.alloc(8), Buffer.from('soun followed by vide')]));
  for (const contents of [
    box('hdlr', Buffer.from('00000000vide')),
    box('trak', box('mdia', audio)),
    box('trak', box('mdia', box('free', Buffer.from('hdlr00000000vide')))),
    box('trak', box('mdia', Buffer.from('hdlr00000000vide'))),
  ]) {
    const bytes = Buffer.concat([box('ftyp', Buffer.from('isom0000')), box('moov', contents), box('mdat', Buffer.from('data'))]);
    assert.equal((await f.call('telegram_send_artifact', mediaFile('fake.mp4', 'video/mp4', bytes))).code, -32602);
  }
  assert.equal(f.uploads, 0);
  assert.deepEqual(f.managementCalls, []);
});

test('a malformed photo acknowledgement never authorizes a second upload', async t => {
  const f = await setup(t, { onUpload: async ({ message }) =>
    Response.json({ ok: true, result: { ...message, photo: [{}] } }) });
  for (let i = 0; i < 2; i++)
    assert.equal((await f.call('telegram_send_artifact', photo)).status, 'ambiguous');
  assert.equal(f.uploads, 1);
});

test('real Ogg Opus and MP4 fixtures use sendVoice and sendVideo, with one upload per receipt', async t => {
  const {spawnSync} = await import('node:child_process');
  if (spawnSync('ffmpeg',['-version']).error) return t.skip('ffmpeg unavailable');
  for (const [name, type, method, field, source, encoder] of [
    ['answer.ogg','audio/ogg','sendVoice','voice','sine=frequency=440','libopus'],
    ['clip.mp4','video/mp4','sendVideo','video','testsrc2=size=96x64:rate=5','mpeg4'],
  ]) {
    const video = field === 'video';
    const media = spawnSync('ffmpeg', ['-v','error','-f','lavfi','-i',source,'-t','1','-c',encoder,
      ...(video ? ['-movflags','frag_keyframe+empty_moov'] : []), '-f',video ? 'mp4':'ogg','pipe:1']);
    assert.equal(media.status, 0);
    const args = mediaFile(name, type, media.stdout);
    const f = await setup(t, { onUpload: async ({ method: called, form, message }) => {
      assert.equal(called, method);
      const file = form.get(field);
      assert.equal(file.type, type);
      assert.deepEqual(Buffer.from(await file.arrayBuffer()), media.stdout);
      return Response.json({ ok: true, result: { ...message, [field]: { file_id: 'fixture', duration: 1,
        file_size: file.size, mime_type: type } } });
    }});
    assert.equal((await f.call('telegram_send_artifact', args)).status, 'sent');
    assert.equal((await f.call('telegram_send_artifact', args)).replayed, true);
    assert.equal(f.uploads, 1);
  }
});

test('approval cards display a literal action and its hash, then replace buttons with the recorded decision',async t=>{
  for(const index of [0,1]){
    const f=await setup(t,{failEdit:index===1});
    assert.equal((await f.approve()).status,'sent');
    const prompt=f.ui.question;
    assert.equal(prompt.link_preview_options.is_disabled,true);
    assert.ok(prompt.text.includes('до ') && prompt.text.includes(' UTC'));
    assert.deepEqual(prompt.reply_markup.inline_keyboard[0].map(b=>b.text),['Подтвердить','Отклонить']);
    assert.deepEqual(prompt.reply_markup.inline_keyboard[0].map(b=>b.style),['success','danger']);
    const code=prompt.entities.find(e=>e.type==='code');
    assert.equal(prompt.text.slice(code.offset,code.offset+code.length),sha('Publish report 7 to the finance team'));
    assert.equal((await f.decide(undefined,index)).ok,true);
    assert.deepEqual(f.ui.result.reply_markup.inline_keyboard,[]);
    assert.equal(f.ui.result.message_id,1002);
    assert.equal(f.ui.result.chat_id,prompt.chat_id);
    assert.equal(f.ui.ack.text,index?'Отклонено':'Подтверждено');
    assert.ok(f.ui.result.text.includes(f.ui.ack.text));
    assert.equal((await f.consume()).decision,index?'deny':'approve');
    assert.equal((await f.consume()).code,'approval_consumed');
  }
});

test('PDF-only album binds its first plain caption to the original ordered bytes and receipt',async t=>{
  const caption='Билеты в Казань\nДва пассажира';
  const f=await setup(t,{onUpload:async({method,form,message})=>{
    assert.equal(method,'sendMediaGroup');
    assert.deepEqual(JSON.parse(form.get('media')),[
      {type:'document',media:'attach://part0',caption},{type:'document',media:'attach://part1'},
    ]);
    return Response.json({ok:true,result:['first.pdf','second.pdf'].map((file_name,i)=>({
      ...message,message_id:1001+i,media_group_id:'docs',...(i?{}:{caption}),
      document:{file_name,mime_type:'application/pdf',file_size:form.get('part'+i).size},
    }))});
  }});
  const album=[{...pdf,filename:'first.pdf'},{...pdf,filename:'second.pdf'}];
  for (const bad of ['', '   ', 'x'.repeat(1025),'bad\u0000','bad\u202E','\uDFFF',true]){
    assert.equal((await f.call('telegram_send_artifact',{album,caption:bad})).code,-32602);
  }
  const first=await f.call('telegram_send_artifact',{album,caption});
  assert.equal(first.status,'sent');assert.equal(first.delivery_timing.scope,'telegram_message_dates');
  assert.equal((await f.call('telegram_send_artifact',{album,caption})).replayed,true);
  assert.equal((await f.call('telegram_send_artifact',{album,caption:'Другие билеты'})).code,'artifact_mismatch');
  assert.equal(f.uploads,1);
});
test('single-file caption is literal, and a changed response caption fences retries',async t=>{
  const caption='Фото <без разметки> 🌄';
  const f=await setup(t,{onUpload:async({form,message})=>{
    assert.equal(form.get('caption'),caption);assert.equal(form.has('parse_mode'),false);
    return Response.json({ok:true,result:{...message,photo:[{file_id:'ok'}],caption:'unexpected'}});
  }});
  for(let i=0;i<2;i++)assert.equal((await f.call('telegram_send_artifact',{...photo,caption})).status,'ambiguous');
  assert.equal(f.uploads,1);
});
