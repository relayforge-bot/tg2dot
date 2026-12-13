#!/usr/bin/env python3
"""Build a deterministic, unconfigured tg2dot source ZIP. Never publishes or deploys."""
import argparse
import hashlib
import pathlib
import runpy
import stat
import subprocess
import sys
import tempfile
import zipfile

# Share one file policy with the standalone distribution checker. Run it
# without its CLI entry point or writing Python caches into the source tree.
CHECK = runpy.run_path(str(pathlib.Path(__file__).with_name('check-package.py')))
EXCLUDED = CHECK['FORBIDDEN']
local_file = CHECK['local_file']
ROOT_NAME = 'tg2dot'

def source_files(root):
    files = []
    for p in sorted(root.rglob('*')):
        rel = p.relative_to(root)
        if any(part in EXCLUDED for part in rel.parts):
            continue
        if p.is_symlink():
            raise ValueError(f'Symlink is not distributable: {rel}')
        if not p.is_file():
            continue
        if local_file(p.name):
            raise ValueError(f'Local/runtime file is not distributable: {rel}')
        if rel.as_posix() not in {'SHA256SUMS', 'sender/lib/serverless-runtime-bundle.mjs', 'sender/serverless/tgcloud/lib/ux-contract.js'}:
            files.append((rel.as_posix(), p.read_bytes()))
    return files

def manifest(files):
    return ''.join(f'{hashlib.sha256(data).hexdigest()}  {name}\n' for name, data in files).encode()

def package(root, output):
    root, output = root.resolve(), output.resolve()
    if output.is_relative_to(root):
        raise ValueError('Write release ZIP outside the source tree.')
    if output.exists():
        raise ValueError('Output already exists; choose a new path to preserve the earlier artifact.')
    files = source_files(root)
    files.append(('SHA256SUMS', manifest(files)))
    with tempfile.TemporaryDirectory(prefix='tg2dot-package-') as tmp:
        check = pathlib.Path(tmp)
        for rel, data in files:
            p = check / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_bytes(data)
        subprocess.run([sys.executable, str(check/'tools/check-package.py')], check=True)
    output.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(output, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        for rel, data in sorted(files):
            info = zipfile.ZipInfo(f'{ROOT_NAME}/{rel}', date_time=(2026, 1, 1, 0, 0, 0))
            info.create_system = 3
            info.external_attr = (stat.S_IFREG | 0o644) << 16
            info.compress_type = zipfile.ZIP_DEFLATED
            z.writestr(info, data, compresslevel=9)
    data = output.read_bytes()
    print(f'{len(files)} files; {len(data)} bytes; SHA256 {hashlib.sha256(data).hexdigest()}')
    print(output)

if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('output', type=pathlib.Path)
    args = parser.parse_args()
    try:
        package(pathlib.Path(__file__).resolve().parents[1], args.output)
    except (ValueError, subprocess.CalledProcessError) as exc:
        sys.exit(str(exc))
