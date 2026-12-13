import {readFileSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
const read=name=>readFileSync(new URL(name==='lib/ux-contract'?'../../shared/ux-contract.mjs':'../serverless/tgcloud/'+name+'.js',import.meta.url),'utf8');
const sourceHash=sources=>createHash('sha256').update(JSON.stringify(Object.entries(sources).sort(([a],[b])=>a<b?-1:a>b?1:0))).digest('hex');
// Fresh-install lineage only. Changes require explicit local config/review, never live rotation.
const reviewedHash='a83babe3ae4d726371968bd0fcd24144c4961d8373230330bbcf7d4320471f2f';
const reviewed=JSON.parse(readFileSync(new URL('../serverless/reviewed/current.json',import.meta.url),'utf8'));
assert.equal(reviewed.lineage,'telegram-dot-workflow-v3');assert.equal(reviewed.revision,1);assert.equal(reviewed.source_sha256,reviewedHash);
const bundleModules={
 runtimeSources:['lib/dotBridge','endpoints/dotBridge','lib/ux-rich','lib/ux-topics','lib/approvals','lib/ux-schema','lib/ux-status','lib/schema-init'],
 initializeSources:['lib/schema-init','endpoints/dotInitialize'],
 enableSources:['lib/schema-init','endpoints/dotSetEnabled'],
 preflightSources:['lib/dotBridge','endpoints/dotReadOnlyPreflight','lib/ux-rich','lib/ux-topics','lib/approvals','lib/ux-schema','lib/ux-status','lib/schema-init'],
 reservationDiagnosticSources:['lib/dotBridge','endpoints/dotBridge','endpoints/dotReservationDiagnostic','lib/ux-rich','lib/ux-topics','lib/approvals','lib/ux-schema','lib/ux-status','lib/schema-init'],
 transportProbeSources:['endpoints/dotTransportProbe'],
 uxInitializeSources:['lib/schema-init','lib/approvals','lib/ux-schema','lib/ux-status','endpoints/dotInitializeUx'],
 nativeSources:['tasks/dotRecover','lib/delivery-recovery','lib/owner-commands','lib/delivery-continuation','lib/delivery-state','lib/delivery-notice','endpoints/dotDeliveryControl','lib/ux-control','endpoints/dotUxControl','lib/ux-rich','lib/ux-topics','lib/approvals','lib/ux-schema','lib/ux-status','endpoints/dotInitializeUx','lib/schema-init','lib/dotBridge','endpoints/dotBridge','lib/dotIngress','handlers/message','handlers/callback_query','endpoints/dotIngress','lib/dotRelay','endpoints/dotRelay'],
};
const bundles=Object.fromEntries(Object.entries(bundleModules).map(([name,modules])=>[name,Object.fromEntries([...modules,'lib/ux-contract'].map(module=>[module,read(module)]))]));
bundles.uxNativeSources=bundles.nativeSources; // compatibility name, never a historical snapshot
bundles.uxContextGuardSources=bundles.nativeSources;
const pool=Object.fromEntries([...new Set(Object.values(bundles).flatMap(s=>Object.keys(s)))].sort().map(name=>[name,read(name)]));
assert.deepEqual(Object.keys(pool),reviewed.modules);assert.equal(sourceHash(pool),reviewedHash,'reviewed source digest changed');
for(const [bundle,sources] of Object.entries(bundles))for(const [name,source] of Object.entries(sources)){
 assert.ok(!/\bimport\s*\(/.test(source),bundle+': dynamic imports forbidden');
 assert.ok(!/\bcan_stop\s*:\s*(?!false\b)[^,}\s]+/.test(source),bundle+': Stop must remain false or omitted');
 for(const match of source.matchAll(/\b(?:from|import)\s*['"]([^'"]+)['"]/g)){
  const dependency=match[1];if(dependency==='sdk')continue;
  assert.ok(dependency.startsWith('.')&&dependency.endsWith('.js'),bundle+': unsupported import '+dependency);
  const key=new URL(dependency,'file:///'+name+'.js').pathname.slice(1,-3);assert.equal(typeof sources[key],'string',bundle+': missing dependency '+key);
 }
}
const hash=createHash('sha256').update(JSON.stringify(bundles)).digest('hex');
const output='// Generated fixed current-source maps; one source pool, no historical snapshots or credentials.\nconst pool=Object.freeze('+JSON.stringify(pool)+');\nconst select=keys=>Object.freeze(Object.fromEntries(keys.map(key=>[key,pool[key]])));\n'+Object.entries(bundles).map(([k,v])=>'export const '+k+'=select('+JSON.stringify(Object.keys(v))+');').join('\n')+'\nexport const runtimeBundleSha256='+JSON.stringify(hash)+';\n';
writeFileSync(new URL('../lib/serverless-runtime-bundle.mjs',import.meta.url),output);

// The native SDK loads sibling .js modules for local source tests.
writeFileSync(new URL('../serverless/tgcloud/lib/ux-contract.js',import.meta.url),read('lib/ux-contract'));
