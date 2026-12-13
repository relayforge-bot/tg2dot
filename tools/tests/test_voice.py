import hashlib
import json
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest
import wave

SCRIPT = pathlib.Path(__file__).resolve().parents[2] / 'sender/scripts/prepare-telegram-voice.py'


@unittest.skipUnless(shutil.which('ffmpeg'), 'local ffmpeg required')
class VoiceReplyTests(unittest.TestCase):
    def test_wav_to_private_opus_no_overwrite_or_dump(self):
        with tempfile.TemporaryDirectory() as d:
            source = pathlib.Path(d) / 'input.wav'
            output = source.with_suffix('.ogg')
            with wave.open(str(source), 'wb') as stream:
                stream.setnchannels(1)
                stream.setsampwidth(2)
                stream.setframerate(16000)
                stream.writeframes(bytes(32000))
            cmd = [sys.executable, str(SCRIPT), str(output), '--wav', str(source)]
            result = subprocess.run(cmd, capture_output=True, check=True)
            meta = json.loads(result.stdout)
            encoded = output.read_bytes()
            self.assertIn(b'OpusHead', encoded[:128])
            self.assertEqual(meta['duration_seconds'], 1)
            self.assertEqual(meta['sha256'], hashlib.sha256(encoded).hexdigest())
            self.assertEqual(output.stat().st_mode & 0o777, 0o600)
            self.assertNotIn(b'base64', result.stdout)
            self.assertNotEqual(subprocess.run(cmd, capture_output=True).returncode, 0)
            self.assertEqual(output.read_bytes(), encoded)

    def test_invalid_input_is_not_echoed(self):
        with tempfile.TemporaryDirectory() as d:
            for value in (b'private\0text', b'private'*2048, b'private\xff'):
                output = pathlib.Path(d) / 'reply.ogg'
                result = subprocess.run([sys.executable, str(SCRIPT), str(output)], input=value, capture_output=True)
                self.assertNotEqual(result.returncode, 0)
                self.assertNotIn(b'private', result.stdout + result.stderr)
                self.assertFalse(output.exists())
