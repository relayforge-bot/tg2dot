import hashlib
import importlib.util
import pathlib
import tempfile
import unittest
import zipfile
import stat
import subprocess
import sys

TOOLS = pathlib.Path(__file__).resolve().parents[1]
def module(name, filename):
    spec = importlib.util.spec_from_file_location(name, TOOLS/filename)
    value = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(value)
    return value
pack = module('package', 'package.py')
verify = module('verify_release', 'verify-release.py')

class ReleaseTests(unittest.TestCase):
    def test_configured_source_refused(self):
        for name in ('.install-build.json', 'voice.ogg', 'audio.WAV', 'video.mp4', 'clip.webm', 'camera.MOV', 'audio.mp3', 'clip.m4a',
                     'voice.onnx', 'voice.onnx.json', 'model.tar.bz2', 'local.tar.gz', 'backup.bundle',
                     '.configured.json', '.bootstrap-config.json', '.recovery-configured.json', 'config.local.json', '.env', 'runtime.sqlite', 'runtime.sqlite-wal', 'runtime.sqlite-shm', 'runtime.db-journal', 'runtime.SQLITE3', 'runtime.sqlite3-wal'):
            with self.subTest(name=name), tempfile.TemporaryDirectory() as d:
                root = pathlib.Path(d); (root/name).write_text('private fixture')
                with self.assertRaises(ValueError): pack.source_files(root)

    def test_symlink_refused(self):
        with tempfile.TemporaryDirectory() as d:
            root = pathlib.Path(d); (root/'target').write_text('fixture'); (root/'link').symlink_to(root/'target')
            with self.assertRaises(ValueError): pack.source_files(root)

    def test_dependencies_and_git_are_excluded(self):
        with tempfile.TemporaryDirectory() as d:
            root = pathlib.Path(d)
            for name in ('.git', 'node_modules', 'dist'):
                (root/name).mkdir(); (root/name/'private').write_text('not source')
            (root/'README.md').write_text('source')
            self.assertEqual(pack.source_files(root), [('README.md', b'source')])

    def test_release_regenerates_manifest_and_excludes_local_build_products(self):
        with tempfile.TemporaryDirectory() as d:
            root = pathlib.Path(d)
            for rel in ('SHA256SUMS', 'sender/lib/serverless-runtime-bundle.mjs',
                        'sender/serverless/tgcloud/lib/ux-contract.js', 'shared/ux-contract.mjs'):
                path = root / rel
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text('fixture')
            self.assertEqual(pack.source_files(root), [('shared/ux-contract.mjs', b'fixture')])

    def test_manifest_detects_tampering(self):
        with tempfile.TemporaryDirectory() as d:
            root = pathlib.Path(d); zpath = root/'test.zip'
            with zipfile.ZipFile(zpath, 'w') as z:
                z.writestr('tg2dot/README.md', 'changed')
                z.writestr('tg2dot/SHA256SUMS', pack.manifest([('README.md', b'original')]))
            with self.assertRaisesRegex(ValueError, 'manifest|SHA256SUMS'):
                verify.extract_verified(zpath, root/'out')

    def test_traversal_refused(self):
        with tempfile.TemporaryDirectory() as d:
            root = pathlib.Path(d); zpath = root/'test.zip'
            with zipfile.ZipFile(zpath, 'w') as z: z.writestr('tg2dot/../../escaped', 'x')
            with self.assertRaises(ValueError): verify.extract_verified(zpath, root/'out')
            self.assertFalse((root/'escaped').exists())

    def test_nested_manifest_is_verified(self):
        with tempfile.TemporaryDirectory() as d:
            root = pathlib.Path(d); zpath = root/'test.zip'
            with zipfile.ZipFile(zpath, 'w') as z:
                z.writestr('tg2dot/README.md', 'ok')
                z.writestr('tg2dot/sender/SHA256SUMS', 'unlisted content')
                z.writestr('tg2dot/SHA256SUMS', pack.manifest([('README.md', b'ok')]))
            with self.assertRaises(ValueError): verify.extract_verified(zpath, root/'out')

    def test_path_aliases_refused(self):
        for name in ('tg2dot/./README.md', 'tg2dot//README.md'):
            with self.subTest(name=name), tempfile.TemporaryDirectory() as d:
                root = pathlib.Path(d); zpath = root/'test.zip'
                with zipfile.ZipFile(zpath, 'w') as z:
                    z.writestr(name, 'ok')
                    z.writestr('tg2dot/SHA256SUMS', pack.manifest([('README.md', b'ok')]))
                with self.assertRaises(ValueError): verify.extract_verified(zpath, root/'out')

    def test_archive_symlink_refused(self):
        with tempfile.TemporaryDirectory() as d:
            root = pathlib.Path(d); zpath = root/'test.zip'
            with zipfile.ZipFile(zpath, 'w') as z:
                info = zipfile.ZipInfo('tg2dot/link'); info.create_system = 3
                info.external_attr = (stat.S_IFLNK | 0o777) << 16
                z.writestr(info, '/tmp/elsewhere')
            with self.assertRaises(ValueError): verify.extract_verified(zpath, root/'out')

    def test_packages_are_byte_identical(self):
        with tempfile.TemporaryDirectory() as d:
            base = pathlib.Path(d); root = base/'source'; (root/'tools').mkdir(parents=True)
            (root/'tools/check-package.py').write_bytes((TOOLS/'check-package.py').read_bytes())
            (root/'README.md').write_text('synthetic source')
            (root/'sender').mkdir(); (root/'sender/SHA256SUMS').write_text('nested is ordinary content')
            pack.package(root, base/'a.zip'); pack.package(root, base/'b.zip')
            self.assertEqual((base/'a.zip').read_bytes(), (base/'b.zip').read_bytes())
            extracted = verify.extract_verified(base/'a.zip', base/'out')
            self.assertEqual((extracted/'sender/SHA256SUMS').read_text(), 'nested is ordinary content')

    def test_standalone_scanner_rejects_sqlite_sidecars_and_private_files(self):
        for name in ('runtime.sqlite3', 'runtime.SQLITE-wal', 'runtime.db-shm', 'runtime.db-journal',
                     'demo.MOV', 'clip.OGG', 'model.onnx', 'weights.tar.bz2', 'local.bundle'):
            with self.subTest(name=name), tempfile.TemporaryDirectory() as d:
                root = pathlib.Path(d); (root/'tools').mkdir()
                script = root/'tools/check-package.py'; script.write_bytes((TOOLS/'check-package.py').read_bytes())
                (root/name).write_text('synthetic private state')
                result = subprocess.run([sys.executable, str(script)], capture_output=True)
                self.assertNotEqual(result.returncode, 0)

    def test_duplicate_paths_refused(self):
        with tempfile.TemporaryDirectory() as d:
            root = pathlib.Path(d); zpath = root/'test.zip'
            with zipfile.ZipFile(zpath, 'w') as z:
                z.writestr('tg2dot/README.md', 'x')
                with self.assertWarns(UserWarning): z.writestr('tg2dot/README.md', 'y')
            with self.assertRaises(ValueError): verify.extract_verified(zpath, root/'out')

if __name__ == '__main__': unittest.main()
