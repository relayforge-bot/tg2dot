/** Bounded immediate work. A delayed Telegram task may resume it independently.
 * Each relay call keeps its own <=3-row claim/reconciliation boundary. The
 * elapsed budget prevents STARTING another call, not cancellation of a send. */
export async function continueDelivery(relay, context, now = Date.now) {
  const started = now();
  const counts = ['attempted_count', 'accepted_count', 'rejected_count', 'failed_count', 'blocked_count'];
  const total = { ok: true, attempted_count: 0, accepted_count: 0, rejected_count: 0, failed_count: 0, blocked_count: 0, automatic_retry_allowed: false };
  for (let batch = 0; batch < 3; batch++) {
    if (batch > 0 && (now() - started >= 20000 || now() < started)) break;
    const value = await relay({ operation: 'drain', args: {} }, context);
    if (!value || typeof value !== 'object' || typeof value.ok !== 'boolean' ||
        counts.some(key => value[key] !== undefined && (!Number.isInteger(value[key]) || value[key] < 0 || value[key] > 3))) {
      return { ...total, ok: false, code: 'relay_delivery_unconfirmed' };
    }
    for (const key of counts) total[key] += value[key] ?? 0;
    total.ok = value.ok;
    if (value.code) total.code = value.code;
    if (value.bootstrap_pending === true) total.bootstrap_pending = true;
    else delete total.bootstrap_pending;
    // Unknown results, failed sends, active leases, delayed retries and a
    // blocked-only scope never become an in-process retry loop.
    if (!value.ok || (value.failed_count ?? 0) > 0 ||
        !((value.accepted_count ?? 0) + (value.rejected_count ?? 0) > 0 || value.bootstrap_pending === true)) break;
  }
  return total;
}
