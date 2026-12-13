import { db, api, fetch, tasks } from 'sdk';
import { createRecovery } from '../lib/delivery-recovery.js';
import { createRelay } from '../lib/dotRelay.js';

const recovery = createRecovery({ db, tasks, relay: createRelay({ db, api, fetch }) });
export default recovery.run;
