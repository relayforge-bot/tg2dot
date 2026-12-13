// One prompt per verified source event. Callback updates may record a decision only.
import {canonicalJson, returnedReplyTargetMatches} from './ux-contract.js';
export const APPROVAL_SCHEMA = {name:'dot_bridge_approvals', sql:`CREATE TABLE IF NOT EXISTS dot_bridge_approvals (
    update_id INTEGER PRIMARY KEY, owner_id TEXT NOT NULL, bot_id INTEGER NOT NULL, chat_id INTEGER NOT NULL,
    thread_id INTEGER, source_id INTEGER NOT NULL, action_hash TEXT NOT NULL, description TEXT NOT NULL,
    expires_at INTEGER NOT NULL, message_id INTEGER, decision TEXT CHECK (decision IN ('approve','deny')),
    consumed INTEGER NOT NULL DEFAULT 0 CHECK (consumed IN (0,1))
  )`};
const exact=(obj, keys)=>obj && typeof obj==='object' && !Array.isArray(obj) && Object.keys(obj).length===keys.length && keys.every(k=>Object.hasOwn(obj,k));
export const validActionHash=h=>typeof h==='string' && h.length===64 && /^[0-9a-f]{64}$/.test(h);
export function validApprovalRequest(args) {
  return exact(args,['description','action_hash','ttl_seconds']) && validActionHash(args.action_hash) && typeof args.description==='string' && args.description.length>0 && args.description.length<=512 && args.description.trim()===args.description && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(args.description) && Number.isInteger(args.ttl_seconds) && args.ttl_seconds>=30 && args.ttl_seconds<=900;
}
const sameOwner=(a,b)=>a && b && a.owner_id===b.owner_id && a.chat_id===b.chat_id && a.bot_id===b.bot_id;
const present=(row,proof,config,route)=>sameOwner(row,config) && row.update_id===proof.update_id && row.source_id===proof.message_id && row.thread_id===(route.thread_id??null);
const fail=code=>({ok:false,code,automatic_retry_allowed:false});
const hex=bytes=>Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('');
const raw=hex=>Uint8Array.from(hex.match(/../g),b=>parseInt(b,16));
function approvalCard(row, decision) {
  const heading = decision || 'Подтвердить действие?';
  const expiry = new Date(row.expires_at).toISOString().slice(11, 19);
  const note = decision ? 'Решение записано.' : 'Ответьте до ' + expiry + ' UTC.';
  const text = heading + '\n\n' + row.description + '\n\n' + note + '\nSHA-256\n' + row.action_hash;
  // Telegram entity offsets and JS string lengths both count UTF-16 code units.
  return { text, entities: [
    { type: 'bold', offset: 0, length: heading.length },
    { type: 'code', offset: text.length - row.action_hash.length, length: row.action_hash.length },
  ], link_preview_options: { is_disabled: true } };
}
const dbRow=(db,id)=>db.get('SELECT * FROM dot_bridge_approvals WHERE update_id=:id',{':id':id});
async function callbackData(row, decision, relay, crypto) {
  const key=await crypto.subtle.importKey('raw',raw(relay.relay_key_hex),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  // URI-encode the owner identity so the signed projection consists of ASCII bytes in native isolates.
  const wire=JSON.stringify(['tg2dot-approval-v1',encodeURIComponent(row.owner_id),row.bot_id,row.chat_id,row.thread_id,row.source_id,row.update_id,row.action_hash,row.expires_at,decision]);
  const mac=await crypto.subtle.sign('HMAC',key,Uint8Array.from(wire,c=>c.charCodeAt(0)));
  return `a1.${row.update_id}.${decision==='approve'?'y':'n'}.${hex(new Uint8Array(mac).slice(0,16))}`;
}
async function activeRelay(db, config) {
  const relay=await db.get('SELECT * FROM dot_bridge_relay_config WHERE singleton=1',{});
  return sameOwner(relay,config) && relay.sender_id===config.chat_id && relay.enabled===1 && validActionHash(relay.relay_key_hex) ? relay : null;
}
const bindingSql=`EXISTS (SELECT 1 FROM dot_bridge_config c JOIN dot_bridge_relay_config r ON c.singleton=r.singleton WHERE c.enabled=1 AND r.enabled=1 AND c.owner_id=dot_bridge_approvals.owner_id AND c.bot_id=dot_bridge_approvals.bot_id AND c.chat_id=dot_bridge_approvals.chat_id AND c.sender_id=c.chat_id AND r.owner_id=c.owner_id AND r.bot_id=c.bot_id AND r.chat_id=c.chat_id AND r.sender_id=c.sender_id) AND (thread_id IS NULL OR EXISTS (SELECT 1 FROM dot_bridge_topics t WHERE t.thread_id=dot_bridge_approvals.thread_id AND t.owner_id=dot_bridge_approvals.owner_id AND t.bot_id=dot_bridge_approvals.bot_id AND t.chat_id=dot_bridge_approvals.chat_id AND t.state='open'))`;
export async function handleApproval(operation,args,{db,api,crypto,now,hash,current,config,proof,route}) {
  const relay=await activeRelay(db,config);
  if(!relay)return fail('bridge_not_active');
  if(operation==='consume_approval'||operation==='approval_status') {
    const row=await dbRow(db,proof.update_id);
    if(!present(row,proof,config,route) || row.action_hash!==args.action_hash)return fail('approval_mismatch');
    if(operation==='approval_status') {
      const remaining=row.expires_at-now();
      const state=row.consumed?'consumed':remaining<=0?'expired':!row.message_id?'ambiguous':row.decision?'decided':'pending';
      return {ok:true,state,action_hash:row.action_hash,expires_at_ms:row.expires_at,retry_after_seconds:state==='pending'?Math.min(5,Math.ceil(remaining/1000)):0};
    }
    if(row.expires_at<=now())return fail('approval_expired');
    if(row.consumed)return fail('approval_consumed');
    if(!row.message_id || !row.decision)return fail('approval_pending');
    const consumed=await db.run(`UPDATE dot_bridge_approvals SET consumed=1 WHERE update_id=:id AND message_id=:message AND action_hash=:hash AND consumed=0 AND expires_at>:now AND decision=:decision AND ${bindingSql}`,{':id':row.update_id,':message':row.message_id,':hash':row.action_hash,':now':now(),':decision':row.decision});
    return Number(consumed.rowsAffected)===1 ? {ok:true,decision:row.decision,action_hash:row.action_hash} : fail('approval_unavailable');
  }
  if(!validApprovalRequest(args) || await hash(args.description)!==args.action_hash)return fail('invalid_runtime_arguments');
  await current();
  const reserved=await db.run(`INSERT OR IGNORE INTO dot_bridge_approvals (update_id,owner_id,bot_id,chat_id,thread_id,source_id,action_hash,description,expires_at) VALUES (:id,:owner,:bot,:chat,:thread,:source,:hash,:description,:expiry)`,{':id':proof.update_id,':owner':config.owner_id,':bot':config.bot_id,':chat':config.chat_id,':thread':route.thread_id??null,':source':proof.message_id,':hash':args.action_hash,':description':args.description,':expiry':now()+1000*args.ttl_seconds});
  const row=await dbRow(db,proof.update_id);
  if(!present(row,proof,config,route) || row.action_hash!==args.action_hash)return fail('approval_mismatch');
  if(Number(reserved.rowsAffected)!==1)return row.message_id ? {ok:true,status:'sent',telegram_message_id:row.message_id,replayed:true} : {...fail('send_outcome_storage_uncertain'),status:'ambiguous'};
  const buttons=await Promise.all(['approve','deny'].map(async decision=>({text:decision==='approve'?'Подтвердить':'Отклонить',style:decision==='approve'?'success':'danger',callback_data:await callbackData(row,decision,relay,crypto)})));
  await current();
  const sent=await api.sendMessage({chat_id:row.chat_id,...(row.thread_id?{message_thread_id:row.thread_id}:{}),reply_parameters:{message_id:row.source_id,allow_sending_without_reply:false},...approvalCard(row),reply_markup:{inline_keyboard:[buttons]}});
  if(!Number.isSafeInteger(sent?.message_id) || sent.message_id<=0 || sent?.from?.id!==row.bot_id || sent.from.is_bot!==true || sent.chat?.type!=='private' || sent.chat.id!==row.chat_id || (sent.message_thread_id??null)!==row.thread_id || sent.text!==approvalCard(row).text || !returnedReplyTargetMatches(sent,row.source_id,row.chat_id,route))return {...fail('telegram_response_uncertain'),status:'ambiguous'};
  const saved=await db.run(`UPDATE dot_bridge_approvals SET message_id=:message WHERE update_id=:id AND message_id IS NULL AND ${bindingSql}`,{':id':row.update_id,':message':sent.message_id});
  return Number(saved.rowsAffected)===1 ? {ok:true,status:'sent',telegram_message_id:sent.message_id} : {...fail('send_outcome_storage_uncertain'),status:'ambiguous'};
}

export function createApprovalHandler({db,api,crypto,now=Date.now}) {
  return async function(callback,ctx) {
    if(!ctx || ['contract','initData','init_data','receipt_proof'].some(k=>Object.hasOwn(ctx,k)) || !exact(ctx.update,['update_id','callback_query']) || !Number.isSafeInteger(ctx.update.update_id) || ctx.update.update_id<0 || !callback || typeof callback.id!=='string' || !callback.id.length || callback.id.length>256 || callback.inline_message_id || callback.game_short_name)return fail('unsupported_callback');
    const match=typeof callback.data==='string' && /^a1\.(0|[1-9][0-9]{0,15})\.([yn])\.([0-9a-f]{32})$/.exec(callback.data);
    if(!match || !Number.isSafeInteger(Number(match[1])))return fail('unsupported_callback');
    try {
      // The native SDK may deserialize the callback argument and its enclosing
      // update independently. Both still have to describe the same callback.
      if (callback!==ctx.update.callback_query && canonicalJson(callback)!==canonicalJson(ctx.update.callback_query))
        return fail('unsupported_callback');
      const config=await db.get('SELECT * FROM dot_bridge_config WHERE singleton=1',{});
      const row=await dbRow(db,Number(match[1]));
      const m=callback.message;
      if(config?.enabled!==1 || !sameOwner(row,config) || row.chat_id!==config.sender_id || callback.from?.id!==config.sender_id || callback.from.is_bot!==false || m?.chat?.type!=='private' || m.chat.id!==row.chat_id || m.from?.id!==row.bot_id || m.from.is_bot!==true || m.message_id!==row.message_id || !m.message_id || m.text!==approvalCard(row).text || (m.message_thread_id??null)!==row.thread_id || !m.date || Object.keys(m).some(k=>k.startsWith('forward_') || ['via_bot','is_automatic_forward','sender_chat','business_connection_id','sender_business_bot','edit_date'].includes(k)) || row.expires_at<=now() || row.consumed || row.decision)return fail('approval_unavailable');
      const relay=await activeRelay(db,config);
      if(!relay)return fail('bridge_not_active');
      const decision=match[2]==='y'?'approve':'deny';
      const expected=await callbackData(row,decision,relay,crypto??globalThis.crypto);
      let diff=expected.length^callback.data.length;
      for(let i=0;i<expected.length;i++)diff|=expected.charCodeAt(i)^callback.data.charCodeAt(i);
      if(diff)return fail('unsupported_callback');
      const bot=await api.getMe();
      if(bot?.id!==row.bot_id || bot.is_bot!==true)return fail('bot_identity_changed');
      const saved=await db.run(`UPDATE dot_bridge_approvals SET decision=:decision WHERE update_id=:id AND message_id=:message AND action_hash=:hash AND decision IS NULL AND consumed=0 AND expires_at>:now AND ${bindingSql}`,{':decision':decision,':id':row.update_id,':message':m.message_id,':hash':row.action_hash,':now':now()});
      if(Number(saved.rowsAffected)!==1)return fail('approval_unavailable');
      const label=decision==='approve'?'Подтверждено':'Отклонено';
      try {await api.answerCallbackQuery({callback_query_id:callback.id,text:label});}catch {/* Decision is already durable. */}
      try {
        await api.editMessageText({chat_id:row.chat_id,message_id:row.message_id,
          ...approvalCard(row,label),reply_markup:{inline_keyboard:[]}});
      } catch { /* A missing UI update cannot change the decision or re-enable the buttons. */ }
      return {ok:true};
    } catch {return fail('approval_unavailable');}
  };
}
