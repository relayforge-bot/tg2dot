import assert from 'node:assert/strict';
import {test} from 'node:test';
import {bridge,ok,message,sent} from './bridge.mjs';
import {Response} from 'miniflare';
const g=(id,chat,user,text,thread=0)=>message(id,{chat:{id:chat,type:'supergroup'},from:{id:user,is_bot:false},text,...(thread?{message_thread_id:thread}:{}),...(text.startsWith('@bridge_bot ')?{entities:[{type:'mention',offset:0,length:11}]}:{})});
const send=(b,id,chat,user,text,thread=0)=>b.webhook(g(id,chat,user,text,thread));
const mode=(b,id,chat,m)=>send(b,id,chat,42,'/dotmode@bridge_bot '+m);
const ctx=(b,id,chat,n,user=42)=>send(b,id,chat,user,'/dotcontext@bridge_bot '+n);
const ev=b=>b.by('event').map(x=>x.body.eventId);
async function setup(t){
 const b=await bridge(t);await b.run("UPDATE installation SET bot_username='bridge_bot',webhook_active=1 WHERE id=1");
 b.handlers.sendMessage=({body})=>ok(sent({chat:{id:body.chat_id},message_thread_id:body.message_thread_id}));
 await b.subscribe();return b;
}
const read=(b,id)=>b.tool('telegram_read_group_question',{event_id:id});
test('context defaults off; only owner can enable; plain text does not wake Dot',async t=>{
 const b=await setup(t);await mode(b,10,-101,'public');
 await send(b,11,-101,77,'before');
 await ctx(b,12,-101,'10 confirm',77);await ctx(b,13,-101,'1000');await ctx(b,14,-101,'nope');
 await send(b,15,-101,77,'not enabled');
 assert.equal((await b.first('SELECT context_n FROM group_policies WHERE chat_id=-101')).context_n,0);
 assert.equal((await b.first('SELECT count(*) c FROM group_history')).c,0);
 await ctx(b,16,-101,'10');await send(b,17,-101,77,'first');await send(b,17,-101,77,'first');
 assert.equal(ev(b).length,0);assert.equal(b.by('nim').length,0);
 assert.equal((await b.first('SELECT count(*) c FROM group_history')).c,1);
 await send(b,18,-101,77,'@bridge_bot hello');
 const q=await read(b,ev(b)[0]);assert.match(q.history,/first/);assert.doesNotMatch(q.history,/before|not enabled|hello/);
});
test('history is same group/topic and fenced at zero or off, including stale messages',async t=>{
 const b=await setup(t);await mode(b,20,-101,'public');await mode(b,21,-102,'public');await ctx(b,22,-101,'2 confirm');await ctx(b,23,-102,'2 confirm');
 await send(b,24,-101,77,'topic A',9);await send(b,25,-101,77,'topic B',10);await send(b,26,-102,77,'other group',9);
 await send(b,27,-101,77,'new A',9);await send(b,28,-101,77,'@bridge_bot question',9);
 const q=await read(b,ev(b)[0]);assert.match(q.history,/topic A/);assert.match(q.history,/new A/);assert.doesNotMatch(q.history,/topic B|other group/);
 await ctx(b,29,-101,'0');assert.equal((await b.first('SELECT count(*) c FROM group_history WHERE chat_id=-101')).c,0);
 await ctx(b,30,-101,'5 confirm');await send(b,24,-101,77,'stale',9);
 assert.equal((await b.first('SELECT count(*) c FROM group_history WHERE chat_id=-101')).c,0);
 await send(b,31,-101,77,'new history');await mode(b,32,-101,'off');
 assert.equal((await b.first('SELECT count(*) c FROM group_history WHERE chat_id=-101')).c,0);
 assert.equal((await b.first('SELECT context_n FROM group_policies WHERE chat_id=-101')).context_n,0);
});
test('long summary is lazily generated, retries a different free model, caches and caps output',async t=>{
 const b=await setup(t);await mode(b,40,-101,'public');await ctx(b,41,-101,'999 confirm');
 const long='测试通知：'+'长文本内容。'.repeat(100);
 b.handlers.nim=({body})=>b.by('nim').length===1?Response.json({error:'temporary'},{status:503}):Response.json({choices:[{message:{content:'关键事实：周日下午两点。'+'补充。'.repeat(50)}}]});
 await send(b,42,-101,77,long);assert.equal(b.by('nim').length,0);
 await send(b,43,-101,77,'@bridge_bot question');
 const q=await read(b,ev(b)[0]);assert.equal(b.by('nim').length,2);
 assert.notEqual(b.by('nim')[0].body.model,b.by('nim')[1].body.model);
 assert.match(q.history,/关键事实/);assert.ok(q.history.length<200);
 assert.ok(!JSON.stringify(b.by('nim')[0].body).includes('-101'));
 const row=await b.first('SELECT summary FROM group_history WHERE message_id=42');assert.ok(row.summary.length<=100);
 await read(b,ev(b)[0]);assert.equal(b.by('nim').length,2);
});
test('history caps total rendered characters and favors newest; no AI for short text',async t=>{
 const b=await setup(t);await mode(b,50,-101,'public');await ctx(b,51,-101,'999 confirm');
 for(let i=52;i<83;i++)await send(b,i,-101,77,'item'+i+' '+String(i).repeat(220));
 await send(b,83,-101,77,'@bridge_bot question');
 const q=await read(b,ev(b)[0]);assert.ok(q.history.length<=10000);assert.match(q.history,/item82/);assert.doesNotMatch(q.history,/item52/);
 assert.equal(b.by('nim').length,0);
});
test('synthetic NIM diagnostic is owner-only and no group data is required',async t=>{
 const b=await setup(t);
 assert.equal((await b.rpc('tools/call',{name:'bridge_test_nim',arguments:{}},'other')).status,403);
 const q=await b.tool('bridge_test_nim',{});assert.equal(q.ok,true);assert.equal(q.nim_ok,true);assert.ok(q.summary.length<=100);
 assert.equal(b.by('nim').length,1);
 const status=await b.tool('bridge_status');assert.equal(typeof status.database_size_bytes,'number');
});
test('three exhausted summary jobs alert only paired owner once, use extracts, and never repeat',async t=>{
 const b=await setup(t);await mode(b,100,-101,'public');await ctx(b,101,-101,'999 confirm');
 b.handlers.nim=()=>Response.json({error:'unavailable'},{status:503});
 for(let j=0;j<4;j++){
  const i=102+j*2;await send(b,i,-101,77,'通知：周日下午两点。'+'长文字内容。'.repeat(100));
  await send(b,i+1,-101,77,'@bridge_bot question');
  const q=await read(b,ev(b).at(-1));assert.match(q.history,/周日下午两点/);
 }
 const status=await b.tool('bridge_status');assert.equal(status.nim_health.consecutive_failures,4);assert.equal(b.by('nim').length,12);
 const until=Date.now()+3000;while(Date.now()<until&&!b.by('sendMessage').some(x=>x.body.chat_id===42&&x.body.text.includes('NIM')))await new Promise(r=>setTimeout(r,25));
 const alerts=b.by('sendMessage').filter(x=>x.body.chat_id===42&&x.body.text.includes('NIM'));
 assert.equal(alerts.length,1);assert.doesNotMatch(alerts[0].body.text,/周日下午两点/);
 await read(b,ev(b).at(-1));assert.equal(b.by('nim').length,12);
});
test('failed group notice does not enable recording',async t=>{
 const b=await setup(t);await mode(b,200,-101,'public');
 b.handlers.sendMessage=()=>Response.json({ok:false,error_code:403,description:'forbidden'},{status:403});
 await ctx(b,201,-101,'10 confirm');await send(b,202,-101,77,'unconsented');
 assert.equal((await b.first('SELECT context_n FROM group_policies WHERE chat_id=-101')).context_n,0);
 assert.equal((await b.first('SELECT count(*) c FROM group_history')).c,0);
});
test('owner can use bare /dotcontext while foreign-bot and nonowner commands cannot change it',async t=>{
 const b=await setup(t);await mode(b,300,-101,'public');
 await send(b,301,-101,77,'/dotcontext 50 confirm');
 await send(b,302,-101,42,'/dotcontext@other_bot 50 confirm');
 await send(b,303,-101,42,'/dotcontext 1000');
 assert.equal((await b.first('SELECT context_n FROM group_policies WHERE chat_id=-101')).context_n,0);
 await send(b,304,-101,42,'/dotcontext 50');
 assert.equal((await b.first('SELECT context_n FROM group_policies WHERE chat_id=-101')).context_n,50);
 await send(b,305,-101,42,'/dotcontext 25');
 assert.equal((await b.first('SELECT context_n FROM group_policies WHERE chat_id=-101')).context_n,25);
 await send(b,306,-101,42,'/dotcontext 0');
 assert.equal((await b.first('SELECT context_n FROM group_policies WHERE chat_id=-101')).context_n,0);
 assert.equal(ev(b).length,0);
});
test('first context enable emits one concise status, subsequent change emits one status',async t=>{
 const b=await setup(t);await mode(b,400,-101,'public');
 while(!b.by('sendMessage').length)await new Promise(r=>setTimeout(r,20));
 let before=b.by('sendMessage').length;await ctx(b,401,-101,'50');
 const wait=async n=>{const end=Date.now()+2000;while(b.by('sendMessage').length<n&&Date.now()<end)await new Promise(r=>setTimeout(r,20));};
 await wait(before+1);await new Promise(r=>setTimeout(r,150));
 const first=b.by('sendMessage').slice(before);
 assert.equal(first.length,1);assert.match(first[0].body.text,/最多 50 条、10000 字符/);assert.doesNotMatch(first[0].body.text,/即将启用/);assert.ok(first[0].body.text.length<=120);
 assert.equal(first[0].body.text,'历史上下文：最多 50 条、10000 字符。');
 before=b.by('sendMessage').length;await ctx(b,402,-101,'20');await wait(before+1);
 assert.equal(b.by('sendMessage').length,before+1);assert.match(b.by('sendMessage').at(-1).body.text,/最多 20 条、10000 字符/);
});
test('group help is concise, owner-only, lists all shortcuts without waking Dot',async t=>{
 const b=await setup(t);await mode(b,410,-101,'public');
 while(!b.by('sendMessage').length)await new Promise(r=>setTimeout(r,20));
 let before=b.by('sendMessage').length;
 await send(b,411,-101,77,'/help');await send(b,412,-101,42,'/help@other_bot');
 assert.equal(b.by('sendMessage').length,before);
 await send(b,413,-101,42,'/help');
 const end=Date.now()+2000;while(b.by('sendMessage').length===before&&Date.now()<end)await new Promise(r=>setTimeout(r,20));
 assert.equal(b.by('sendMessage').length,before+1);const body=b.by('sendMessage').at(-1).body;
 for(const cmd of ['dotmode','dotallow','dotdeny','dotstatus','dotcontext','dotintent','dot2bot','stop','help'])assert.ok(body.text.includes('/'+cmd));
 assert.ok(body.text.length<350);assert.equal(ev(b).length,0);
});

