"""The repair utility treats published files as evidence, never as runnable code."""
import importlib.util
import pathlib
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location('repair', ROOT/'tools/repair-sender.py')
repair = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(repair)


class RepairTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = pathlib.Path(tmp.name)
        self.old = self.root/'saved'
        (self.old/'server').mkdir(parents=True)
        (self.old/'server/index.js').write_text('original')
        self.ref = repair.fingerprint(self.old)

    def test_match_exact_saved_tree_and_do_not_replace_output(self):
        repair.check_reference(self.old, self.ref)
        target = self.root/'patched'
        repair.export(self.old, target)
        self.assertEqual(self.ref, repair.fingerprint(target))
        self.assertEqual(target.stat().st_mode & 0o077, 0)
        with self.assertRaises(FileExistsError):
            repair.export(self.old, target)

    def test_mismatch_symlink_missing_and_extra_are_refused(self):
        worker = self.old/'server/index.js'
        worker.write_bytes(b'changed')
        with self.assertRaises(ValueError):
            repair.check_reference(self.old, self.ref)
        worker.unlink()
        with self.assertRaises(ValueError):
            repair.check_reference(self.old, self.ref)
        other = self.root/'outside'
        other.write_text('original')
        worker.symlink_to(other)
        with self.assertRaises(ValueError):
            repair.check_reference(self.old, self.ref)
        worker.unlink()
        worker.write_text('original')
        (self.old/'extra').write_text('other')
        with self.assertRaises(ValueError):
            repair.check_reference(self.old, self.ref)
        self.assertEqual(other.read_text(), 'original')

    def test_no_output_inside_saved_site_or_checkout(self):
        for output in [self.old/'out', self.old/'server/out', ROOT/'sender/out', self.old, self.root]:
            with self.assertRaises(ValueError):
                repair.check_output(self.old, output)
        repair.check_output(self.old, self.root/'new')

    def test_only_an_independently_given_project_and_canonical_https_origin(self):
        good = 'appgprj_sample'
        repair.check_target(good, 'https://receiver.example.com:8443')
        for origin in ['https://receiver.example.com:443','https://foo.example.com/path','http://example.com',
                       'https://user@receiver.example.com', 'https://receiver.example.invalid',
                       'https://a/b?token=test','https://example.com#test', "https://host.test';"]:
            with self.assertRaises(ValueError):
                repair.check_target(good, origin)
        with self.assertRaises(ValueError):
            repair.check_target('../wrong', 'https://receiver.example.com')
