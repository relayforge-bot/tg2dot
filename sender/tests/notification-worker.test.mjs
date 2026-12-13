import {workerOptions} from './helpers/worker.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { Miniflare } from 'miniflare';
const token = '0:' + 'synthetic'.repeat(5), secret = 'synthetic_webhook_secret_0123456789abcdef';
const receiverUrl = 'https://receiver.example.com/telegram/webhook';
const worker = `import {runNotificationTool} from './lib/telegram-notifications.mjs';export default{async fetch(request,env){const {name,args}=await request.json();return Response.json(await runNotificationTool(name,args,{db:env.DB,userId:'owner-a',token:${JSON.stringify(token)},secret:${JSON.stringify(secret)},receiverUrl:${JSON.stringify(receiverUrl)}}));}};`;
test('Worker sends one standalone message to the immutable owner and retains outcome in D1', async () => {
  const methods = [];
  const mf = new Miniflare({...workerOptions(worker),d1Databases:['DB'],outboundService:async request=>{
    const method = new URL(request.url).pathname.split('/').at(-1), body = await request.json(); methods.push(method);
    assert.equal(new URL(request.url).hostname, 'api.telegram.org');
    if(method==='getMe')return Response.json({ok:true,result:{id:90001,is_bot:true}});
    assert.equal(method,'sendMessage');assert.equal(body.chat_id,10001);assert.equal(Object.hasOwn(body,'reply_parameters'),false);
    return Response.json({ok:true,result:{message_id:702,chat:{id:10001,type:'private'},text:body.text}});
  }});
  try {
    const db = await mf.getD1Database('DB');
    for(const file of readdirSync(new URL('../drizzle/',import.meta.url)).filter(f=>f.endsWith('.sql')).sort())for(const query of readFileSync(new URL('../drizzle/'+file,import.meta.url),'utf8').split('--> statement-breakpoint').filter(s=>s.trim()))await db.prepare(query.trim()).run();
    await db.prepare('INSERT INTO probe_owner VALUES (1,?)').bind('owner-a').run();
    await db.prepare('INSERT INTO telegram_binding VALUES (1,?,?,?,?,?,?,?,?)').bind('owner-a',90001,10001,10001,700,500,'90001:500',1791000000).run();
    await db.prepare('INSERT INTO telegram_bridge_config VALUES (1,?,?,?,?)').bind('owner-a',receiverUrl,createHash('sha256').update(secret).digest('hex'),1791000000).run();
    const call=async(name,args)=>await(await mf.dispatchFetch('http://worker.test/',{method:'POST',body:JSON.stringify({name,args})})).json();
    const args={notification_key:'worker_test_1',text:'Task completed.'};
    assert.equal((await call('telegram_send_owner_message',args)).status,'sent');
    assert.equal((await call('telegram_send_owner_message',args)).replayed,true);
    const status=await call('telegram_owner_message_status',{notification_key:args.notification_key});
    assert.equal(status.attempt_count,1);assert.equal(status.outcome.status,'sent');
    assert.deepEqual(methods,['getMe','sendMessage']);
  } finally { await mf.dispose(); }
});