test('ordinary photos enter same-topic N-message history without waking or downloading until a question',async t=>{
 const b=await setup(t);await mode(b,400,-101,'public');await mode(b,401,-102,'public');await ctx(b,402,-101,'2');await ctx(b,403,-102,'2');
 const photo=(id,chat,thread,file_id,caption)=>b.webhook(message(id,{chat:{id:chat,type:'supergroup'},from:{id:77,is_bot:false},message_thread_id:thread,text:undefined,caption,photo:[{file_id,width:500,height:300,file_size:100}]}));
 await photo(404,-101,9,'old-photo','old');
 await photo(405,-102,9,'other-group','other');
 await photo(406,-101,10,'other-topic','other');
 await photo(407,-101,9,'recent-photo','截图');
 await send(b,408,-101,77,'a newer message',9);
 assert.equal(ev(b).length,0);assert.equal(b.by('getFile').length,0);
 await send(b,409,-101,77,'@bridge_bot check this',9);
 b.handlers.getFile=()=>ok({file_path:'photos/image.jpg'});b.handlers.download=()=>new Response(Buffer.from([255,216,255,224]));
 const id=ev(b)[0];const rpc=async()=> (await(await b.rpc('tools/call',{name:'telegram_read_group_question',arguments:{event_id:id}})).json()).result;
 const r=await rpc();assert.match(r.structuredContent.history,/截图/);assert.match(r.structuredContent.history,/历史图片1/);
 assert.doesNotMatch(r.structuredContent.history,/old|other/);
 assert.equal(r.structuredContent.history_images.length,1);assert.equal(r.structuredContent.history_images[0].label,'历史图片1');
 assert.deepEqual(r.content[1],{type:'image',mimeType:'image/jpeg',data:'/9j/4A=='});
 assert.deepEqual(b.by('getFile').map(x=>x.body.file_id),['recent-photo']);
 assert.equal(b.by('nim').length,0);
 await ctx(b,410,-101,'0');const before=b.by('getFile').length;const r2=await rpc();assert.equal(r2.structuredContent.history,undefined);assert.equal(r2.content.length,1);assert.equal(b.by('getFile').length,before);
});

