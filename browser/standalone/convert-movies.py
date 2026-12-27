"""Convert the local DivX clips to independently streamable MP4 files."""
from pathlib import Path
import re
import subprocess
import sys
import zipfile

source, out = map(Path, sys.argv[1:])
out.mkdir(parents=True, exist_ok=True)
modified = max(source.stat().st_mtime_ns, Path(__file__).stat().st_mtime_ns)
with zipfile.ZipFile(source) as archive:
    for item in archive.infolist():
        match = re.fullmatch(r'movies/([a-z0-9_]+)\.avi', item.filename.lower())
        if not match:
            continue
        target = out / (match[1] + '.mp4')
        if target.exists() and target.stat().st_mtime_ns >= modified:
            continue
        print('Converting', item.filename, flush=True)
        partial = target.with_suffix('.part.mp4')
        try:
            subprocess.run([
                'ffmpeg', '-v', 'error', '-y', '-i', 'pipe:0',
                '-c:v', 'libx264', '-preset', 'slow', '-crf', '23', '-pix_fmt', 'yuv420p',
                '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', str(partial),
            ], input=archive.read(item), check=True)
            partial.replace(target)
        finally:
            partial.unlink(missing_ok=True)
