import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bridge, ok, message, sent } from './bridge.mjs';

function group(update, chat, user, text, extra={}) {
  const tag='@bridge_bot', index=text.indexOf(tag);
  return message(update,{chat:{type:'supergroup',id:chat},from:{id:user,is_bot:false},text,
    ...(index>=0 && !text.startsWith('/') ? {entities:[{type:'mention',offset:index,length:tag.length}]}:{}),...extra});
}
async function setup(t) {
  const b=await bridge(t); await b.run("UPDATE installation SET bot_username='bridge_bot', webhook_active=1 WHERE id=1");
  b.handlers.sendMessage=({body})=>ok(sent({chat:{id:body.chat_id},message_thread_id:body.message_thread_id}));
  await b.subscribe(); return b;
}
const events=b=>b.by('event').map(x=>x.body);
const mode=(b,i,g,m,u=42)=>b.webhook(group(i,g,u,`/dotmode@bridge_bot ${m}`));
const ask=(b,i,g,u,extra={})=>b.webhook(group(i,g,u,'@bridge_bot What is photosynthesis?',extra));

test('groups are off by default and only the paired owner opts a group in',async t=>{
  const b=await setup(t); await ask(b,10,-1001,42); await mode(b,11,-1001,'public',77); await ask(b,12,-1001,77);
  assert.equal(events(b).length,0);
  await mode(b,13,-1001,'public'); await ask(b,14,-1001,77); await ask(b,15,-1002,77);
  assert.equal(events(b).length,1); assert.equal(events(b)[0].data.type,'group_text');
});
test('four modes are per-group, nonmentions and bot or forwarded content are ignored',async t=>{
  const b=await setup(t); await mode(b,20,-1001,'owner'); await ask(b,21,-1001,77); await ask(b,22,-1001,42);
  await mode(b,23,-1002,'allowlist'); await ask(b,24,-1002,77);
  await b.webhook(group(25,-1002,42,'/dotallow@bridge_bot 77')); await ask(b,26,-1002,77);
  await b.webhook(group(27,-1002,42,'/dotdeny@bridge_bot 77')); await ask(b,28,-1002,77);
  await mode(b,29,-1001,'public'); await b.webhook(group(30,-1001,77,'ordinary message'));
  await ask(b,31,-1001,77,{from:{id:77,is_bot:true}}); await ask(b,32,-1001,77,{forward_origin:{type:'user'}});
  await b.webhook(group(33,-1001,77,'/ask@bridge_bot Explain gravity.'));
  await mode(b,34,-1001,'off'); await ask(b,35,-1001,77);
  assert.equal(events(b).length,3);
});
test('group questions use group-only read and idempotent exact reply routing',async t=>{
  const b=await setup(t); await mode(b,40,-1001,'public'); await ask(b,41,-1001,77,{message_thread_id:9});
  const id=events(b)[0].eventId; const q=await b.tool('telegram_read_group_question',{event_id:id});
  assert.equal(q.ok,true); assert.equal(q.scope,'group_public'); assert.equal(q.text,'What is photosynthesis?');
  assert.equal(Object.hasOwn(q,'reply_to'),false); assert.equal(Object.hasOwn(q,'attachments'),false);
  assert.equal((await b.tool('telegram_read_message',{event_id:id})).ok,false);
  assert.equal((await b.tool('telegram_reply',{event_id:id,action:'send',text:'private'})).ok,false);
  assert.equal((await b.tool('telegram_request_approval',{event_id:id,action:'request',description:'change'})).ok,false);
  const before=b.by('sendMessage').length;
  const args={event_id:id,text:'Plants convert light into chemical energy.'};
  assert.equal((await b.tool('telegram_reply_group_question',args)).ok,true);
  assert.equal((await b.tool('telegram_reply_group_question',args)).ok,true);
  assert.equal(b.by('sendMessage').length,before+1);
  const reply=b.by('sendMessage').at(-1).body;
  assert.equal(reply.chat_id,-1001);assert.equal(reply.message_thread_id,9);assert.equal(reply.reply_parameters.message_id,41);
  await b.seed('private');assert.equal((await b.tool('telegram_read_group_question',{event_id:'private'})).ok,false);
  assert.equal((await b.tool('telegram_reply_group_question',{event_id:'private',text:'public'})).ok,false);
});
test('policy revocation fences an already accepted group question before reading or replying',async t=>{
  const b=await setup(t); await mode(b,50,-1001,'public'); await ask(b,51,-1001,77);
  const id=events(b)[0].eventId; await mode(b,52,-1001,'off');
  assert.equal((await b.tool('telegram_read_group_question',{event_id:id})).ok,false);
  assert.equal((await b.tool('telegram_reply_group_question',{event_id:id,text:'answer'})).ok,false);
});

