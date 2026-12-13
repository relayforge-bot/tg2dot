#!/usr/bin/env python3
"""Build a fresh tg2dot installation in two stages. Never publishes or requests secrets."""
import argparse
import hashlib
import json
import pathlib
import re
import shutil
import subprocess
import sys

from local_install import lock_installation, write_atomic

ROOT = pathlib.Path(__file__).resolve().parents[1]
STAMP = ROOT / '.install-build.json'
PRIVATE = ROOT / '.bootstrap-config.json'
CONFIG = ROOT / '.configured.json'
COMPONENTS = {'bootstrap': ('sender',), 'configured': ('receiver', 'sender')}


def load(path):
    value = json.loads(path.read_text()) if path.is_file() else {}
    if not isinstance(value, dict):
        raise ValueError('Invalid local state')
    return value


def phase():
    for path, flag, complete, pending in (
        (CONFIG, 'configured', 'configured', 'pairing'),
        (PRIVATE, 'prepared', 'bootstrap', 'preparing_sender'),
    ):
        if path.exists():
            value = load(path).get(flag)
            if type(value) is not bool:
                raise ValueError('Invalid local state')
            return complete if value else pending
    return 'unconfigured'


def fingerprint(stage):
    """A stale private Sender must never be mistaken for the configured pair."""
    digest = hashlib.sha256(stage.encode())
    paths = [ROOT / 'shared', ROOT / 'tools/check-config.mjs', ROOT / 'docs/AGENT-HANDOFF.md',
             ROOT / 'sender/serverless/reviewed']
    for component in COMPONENTS[stage]:
        base = ROOT / component
        if not all((base / name).is_file() for name in ('dist/server/index.js', 'dist/.openai/hosting.json')):
            return None
        paths.extend(base / name for name in ('dist', '.openai', 'drizzle', 'worker', 'lib', 'scripts',
                                              'package.json', 'package-lock.json', 'serverless/tgcloud'))
    for base in paths:
        for path in sorted(base.rglob('*')) if base.is_dir() else [base]:
            if path.is_file() and '__pycache__' not in path.parts and not path.name.startswith('.env'):
                digest.update(path.relative_to(ROOT).as_posix().encode() + b'\0')
                digest.update(hashlib.sha256(path.read_bytes()).digest())
    return digest.hexdigest()


def requirements():
    node = shutil.which('node')
    version = subprocess.run([node, '--version'], text=True, capture_output=True).stdout.strip() if node else ''
    major = re.match(r'v(\d+)\.', version)
    return {'node_24_or_later': bool(major and int(major[1]) >= 24),
            'npm': bool(shutil.which('npm')), 'python_3_9_or_later': sys.version_info >= (3, 9)}


def status():
    stage = phase()
    stamp = load(STAMP)
    built = (stage in COMPONENTS and stamp.get('phase') == stage and
             isinstance(stamp.get('sha256'), str) and stamp['sha256'] == fingerprint(stage))
    checks = requirements()
    action = {
        'unconfigured': 'check_sites_and_prepare_private_sender',
        'preparing_sender': 'repeat_bootstrap_with_same_sender',
        'bootstrap': 'check_private_sender_deployment_and_owner_binding' if built else 'build',
        'pairing': 'repeat_pair_with_same_binding',
        'configured': 'check_deployments_and_connector_status' if built else 'build',
    }[stage]
    return {'scope': 'local_only', 'phase': stage, 'checks': checks, 'build_verified': built,
            'next_action': action if all(checks.values()) else 'install_missing_prerequisites'}


def step(command, name, cwd=ROOT, data=None):
    print('→ ' + name, file=sys.stderr, flush=True)
    # Do not forward npm registry details, project bindings or secret-bearing state to chat.
    result = subprocess.run(command, input=data, cwd=cwd, capture_output=True, text=True)
    if result.returncode:
        sys.exit(f'{name} failed. Check docs/SETUP.md and run tools/install.py status before continuing.')