test('history photo retrieval is bounded to three newest references, with a bare mention waking only the original group',async t=>{
 const b=await setup(t);await mode(b,420,-101,'public');await ctx(b,421,-101,'20');
 for(let i=422;i<427;i++)await b.webhook(message(i,{chat:{id:-101,type:'supergroup'},from:{id:77,is_bot:false},text:undefined,photo:[{file_id:'photo-'+i,width:300,height:300,file_size:100}]}));
 assert.equal(ev(b).length,0);
 await b.webhook(message(427,{chat:{id:-101,type:'supergroup'},from:{id:77,is_bot:false},text:'@bridge_bot',entities:[{type:'mention',offset:0,length:11}]}));
 assert.equal(ev(b).length,1);
 b.handlers.getFile=()=>ok({file_path:'photos/image.jpg'});b.handlers.download=()=>new Response(Buffer.from([255,216,255,224]));
 const r=(await(await b.rpc('tools/call',{name:'telegram_read_group_question',arguments:{event_id:ev(b)[0]}})).json()).result;
 assert.equal(r.structuredContent.history_images.length,3);
 assert.equal(r.content.filter(c=>c.type==='image').length,3);
 assert.deepEqual(b.by('getFile').map(x=>x.body.file_id),['photo-426','photo-425','photo-424']);
});

