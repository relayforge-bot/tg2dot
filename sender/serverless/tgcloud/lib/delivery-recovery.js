// Telegram Serverless SDK 0.3. A delayed task is a wake-up only. The native
// inbox, delivery leases and signed Receiver status remain authoritative.
import { continueDelivery } from './delivery-continuation.js';
import { deliverySchema } from './delivery-state.js';

const taskName = 'dotRecover';
const budget = 12;
const firstDelay = 5;
const exact = (obj, keys) => !!obj && typeof obj === 'object' && !Array.isArray(obj) &&
  keys.length === Object.keys(obj).length && keys.every(key => Object.hasOwn(obj, key));
const binding = ['owner_id', 'bot_id', 'chat_id', 'sender_id'];
const same = (left, right) => binding.every(key => left[key] === right[key]);
const live = `SELECT c.* FROM dot_bridge_config c JOIN dot_bridge_relay_config r
  ON c.singleton=r.singleton AND c.owner_id=r.owner_id AND c.bot_id=r.bot_id
  AND c.chat_id=r.chat_id AND c.sender_id=r.sender_id
  JOIN dot_bridge_ux_config u ON c.singleton=u.singleton AND c.owner_id=u.owner_id
  AND c.bot_id=u.bot_id AND c.chat_id=u.chat_id AND c.sender_id=u.sender_id
  WHERE c.singleton=1 AND c.enabled=1 AND r.enabled=1 AND u.enabled=1`;

// Optimization only. A wake cannot bypass the exact FIFO/lease predicate in dotRelay.
const nextWork = `WITH pending AS (
  SELECT 1 AS v,update_id,payload_sha256 FROM dot_bridge_inbox WHERE state='pending'
  UNION ALL SELECT 2 AS v,update_id,payload_sha256 FROM dot_bridge_ux_inbox WHERE state='pending'
) SELECT MIN(CASE WHEN d.phase IS NULL THEN 0 WHEN d.phase='sending'
    THEN MAX(d.next_at,d.lease_until) ELSE d.next_at END) AS due
  FROM pending q LEFT JOIN dot_bridge_delivery d ON d.relay_version=q.v
    AND d.update_id=q.update_id AND d.payload_sha256=q.payload_sha256
  WHERE d.phase IS NULL OR ((d.phase IN ('ready','reconcile','sending')
    OR (d.phase='blocked' AND d.reason='attempt_limit')) AND NOT EXISTS (
      SELECT 1 FROM dot_bridge_delivery old WHERE old.scope=d.scope
      AND old.update_id<d.update_id AND old.phase NOT IN ('accepted','rejected')))`;

export function createRecovery({ db, tasks, relay, now = Date.now, crypto: supplied }) {
  const clear = ticket => db.run('DELETE FROM dot_bridge_recovery_wake WHERE singleton=1 AND ticket=:ticket',
    { ':ticket': ticket });

  async function requestWake(owner, remaining, delay) {
    if (typeof tasks?.enqueue !== 'function') return false;
    const ticket = Array.from((supplied ?? globalThis.crypto).getRandomValues(new Uint8Array(16)),
      byte => byte.toString(16).padStart(2, '0')).join('');
    // One outstanding ticket per verified binding. A fresh admission may replace
    // a delayed retry or an overdue ticket, never the other way around.
    const current = now();
    const claimed = await db.run(`INSERT INTO dot_bridge_recovery_wake
      (singleton,owner_id,bot_id,chat_id,sender_id,ticket,due_at,remaining)
      VALUES(1,:owner,:bot,:chat,:sender,:ticket,:due,:remaining)
      ON CONFLICT(singleton) DO UPDATE SET ticket=:ticket,due_at=:due,remaining=:remaining
      WHERE owner_id=:owner AND bot_id=:bot AND chat_id=:chat AND sender_id=:sender
      AND (due_at<=:overdue OR remaining<:remaining)`, {
      ':owner': owner.owner_id, ':bot': owner.bot_id, ':chat': owner.chat_id, ':sender': owner.sender_id,
      ':ticket': ticket, ':due': Math.floor(current / 1000) * 1000 + delay * 1000,
      ':remaining': remaining, ':overdue': current,
    });
    if (Number(claimed.rowsAffected) !== 1) return false;
    try {
      await tasks.enqueue(taskName, { ticket }, { delay });
      return true;
    } catch {
      // A refused job must not suppress later admissions or affect fast delivery.
      await clear(ticket);
      return false;
    }
  }

  async function arm(config) {
    try {
      if (typeof tasks?.enqueue !== 'function') return;
      const owner = await db.get(live, {});
      if (owner && same(owner, config)) await requestWake(owner, budget, firstDelay);
    } catch { /* Degraded mode: existing immediate delivery and manual drain remain available. */ }
  }

  async function run(input, ctx) {
    if (!exact(input, ['ticket']) || typeof input.ticket !== 'string' || !/^[a-f0-9]{32}$/.test(input.ticket) ||
        !exact(ctx, ['task']) || !exact(ctx.task, ['name', 'enqueued_at', 'run_at']) || ctx.task.name !== taskName ||
        !Number.isSafeInteger(ctx.task.enqueued_at) || !Number.isSafeInteger(ctx.task.run_at) ||
        ctx.task.run_at < ctx.task.enqueued_at || ctx.task.run_at * 1000 > now()) return;
    const wake = await db.get('SELECT * FROM dot_bridge_recovery_wake WHERE singleton=1 AND ticket=:ticket',
      { ':ticket': input.ticket });
    if (!wake || wake.due_at > now() || !Number.isInteger(wake.remaining) ||
        wake.remaining < 1 || wake.remaining > budget || !await deliverySchema(db)) return;
    if (Number((await clear(input.ticket)).rowsAffected) !== 1) return;
    const owner = await db.get(live, {});
    if (!owner || !same(wake, owner)) return;
    const { due } = await db.get(nextWork, {});
    if (!Number.isSafeInteger(due)) return;
    const wait = due - now();
    if (wake.remaining > 1) {
      // Queue the bounded successor *before* I/O. A crash during a send is
      // recoverable, and the successor exits without network if the inbox drains.
      const backoff = Math.min(300, 15 * 2 ** (budget - wake.remaining));
      const delay = wait > 0 ? Math.min(86400, Math.ceil(wait / 1000) + 1) : backoff;
      await requestWake(owner, wake.remaining - 1, delay);
    }
    if (wait > 0) return;
    await continueDelivery(relay, { contract: 'dot-bridge-management-v1',
      owner_id: owner.owner_id, bot_id: owner.bot_id }, now);
  }
  return { arm, run };
}
