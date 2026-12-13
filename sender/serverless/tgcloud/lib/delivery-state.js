/** Additive delivery metadata only. Original queue bytes and counters are never reset. */
export const DELIVERY_SCHEMA=[
 {name:'dot_bridge_recovery_wake',sql:`CREATE TABLE IF NOT EXISTS dot_bridge_recovery_wake (
 singleton INTEGER PRIMARY KEY CHECK (singleton=1), owner_id TEXT NOT NULL, bot_id INTEGER NOT NULL,
 chat_id INTEGER NOT NULL, sender_id INTEGER NOT NULL, ticket TEXT NOT NULL, due_at INTEGER NOT NULL,
 remaining INTEGER NOT NULL CHECK (remaining BETWEEN 1 AND 12))`},
 {name:'dot_bridge_delivery',sql:`CREATE TABLE IF NOT EXISTS dot_bridge_delivery (
 relay_version INTEGER NOT NULL CHECK (relay_version IN (1,2)), update_id INTEGER NOT NULL,
 payload_sha256 TEXT NOT NULL, scope TEXT NOT NULL, phase TEXT NOT NULL CHECK (phase IN ('ready','sending','reconcile','blocked','accepted','rejected')),
 generation INTEGER NOT NULL DEFAULT 0, holder TEXT, lease_until INTEGER NOT NULL DEFAULT 0,
 attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0, reason TEXT, notice_checked INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY (relay_version,update_id))`},
 {name:'dot_bridge_rejections',sql:`CREATE TABLE IF NOT EXISTS dot_bridge_rejections (
 update_id INTEGER PRIMARY KEY NOT NULL, owner_id TEXT NOT NULL, bot_id INTEGER NOT NULL, chat_id INTEGER NOT NULL,
 route_json TEXT NOT NULL, reason TEXT NOT NULL, notice_state TEXT NOT NULL, created_at INTEGER NOT NULL)`},
];
const DELIVERY_INDEX={name:'dot_bridge_delivery_scope_order',sql:'CREATE INDEX IF NOT EXISTS dot_bridge_delivery_scope_order ON dot_bridge_delivery(scope,update_id)'};
const normalize=s=>s.replace(/\bIF\s+NOT\s+EXISTS\s+/gi,'').replace(/\s+/g,' ').trim().toLowerCase();
export async function deliverySchema(db,prepare=false){
 for(const t of DELIVERY_SCHEMA){const row=await db.get('SELECT type,sql FROM sqlite_master WHERE name=:name',{':name':t.name});if(row&&(row.type!=='table'||normalize(row.sql)!==normalize(t.sql)||await db.get("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name=:name LIMIT 1",{':name':t.name})))throw Error('delivery_schema_mismatch');if(!row&&!prepare)return false;}
 const index=await db.get('SELECT type,sql FROM sqlite_master WHERE name=:name',{':name':DELIVERY_INDEX.name});
 if(index&&(index.type!=='index'||normalize(index.sql)!==normalize(DELIVERY_INDEX.sql)))throw Error('delivery_schema_mismatch');
 if(!index&&!prepare)return false;
 if(prepare){for(const t of DELIVERY_SCHEMA)await db.run(t.sql,{});await db.run(DELIVERY_INDEX.sql,{});}
 return true;
}
export function deliveryScope(item,config){
 const value=JSON.parse(item.payload_json),message=(item.v===2?value.update:value).message;
 const route=item.v===2?value.route:message?.message_thread_id?{kind:'topic',thread_id:message.message_thread_id}:{kind:'legacy_general'};
 if(!route||!['topic','legacy_general'].includes(route.kind)||route.kind==='topic'&&(!Number.isSafeInteger(route.thread_id)||route.thread_id<=0))throw Error('invalid_scope');
 return JSON.stringify([config.owner_id,config.bot_id,config.chat_id,route.kind==='topic'?route.thread_id:0]);
}
export const deliveryBackoff=n=>Math.min(300000,1000*2**Math.min(Math.max(0,n-1),20));
export const claimParams=c=>({':v':c.relay_version,':id':c.update_id,':hash':c.payload_sha256,':generation':c.generation,':holder':c.holder});
export const CLAIM_FENCE="relay_version=:v AND update_id=:id AND payload_sha256=:hash AND generation=:generation AND holder=:holder AND phase='sending' AND lease_until>:now";
export async function claimCurrent(db,c,now){return !!await db.get('SELECT update_id FROM dot_bridge_delivery WHERE '+CLAIM_FENCE, {...claimParams(c),':now':now});}
export async function finishClaim(db,c,phase,reason,now,delay=0){return db.run('UPDATE dot_bridge_delivery SET phase=:phase,reason=:reason,next_at=:next,lease_until=0 WHERE '+CLAIM_FENCE,{...claimParams(c),':now':now,':phase':phase,':reason':reason,':next':now+delay});}
/** The queue terminal state is authoritative. Heal commit/crash gaps without
 * sending, changing raw bytes, or trusting an old holder's expired lease. */
export async function repairTerminalDeliveries(db){
 for(const [v,table] of [[1,'dot_bridge_inbox'],[2,'dot_bridge_ux_inbox']]){
  if(!await db.get("SELECT name FROM sqlite_master WHERE type='table' AND name=:name",{':name':table}))continue;
  await db.run(`UPDATE dot_bridge_delivery SET phase=(SELECT state FROM ${table} q WHERE q.update_id=dot_bridge_delivery.update_id AND q.payload_sha256=dot_bridge_delivery.payload_sha256),reason='terminal_queue_reconciled',generation=generation+1,holder=NULL,lease_until=0 WHERE rowid IN (SELECT d.rowid FROM dot_bridge_delivery d WHERE d.relay_version=:v AND d.phase NOT IN ('accepted','rejected') AND EXISTS (SELECT 1 FROM ${table} q WHERE q.update_id=d.update_id AND q.payload_sha256=d.payload_sha256 AND q.state IN ('accepted','rejected')) ORDER BY d.update_id LIMIT 10)`,{':v':v});
 }
}
