"""Check local preparation using real H.264 and AAC streams, no downloads."""
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[2] / 'sender/scripts/prepare-telegram-video.py'


@unittest.skipUnless(shutil.which('ffmpeg') and shutil.which('ffprobe'), 'local FFmpeg required')
class VideoReplyTests(unittest.TestCase):
    def make_video(self, path, seconds='2'):
        subprocess.run(['ffmpeg','-v','error','-nostdin','-f','lavfi','-i','testsrc2=size=400x240:rate=30',
                        '-f','lavfi','-i','sine=frequency=340','-c:v','libx264','-threads','1',
                        '-c:a','aac','-metadata','title=private video fixture','-t',seconds,str(path)],check=True)

    def test_real_clip_budget_audio_hash_and_exclusive_output(self):
        with tempfile.TemporaryDirectory() as d:
            source, dest = Path(d)/'source.mp4', Path(d)/'video.mp4'
            self.make_video(source)
            cmd = [sys.executable,str(SCRIPT),str(source),str(dest),'--budget','98304']
            response = subprocess.run(cmd,capture_output=True,check=True)
            meta = json.loads(response.stdout)
            self.assertNotIn(b'private',response.stdout)
            self.assertTrue(meta['has_audio'])
            self.assertAlmostEqual(meta['duration_seconds'],2,delta=.15)
            self.assertEqual(meta['mime_type'],'video/mp4')
            data=dest.read_bytes()
            self.assertGreater(len(data),1000)
            self.assertLessEqual(len(data),98304)
            self.assertNotIn(b'private video fixture',data)
            self.assertEqual(meta['sha256'],hashlib.sha256(data).hexdigest())
            self.assertEqual(dest.stat().st_mode&0o777,0o600)
            subprocess.run(['ffmpeg','-v','error','-xerror','-i',str(dest),'-f','null','-'],check=True)
            self.assertNotEqual(subprocess.run(cmd,capture_output=True).returncode,0)
            self.assertEqual(dest.read_bytes(),data)

    def test_invalid_missing_and_out_of_bounds_source(self):
        with tempfile.TemporaryDirectory() as d:
            source, dest = Path(d)/'source.mp4', Path(d)/'output.mp4'
            for content,budget in [(None,1000000),(b'private video fixture',1000000),(b'bad',1048577)]:
                if content:
                    source.write_bytes(content)
                result = subprocess.run([sys.executable,str(SCRIPT),str(source),str(dest),'--budget',str(budget)],
                                        capture_output=True)
                self.assertNotEqual(result.returncode,0)
                self.assertNotIn(b'private',result.stdout+result.stderr)
                self.assertFalse(dest.exists())
                self.assertFalse(json.loads(result.stdout)['ok'])
