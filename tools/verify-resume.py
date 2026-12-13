#!/usr/bin/env python3
"""Exercise the targeted Sender repair against the pinned 1.0.0 Git history."""
import hashlib
import json
import pathlib
import shutil
import subprocess
import sys
import tempfile
import zipfile

ROOT = pathlib.Path(__file__).resolve().parents[1]
BASE = 'f1bbddc686b315051ed57ba29c6e09124b6e2718'


def fingerprint(root):
    return {p.relative_to(root).as_posix(): hashlib.sha256(p.read_bytes()).hexdigest()
            for p in root.rglob('*') if p.is_file()}


def verify(root):
    def run(*args, cwd=root):
        subprocess.run(args, check=True, cwd=cwd)

    archive = root.parent/'v1.zip'
    run('git', 'archive', '--format=zip', '-o', archive, BASE, cwd=ROOT)
    with zipfile.ZipFile(archive) as z:
        z.extractall(root)
    # Recreate the old two-stage setup with synthetic values only. Configuration
    # changes its native pin before the repair, and never again afterwards.
    run(sys.executable, 'tools/prepare-bootstrap.py', 'appgprj_fixture_sender')
    config = dict(sender_project_id='appgprj_fixture_sender', receiver_project_id='appgprj_fixture_receiver',
                  receiver_origin='https://receiver.example.com', verified_bot_id=200000002,
                  verified_owner_chat_id=200000001, fresh_install_ack=True)
    (root/'config.local.json').write_text(json.dumps(config))
    run(sys.executable, 'tools/configure.py', 'config.local.json')
    for component in ('receiver', 'sender'):
        run('npm', 'ci', '--ignore-scripts', '--no-audit', '--no-fund', cwd=root/component)
        for task in ('build', 'validate'):
            run('npm', 'run', task, cwd=root/component)
    # The only retained input can be a published dist. Independently build it
    # with the old two-stage workflow, then run the new release's repair CLI.
    saved = root/'sender/dist'
    original = fingerprint(saved)
    command = [sys.executable, ROOT/'tools/repair-sender.py', saved, config['sender_project_id'],
               config['receiver_origin']]
    check = json.loads(subprocess.check_output(command, cwd=root))
    if not check['matched'] or check['exported']:
        raise ValueError('Expected a read-only match of the saved Sender')
    output = root.parent/'repaired'
    report = json.loads(subprocess.check_output([*command, '--output', output], cwd=root))
    if (not report['matched'] or not report['exported'] or report['published']
            or fingerprint(saved) != original
            or fingerprint(output) != {**original, 'server/index.js': report['patched_worker_sha256']}
            or original['server/index.js'] == report['patched_worker_sha256']):
        raise ValueError('Saved Sender changed or repair modified files beyond server/index.js')
    saved.rename(root.parent/'previous')
    output.rename(saved)
    print('PASS: reproduced 1.0.0 from saved dist, original untouched, only server/index.js changed', flush=True)
    test = pathlib.Path('tools/tests/fixtures/paired-install.mjs')
    (root/test).parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(ROOT/test, root/test)
    run('node', '--experimental-vm-modules', '--disable-warning=ExperimentalWarning', test, '-', 'repair-1.0')


if __name__ == '__main__':
    if subprocess.run(['git', 'cat-file', '-e', BASE+'^{commit}'], cwd=ROOT, capture_output=True).returncode:
        sys.exit('Use a Git checkout that includes 1.0.0 at '+BASE+'. No network fetch was attempted.')
    with tempfile.TemporaryDirectory(prefix='tg2dot-resume-') as tmp:
        verify(pathlib.Path(tmp)/'checkout')
