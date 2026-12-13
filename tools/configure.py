#!/usr/bin/env python3
"""Configure or resume one fresh local installation. No live API calls."""
import argparse
import hashlib
import json
import os
import pathlib
import re
import secrets
import subprocess
import sys
import urllib.parse

from local_install import lock_installation, write_atomic

ROOT = pathlib.Path(__file__).resolve().parents[1]
STATE = ROOT / '.configured.json'


def source_files(component):
    for base, dirs, files in os.walk(ROOT / component):
        dirs[:] = [d for d in dirs if d not in {'node_modules', 'dist', '.wrangler', '.sites-runtime'}]
        for name in files:
            if not name.startswith('.env'):
                yield pathlib.Path(base) / name


p = argparse.ArgumentParser(description=__doc__)
p.add_argument('config')
source = p.parse_args().config
config = json.load(sys.stdin) if source == '-' else json.loads(pathlib.Path(source).read_text())
expected = {'sender_project_id', 'receiver_project_id', 'receiver_origin', 'verified_bot_id',
            'verified_owner_chat_id', 'fresh_install_ack'}
if set(config) != expected or config['fresh_install_ack'] is not True:
    sys.exit('Expected exact non-secret config and fresh_install_ack=true.')
if config['sender_project_id'] == config['receiver_project_id']:
    sys.exit('Sender and Receiver must be distinct Sites projects.')
for k in ('sender_project_id', 'receiver_project_id'):
    if not isinstance(config[k], str) or not re.fullmatch(r'appgprj_[a-zA-Z0-9_-]+', config[k]) or 'REPLACE' in config[k]:
        sys.exit('Use exact returned Sites project IDs.')
for k in ('verified_bot_id', 'verified_owner_chat_id'):
    if type(config[k]) is not int or not 0 < config[k] <= 9007199254740991 or config[k] in (100000001, 100000002):
        sys.exit('Use verified positive IDs from the new owner binding, not fixtures.')
url = urllib.parse.urlsplit(config['receiver_origin'])
if url.scheme != 'https' or not url.hostname or url.username or url.password or url.query or url.fragment or url.path not in ('', '/') or url.hostname.endswith('.invalid'):
    sys.exit('Expected exact new HTTPS receiver origin, without credentials/path.')
canonical = subprocess.run(['node', '-e', 'console.log(new URL(process.argv[1]).origin)', '--', config['receiver_origin']], capture_output=True, text=True)
if canonical.returncode:
    sys.exit('Invalid Receiver HTTPS origin.')
origin = canonical.stdout.strip()

# Hold the directory lock for the process lifetime, including the final atomic commit.
lock = lock_installation(ROOT)
sender = ROOT / 'sender'
reviewed = sender / 'serverless/reviewed'
receiver = ROOT / 'receiver/worker/index.js'
empty_pin = "const RECEIVER_BOOTSTRAP_SHA256 = '';"
probe = sender / 'lib/probe.mjs'
begin = '  // BEGIN PORTABLE PRIVATE BOOTSTRAP GUARD'
end = '  // END PORTABLE PRIVATE BOOTSTRAP GUARD\n'
bootstrap = ROOT / '.bootstrap-config.json'
if bootstrap.exists():
    prepared = json.loads(bootstrap.read_text())
    if prepared.get('sender_project_id') != config['sender_project_id']:
        sys.exit('Bootstrap Sender project mismatch; refusing rebind.')
    if prepared.get('prepared') is False:
        sys.exit('Finish the interrupted private Sender preparation first.')

if STATE.exists():
    state = json.loads(STATE.read_text())
    if state.get('configured') is not False or state.get('config') != config:
        sys.exit('Already configured or different pending config; refusing rebind/rotation.')
else:
    if receiver.read_text().count(empty_pin) != 1:
        sys.exit('Receiver bootstrap digest already configured or template incomplete.')
    if bootstrap.exists() and (begin not in probe.read_text() or end not in probe.read_text()):
        sys.exit('Missing private Sender bootstrap guard.')
    state = {'configured': False, 'config': config, 'bootstrap_nonce': secrets.token_hex(32),
             'original_pins': {p.name: json.loads(p.read_text())['source_sha256'] for p in reviewed.glob('*.json')}}
    write_atomic(STATE, json.dumps(state) + '\n')

if bootstrap.exists():
    source = probe.read_text()
    if begin in source:
        write_atomic(probe, source[:source.index(begin)] + source[source.index(end) + len(end):])

# Match complete fixture IDs and the exact fixture host. A replay must preserve
# a verified ID or a real origin that happens to contain the template substring.
ids = {'100000001': str(config['verified_owner_chat_id']), '100000002': str(config['verified_bot_id'])}
for component in ('sender', 'receiver'):
    for path in source_files(component):
        try:
            source = path.read_text()
        except UnicodeError:
            continue
        value = re.sub(r'https://receiver\.example\.invalid(?![A-Za-z0-9.:-])', lambda _: origin, source)
        if component == 'receiver' or 'tests' in path.relative_to(ROOT).parts:
            value = re.sub(r'(?<![0-9])10000000[12](?![0-9])', lambda m: ids[m[0]], value)
        if value != source:
            write_atomic(path, value)
    manifest = ROOT / component / '.openai/hosting.json'
    data = json.loads(manifest.read_text())
    data['project_id'] = config[component + '_project_id']
    write_atomic(manifest, json.dumps(data, indent=2) + '\n')

# Reuse the original pins even after a partial prior pass wrote current.json.
for path in reviewed.glob('*.json'):
    data = json.loads(path.read_text())
    old = state['original_pins'][path.name]
    sources = [(name, ((ROOT / 'shared/ux-contract.mjs') if name == 'lib/ux-contract' else (sender / 'serverless/tgcloud' / (name + '.js'))).read_text()) for name in data['modules']]
    digest = hashlib.sha256(json.dumps(sorted(sources), separators=(',', ':'), ensure_ascii=False).encode()).hexdigest()
    data['source_sha256'] = digest
    write_atomic(path, json.dumps(data, ensure_ascii=False, separators=(',', ':')) + '\n')
    for target in source_files('sender'):
        try:
            value = target.read_text()
        except UnicodeError:
            continue
        if old in value:
            write_atomic(target, value.replace(old, digest))

nonce = state['bootstrap_nonce']
pin = hashlib.sha256(nonce.encode('ascii')).hexdigest()
installed_pin = f"const RECEIVER_BOOTSTRAP_SHA256 = '{pin}';"
value = receiver.read_text().replace(empty_pin, installed_pin)
if value.count(installed_pin) != 1:
    sys.exit('Receiver bootstrap digest mismatch; refusing rebind.')
write_atomic(receiver, value)
subprocess.run(['node', 'scripts/build-serverless-bundle.mjs'], cwd=sender, check=True)
write_atomic(STATE, json.dumps({'configured': True, 'fresh_install_only': True, 'bootstrap_nonce': nonce}) + '\n')
print('Fresh local template configured. Receiver nonce is in owner-only .configured.json. Follow docs/SETUP.md.')
