#!/usr/bin/env python3
"""Prepare a fresh owner-private Sender bootstrap. No network or credentials."""
import json
import pathlib
import re
import sys

from local_install import lock_installation, write_atomic

root = pathlib.Path(__file__).resolve().parents[1]
if len(sys.argv) != 2 or not re.fullmatch(r'appgprj_[a-zA-Z0-9_-]+', sys.argv[1]) or 'REPLACE' in sys.argv[1]:
    sys.exit('Usage: python3 tools/prepare-bootstrap.py EXACT_NEW_SENDER_PROJECT_ID')
project_id = sys.argv[1]
lock = lock_installation(root)
marker = root / '.bootstrap-config.json'
if (root / '.configured.json').exists():
    sys.exit('Already configured. Refusing to overwrite.')
if marker.exists():
    state = json.loads(marker.read_text())
    if state.get('prepared') is not False or state.get('sender_project_id') != project_id:
        sys.exit('Already prepared or different pending Sender project. Refusing to overwrite.')
else:
    state = {'sender_project_id': project_id, 'owner_private_required': True, 'prepared': False}
    write_atomic(marker, json.dumps(state) + '\n')

probe = root / 'sender/lib/probe.mjs'
source = probe.read_text()
needle = "  if(body.method==='initialize')"
block = """  // BEGIN PORTABLE PRIVATE BOOTSTRAP GUARD
  if(new URL(request.url).pathname==='/mcp-admin')return error(id,-32003,'Private bootstrap only',403);
  const bootstrapTools=new Set(['connector_status','bootstrap_sender_owner','telegram_health','telegram_pair_owner']);
  if(body.method==='events/subscribe'||body.method==='events/unsubscribe')return error(id,-32003,'Private bootstrap only',403);
  if(body.method==='tools/call'&&!bootstrapTools.has(body.params?.name))return error(id,-32003,'Private bootstrap only',403);
  if(body.method==='tools/list'){
    const principal=request.headers.get('oai-authenticated-user-id');
    try{
      const bound=principal&&env.DB&&await owner(env.DB);
      if(bound&&bound.user_id!==principal)return error(id,-32003,'Only the bound Site owner can use this connector',403);
      return rpc(id,{tools:tools.filter(t=>bootstrapTools.has(t.name))});
    }catch(e){return error(id,-32603,failureCode(e));}
  }
  // END PORTABLE PRIVATE BOOTSTRAP GUARD
"""
if block not in source:
    if needle not in source or '// BEGIN PORTABLE PRIVATE BOOTSTRAP GUARD' in source:
        sys.exit('Unexpected Sender source. Inspect before proceeding.')
    write_atomic(probe, source.replace(needle, block + needle, 1))
manifest = root / 'sender/.openai/hosting.json'
data = json.loads(manifest.read_text())
data['project_id'] = project_id
write_atomic(manifest, json.dumps(data, indent=2) + '\n')
state['prepared'] = True
write_atomic(marker, json.dumps(state) + '\n')
print('Sender bootstrap-only prepared. Publish owner-private only.')
