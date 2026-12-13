"""Exercise interrupted CLI installs without contacting a registry or platform."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
SENDER = 'appgprj_fixture_sender'
PAIR = ('pair', 'appgprj_fixture_receiver', 'https://receiver.example.com')
BINDING = {'verified_bot_id': 200000002, 'verified_owner_chat_id': 200000001}


class InstallerTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        self.checkout = root / 'checkout'
        skip = shutil.ignore_patterns('node_modules', 'dist', '.git', '.configured.json', '.bootstrap-config.json',
                                      '.install-build.json', 'config.local.json', '.recovery-configured.json',
                                      '.sites-runtime', '.wrangler', '__pycache__')
        shutil.copytree(ROOT, self.checkout, ignore=skip)
        # Fake only the npm tasks here. verify-release.py builds real artifacts
        # and verifies both stages independently from a clean archive.
        fake = root / 'npm'
        fake.write_text('''#!/bin/sh
set -eu
echo "synthetic registry diagnostic" >&2
if [ "$1" = ci ]; then
  [ "$2" = --ignore-scripts ]
  [ "$3" = --no-audit ]
  [ "$4" = --no-fund ]
elif [ "$2" = build ]; then
  node ../tools/check-config.mjs
  mkdir -p dist/server dist/.openai
  cp .openai/hosting.json dist/.openai/
  echo "module" >dist/server/index.js
elif [ "$2" = validate ]; then
  [ -z "${FAIL_TEST_BUILD:-}" ]
else
  exit 99
fi
''')
        fake.chmod(0o700)
        self.env = dict(os.environ, PATH=str(root) + os.pathsep + os.environ['PATH'])

    def cli(self, *args, fail=False, interrupt=False, binding=BINDING):
        env = dict(self.env)
        if interrupt:
            env['FAIL_TEST_BUILD'] = 'yes'
        result = subprocess.run([sys.executable, 'tools/install.py', *args], cwd=self.checkout,
                                text=True, input=json.dumps(binding), env=env, capture_output=True)
        text = result.stdout + result.stderr
        self.assertEqual(result.returncode == 0, not fail, text[:300])
        self.assertNotIn('synthetic registry diagnostic', text)
        self.assertNotIn('appgprj_', text)
        self.assertNotIn('200000001', text)
        marker = self.checkout / '.configured.json'
        if marker.exists():
            self.assertNotIn(json.loads(marker.read_text())['bootstrap_nonce'], text)
        return None if fail else json.loads(result.stdout)

    def test_resume_and_verify_exact_artifacts(self):
        self.assertEqual(self.cli()['phase'], 'unconfigured')
        self.cli(*PAIR, '--fresh-install', fail=True)
        self.cli('build', fail=True)
        self.cli('bootstrap', SENDER, fail=True, interrupt=True)
        self.assertEqual(self.cli()['next_action'], 'build')
        self.cli('bootstrap', 'appgprj_another', fail=True)
        self.assertTrue(self.cli('build')['build_verified'])
        self.assertFalse((self.checkout/'receiver/dist').exists())
        self.cli(*PAIR, fail=True)
        self.assertFalse((self.checkout/'.configured.json').exists())
        self.cli(*PAIR, '--fresh-install', fail=True, interrupt=True)
        self.assertFalse(self.cli()['build_verified'])
        self.assertEqual(self.cli()['phase'], 'configured')
        self.assertFalse((self.checkout/'config.local.json').exists())
        state = (self.checkout/'.configured.json').read_bytes()
        self.assertTrue(self.cli('build')['build_verified'])
        self.cli(*PAIR, '--fresh-install', fail=True)
        self.cli('bootstrap', SENDER, fail=True)
        self.assertEqual((self.checkout/'.configured.json').read_bytes(), state)
        (self.checkout/'sender/dist/server/index.js').write_text('changed')
        self.assertFalse(self.cli()['build_verified'])
        self.assertTrue(self.cli('build')['build_verified'])
        (self.checkout/'docs/AGENT-HANDOFF.md').write_text('changed')
        self.assertFalse(self.cli()['build_verified'])

    def test_pair_requires_verified_private_build(self):
        self.cli('bootstrap', SENDER, fail=True, interrupt=True)
        self.cli(*PAIR, '--fresh-install', fail=True)
        self.assertFalse((self.checkout/'.configured.json').exists())
        self.assertTrue(self.cli('build')['build_verified'])
        (self.checkout/'sender/dist/server/index.js').write_text('changed')
        self.cli(*PAIR, '--fresh-install', fail=True)
        self.assertEqual(self.cli()['phase'], 'bootstrap')
        self.assertTrue(self.cli('build')['build_verified'])
        self.assertEqual(self.cli(*PAIR, '--fresh-install')['phase'], 'configured')

    def test_bad_binding_and_unreadable_state_never_printed(self):
        self.cli('bootstrap', 'appgprj_bad/path', fail=True)
        self.assertEqual(self.cli('bootstrap', SENDER)['phase'], 'bootstrap')
        self.cli('pair', SENDER, *PAIR[2:], '--fresh-install', fail=True)
        for invalid in ({}, {**BINDING, 'token':'unexpected'}, {**BINDING, 'verified_bot_id':False}):
            self.cli(*PAIR, '--fresh-install', fail=True, binding=invalid)
        self.cli('pair', PAIR[1], 'http://localhost/', *PAIR[3:], '--fresh-install', fail=True)
        self.assertEqual(self.cli()['phase'], 'bootstrap')
        (self.checkout/'.bootstrap-config.json').write_text('appgprj_private_unreadable')
        self.cli('status', fail=True)