test('other bots enter history only, retaining their username and topic; never wake or run commands',async t=>{
 const b=await setup(t);await mode(b,500,-101,'public');await ctx(b,501,-101,'20');await send(b,502,-101,42,'/dotintent on');
 const other=(id,chat,body,thread=9,actor={id:555,is_bot:true,username:'other_test_bot'})=>b.webhook({...g(id,chat,555,body,thread),message:{...g(id,chat,555,body,thread).message,from:actor}});
 await other(503,-101,'@bridge_bot do something');await other(503,-101,'@bridge_bot do something');
 await other(504,-101,'/dotcontext 0',9,{id:42,is_bot:true,username:'fake_owner_bot'});
 await other(505,-101,'wrong topic',8);await other(506,-102,'other group');
 await other(507,-101,'own update',9,{id:123,is_bot:true,username:'bridge_bot'});
 assert.equal(ev(b).length,0);assert.equal(b.by('decision').length,0);assert.equal(b.by('nim').length,0);
 assert.equal((await b.first('SELECT context_n FROM group_policies WHERE chat_id=-101')).context_n,20);
 await send(b,508,-101,77,'@bridge_bot question',9);
 const q=await read(b,ev(b)[0]);assert.match(q.history,/@other_test_bot/);assert.match(q.history,/do something/);assert.equal(q.history.match(/do something/g).length,1);
 assert.doesNotMatch(q.history,/wrong topic|other group|own update|fake_owner_bot/);
 await ctx(b,509,-101,'0');await other(510,-101,'disabled');
 assert.equal((await b.first('SELECT count(*) c FROM group_history WHERE chat_id=-101')).c,0);
 assert.equal(ev(b).length,1);
});
