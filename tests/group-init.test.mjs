import assert from 'node:assert/strict';
import {test} from 'node:test';
import {bridge,ok,message,sent} from './bridge.mjs';
const msg=(id,chat,user,text)=>message(id,{chat:{id:chat,type:'supergroup'},from:{id:user,is_bot:false},text});
const join=(id,chat,by=42,old='left',next='member',bot=123,date=Math.floor(Date.now()/1000))=>({update_id:id,my_chat_member:{chat:{id:chat,type:'supergroup'},from:{id:by,is_bot:false},date,old_chat_member:{status:old,user:{id:bot,is_bot:true}},new_chat_member:{status:next,user:{id:bot,is_bot:true}}}});
const wait=async pred=>{const until=Date.now()+3000;while(!pred()&&Date.now()<until)await new Promise(r=>setTimeout(r,20));assert.ok(pred());};
async function setup(t){
 const b=await bridge(t);await b.run("UPDATE installation SET bot_username='bridge_bot',webhook_active=1 WHERE id=1");
 const menus=new Map();b.handlers.getMyCommands=({body})=>ok(menus.get(body.scope.chat_id)??[]);
 b.handlers.setMyCommands=({body})=>{menus.set(body.scope.chat_id,body.commands);return ok(true);};
 b.handlers.sendMessage=({body})=>ok(sent({chat:{id:body.chat_id},message_thread_id:body.message_thread_id}));
 await b.subscribe();return b;
}
test('owner adding bot registers owner-only shortcuts and sends one guide, mode off, no Dot event',async t=>{
 const b=await setup(t);const update=join(501,-301);
 assert.equal((await b.webhook(update)).status,200);
 await wait(()=>b.by('sendMessage').length===1&&b.by('setMyCommands').length===1);
 const guide=b.by('sendMessage')[0].body;assert.equal(guide.chat_id,-301);assert.match(guide.text,/\/dotmode/);assert.match(guide.text,/\/dotcontext/);assert.match(guide.text,/\/dotintent/);
 assert.deepEqual(b.by('setMyCommands')[0].body.scope,{type:'chat_member',chat_id:-301,user_id:42});
 assert.ok(b.by('setMyCommands')[0].body.commands.some(x=>x.command==='init'));
 const p=await b.first('SELECT * FROM group_policies WHERE chat_id=-301');assert.equal(p.mode,'off');assert.equal(p.context_n,0);assert.equal(p.intent_mode,'off');
 await b.webhook(update);await b.webhook(join(502,-301,42,'member','administrator'));
 assert.equal(b.by('sendMessage').length,1);assert.equal(b.by('event').length,0);assert.equal(b.by('decision').length,0);
});
test('untrusted join actors, wrong bot, stale updates and admin changes do not initialize a group',async t=>{
 const b=await setup(t);
 for(const u of [join(510,-311,77),join(511,-312,42,'left','member',999),join(512,-313,42,'left','member',123,1),join(513,-314,42,'member','administrator')]) await b.webhook(u);
 assert.equal(b.by('sendMessage').length,0);assert.equal(b.by('setMyCommands').length,0);assert.equal((await b.first('SELECT count(*) c FROM group_policies')).c,0);
});
test('manual init only paired owner, works before mode, preserves configuration; help contains commands only',async t=>{
 const b=await setup(t);await b.webhook(msg(520,-320,77,'/init'));await b.webhook(msg(521,-320,42,'/init@other_bot'));
 assert.equal(b.by('sendMessage').length,0);
 await b.webhook(msg(522,-320,42,'/init'));await wait(()=>b.by('sendMessage').some(x=>x.body.reply_parameters?.message_id===522));
 assert.equal((await b.first('SELECT mode FROM group_policies WHERE chat_id=-320')).mode,'off');
 await b.webhook(msg(523,-320,42,'/dotmode public'));await b.webhook(msg(524,-320,42,'/dotcontext 50'));await b.webhook(msg(525,-320,42,'/dotintent on'));await b.webhook(msg(526,-320,42,'/init@bridge_bot'));
 const p=await b.first('SELECT * FROM group_policies WHERE chat_id=-320');assert.equal(p.mode,'public');assert.equal(p.context_n,50);assert.equal(p.intent_mode,'test');
 await b.webhook(msg(527,-320,42,'/help'));await wait(()=>b.by('sendMessage').some(x=>x.body.reply_parameters?.message_id===527));
 const help=b.by('sendMessage').find(x=>x.body.reply_parameters?.message_id===527).body.text;
 assert.ok(help.split('\n').every(line=>line.startsWith('/')));assert.match(help,/\/init/);assert.equal(b.by('event').length,0);
});
