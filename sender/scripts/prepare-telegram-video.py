#!/usr/bin/env python3
"""Fit a local video into the tg2dot reply budget. Never uploads or silently truncates."""
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

LIMIT = 1024 * 1024
DEMUXERS = {'.mp4':'mov', '.mov':'mov', '.webm':'matroska'}
DEADLINE = 120


def run(args, deadline):
    return subprocess.run(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          timeout=max(.01, deadline-time.monotonic()), check=True).stdout


def local_input(path):
    return ['-protocol_whitelist', 'file', '-f', DEMUXERS[path.suffix.lower()], '-i', str(path.resolve())]


def probe(path, deadline):
    raw = run(['ffprobe', '-v', 'error', '-show_entries',
               'format=duration:stream=codec_type,codec_name,width,height,duration',
               '-of', 'json', *local_input(path)], deadline)
    info = json.loads(raw)
    streams = info.get('streams', [])
    video = next((s for s in streams if s.get('codec_type') == 'video'), None)
    if not video or not all(0 < video.get(k, 0) <= 4096 for k in ('width','height')):
        raise ValueError('invalid_video_dimensions')
    duration = float(info['format']['duration'])
    if not math.isfinite(duration) or not 0 < duration <= 60.1:
        raise ValueError('video_duration_out_of_range')
    return duration, any(s.get('codec_type') == 'audio' for s in streams), video


def prepare(source, output, budget, screen=False):
    if (not 65536 <= budget <= LIMIT or output.suffix.lower() != '.mp4' or output.exists() or
            source.suffix.lower() not in DEMUXERS or source.is_symlink() or not source.is_file() or
            not 0 < source.stat().st_size <= 128 * LIMIT):
        raise ValueError('invalid_video_request')
    deadline = time.monotonic() + DEADLINE
    duration, audio, _ = probe(source, deadline)
    # Reserve room for the audio, container, key frames and encoder variation.
    target = min(2500000, int((budget-8192)*8*.88/duration) - (48000 if audio else 0))
    with tempfile.TemporaryDirectory(prefix='tg2dot-video-') as tmp:
        dest = Path(tmp)/'reply.mp4'
        for ratio in (1, .7, .48):
            rate = int(target*ratio)
            if rate < 45000:
                break
            edge = 720 if rate >= 650000 else 480 if rate >= 250000 else 320
            if screen:
                edge = 1080  # Preserve UI text by spending fewer frames per second.
            scale = (f"scale='min(iw,{edge})':'min(ih,{edge})':force_original_aspect_ratio=decrease:"
                     "force_divisible_by=2,setsar=1")
            args = ['ffmpeg','-v','error','-xerror','-nostdin','-y','-threads','2',*local_input(source),
                    '-map','0:v:0','-map','0:a:0?','-map_metadata','-1','-map_chapters','-1',
                    '-t','61','-vf',scale,'-fpsmax','12' if screen else '24','-pix_fmt','yuv420p',
                    '-c:v','libx264','-threads','2','-preset','fast','-b:v',str(rate),'-maxrate',str(rate),
                    '-bufsize',str(rate),'-c:a','aac','-ac','1','-b:a','48k','-movflags','+faststart',
                    '-fs',str(budget+65536),str(dest)]
            run(args, deadline)
            if dest.stat().st_size > budget:
                continue
            actual, has_audio, video = probe(dest, deadline)
            if abs(actual-duration) > .20 or has_audio != audio or video['codec_name'] != 'h264':
                raise ValueError('video_conversion_incomplete')
            data = dest.read_bytes()
            with output.open('xb') as file:
                file.write(data)
            return {'ok':True, 'mime_type':'video/mp4', 'size_bytes':len(data),
                    'duration_seconds':round(actual, 2), 'has_audio':audio,
                    'width':video['width'], 'height':video['height'], 'sha256':hashlib.sha256(data).hexdigest()}
    raise ValueError('video_budget_too_small')


if __name__ == '__main__':
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', type=Path, help='local MP4, MOV or WebM up to 60 seconds')
    parser.add_argument('output', type=Path, help='new .mp4 file')
    parser.add_argument('--screen', action='store_true', help='favor resolution for screen recordings')
    parser.add_argument('--budget', type=int, default=LIMIT, help='output bytes, 65536 to 1048576')
    args = parser.parse_args()
    try:
        print(json.dumps(prepare(args.source, args.output, args.budget, args.screen)))
    except (OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError) as error:
        allowed = {'invalid_video_request', 'invalid_video_dimensions', 'video_duration_out_of_range',
                   'video_conversion_incomplete', 'video_budget_too_small'}
        code = str(error) if str(error) in allowed else 'video_preparation_failed'
        print(json.dumps({'ok':False, 'code':code}))
        sys.exit(1)