test('reading a group question emits typing only in its original group and thread',async t=>{
  const b=await setup(t); await mode(b,60,-1001,'public'); await ask(b,61,-1001,77,{message_thread_id:9});
  const id=events(b)[0].eventId;
  assert.equal((await b.tool('telegram_read_group_question',{event_id:id})).ok,true);
  const calls=b.by('sendChatAction'); assert.equal(calls.length,1);
  assert.deepEqual(calls[0].body,{chat_id:-1001,message_thread_id:9,action:'typing'});
  await b.tool('telegram_read_group_question',{event_id:id}); assert.equal(b.by('sendChatAction').length,1);
});

test('authorized group webhook starts typing before Dot reads and refreshes while waiting', async t => {
  const b=await setup(t); await mode(b,70,-1001,'owner');
  await ask(b,71,-1001,77);
  assert.equal(b.by('sendChatAction').length,0);
  await ask(b,72,-1001,42,{message_thread_id:9});
  const wait=async predicate=>{const end=Date.now()+15000;while(!predicate()&&Date.now()<end) await new Promise(r=>setTimeout(r,50));assert.ok(predicate());};
  await wait(()=>b.by('sendChatAction').length>=1);
  assert.deepEqual(b.by('sendChatAction')[0].body,{chat_id:-1001,message_thread_id:9,action:'typing'});
  await wait(()=>b.by('sendChatAction').length>=2);
  const id=events(b)[0].eventId;
  await b.tool('telegram_reply_group_question',{event_id:id,text:'hello'});
  const count=b.by('sendChatAction').length;
  await new Promise(r=>setTimeout(r,4500));
  assert.equal(b.by('sendChatAction').length,count);
});

test('group image generation is claimed once and replies only to the original authorized question',async t=>{
  const b=await setup(t); await mode(b,80,-1001,'public'); await ask(b,81,-1001,77,{message_thread_id:9});
  const id=events(b)[0].eventId;
  await b.tool('telegram_read_group_question',{event_id:id});
  const claim=()=>b.tool('telegram_claim_group_image',{event_id:id});
  const claims=await Promise.all([claim(),claim()]); assert.equal(claims.filter(x=>x.ok&&x.claimed).length,1);
  b.handlers.sendPhoto=({body})=>ok(sent({chat:{id:Number(body.chat_id)},message_thread_id:Number(body.message_thread_id)||undefined}));
  // A payload over the normal JSON cap exercises the authenticated artifact allowance.
  const bytes=Buffer.alloc(70000); bytes.set([255,216,255,224]);
  const args={event_id:id,mime_type:'image/jpeg',data_base64:bytes.toString('base64'),caption:'A generated picture'};
  const sent1=await b.tool('telegram_send_group_image',args);
  assert.equal(sent1.ok,true); assert.equal((await b.tool('telegram_send_group_image',args)).replayed,true);
  assert.equal(b.by('sendPhoto').length,1);
  const body=b.by('sendPhoto')[0].body;
  assert.equal(body.chat_id,'-1001'); assert.equal(body.message_thread_id,'9');
  assert.equal(JSON.parse(body.reply_parameters).message_id,81);
  assert.equal((await b.tool('telegram_reply_group_question',{event_id:id,text:'duplicate'})).ok,false);
  await b.seed('private_image'); assert.equal((await b.tool('telegram_claim_group_image',{event_id:'private_image'})).ok,false);
  assert.equal((await b.tool('telegram_send_group_image',{...args,event_id:'private_image'})).ok,false);
});

test('group images require claim and still-authorized policy; malformed bytes are rejected',async t=>{
  const b=await setup(t); await mode(b,90,-1001,'owner'); await ask(b,91,-1001,42);
  const id=events(b)[0].eventId; await b.tool('telegram_read_group_question',{event_id:id});
  const args={event_id:id,mime_type:'image/png',data_base64:Buffer.from([137,80,78,71,13,10,26,10]).toString('base64')};
  assert.equal((await b.tool('telegram_send_group_image',args)).ok,false);
  assert.equal((await b.tool('telegram_claim_group_image',{event_id:id})).claimed,true);
  assert.equal((await b.tool('telegram_send_group_image',{...args,data_base64:'YWJjZA=='})).ok,false);
  await mode(b,92,-1001,'off');
  assert.equal((await b.tool('telegram_send_group_image',args)).ok,false);
  assert.equal(b.by('sendPhoto').length,0);
});

test('management command menu is scoped exclusively to the paired owner within known groups',async t=>{
  const b=await setup(t); await mode(b,100,-1001,'owner');
  const issued=[];
  b.handlers.getMyCommands=({body})=>ok(issued.length?issued:[]);
  b.handlers.setMyCommands=({body})=>{issued.splice(0,issued.length,...body.commands);return ok(true);};
  const call=()=>b.tool('telegram_register_owner_group_commands',{});
  assert.equal((await b.rpc('tools/call',{name:'telegram_register_owner_group_commands',arguments:{}},'other')).status,403);
  const r=await call();assert.equal(r.ok,true);
  const set=b.by('setMyCommands').at(-1).body;
  assert.deepEqual(set.scope,{type:'chat_member',chat_id:-1001,user_id:42});
  assert.deepEqual(set.commands.map(x=>x.command),['dotmode','dotallow','dotdeny','dotstatus','dotcontext','dotintent','dot2bot','stop','help']);
  const count=b.by('setMyCommands').length;
  assert.equal((await call()).ok,true);
  assert.equal(b.by('setMyCommands').length,count);
  assert.ok(b.by('setMyCommands').every(c=>c.body.scope.type==='chat_member'&&c.body.scope.user_id===42));
  await mode(b,101,-1001,'public',77);
  const row=await b.first('SELECT mode FROM group_policies WHERE chat_id=-1001');assert.equal(row.mode,'owner');
});

