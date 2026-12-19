#!/usr/bin/env python3
"""Linux offline ASR for verified local attachments; never downloads models/files."""
import argparse
import fcntl
import hashlib
import json
import multiprocessing
import os
from pathlib import Path
import re
import signal
import socket
import subprocess
import sys
import tempfile

LIMIT = 10 * 1024 * 1024
RATE = 16000
FORMATS = {'.ogg': 'ogg', '.wav': 'wav', '.mp3': 'mp3', '.m4a': 'mov',
           '.flac': 'flac', '.webm': 'matroska'}


def fail(code):
    raise ValueError(code)


def verified_input(args, destination):
    # Snapshot the verified bytes so decode cannot race replacement of the source.
    with open(args.input, 'rb') as source:
        data = source.read(LIMIT + 1)
    if len(data) > LIMIT or not 0 <= args.size_bytes <= LIMIT:
        fail('attachment_too_large')
    if len(data) != args.size_bytes or hashlib.sha256(data).hexdigest() != args.sha256:
        fail('attachment_integrity_mismatch')
    destination.write_bytes(data)


def verify_model(directory, manifest):
    expected = json.loads(manifest.read_text())
    if not isinstance(expected, dict) or not expected:
        fail('invalid_model_manifest')
    actual = {}
    for path in directory.rglob('*'):
        if path.is_symlink():
            fail('invalid_model_manifest')
        if path.is_file():
            digest = hashlib.sha256()
            with path.open('rb') as source:
                for block in iter(lambda: source.read(1024 * 1024), b''):
                    digest.update(block)
            actual[path.relative_to(directory).as_posix()] = digest.hexdigest()
    if actual != expected:
        fail('model_integrity_mismatch')


def decode(source, destination, duration, input_format):
    # One extra sample detects overflow; never silently transcribe a truncated clip.
    subprocess.run(['ffmpeg', '-nostdin', '-v', 'error', '-protocol_whitelist', 'file,pipe',
                    '-f', input_format, '-i', str(source), '-map', '0:a:0', '-vn',
                    '-t', str(duration + 1 / RATE), '-ac', '1', '-ar', str(RATE),
                    '-f', 'f32le', str(destination)], check=True,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    size = destination.stat().st_size
    if size > duration * RATE * 4:
        fail('decoded_duration_exceeded')
    if size == 0 or size % 4:
        fail('invalid_decoded_audio')


def worker(args):
    os.umask(0o077)
    def no_network(*a, **kw):
        fail('network_disabled')
    socket.socket = no_network
    socket.create_connection = no_network
    root = Path(args.workdir)
    source, pcm = root / 'input', root / 'audio.pcm'
    verified_input(args, source)
    decode(source, pcm, args.max_duration, FORMATS.get(Path(args.input).suffix.lower()) or fail('unsupported_audio_format'))
    verify_model(Path(args.model).resolve(strict=True), Path(args.manifest))
    import numpy as np
    from faster_whisper import WhisperModel
    model = WhisperModel(str(Path(args.model).resolve()), device='cpu', compute_type='int8',
                         local_files_only=True, cpu_threads=2, num_workers=1)
    audio = np.memmap(pcm, dtype='float32', mode='r')
    segments, _ = model.transcribe(audio, beam_size=1)
    text = ''.join(segment.text for segment in segments)
    print(json.dumps({'ok': True, 'text': text, 'duration_seconds': len(audio) / RATE}))


def run_worker(args, output_fd):
    os.setsid()
    os.environ.update(HF_HUB_OFFLINE='1', TRANSFORMERS_OFFLINE='1', HF_DATASETS_OFFLINE='1')
    os.dup2(output_fd, sys.stdout.fileno())
    with open(os.devnull, 'w') as errors:
        os.dup2(errors.fileno(), sys.stderr.fileno())
    try:
        worker(args)
    except Exception as error:
        report_error(error)
        sys.stdout.flush()
        raise SystemExit(1)
    sys.stdout.flush()


def report_error(error):
    code = str(error) if isinstance(error, ValueError) and re.fullmatch('[a-z_]+', str(error)) else 'transcription_failed'
    print(json.dumps({'ok': False, 'code': code}))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('input')
    parser.add_argument('--size-bytes', type=int, required=True)
    parser.add_argument('--sha256', required=True)
    parser.add_argument('--model', required=True)
    parser.add_argument('--manifest', required=True)
    parser.add_argument('--max-duration', type=int, default=1200)
    parser.add_argument('--timeout', type=int, default=300)
    args = parser.parse_args()
    if not 1 <= args.timeout <= 1200 or not 1 <= args.max_duration <= 1200:
        fail('invalid_processing_limit')
    if not re.fullmatch('[a-f0-9]{64}', args.sha256):
        fail('invalid_attachment_hash')
    # A per-user lock spans verification, decoding and inference across invocations.
    lock_path = Path(tempfile.gettempdir()) / f'tg2dot-asr-{os.getuid()}.lock'
    fd = os.open(lock_path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'w') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            fail('transcription_busy')
        with tempfile.TemporaryDirectory(prefix='tg2dot-asr-') as workdir:
            args.workdir = workdir
            with tempfile.TemporaryFile() as output:
                process = multiprocessing.get_context('fork').Process(target=run_worker, args=(args, output.fileno()))
                process.start()
                process.join(args.timeout)
                if process.is_alive():
                    os.killpg(process.pid, signal.SIGKILL)
                    process.join()
                    fail('transcription_timeout')
                output.seek(0)
                result = output.read(1024 * 1024 + 1)
                if len(result) > 1024 * 1024:
                    fail('transcript_too_large')
                if not result:
                    fail('transcription_failed')
                sys.stdout.buffer.write(result)
                if process.exitcode:
                    raise SystemExit(1)


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        report_error(error)
        sys.exit(1)
