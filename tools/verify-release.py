#!/usr/bin/env python3
"""Verify a trusted local build or package the current checkout twice and test it. No live service calls."""
import argparse
import hashlib
import json
import pathlib
import stat
import subprocess
import sys
import tempfile
import zipfile


def extract_verified(archive, target):
    with zipfile.ZipFile(archive) as z:
        seen = set()
        if sum(i.file_size for i in z.infolist()) > 100 * 1024 * 1024:
            raise ValueError('Unexpected source archive size')
        if z.testzip() is not None:
            raise ValueError('ZIP CRC failed')
        for i in z.infolist():
            p = pathlib.PurePosixPath(i.filename)
            if len(p.parts) < 2 or i.filename != p.as_posix() or p.is_absolute() or '..' in p.parts or '\\' in i.filename or p.parts[0] != 'tg2dot' or i.filename in seen:
                raise ValueError('Invalid or duplicate archive path')
            if stat.S_ISLNK(i.external_attr >> 16) or i.is_dir():
                raise ValueError('Expected regular source files only')
            seen.add(i.filename)
        z.extractall(target)
    root = target/'tg2dot'
    rows = (root/'SHA256SUMS').read_text().splitlines()
    expected = {}
    for row in rows:
        digest, name = row.split('  ', 1)
        if name in expected:
            raise ValueError('Duplicate checksum entry')
        expected[name] = digest
    actual = {p.relative_to(root).as_posix(): hashlib.sha256(p.read_bytes()).hexdigest()
              for p in root.rglob('*') if p.is_file() and p.relative_to(root).as_posix() != 'SHA256SUMS'}
    if actual != expected:
        raise ValueError('Archive contents do not match SHA256SUMS')
    print(f'PASS: ZIP CRC, safe paths, exact manifest ({len(actual)} source files)', flush=True)
    return root


def verify(archive, tmp, cache):
    root = extract_verified(archive, tmp)
    def run(args, cwd=root):
        print('+ ' + ' '.join(map(str, args)), flush=True)
        subprocess.run(args, cwd=cwd, check=True)
    run([sys.executable, 'tools/check-package.py'])
    run([sys.executable, '-m', 'unittest', 'discover', '-s', 'tools/tests', '-v'])
    run(['node', '--test', 'tools/tests/pre-read-timing.test.mjs'])
    # Verify the unconfigured source against its published pin before configure rehashes it.
    run(['node', 'scripts/build-serverless-bundle.mjs'], root/'sender')
    run(['node', 'tools/demo.mjs'])
    run([sys.executable, 'tools/test-setup.py'])
    config = dict(sender_project_id='appgprj_fixture_sender', receiver_project_id='appgprj_fixture_receiver',
                  receiver_origin='https://Receiver.Example.com:443/', verified_bot_id=200000002,
                  verified_owner_chat_id=200000001, fresh_install_ack=True)
    (root/'config.local.json').write_text(json.dumps(config))
    run([sys.executable, 'tools/configure.py', 'config.local.json'])
    # Deliberately do not configure optional recovery or provision any credentials.
    for component in ('receiver', 'sender'):
        cwd = root/component
        args = ['npm', 'ci', '--ignore-scripts', '--no-audit', '--no-fund']
        if cache:
            args += ['--cache', str(cache)]
        run(args, cwd)
        for command in (['npm', 'run', 'build'], ['npm', 'run', 'validate'], ['npm', 'test']):
            run(command, cwd)
    print('PASS: fresh ZIP configuration, both builds, artifact validation and complete suites; no recovery configured.', flush=True)

if __name__ == '__main__':
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('archive', nargs='?', type=pathlib.Path,
                   help='Trusted source ZIP (default: build and compare two temporary archives)')
    p.add_argument('--cache', type=pathlib.Path, help='Optional npm cache directory')
    a = p.parse_args()
    try:
        with tempfile.TemporaryDirectory(prefix='tg2dot-release-') as d:
            tmp = pathlib.Path(d)
            if a.archive:
                archive = a.archive.resolve()
            else:
                archive, repeat = tmp/'first.zip', tmp/'second.zip'
                for output in (archive, repeat):
                    subprocess.run([sys.executable, str(pathlib.Path(__file__).with_name('package.py')), str(output)], check=True)
                if archive.read_bytes() != repeat.read_bytes():
                    raise ValueError('Source packages differ between builds')
                print('PASS: reproducible source package', flush=True)
            verify(archive, tmp/'checkout', a.cache.resolve() if a.cache else None)
    except (ValueError, subprocess.CalledProcessError) as exc:
        sys.exit(str(exc))
