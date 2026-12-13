#!/usr/bin/env python3
"""Reproduce an interrupted 1.0.0 Sender, match a saved dist, and optionally export its repair.

Only trusted sources from the pinned Git commit are built. No deployment, Sites
or Telegram access, credentials, real chat identifiers or Receiver export.
"""
import argparse
import hashlib
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile

ROOT = pathlib.Path(__file__).resolve().parents[1]
BASE = 'f1bbddc686b315051ed57ba29c6e09124b6e2718'
PATCH = ROOT / 'tools/compat/sender-1.0.patch'
PROBE = 'sender/lib/probe.mjs'
BEFORE = '14d888528db035b2eee7b01955222ad2790a27222b5e85aadbed42ef5e5eda1e'
AFTER = '2445801f0687c67b83758b01e23386d7c2c029f4576ca7420e3a16a6ca6a43e2'


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def fingerprint(root):
    if root.is_symlink() or not root.is_dir():
        raise ValueError('Expected a directory of saved Sender files')
    result = {}
    for path in root.rglob('*'):
        if path.is_symlink() or not (path.is_file() or path.is_dir()):
            raise ValueError('Only regular files and directories are accepted')
        if path.is_file():
            result[path.relative_to(root).as_posix()] = digest(path)
    return result


def check_reference(saved, expected):
    if not expected or fingerprint(saved) != expected:
        raise ValueError('Saved Sender differs from this exact configured 1.0.0 build. Nothing was exported.')


def check_output(saved, output):
    target, source = output.resolve(), saved.resolve()
    if target.is_relative_to(ROOT) or target.is_relative_to(source) or source.is_relative_to(target):
        raise ValueError('Choose a new directory outside the checkout and the saved Sender')
    if output.exists() or output.is_symlink():
        raise ValueError('The output directory already exists')


def check_target(project, origin):
    if not re.fullmatch(r'appgprj_[A-Za-z0-9_-]+', project) or 'REPLACE' in project:
        raise ValueError('Use the exact saved Sender project ID')
    match = re.fullmatch(r'https://([a-z0-9.-]+)(?::([1-9][0-9]{0,4}))?', origin)
    if not match or match[1].endswith('.invalid') or match[2] and (match[2] == '443' or int(match[2]) > 65535):
        raise ValueError('Use the exact canonical HTTPS origin of the corresponding Receiver')
    if not all(re.fullmatch(r'[a-z0-9](?:[a-z0-9-]*[a-z0-9])?', label) for label in match[1].split('.')):
        raise ValueError('Invalid Receiver hostname')


def export(dist, output):
    # Use a private non-existing directory. Only copy files built here, never
    # execute or copy the saved deployment supplied for comparison.
    output.mkdir(mode=0o700)
    try:
        files = fingerprint(dist)
        for name in files:
            (output/name).parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(dist/name, output/name)
        check_reference(output, files)
    except BaseException:
        shutil.rmtree(output)
        raise


def repair(root, saved, project, origin, output):
    def run(*args, cwd=root):
        subprocess.run(args, cwd=cwd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    archive = root.parent/'source.zip'
    run('git', '--no-replace-objects', 'archive', '--format=zip', '-o', archive, BASE, cwd=ROOT)
    with zipfile.ZipFile(archive) as z:
        z.extractall(root)
    # In this commit only Sender project ID and Receiver origin enter Sender's
    # build. All other parameters are fixtures in a disposable checkout. No
    # files from this temporary Receiver or its nonce are used for publication.
    config = dict(sender_project_id=project, receiver_origin=origin,
                  receiver_project_id='appgprj_disposable_unused_receiver',
                  verified_bot_id=200000002, verified_owner_chat_id=200000001, fresh_install_ack=True)
    (root/'config.local.json').write_text(json.dumps(config))
    run(sys.executable, 'tools/configure.py', 'config.local.json')
    sender = root/'sender'
    dist = sender/'dist'
    if digest(root/PROBE) != BEFORE:
        raise ValueError('Unrecognized Sender source before repair')
    run('npm', 'ci', '--ignore-scripts', '--no-audit', '--no-fund', cwd=sender)
    run('npm', 'run', 'build', cwd=sender)
    expected = fingerprint(dist)
    check_reference(saved, expected)
    if output is None:
        return {'matched': True, 'exported': False, 'original_worker_sha256': expected['server/index.js']}

    # Compare the configured source tree immediately before and after applying
    # the patch. The pinned package lock and build scripts may not change.
    original = fingerprint_sources(root)
    run('git', 'apply', '--check', PATCH)
    run('git', 'apply', PATCH)
    if fingerprint_sources(root) != {**original, PROBE: AFTER}:
        raise ValueError('Unexpected changes in the repair')
    run('git', 'apply', '--reverse', '--check', PATCH)
    run('npm', 'run', 'build', cwd=sender)
    run('npm', 'run', 'validate', cwd=sender)
    worker = digest(dist/'server/index.js')
    if worker == expected['server/index.js'] or fingerprint(dist) != {**expected, 'server/index.js': worker}:
        raise ValueError('The repair must change only server/index.js in dist')
    check_reference(saved, expected)
    export(dist, output)
    return {'matched': True, 'exported': True, 'original_worker_sha256': expected['server/index.js'],
            'patched_worker_sha256': worker, 'published': False}


def fingerprint_sources(root):
    result = {}
    for folder, dirs, files in os.walk(root):
        dirs[:] = [d for d in dirs if d not in {'dist', 'node_modules'}]
        for name in files:
            path = pathlib.Path(folder)/name
            result[path.relative_to(root).as_posix()] = digest(path)
    return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('saved_dist', type=pathlib.Path)
    parser.add_argument('sender_project_id')
    parser.add_argument('receiver_origin')
    parser.add_argument('--output', type=pathlib.Path, help='new private directory, default is check only')
    args = parser.parse_args()
    try:
        check_target(args.sender_project_id, args.receiver_origin)
        if args.output is not None:
            check_output(args.saved_dist, args.output)
        if subprocess.run(['git', '--no-replace-objects', 'cat-file', '-e', BASE+'^{commit}'],
                          cwd=ROOT, capture_output=True).returncode:
            sys.exit('Use a Git checkout containing the original 1.0.0 commit '+BASE)
        with tempfile.TemporaryDirectory(prefix='tg2dot-sender-') as tmp:
            result = repair(pathlib.Path(tmp)/'original', args.saved_dist, args.sender_project_id,
                            args.receiver_origin, args.output)
        print(json.dumps(result))
    except (ValueError, OSError) as exc:
        sys.exit(str(exc))
    except subprocess.CalledProcessError as exc:
        sys.exit('Build stopped at '+pathlib.Path(exc.cmd[0]).name+'. Check Git history, Node.js, npm and the patch.')
