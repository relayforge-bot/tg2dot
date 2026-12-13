#!/usr/bin/env python3
"""Check a complete, unconfigured distribution. This script can run alone."""
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
FORBIDDEN = {'.git', 'node_modules', 'dist', '.next', '.wrangler', '.sites-runtime', '.superpowers',
             '__pycache__', '.pytest_cache'}
LOCAL = {'.configured.json', '.install-build.json', '.bootstrap-config.json', '.recovery-configured.json',
         'config.local.json'}
LOCAL_SUFFIXES = ('.onnx', '.onnx.json', '.tar.bz2', '.tar.gz', '.bundle', '.zip', '.ogg', '.wav',
                  '.mp4', '.webm', '.mov', '.m4a', '.mp3', '.log', '.pyc')
DATABASE = re.compile(r'\.(?:db|sqlite|sqlite3)(?:-(?:wal|shm|journal))?$', re.I)
PATTERNS = [r'appgprj_[a-f0-9]{20,}', r'appgdep_[a-f0-9]+', r'asdk_app_sites_[a-f0-9]+',
            r'\b\d{8,12}:AA[A-Za-z0-9_-]{20,}', r'Sentinel_[a-f0-9]+']


def local_file(name):
    return (name in LOCAL or name.startswith('.env') or name.lower().endswith(LOCAL_SUFFIXES)
            or DATABASE.search(name) is not None)


def check(root):
    errors = []
    count = 0
    for path in root.rglob('*'):
        rel = path.relative_to(root)
        if path.is_symlink():
            errors.append(f'{rel}: symlink')
            continue
        if FORBIDDEN.intersection(rel.parts):
            errors.append(f'{rel}: excluded artifact')
            continue
        if not path.is_file():
            continue
        count += 1
        if local_file(path.name):
            errors.append(f'{rel}: runtime/local data')
            continue
        try:
            source = path.read_text(encoding='utf-8')
        except UnicodeError:
            continue
        if any(re.search(pattern, source) for pattern in PATTERNS):
            errors.append(f'{rel}: matched forbidden identity/credential pattern')
    if errors:
        sys.exit('\n'.join(errors))
    print(f'PASS: {count} regular files; no excluded runtime/dependency trees, symlinks or known '
          'identity/credential patterns. Manual review is still required.')


if __name__ == '__main__':
    check(ROOT)