test('addressed group photos return real MCP image content without leaking IDs or private scope',async t=>{
  const b=await setup(t); await mode(b,200,-1001,'public');
  const photo=[{file_id:'thumb',width:32,height:32},{file_id:'full',width:400,height:300,file_size:100}];
  const caption='@bridge_bot read this';
  await b.webhook(group(201,-1001,77,'',{text:undefined,caption:'ordinary photo',photo}));
  await b.webhook(group(202,-1002,77,'',{text:undefined,caption,caption_entities:[{type:'mention',offset:0,length:11}],photo}));
  assert.equal(events(b).length,0);
  await b.webhook(group(203,-1001,77,'',{text:undefined,caption,caption_entities:[{type:'mention',offset:0,length:11}],photo,message_thread_id:9}));
  assert.equal(events(b).length,1);
  const id=events(b)[0].eventId;
  b.handlers.getFile=()=>ok({file_path:'photos/image.jpg'});
  const {Response}=await import('miniflare');
  b.handlers.download=()=>new Response(Buffer.from([255,216,255,224]));
  const read=async()=> (await(await b.rpc('tools/call',{name:'telegram_read_group_question',arguments:{event_id:id}})).json()).result;
  const result=await read();
  assert.equal(result.structuredContent.text,'read this');
  assert.equal(result.structuredContent.scope,'group_public');
  assert.equal(result.structuredContent.image.mime_type,'image/jpeg');
  assert.deepEqual(result.content[1],{type:'image',mimeType:'image/jpeg',data:'/9j/4A=='});
  assert.equal(b.by('getFile').at(-1).body.file_id,'full');
  assert.equal((await b.tool('telegram_read_attachment',{event_id:id})).ok,false);
  await mode(b,204,-1001,'off');
  const before=b.by('getFile').length;
  assert.equal((await read()).isError,true);
  assert.equal(b.by('getFile').length,before);
});

test('reply to a same-topic human photo obtains only that image when Dot is explicitly addressed',async t=>{
  const b=await setup(t); await mode(b,210,-1001,'public');
  const photo={file_id:'photo',width:400,height:300};
  const quoted={chat:{id:-1001},from:{id:77,is_bot:false},message_id:211,date:Math.floor(Date.now()/1000),message_thread_id:9,photo:[photo]};
  await b.webhook(group(212,-1001,77,'@bridge_bot check this',{message_thread_id:9,reply_to_message:quoted}));
  await b.webhook(group(213,-1001,77,'@bridge_bot check this',{message_thread_id:10,reply_to_message:quoted}));
  assert.equal(events(b).length,2);
  const one=await b.first('SELECT attachments_json FROM messages WHERE update_id=212');
  const two=await b.first('SELECT attachments_json FROM messages WHERE update_id=213');
  assert.equal(JSON.parse(one.attachments_json)[0].file_id,'photo');
  assert.equal(two.attachments_json,null);
});

test('group images without a caption require an actual bot reply or explicit mention, not the intent model',async t=>{
  const b=await setup(t); await mode(b,220,-1001,'public');
  await b.run("UPDATE group_policies SET intent_mode='test',intent_since=1 WHERE chat_id=-1001");
  const photo=[{file_id:'pic',width:300,height:200}];
  await b.webhook(group(221,-1001,77,'',{text:undefined,photo}));
  assert.equal(events(b).length,0);
  assert.equal(b.by('decision').length,0);
  await b.webhook(group(222,-1001,77,'',{text:undefined,caption:'@bridge_bot',caption_entities:[{type:'mention',offset:0,length:11}],photo}));
  assert.equal(events(b).length,1);
  await b.webhook(group(223,-1001,77,'',{text:undefined,photo,reply_to_message:{from:{id:123,is_bot:true},chat:{id:-1001},message_id:220}}));
  assert.equal(events(b).length,2);
  assert.equal(b.by('decision').length,0);
  b.handlers.getFile=()=>ok({file_path:'photos/notphoto.bin'});
  const {Response}=await import('miniflare');
  b.handlers.download=()=>new Response('not an image');
  const id=events(b)[0].eventId;
  const response=await(await b.rpc('tools/call',{name:'telegram_read_group_question',arguments:{event_id:id}})).json();
  assert.equal(response.result.structuredContent.image.error,'image_unavailable');
  assert.equal(response.result.content.length,1);
});
