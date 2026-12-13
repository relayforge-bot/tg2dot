/** Same relay key, fixed read-only identity query. No content, receipts or destinations. */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { normalizeWebhookSecret, validWebhookSecret, BINDING } from './callback.mjs';
import { validateRoute } from '../../../shared/ux-contract.mjs';
const headers={'content-type':'application/json; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'};
const json=(value,status)=>new Response(JSON.stringify(value),{status,headers});
const hash=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
export const rejectionReasons=['before_accept_after','future_message','unsupported_update','payload_too_large','payload_conflict'];
export async function persistRelayProof(ctx,fencedWrite,proof,terminalReason=null){
 if(!proof||![1,2].includes(proof.relay_version)||!hash(proof.payload_sha256))throw Error('invalid_relay_proof');
 await fencedWrite(ctx,`INSERT OR IGNORE INTO telegram_relay_provenance(user_id,relay_version,update_id,payload_sha256,terminal_reason,created_at) SELECT ?,?,?,?,?,? WHERE $FENCE`,[ctx.userId,proof.relay_version,proof.update_id,proof.payload_sha256,terminalReason,ctx.now()],false);
 const saved=await ctx.db.prepare('SELECT terminal_reason FROM telegram_relay_provenance WHERE user_id=? AND relay_version=? AND update_id=? AND payload_sha256=?').bind(ctx.userId,proof.relay_version,proof.update_id,proof.payload_sha256).first();
 if(!saved||saved.terminal_reason!==terminalReason)throw Error('relay_proof_conflict');
}
function legacyV2(row,proof){
 try{const ux=JSON.parse(row.context_json).verified_ux;return ux?.v===2&&ux.payload_sha256===proof.payload_sha256&&validateRoute(ux.route)&&ux.source?.kind==='message'&&Object.keys(ux.source).length===1&&ux.choice===null;}catch{return false;}
}
export async function handleDeliveryStatus(request,env,{now=Date.now}={}){
 if(request.method!=='POST')return json({error:'Method not allowed'},405);
 const secret=normalizeWebhookSecret(env.TELEGRAM_WEBHOOK_SECRET),signature=request.headers.get('X-Dot-Relay-Status-Signature');
 if(!validWebhookSecret(secret))return json({error:'Receiver unavailable'},503);
 if(!hash(signature))return json({error:'Forbidden'},403);
 try{
  if(request.headers.get('content-type')?.split(';',1)[0].trim().toLowerCase()!=='application/json')return json({error:'Invalid request'},415);
  const reader=request.body?.getReader();if(!reader)return json({error:'Invalid request'},400);
  const chunks=[];let size=0;
  while(true){const part=await reader.read();if(part.done)break;size+=part.value.byteLength;if(size>1024){await reader.cancel();return json({error:'Invalid request'},413);}chunks.push(part.value);}
  const raw=Buffer.concat(chunks,size),key=createHmac('sha256',secret).update('dot-serverless-relay-key-v1').digest();
  if(!timingSafeEqual(Buffer.from(signature,'hex'),createHmac('sha256',key).update('dot-serverless-delivery-status-v1.').update(raw).digest()))return json({error:'Forbidden'},403);
  let p;try{p=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw));}catch{return json({error:'Invalid request'},400);}
  const fields=['v','relay_version','update_id','payload_sha256','nonce','issued_at'];
  if(!p||Array.isArray(p)||Object.keys(p).length!==fields.length||!fields.every(k=>Object.hasOwn(p,k))||p.v!==1||![1,2].includes(p.relay_version)||!Number.isSafeInteger(p.update_id)||p.update_id<0||!hash(p.payload_sha256)||typeof p.nonce!=='string'||!/^[A-Za-z0-9_-]{32,128}$/.test(p.nonce)||!Number.isSafeInteger(p.issued_at)||Math.abs(Math.floor(now()/1000)-p.issued_at)>300)return json({error:'Invalid request'},400);
  const owner=await env.DB.prepare('SELECT user_id,bootstrap_sealed FROM receiver_owner WHERE singleton=1').first();
  if(!owner?.user_id||owner.bootstrap_sealed!==1)return json({error:'Receiver unavailable'},503);
  // A single read snapshots proof, event and active lease. Absence is NOT a no-in-flight guarantee.
  const s=await env.DB.prepare(`SELECT p.terminal_reason,p.payload_sha256 AS proof_hash,t.*,l.holder AS lease_holder,l.expires_at AS lease_expires FROM receiver_owner o LEFT JOIN telegram_relay_provenance p ON p.user_id=o.user_id AND p.relay_version=? AND p.update_id=? AND p.payload_sha256=? LEFT JOIN telegram_updates t ON t.user_id=o.user_id AND t.update_id=? LEFT JOIN receiver_lease l ON l.singleton=1 WHERE o.singleton=1 AND o.user_id=? AND o.bootstrap_sealed=1`).bind(p.relay_version,p.update_id,p.payload_sha256,p.update_id,owner.user_id).first();
  if(!s)return json({error:'Receiver unavailable'},503);
  let state='unverifiable',reason='historical_provenance_missing',retry_after_ms=0;
  if(s.terminal_reason&&rejectionReasons.includes(s.terminal_reason)){state='rejected';reason=s.terminal_reason;}
  else if(s.update_id===null){state=s.lease_expires>now()?'in_flight':'absent';reason=state==='absent'?'not_found':'receiver_busy';retry_after_ms=state==='in_flight'?1000:0;}
  else if(s.bot_id!==BINDING.botId||s.chat_id!==BINDING.chatId||s.sender_id!==BINDING.senderId){state='blocked';reason='binding_mismatch';}
  else if(s.proof_hash===p.payload_sha256||p.relay_version===2&&legacyV2(s,p)){
   if(s.state==='accepted'){state='accepted';reason='accepted';}
   else if(s.state==='sending'){state=s.lease_expires>now()?'in_flight':'ambiguous';reason=state==='in_flight'?'receiver_busy':'callback_outcome_uncertain';retry_after_ms=state==='in_flight'?1000:0;}
   else if(['callback_network_uncertain','delivery_outcome_uncertain'].includes(s.result_code)){state='ambiguous';reason='callback_outcome_uncertain';}
   else if(s.state==='pending'&&(s.attempts===0||s.http_status===429||s.http_status>=500)&&s.attempts<24){state='retryable';reason='retryable';retry_after_ms=Math.max(0,Math.min(86_400_000,(s.next_attempt_at??0)-now()));}
   else {state='blocked';reason=s.attempts>=24?'attempt_limit':'callback_permanent_failure';}
  }
  const body=JSON.stringify({v:1,relay_version:p.relay_version,update_id:p.update_id,payload_sha256:p.payload_sha256,nonce:p.nonce,issued_at:Math.floor(now()/1000),state,reason,retry_after_ms});
  return new Response(body,{headers:{...headers,'X-Dot-Delivery-Status':createHmac('sha256',key).update('dot-serverless-delivery-status-ack-v1.'+body).digest('hex')}});
 }catch{return json({error:'Receiver unavailable'},503);}
}
