import {buildSync} from 'esbuild';
import {fileURLToPath} from 'node:url';

// Resolve the real dependency graph with the same target as build-worker.mjs.
// Manually maintained lists of Worker modules miss transitive imports.
export function workerOptions(contents) {
  const {outputFiles} = buildSync({
    stdin:{contents,resolveDir:fileURLToPath(new URL('../../',import.meta.url))},
    bundle:true,write:false,platform:'browser',format:'esm',target:'es2022',
    external:['node:crypto','node:buffer'],
  });
  return {
    modules:true,script:outputFiles[0].text,compatibilityDate:'2026-05-15',
    compatibilityFlags:['nodejs_compat'],cf:false,
  };
}
