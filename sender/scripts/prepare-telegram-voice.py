#!/usr/bin/env python3
"""Turn UTF-8 text on stdin or a local WAV into a private Ogg Opus reply."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

MAX_BYTES = 1024 * 1024
RATE = 24000
MAX_SECONDS = 240


def run(command, data=None):
    return subprocess.run(command, input=data, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          check=True, timeout=60).stdout


def speak_library(text, language, output):
    # The optional espeakng-loader wheel also works on hosts without a system
    # executable. Use synchronous retrieval so the library never opens audio.
    import ctypes
    import wave
    try:
        import espeakng_loader as engine
    except ImportError:
        raise ValueError('local_tts_unavailable') from None
    lib = ctypes.CDLL(engine.get_library_path())
    rate = lib.espeak_Initialize(2, 0, engine.get_data_path().encode(), 0)
    if rate <= 0 or lib.espeak_SetVoiceByName(language.encode()) != 0:
        raise ValueError('voice_language_unavailable')
    samples = bytearray()

    @ctypes.CFUNCTYPE(ctypes.c_int, ctypes.POINTER(ctypes.c_short), ctypes.c_int, ctypes.c_void_p)
    def receive(data, count, events):
        if data and count > 0:
            samples.extend(ctypes.string_at(data, 2 * count))
        return int(len(samples) > rate * MAX_SECONDS * 2)

    lib.espeak_SetSynthCallback(receive)
    result = lib.espeak_Synth(text, ctypes.c_size_t(len(text) + 1), 0, 1, 0, 1, None, None)
    if result or not samples or len(samples) > rate * MAX_SECONDS * 2:
        raise ValueError('voice_synthesis_failed')
    with wave.open(str(output), 'wb') as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(rate)
        wav.writeframes(samples)


def synthesize(args, root):
    text = sys.stdin.buffer.read(8193)
    if len(text) > 8192 or not text.strip() or b'\0' in text:
        raise ValueError('invalid_voice_text')
    text = ' '.join(text.decode('utf8').split()).encode('utf8')
    if args.model:
        model = args.model.resolve(strict=True)
        config = Path(str(model) + '.json')
        if model.suffix != '.onnx' or not config.is_file() or not model.is_file():
            raise ValueError('local_model_and_config_required')
        # Explicit local paths only. Do not invoke a model downloader.
        output = root / 'speech.wav'
        run(['piper', '-m', str(model), '-c', str(config), '-f', str(output)], text)
        return output
    if not re.fullmatch('[a-z]{2}(-[a-z]{2})?', args.language):
        raise ValueError('invalid_voice_language')
    engine = shutil.which('espeak-ng') or shutil.which('espeak')
    output = root / 'speech.wav'
    if engine:
        run([engine, '-v', args.language, '-w', str(output), '--stdin'], text)
    else:
        speak_library(text, args.language, output)
    return output


def voice(args):
    if args.output.suffix.lower() != '.ogg':
        raise ValueError('ogg_output_required')
    with tempfile.TemporaryDirectory(prefix='tg2dot-voice-') as work:
        source = args.wav or synthesize(args, Path(work))
        if not source.is_file() or source.stat().st_size > 64 * MAX_BYTES:
            raise ValueError('invalid_voice_source')
        # Decode one sample past the duration limit to detect overflow.
        ff = ['ffmpeg', '-v', 'error', '-nostdin', '-protocol_whitelist', 'file,pipe']
        pcm = run(ff + ['-f', 'wav', '-i', str(source.resolve()), '-map', '0:a:0', '-t',
                        str(MAX_SECONDS + 1/RATE), '-ac', '1', '-ar', str(RATE), '-f', 's16le', '-'])
        if not pcm or len(pcm) > MAX_SECONDS * RATE * 2:
            raise ValueError('voice_duration_invalid')
        audio = run(ff + ['-f', 's16le', '-ar', str(RATE), '-ac', '1', '-i', 'pipe:0',
                          '-c:a', 'libopus', '-application', 'voip', '-b:a', '24k',
                          '-map_metadata', '-1', '-f', 'ogg', '-'], pcm)
        if not audio.startswith(b'OggS') or b'OpusHead' not in audio[:128] or len(audio) > MAX_BYTES:
            raise ValueError('voice_encoding_invalid')
        with args.output.open('xb') as output:
            output.write(audio)
        return {'ok': True, 'mime_type': 'audio/ogg', 'size_bytes': len(audio),
                'duration_seconds': round(len(pcm) / (RATE * 2), 2), 'sha256': hashlib.sha256(audio).hexdigest()}


if __name__ == '__main__':
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('output', type=Path)
    inputs = parser.add_mutually_exclusive_group()
    inputs.add_argument('--wav', type=Path, help='existing local WAV, no TTS')
    inputs.add_argument('--model', type=Path, help='local Piper .onnx next to its .onnx.json')
    inputs.add_argument('--language', default='ru', help='eSpeak NG language (default ru)')
    args = parser.parse_args()
    try:
        print(json.dumps(voice(args)))
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        code = str(error) if type(error) is ValueError else 'voice_preparation_failed'
        print(json.dumps({'ok': False, 'code': code}))
        sys.exit(1)
