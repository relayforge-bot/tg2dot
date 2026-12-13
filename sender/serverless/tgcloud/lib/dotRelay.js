import {rejectionNotice} from './delivery-notice.js';
import {deliverySchema,deliveryScope,deliveryBackoff,claimParams,CLAIM_FENCE,claimCurrent,finishClaim,repairTerminalDeliveries} from './delivery-state.js';
import { RELAY_SCHEMA } from './schema-init.js';
export { RELAY_SCHEMA } from './schema-init.js';
/** Fixed owner-bound native delivery. No caller-selected URL, recipient or SQL. */
import { createIngressManagement } from './dotIngress.js';
import { readUxConfig } from './ux-topics.js';
import { canonicalJson, validateRelayV2, relayIdentity, relayPayloadSha256 } from './ux-contract.js';


const URL = 'https://receiver.example.invalid/bridge/serverless/events';
const REASONS = ['before_accept_after', 'future_message', 'unsupported_update', 'payload_too_large', 'payload_conflict'];
const BINDING = ['owner_id', 'bot_id', 'chat_id', 'sender_id'];
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const has = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const exact = (value, keys) => record(value) && Object.keys(value).length === keys.length && keys.every(key => has(value, key));
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const fail = code => ({ ok: false, code, automatic_retry_allowed: false });
const normalizeSql = value => value.replace(/\bIF\s+NOT\s+EXISTS\s+/gi, '').replace(/\s+/g, ' ').trim().replace(/;$/, '').toLowerCase();
const matching = (row, config) => record(row) && BINDING.every(key => row[key] === config[key]) && hex(row.relay_key_hex) && [0, 1].includes(row.enabled);
const digestHex = bytes => Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('');
function bytes(text, max = 66000) {
  const output = [];
  for (let i = 0; i < text.length; i++) {
    let point = text.charCodeAt(i);
    if (point >= 0xd800 && point <= 0xdbff) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) { point = 0x10000 + ((point - 0xd800) << 10) + low - 0xdc00; i++; } else point = 0xfffd;
    } else if (point >= 0xdc00 && point <= 0xdfff) point = 0xfffd;
    if (point <= 0x7f) output.push(point);
    else if (point <= 0x7ff) output.push(0xc0 | (point >> 6), 0x80 | (point & 0x3f));
    else if (point <= 0xffff) output.push(0xe0 | (point >> 12), 0x80 | ((point >> 6) & 0x3f), 0x80 | (point & 0x3f));
    else output.push(0xf0 | (point >> 18), 0x80 | ((point >> 12) & 0x3f), 0x80 | ((point >> 6) & 0x3f), 0x80 | (point & 0x3f));
    if (output.length > max) throw Error('bounded_payload_required');
  }
  return new Uint8Array(output);
}
function equalHex(left, right) {
  if (!hex(left) || !hex(right)) return false;
  let difference = 0; for (let i = 0; i < 64; i++) difference |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return difference === 0;
}
async function schemaState(db) {
  const table = await db.get("SELECT type,sql FROM sqlite_master WHERE name='dot_bridge_relay_config'", {});
  if (!table) return 'missing';
  if (table.type !== 'table' || typeof table.sql !== 'string' || normalizeSql(table.sql) !== normalizeSql(RELAY_SCHEMA)) return 'mismatch';
  if (await db.get("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='dot_bridge_relay_config' LIMIT 1", {})) return 'mismatch';
  return 'matching';
}
async function boundedAck(response, url = URL, header = 'X-Dot-Relay-Ack') {
  if (response?.ok !== true || response.status !== 200 || response.url !== url || response.headers?.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') throw Error('relay_response_invalid');
  const signature = response.headers.get(header);
  if (!hex(signature) || !response.body || typeof response.body[Symbol.asyncIterator] !== 'function') throw Error('relay_ack_invalid');
  const declared = response.headers.get('content-length');
  if (declared !== null && declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) > 4096)) throw Error('relay_ack_too_large');
  let raw = '', size = 0;
  // The protocol's exact keys, numbers, lowercase hashes and reason enum are
  // ASCII. Stream and bound before decoding; no TextDecoder or unbounded text().
  for await (const chunk of response.body) {
    if (!chunk || !Number.isSafeInteger(chunk.byteLength) || chunk.byteLength !== chunk.length) throw Error('relay_response_invalid');
    size += chunk.byteLength; if (size > 4096) throw Error('relay_ack_too_large');
    for (const point of chunk) { if (!Number.isInteger(point) || point < 0 || point > 127) throw Error('relay_response_invalid'); raw += String.fromCharCode(point); }
  }
  return { raw, signature };
}
function validInput(input) {
  if (!exact(input, ['operation', 'args'])) return false;
  if (input.operation === 'configure') return exact(input.args, ['relay_key_hex']) && hex(input.args.relay_key_hex);
  return ['enable', 'disable', 'status', 'drain'].includes(input.operation) && exact(input.args, []);
}

