"""Read one inline clip from stdin inside the disposable, networkless media container."""
import base64
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile

MAX_BYTES = 24 * 1024 * 1024
MAX_SECONDS = 120
MAX_FRAMES = 16


def extract(directory, binary='/ffmpeg'):
    source = directory / 'clip'
    args = [binary, '-hide_banner', '-nostdin', '-nostats', '-xerror', '-threads', '2',
            '-protocol_whitelist', 'file', '-format_whitelist', 'mov,matroska,webm,avi',
            '-i', str(source)]
    # Probe without a second executable. ffmpeg exits non-zero without an output.
    probe = subprocess.run(args, capture_output=True, timeout=4, check=False).stderr
    duration = re.search(rb'Duration: (\d+):(\d+):(\d+\.\d+)', probe)
    if not duration or not re.search(rb'Stream #0:\d+[^\n]*: Video:', probe):
        raise ValueError('invalid_video')
    hours, minutes, seconds = map(float, duration.groups())
    length = hours * 3600 + minutes * 60 + seconds
    if not 0 < length <= MAX_SECONDS:
        raise ValueError('video_duration')
    # Select actual frames instead of duplicating low-rate content. Preserve their timestamps.
    interval = max(0.25, length / MAX_FRAMES)
    filters = (f"select='isnan(prev_selected_t)+gte(t-prev_selected_t,{interval})',"
               'scale=768:768:force_original_aspect_ratio=decrease:force_divisible_by=2,showinfo')
    args += ['-filter_threads', '1', '-map', '0:V:0', '-t', str(MAX_SECONDS), '-vf', filters,
             '-fps_mode', 'vfr', '-frames:v', str(MAX_FRAMES), '-threads', '1', '-q:v', '4',
             str(directory / '%02d.jpg')]
    track = directory / 'audio.wav'
    if re.search(rb'Stream #0:\d+[^\n]*: Audio:', probe):
        args += ['-map', '0:a:0', '-t', str(MAX_SECONDS), '-ac', '1', '-ar', '16000',
                 '-c:a', 'pcm_s16le', str(track)]
    log = subprocess.run(args, check=True, capture_output=True, timeout=25).stderr
    times = re.findall(rb'Parsed_showinfo[^\n]*?\bpts_time:\s*([0-9.eE+-]+)', log)
    files = sorted(directory.glob('*.jpg'))
    if not files or len(times) < len(files):
        raise ValueError('no_frames')

    def encode(path):
        return base64.b64encode(path.read_bytes()).decode('ascii')

    return {'frames': [{'time': round(float(t), 3), 'jpeg': encode(file)} for t, file in zip(times, files)],
            'audio': encode(track) if track.exists() else None}


if __name__ == '__main__':
    try:
        with tempfile.TemporaryDirectory() as tmp:
            data = sys.stdin.buffer.read(MAX_BYTES + 1)
            if not data or len(data) > MAX_BYTES:
                raise ValueError('invalid_length')
            (Path(tmp) / 'clip').write_bytes(data)
            print(json.dumps(extract(Path(tmp)), allow_nan=False))
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        print(json.dumps({'event': 'video_decode_failed', 'kind': type(error).__name__}), file=sys.stderr)
        sys.exit(2)
