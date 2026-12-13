import {db,api} from 'sdk';
import {createApprovalHandler} from '../lib/approvals.js';

import {createMenuHandler} from '../lib/owner-commands.js';

const approval = createApprovalHandler({db,api});
const menu = createMenuHandler({db,api});
export default (query, ctx) => typeof query?.data === 'string' && query.data.startsWith('m1.')
  ? menu(query, ctx) : approval(query, ctx);
