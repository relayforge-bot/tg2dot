// The read-only preflight and the mutation guard must agree on an empty
// Telegram Serverless project. Never adopt an unknown or unpinned revision.
const object = value => !!value && typeof value==='object' && !Array.isArray(value);
const count = value => Number.isSafeInteger(value) && value>=0;

export function freshProjectBlocker(project) {
  if (!count(project.revision)) return 'native_project_invalid';
  const modules=project.canonical_modules;
  if (project.revision!==0 || project.static ||
      (project.schedules!=null && (!object(project.schedules)||Object.keys(project.schedules).length)) ||
      (modules!=null && (!(object(modules)||Array.isArray(modules))||Object.keys(modules).length))) {
    return 'native_project_not_empty';
  }
  return null;
}

export function taskSummary(raw) {
  if (typeof raw.in_sync!=='boolean'||!count(raw.queue?.pending)||!count(raw.queue?.running)||
      !object(raw.schedules)) return {available:false};
  return {available:true,in_sync:raw.in_sync,pending:raw.queue.pending,running:raw.queue.running,
    schedules:Object.keys(raw.schedules).length};
}

export function taskBlocker(tasks,fresh) {
  if (!tasks.available) return 'native_tasks_unverified';
  if (!tasks.in_sync) return 'native_tasks_not_in_sync';
  if (tasks.schedules || fresh && (tasks.pending || tasks.running)) return 'native_tasks_not_empty';
  return null;
}

export function webhookBlocker(hook,receiverUrl,allowEmpty=false) {
  if (typeof hook.url!=='string') return 'webhook_state_uncertain';
  if (allowEmpty && !hook.url) return null;
  return hook.url===receiverUrl ? null : 'unrelated_webhook_present';
}