def build(stage, cache):
    if stage not in COMPONENTS:
        sys.exit('Finish bootstrap or pairing before building.')
    lock = lock_installation(ROOT)
    if phase() != stage:
        sys.exit('Local phase changed. Check status.')
    STAMP.unlink(missing_ok=True)
    for component in COMPONENTS[stage]:
        cwd = ROOT / component
        ci = ['npm', 'ci', '--ignore-scripts', '--no-audit', '--no-fund']
        if cache:
            ci += ['--cache', str(cache.resolve())]
        step(ci, component + ' · npm ci', cwd)
        for task in ('build', 'validate'):
            step(['npm', 'run', task], component + ' · ' + task, cwd)
    sha = fingerprint(stage)
    if not sha:
        sys.exit('Build output incomplete. Check dist before continuing.')
    write_atomic(STAMP, json.dumps({'phase': stage, 'sha256': sha}) + '\n')
    # Advisory lock remains held through the status read and is released on exit.


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--cache', type=pathlib.Path, help='optional npm cache')
    commands = parser.add_subparsers(dest='operation')
    commands.add_parser('status', help='read-only local checks (default)')
    bootstrap = commands.add_parser('bootstrap', help='prepare and build the private Sender only')
    bootstrap.add_argument('sender_project_id')
    pair = commands.add_parser('pair', help='read installation_binding from stdin and build both Workers')
    pair.add_argument('receiver_project_id')
    pair.add_argument('receiver_origin')
    pair.add_argument('--fresh-install', action='store_true', required=True,
                      help='no active bridge, native deployment or live migration journal')
    commands.add_parser('build', help='rebuild the current phase without changing the binding')
    args = parser.parse_args()
    if args.operation not in (None, 'status'):
        if not all(requirements().values()):
            sys.exit('Check tools/install.py status for missing local prerequisites.')
        # Serialize CLI operations independently of the root lock used by the child scripts.
        lock = lock_installation(ROOT / 'tools')
        stage = phase()
        if args.operation == 'bootstrap':
            if stage not in ('unconfigured', 'preparing_sender', 'bootstrap'):
                sys.exit('Already pairing or configured. Refusing Sender bootstrap.')
            if stage != 'bootstrap':
                step([sys.executable, 'tools/prepare-bootstrap.py', args.sender_project_id], 'Private Sender')
            if load(PRIVATE).get('sender_project_id') != args.sender_project_id:
                sys.exit('Refusing Sender rebind.')
            stage = 'bootstrap'
        if args.operation == 'pair':
            if stage not in ('bootstrap', 'pairing') or load(PRIVATE).get('prepared') is not True:
                sys.exit('A completed private bootstrap and a fresh pair are required.')
            if stage == 'bootstrap' and not status()['build_verified']:
                sys.exit('Private build missing or changed. Build and verify the private Sender before pairing.')
            if sys.stdin.isatty():
                sys.exit('Supply the private installation_binding as JSON on stdin.')
            raw = sys.stdin.buffer.read(513)
            binding = json.loads(raw) if len(raw) <= 512 else None
            if not isinstance(binding, dict) or set(binding) != {'verified_bot_id', 'verified_owner_chat_id'}:
                sys.exit('Expected only installation_binding with the two verified IDs.')
            binding.update(receiver_project_id=args.receiver_project_id, receiver_origin=args.receiver_origin)
            binding.update(sender_project_id=load(PRIVATE)['sender_project_id'], fresh_install_ack=True)
            step([sys.executable, 'tools/configure.py', '-'], 'Fresh pair', data=json.dumps(binding))
            stage = 'configured'
        build(stage, args.cache)
    print(json.dumps(status(), sort_keys=True))


if __name__ == '__main__':
    try:
        main()
    except (ValueError, OSError, KeyError):
        sys.exit('Could not verify local files. Keep the installation state and inspect it privately.')
