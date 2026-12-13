import {test} from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker/entry.mjs';
const request=(method,params={},user)=>new Request('https://sender.example.invalid/mcp',{method:'POST',headers:{'content-type':'application/json',...(user?{'oai-authenticated-user-id':user}:{})},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
test('lite worker keeps anonymous MCP discovery but rejects unauthenticated tool actions',async()=>{
 assert.equal((await worker.fetch(request('initialize'),{})).status,200);
 assert.equal((await worker.fetch(request('tools/call',{name:'connector_status'}),{})).status,401);
});
test('lite worker preserves authenticated owner denial without replacing principal',async()=>{
 const db={prepare(){return {first:async()=>({user_id:'owner-a'})}}};
 const r=await worker.fetch(request('tools/call',{name:'connector_status'},'owner-b'),{DB:db});
 assert.equal(r.status,403);assert.match(await r.text(),/owner/i);
});
test('lite worker routes authenticated MCP exactly and preserves origin rejection',async()=>{
 const r=await worker.fetch(request('tools/list',{},'owner-a'),{});
 assert.ok((await r.json()).result.tools.length>0);
 const foreign=request('tools/list');foreign.headers.set('origin','https://foreign.invalid');
 assert.equal((await worker.fetch(foreign,{})).status,403);
});
test('lite worker status never exposes information before authentication',async()=>{
 assert.equal((await worker.fetch(new Request('https://sender.example.invalid/api/status'),{})).status,401);
 assert.equal((await worker.fetch(new Request('https://sender.example.invalid/mcp'),{})).status,405);
 assert.equal((await worker.fetch(new Request('https://sender.example.invalid/not-found'),{})).status,404);
});
test('lite home describes protected Sites secret entry, never accepts a credential',async()=>{
 const r=await worker.fetch(new Request('https://sender.example.invalid/'),{});
 assert.equal(r.status,302);assert.match(r.headers.get('location'),/signin-with-chatgpt/);
 const home=await worker.fetch(new Request('https://sender.example.invalid/',{headers:{'oai-authenticated-user-id':'owner-a'}}),{});
 const text=await home.text();assert.match(text,/Settings/);assert.match(text,/TELEGRAM_BOT_TOKEN/);assert.doesNotMatch(text,/<input|<form/);
});
test('lite status maps foreign owner to 403 and storage failure to redacted 503',async()=>{
 const req=()=>new Request('https://sender.example.invalid/api/status',{headers:{'oai-authenticated-user-id':'owner-b'}});
 const db={prepare(){return {first:async()=>({user_id:'owner-a'})}}};
 assert.equal((await worker.fetch(req(),{DB:db})).status,403);
 const failed=await worker.fetch(req(),{});assert.equal(failed.status,503);assert.deepEqual(await failed.json(),{error:'storage_unavailable'});
});
test('private installation page hides another owner and never exposes runtime identities',async t=>{
 const {database}=await import('./helpers/database.mjs');
 const f=database();t.after(()=>f.sql.close());
 const env={DB:f.DB,TELEGRAM_WEBHOOK_SECRET:'private-fixture-value'};
 const req=()=>new Request('https://sender.example.invalid/',{headers:{'oai-authenticated-user-id':'account-test'}});
 const page=await worker.fetch(req(),env),html=await page.text();
 assert.equal(page.status,200);
 assert.match(html,/Владелец Sender/);
 assert.match(html,/aria-current="step"/);
 assert.match(html,/name="viewport"/);
 assert.match(page.headers.get('content-security-policy'),/style-src 'sha256-/);
 assert.equal(page.headers.get('cache-control'),'no-store');
 assert.doesNotMatch(html,/account-test|private-fixture-value|<script|<input|<form|https?:\/\//i);
 f.sql.prepare('INSERT INTO probe_owner VALUES(1,?)').run('someone-else');
 assert.equal((await worker.fetch(req(),env)).status,403);
});
test('private page maps only known state codes and never treats activation as a delivered message',async()=>{
 const {renderHome}=await import('../worker/home.mjs');
 for(const [phase,next_action,label] of [['active',null,'Можно писать боту'],['native','telegram_serverless_native_migration.status','Проверяем состояние'],['receiver','arm_receiver','Подключаем сообщения']]){
  const text=renderHome({install_state:{phase,next_action},owner_id:'secret-owner-id',serverless_native_revision:'<script>'});
  assert.ok(text.includes(label));assert.doesNotMatch(text,/secret-owner-id|<script>/);
 }
 assert.doesNotMatch(renderHome({install_state:{phase:'unknown',next_action:'<script>'}}),/<script>/);
});

test('the private guide shows the right protected setting and distinguishes owner actions from work by dot',async()=>{
 const {renderHome}=await import('../worker/home.mjs');
 const page=(phase,next_action,blockers=[])=>renderHome({install_state:{phase,next_action,blockers}});
 const bot=page('telegram_binding','configure_telegram_bot_token');
 assert.match(bot,/TELEGRAM_BOT_TOKEN/);
 assert.match(bot,/https:\/\/t.me\/BotFather/);
 assert.match(bot,/https:\/\/chatgpt.com\/sites/);
 assert.doesNotMatch(bot,/<input|<form|<script/);
 const key=page('native','configure_management_token',['serverless_bot_identity_mismatch']);
 assert.match(key,/TGCLOUD_MANAGEMENT_TOKEN/);
 assert.match(key,/CLI Access/);
 assert.doesNotMatch(key,/TELEGRAM_BOT_TOKEN|\/mcp-admin/);
 const auto=page('native','telegram_serverless_maintenance.inspect_runtime');
 assert.doesNotMatch(auto,/Попросите|Добавьте|\/mcp-admin|OAuth/);
 const ready=page('active',null);
 assert.doesNotMatch(ready,/Проверьте обмен|Отправьте|aria-current="step"|Шаг \d/);
 assert.match(ready,/первого ответа/i);
 assert.doesNotMatch(ready,/Обмен подтверждён/);
 const issue=page('native','review_existing_installation',['<script>']);
 assert.doesNotMatch(issue,/Готово|<script>|TELEGRAM_BOT_TOKEN|\/mcp-admin/);
});

test('both empty secret fields are shown together with separate consent for Serverless',async()=>{
  const {renderHome}=await import('../worker/home.mjs');
  const state={install_state:{phase:'telegram_binding',next_action:'configure_telegram_bot_token'}};
  const empty=renderHome({...state,serverless_management_configured:false});
  assert.match(empty,/TELEGRAM_BOT_TOKEN/);
  assert.match(empty,/TGCLOUD_MANAGEMENT_TOKEN/);
  assert.match(empty,/CLI Access/);
  assert.match(empty,/Подтвердите этот доступ отдельно/);
  assert.doesNotMatch(empty,/<input|<script|<form/);
  assert.doesNotMatch(renderHome({...state,serverless_management_configured:true}),/TGCLOUD_MANAGEMENT_TOKEN/);
});
