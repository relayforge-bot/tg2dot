import {workerOptions} from './helpers/worker.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Miniflare} from 'miniflare';

// All outbound traffic is intercepted locally. There is no network or real credential.
const worker=`import {runTelegramTool} from "./lib/telegram.mjs";\nexport default {async fetch(){const db={prepare(query){const statement={bind(){return statement;},async first(){return query.includes('probe_owner')?{user_id:'owner-a'}:null;}};return statement;}};return Response.json(await runTelegramTool('telegram_health',{}, {db,userId:'owner-a',token:'0:'+('synthetic'.repeat(5))}));}};`;
async function run(outbound){const mf=new Miniflare({...workerOptions(worker),outboundService:outbound});try{return await (await mf.dispatchFetch('http://worker.test/')).json();}finally{await mf.dispose();}}
test('real Worker runtime accepts production Telegram request options',async()=>{const methods=[];const result=await run(async request=>{const method=new URL(request.url).pathname.split('/').at(-1);methods.push(method);return Response.json({ok:true,result:method==='getMe'?{id:90001,is_bot:true,username:'synthetic_bot',first_name:'Test'}:{url:'',pending_update_count:0}});});assert.equal(result.ok,true);assert.equal(result.bot.id,90001);assert.match(result.pairing.url,/^https:\/\/t\.me\/synthetic_bot\?start=tg2dot_[A-Za-z0-9_-]{48}$/);assert.deepEqual(methods,['getMe','getWebhookInfo']);});
test('real Worker runtime never follows an upstream redirect carrying the token',async()=>{let calls=0;const result=await run(async()=>{calls++;return new Response(null,{status:302,headers:{location:'https://untrusted.invalid/never-follow'}});});assert.equal(result.ok,false);assert.equal(result.code,'telegram_redirect_refused');assert.equal(calls,1);});
