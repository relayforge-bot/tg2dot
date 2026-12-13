import * as sdk from 'sdk';
import { createRecovery } from '../lib/delivery-recovery.js';
import { createIngressHandler } from '../lib/dotIngress.js';
import { createRelay } from '../lib/dotRelay.js';

const { db, api, fetch, tasks } = sdk;

// Persist the owner update before attempting bounded authenticated delivery.
// Commands can only claim fresh pending work, never recovery or reconciliation.
export default createIngressHandler({
  db, api,
  armRecovery: createRecovery({ db, tasks }).arm,
  relay: createRelay({ db, api, fetch, recoverLostAck: true }),
  drainPending: createRelay({ db, api, fetch, pendingOnly: true }),
});