/** Safe at module load: invocation-scoped WebCrypto is resolved only during calls. */
export function createRelay({ db, api, fetch: fetcher, crypto: cryptoOverride, now = Date.now, pendingOnly = false, recoverLostAck = false }) {
  const ingress = createIngressManagement({ db, api, now });
  const readConfig = () => db.get('SELECT * FROM dot_bridge_config WHERE singleton=1', {});
  const readRelay = () => db.get('SELECT * FROM dot_bridge_relay_config WHERE singleton=1', {});
  const botMatches = async id => { const me = await api.getMe(); return me?.id === id && me.is_bot === true; };
  return async function dotRelay(input, ctx) {
    if (!validInput(input)) return fail('invalid_relay_arguments');
    if (!exact(ctx, ['contract', 'owner_id', 'bot_id']) || ctx.contract !== 'dot-bridge-management-v1') return fail('management_contract_required');
    try {
      // The existing ingress checks exact owner/bot context, all immutable
      // binding/control schemas and the acceptance cutoff before any relay work.
      if (!(await ingress({ operation: 'status', args: {} }, ctx)).ok) return fail('ingress_verification_required');
      const config = await readConfig();
      if (!config || config.owner_id !== ctx.owner_id || config.bot_id !== ctx.bot_id) return fail('management_binding_mismatch');
      const schema = await schemaState(db);
      if (schema === 'mismatch') return fail('existing_schema_mismatch');
      let relay = schema === 'matching' ? await readRelay() : null;
      if (input.operation === 'configure') {
        if (relay && (!matching(relay, config) || !equalHex(relay.relay_key_hex, input.args.relay_key_hex))) return fail('relay_configuration_mismatch');
        // Prove request-time native HMAC before creating a table or persisting
        // any real key. This public known-answer vector contains no secret.
        try {
          const crypto = cryptoOverride ?? globalThis.crypto;
          const syntheticKey = await crypto.subtle.importKey('raw', bytes('key'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
          const answer = digestHex(await crypto.subtle.sign('HMAC', syntheticKey, bytes('The quick brown fox jumps over the lazy dog')));
          if (!equalHex(answer, 'f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8')) return fail('relay_crypto_unavailable');
        } catch { return fail('relay_crypto_unavailable'); }
        if (!await botMatches(config.bot_id)) return fail('bot_identity_changed');
        const current = await readConfig(); if (!current || BINDING.some(key => current[key] !== config[key])) return fail('management_binding_mismatch');
        await db.run(RELAY_SCHEMA, {});
        await db.run('INSERT OR IGNORE INTO dot_bridge_relay_config (singleton,owner_id,bot_id,chat_id,sender_id,relay_key_hex,enabled) VALUES (1,:owner,:bot,:chat,:sender,:key,0)', { ':owner': config.owner_id, ':bot': config.bot_id, ':chat': config.chat_id, ':sender': config.sender_id, ':key': input.args.relay_key_hex });
        const stored = await readRelay();
        if (!matching(stored, config) || !equalHex(stored.relay_key_hex, input.args.relay_key_hex) || await schemaState(db) !== 'matching') return fail('relay_configuration_mismatch');
        return { ok: true, configured: true, already_configured: !!relay, enabled: stored.enabled === 1, automatic_retry_allowed: false };
      }
      if (input.operation === 'status' && !relay) return { ok: true, configured: false, enabled: false, automatic_retry_allowed: false };
      if (!matching(relay, config)) return fail('relay_not_configured');
      if (input.operation === 'status') return { ok: true, configured: true, enabled: relay.enabled === 1, automatic_retry_allowed: false };
      if (input.operation === 'enable' || input.operation === 'disable') {
        const enabled = input.operation === 'enable' ? 1 : 0;
        if (enabled && !await botMatches(config.bot_id)) return fail('bot_identity_changed');
        await db.run('UPDATE dot_bridge_relay_config SET enabled=:enabled WHERE singleton=1 AND owner_id=:owner AND bot_id=:bot AND chat_id=:chat AND sender_id=:sender', { ':enabled': enabled, ':owner': config.owner_id, ':bot': config.bot_id, ':chat': config.chat_id, ':sender': config.sender_id });
        const stored = await readRelay(); if (!matching(stored, config) || stored.enabled !== enabled || !equalHex(stored.relay_key_hex, relay.relay_key_hex)) return fail('relay_activation_uncertain');
        return { ok: true, configured: true, enabled: enabled === 1, automatic_retry_allowed: false };
      }
      if (relay.enabled !== 1) return fail('relay_disabled');
      if (typeof fetcher !== 'function') return fail('relay_delivery_unavailable');
      const crypto = cryptoOverride ?? globalThis.crypto;
      const secretBytes = new Uint8Array(relay.relay_key_hex.match(/../g).map(pair => parseInt(pair, 16)));
      const secret = await crypto.subtle.importKey('raw', secretBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      const hmac = async value => digestHex(await crypto.subtle.sign('HMAC', secret, bytes(value)));
      const ux = await readUxConfig(db, config);
      if(!await deliverySchema(db))return fail('delivery_not_prepared');
      if (!pendingOnly) await repairTerminalDeliveries(db);
      // A crash after terminal queue commit must not lose its one-attempt notice.
      // Only rows owned by this delivery sidecar participate; no historical sweep.
      for(const [v,table] of pendingOnly ? [] : [[1,'dot_bridge_inbox'],...(ux?[[2,'dot_bridge_ux_inbox']]:[])]){
        const rejectedRows=await db.all("SELECT q.* FROM "+table+" q JOIN dot_bridge_delivery d ON d.relay_version=:v AND d.update_id=q.update_id AND d.payload_sha256=q.payload_sha256 WHERE q.state='rejected' AND d.phase='rejected' AND d.notice_checked=0 ORDER BY q.update_id LIMIT 3",{':v':v});
        let notices=0;
        for(const row of rejectedRows){
          if(notices>=3)break;
          try{
            const identity=JSON.parse(row.payload_json);
            const digest=v===2?await relayPayloadSha256({...identity,issued_at:Math.floor(now()/1000)}):digestHex(await crypto.subtle.digest('SHA-256',bytes(row.payload_json,65280)));
            if(!equalHex(digest,row.payload_sha256))continue;
            await rejectionNotice(v===2?identity.update:identity,row.rejection_reason,{db,api,config,crypto,now});
            await db.run('UPDATE dot_bridge_delivery SET notice_checked=1 WHERE relay_version=:v AND update_id=:id AND payload_sha256=:hash',{':v':v,':id':row.update_id,':hash':row.payload_sha256});notices++;
          }catch{/* Durable rejected evidence remains available; never guess a route. */}
        }
      }
      const result={ok:true,attempted_count:0,accepted_count:0,rejected_count:0,failed_count:0,blocked_count:0,automatic_retry_allowed:false};
      const queues=[[1,'dot_bridge_inbox'],...(ux?[[2,'dot_bridge_ux_inbox']]:[])];
      const unknown=queues.map(([v,table])=>`NOT EXISTS (SELECT 1 FROM ${table} q WHERE q.state='pending' AND NOT EXISTS (SELECT 1 FROM dot_bridge_delivery d WHERE d.relay_version=${v} AND d.update_id=q.update_id))`).join(' AND ');
      let unclassified=[];
      for(const [v,table] of queues){
        const rows=await db.all(`SELECT q.update_id,q.payload_sha256 FROM ${table} q WHERE q.state='pending' AND NOT EXISTS (SELECT 1 FROM dot_bridge_delivery d WHERE d.relay_version=${v} AND d.update_id=q.update_id) ORDER BY q.update_id LIMIT 10`,{});
        unclassified.push(...rows.map(row=>({...row,v,table})));
      }
      unclassified.sort((a,b)=>a.update_id-b.update_id||a.v-b.v);
      for(const pending of unclassified.slice(0,10)){
        const row=await db.get('SELECT * FROM '+pending.table+" WHERE update_id=:id AND payload_sha256=:hash AND state='pending'",{':id':pending.update_id,':hash':pending.payload_sha256});
        if(!row)continue;const item={...row,v:pending.v};
        let scope;try{
          const digest=item.v===2?await relayPayloadSha256({...JSON.parse(item.payload_json),issued_at:Math.floor(now()/1000)}):digestHex(await crypto.subtle.digest('SHA-256',bytes(item.payload_json,65280)));
          if(!equalHex(digest,item.payload_sha256))return fail('relay_payload_invalid');scope=deliveryScope(item,config);
        }catch{return fail('relay_scope_unverifiable');}
        await db.run("INSERT OR IGNORE INTO dot_bridge_delivery(relay_version,update_id,payload_sha256,scope,phase) VALUES(:v,:id,:hash,:scope,:phase)",{':v':item.v,':id':item.update_id,':hash':item.payload_sha256,':scope':scope,':phase':item.relay_attempt_count>0?'reconcile':'ready'});
      }
      // Unknown historical scopes fence all dispatch until bounded bootstrap is
      // complete. Do not silently skip a possibly older same-scope identity.
      if(!await db.get('SELECT 1 ready WHERE '+unknown,{}))return {...result,bootstrap_pending:true};
      for(let tick=0;tick<3;tick++){
        const exists=queues.map(([v,table])=>`(d.relay_version=${v} AND EXISTS (SELECT 1 FROM ${table} q WHERE q.update_id=d.update_id AND q.payload_sha256=d.payload_sha256 AND q.state='pending'))`).join(' OR ');
        // A Telegram command can dispatch only a fresh ready head. The same
        // predicate fences the claim if another worker begins reconciliation.
        const eligible = pendingOnly ? "(phase='ready' AND attempts=0)" :
          "(phase IN ('ready','reconcile') OR (phase='blocked' AND reason='attempt_limit') OR (phase='sending' AND lease_until<=:now))";
        const heads=await db.all("SELECT d.* FROM dot_bridge_delivery d WHERE ("+exists+") AND d.next_at<=:now AND "+eligible+" AND NOT EXISTS (SELECT 1 FROM dot_bridge_delivery older WHERE older.scope=d.scope AND older.update_id<d.update_id AND older.phase NOT IN ('accepted','rejected')) ORDER BY d.update_id,d.relay_version LIMIT 3",{':now':now()});
        let item,claim,prior;
        for(const head of heads){
          prior=head;const table=head.relay_version===2?'dot_bridge_ux_inbox':'dot_bridge_inbox';
          const row=await db.get('SELECT * FROM '+table+" WHERE update_id=:id AND payload_sha256=:hash AND state='pending'",{':id':head.update_id,':hash':head.payload_sha256});if(!row)continue;
          const candidate={...row,v:head.relay_version,scope:head.scope};if(deliveryScope(candidate,config)!==head.scope)return fail('relay_payload_conflict');
          const holder=digestHex(crypto.getRandomValues(new Uint8Array(16))),at=now();
          const acquired=await db.run("UPDATE dot_bridge_delivery SET phase='sending',holder=:holder,generation=generation+1,lease_until=:until,attempts=MIN(attempts+1,24) WHERE relay_version=:v AND update_id=:id AND payload_sha256=:hash AND generation=:generation AND next_at<=:now AND "+eligible+" AND NOT EXISTS (SELECT 1 FROM dot_bridge_delivery older WHERE older.scope=:scope AND older.update_id<:id AND older.phase NOT IN ('accepted','rejected')) AND "+unknown+"",{':v':head.relay_version,':id':head.update_id,':hash':head.payload_sha256,':generation':prior.generation,':scope':head.scope,':holder':holder,':until':at+60000,':now':at});
          if(Number(acquired.rowsAffected)!==1)continue;
          item=candidate;claim={...prior,holder,generation:prior.generation+1,attempts:Math.min(24,prior.attempts+1)};break;
        }
        if(!item)break;
        const table=item.v===2?'dot_bridge_ux_inbox':'dot_bridge_inbox';
        try{
          relay=await readRelay();const current=await readConfig();
          if(!matching(relay,config)||relay.enabled!==1||!equalHex(relay.relay_key_hex,digestHex(secretBytes))||!current||current.enabled!==1||BINDING.some(k=>current[k]!==config[k]))throw Error('relay_disabled');
          if (!Number.isSafeInteger(item.update_id) || item.update_id < 0 || !hex(item.payload_sha256) || typeof item.payload_json !== 'string') throw Error('relay_payload_invalid');
          const payloadBytes = bytes(item.payload_json, 65280);
          let envelope;
          if(item.v===2){
            const identity=JSON.parse(item.payload_json);envelope={...identity,issued_at:Math.floor(now()/1000)};
            if(!validateRelayV2(envelope)||envelope.update.update_id!==item.update_id||canonicalJson(relayIdentity(envelope))!==item.payload_json||!equalHex(await relayPayloadSha256(envelope),item.payload_sha256))throw Error('relay_payload_invalid');
          }else{
            if (!equalHex(digestHex(await crypto.subtle.digest('SHA-256', payloadBytes)), item.payload_sha256)) throw Error('relay_payload_invalid');
            const update=JSON.parse(item.payload_json);if(!record(update)||update.update_id!==item.update_id||JSON.stringify(update)!==item.payload_json)throw Error('relay_payload_invalid');
            envelope={v:1,update,issued_at:Math.floor(now()/1000)};
          }
          const body = JSON.stringify(envelope); bytes(body,65536);
          let value,accepted=false,rejected=false;
          const signedStatus = async () => {
            const statusUrl='https://receiver.example.invalid/bridge/serverless/delivery-status';
            const nonce=digestHex(crypto.getRandomValues(new Uint8Array(24)));
            const request=JSON.stringify({v:1,relay_version:item.v,update_id:item.update_id,payload_sha256:item.payload_sha256,nonce,issued_at:Math.floor(now()/1000)});
            if(!await claimCurrent(db,claim,now()))throw Error('stale_claim');
            const response=await fetcher(statusUrl,{method:'POST',redirect:'error',headers:{'Content-Type':'application/json','X-Dot-Relay-Status-Signature':await hmac('dot-serverless-delivery-status-v1.'+request)},body:request});
            const ack=await boundedAck(response,statusUrl,'X-Dot-Delivery-Status');
            if(!equalHex(await hmac('dot-serverless-delivery-status-ack-v1.'+ack.raw),ack.signature))throw Error('invalid_status');
            const value=JSON.parse(ack.raw);
            const reasons=['accepted',...REASONS,'not_found','receiver_busy','historical_provenance_missing','binding_mismatch','callback_outcome_uncertain','retryable','attempt_limit','callback_permanent_failure'];
            if(!exact(value,['v','relay_version','update_id','payload_sha256','nonce','issued_at','state','reason','retry_after_ms'])||value.v!==1||value.relay_version!==item.v||value.update_id!==item.update_id||!equalHex(value.payload_sha256,item.payload_sha256)||value.nonce!==nonce||!Number.isSafeInteger(value.issued_at)||Math.abs(Math.floor(now()/1000)-value.issued_at)>300||!Number.isSafeInteger(value.retry_after_ms)||value.retry_after_ms<0||value.retry_after_ms>86_400_000||!reasons.includes(value.reason)||!['accepted','rejected','absent','retryable','in_flight','ambiguous','unverifiable','blocked'].includes(value.state))throw Error('invalid_status');
            return value;
          };
          if(prior.phase!=='ready'||prior.attempts>=24){
            value = await signedStatus();
            accepted=value.state==='accepted'&&value.reason==='accepted';rejected=value.state==='rejected'&&REASONS.includes(value.reason);
            if(['ambiguous','unverifiable','blocked'].includes(value.state)){
              await finishClaim(db,claim,'blocked',value.reason,now());result.blocked_count++;continue;
            }
            if(value.state==='in_flight'||value.state==='retryable'&&value.retry_after_ms>0){
              if(claim.attempts>=24){await finishClaim(db,claim,'reconcile','attempt_limit',now(),Math.max(300000,value.retry_after_ms));result.blocked_count++;}
              else await finishClaim(db,claim,'reconcile',value.reason,now(),Math.max(1000,value.retry_after_ms));
              continue;
            }
            if(!accepted&&!rejected&&!['absent','retryable'].includes(value.state))throw Error('invalid_status');
          }
          if(!accepted&&!rejected){
            // Exhaustion prohibits new delivery, not observation of a previous
            // uncertain send. Keep status-only reconciliation durably eligible.
            if(prior.attempts>=24){await finishClaim(db,claim,'reconcile','attempt_limit',now(),300000);result.blocked_count++;continue;}
            if(!await claimCurrent(db,claim,now()))throw Error('stale_claim');
            const rotated=await db.run("UPDATE "+table+" SET relay_attempt_count=relay_attempt_count+1 WHERE update_id=:id AND payload_sha256=:hash AND payload_json=:payload AND state='pending' AND EXISTS (SELECT 1 FROM dot_bridge_delivery WHERE "+CLAIM_FENCE+")",{...claimParams(claim),':now':now(),':payload':item.payload_json});
            if(Number(rotated.rowsAffected)!==1)throw Error('stale_claim');
            const signature=await hmac('dot-serverless-relay-v'+item.v+'.'+body);
            relay=await readRelay();const live=await readConfig();
            if(!matching(relay,config)||relay.enabled!==1||!equalHex(relay.relay_key_hex,digestHex(secretBytes))||!live||live.enabled!==1||BINDING.some(k=>live[k]!==config[k])||!await claimCurrent(db,claim,now()))throw Error('stale_claim');
            result.attempted_count++;
            let response;
            try {
              response=await fetcher(URL,{method:'POST',redirect:'error',headers:{'Content-Type':'application/json','X-Dot-Relay-Signature':signature},body});
            } catch (error) {
              // Only the native message handler can make one immediate read
              // after a transport loss. Never send again here, even on absence.
              if (!recoverLostAck || pendingOnly || prior.phase !== 'ready' || prior.attempts !== 0)
                throw error;
              value = await signedStatus();
              accepted = value.state === 'accepted' && value.reason === 'accepted';
              rejected = value.state === 'rejected' && REASONS.includes(value.reason);
              if (!accepted && !rejected) throw error;
            }
            if (!accepted && !rejected) {
              const ack=await boundedAck(response);
              if(!equalHex(await hmac('dot-serverless-ack-v'+item.v+'.'+ack.raw),ack.signature))throw Error('relay_ack_invalid');
              value=JSON.parse(ack.raw);const keys=item.v===2?['v']:[];
              accepted=exact(value,[...keys,'ok','update_id','payload_sha256','accepted'])&&value.accepted===true;
              rejected=exact(value,[...keys,'ok','update_id','payload_sha256','accepted','rejected','reason'])&&value.accepted===false&&value.rejected===true&&REASONS.includes(value.reason);
              if(item.v===2&&value.v!==2||(!accepted&&!rejected)||value.ok!==true||value.update_id!==item.update_id||!equalHex(value.payload_sha256,item.payload_sha256))throw Error('relay_ack_invalid');
            }
          }
          if(!await claimCurrent(db,claim,now()))throw Error('stale_claim');
          const params={...claimParams(claim),':now':now(),':at':now(),':payload':item.payload_json,...(rejected?{':reason':value.reason}:{})};
          const settled=await db.run("UPDATE "+table+(accepted?" SET state='accepted',accepted_at=:at":" SET state='rejected',rejected_at=:at,rejection_reason=:reason")+" WHERE update_id=:id AND payload_sha256=:hash AND payload_json=:payload AND state='pending' AND EXISTS (SELECT 1 FROM dot_bridge_delivery WHERE "+CLAIM_FENCE+")",params);
          if(Number(settled.rowsAffected)!==1)throw Error('relay_settlement_uncertain');
          await finishClaim(db,claim,accepted?'accepted':'rejected',accepted?'accepted':value.reason,now());
          if(accepted)result.accepted_count++;else {result.rejected_count++;const identity=JSON.parse(item.payload_json);await rejectionNotice(item.v===2?identity.update:identity,value.reason,{db,api,config,crypto,now});}
        }catch{
          result.failed_count++;
          try{await finishClaim(db,claim,'reconcile',claim.attempts>=24?'attempt_limit':'outcome_unconfirmed',now(),deliveryBackoff(claim.attempts));}catch{}
        }
      }
      result.ok = result.failed_count === 0;
      if (!result.ok) result.code = 'relay_delivery_unconfirmed';
      return result;
    } catch { return fail('relay_storage_unavailable'); }
  };
}
