#!/usr/bin/env python3
"""Verify a trusted local build or package the current checkout twice and test it. No live service calls."""
import argparse
import hashlib
import json
import pathlib
import stat
import shutil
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
    def run(args, cwd=root, data=None):
        print('+ ' + ' '.join(map(str, args)), flush=True)
        subprocess.run(args, cwd=cwd, check=True, input=data)
    run([sys.executable, 'tools/check-package.py'])
    run([sys.executable, '-m', 'unittest', 'discover', '-s', 'tools/tests', '-v'])
    run(['node', '--test', 'tools/tests/pre-read-timing.test.mjs'])
    # Verify the unconfigured source against its published pin before configure rehashes it.
    run(['node', 'scripts/build-serverless-bundle.mjs'], root/'sender')
    transcript = subprocess.check_output(['node', 'tools/demo.mjs'], cwd=root, text=True)
    steps = [line for line in transcript.splitlines() if line[:2].isdigit()]
    if len(steps) != 7 or '\n'.join(steps) not in (root/'README.md').read_text(encoding='utf-8'):
        raise ValueError('Offline demo output differs from the README transcript')
    print(transcript, flush=True)
    run([sys.executable, 'tools/test-setup.py'])
    cli = [sys.executable, 'tools/install.py']
    if cache:
        cli += ['--cache', str(cache)]
    def check_phase(expected):
        report = json.loads(subprocess.check_output(cli + ['status'], cwd=root))
        if report['phase'] != expected or not report['build_verified']:
            raise ValueError('Stale or incomplete installation build')
    run(cli + ['bootstrap', 'appgprj_fixture_sender'])
    check_phase('bootstrap')
    # Keep the synthetic Sender database across builds, as Sites does across
    # publications. The configuration handoff is carried only on a private pipe.
    fixture_db = tmp/'fixture.sqlite'
    binding = subprocess.check_output(['node', 'tools/tests/fixtures/bootstrap-handoff.mjs', fixture_db], cwd=root)
    print('PASS: guarded MCP bootstrap, verified owner binding and private handoff', flush=True)
    run(cli + ['pair', 'appgprj_fixture_receiver', 'https://Receiver.Example.com:443/',
               '--fresh-install'], data=binding)
    check_phase('configured')
    # Start both the fresh and interrupted installations from the same verified
    # bootstrap. Neither flow can depend on a second OAuth endpoint.
    resume_db = tmp/'resume.sqlite'
    shutil.copyfile(fixture_db, resume_db)
    for db, scenario in [(fixture_db, 'fresh'), (resume_db, 'resume')]:
        run(['node', '--experimental-vm-modules', '--disable-warning=ExperimentalWarning',
             'tools/tests/fixtures/paired-install.mjs', db, scenario])
    # Deliberately do not configure optional external recovery or provision any credentials.
    for component in ('receiver', 'sender'):
        run(['npm', 'test'], root/component)
    print('PASS: fresh ZIP configuration, both builds, artifact validation and complete suites; no external recovery configured.', flush=True)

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
