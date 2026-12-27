"""Build individually fetchable game files for a plain local HTTP server."""
import gzip
import hashlib
import json
from pathlib import Path
import struct
import subprocess
import sys
import zipfile

out = Path(sys.argv[2])
out.mkdir(parents=True, exist_ok=True)

# First opens through the intro logos. Keep individual packs for lazy fallback.
menu = set('''config.ini DIRHD.TXT LOADING/L_UU02.BIN LOADING/L_UU03.BIN
    BOOT.BIN L_UUA.BIN strdb/StrDB_En.sdx LOADING/l_uua_en.hdx I_SHL.BIN PERM.BIN
    SOUNDS/i_perm.SND sHud_en.hdx FMVHUD/M_CINLGL.BIN FMVHUD/S_CINLGL.BIN
    FMVHUD/cinlgl_en.hdx FMVHUD/cinlgl_en.sdx FMVHUD/M_PUBLGL.BIN FMVHUD/S_PUBLGL.BIN
    FMVHUD/publgl_en.hdx FMVHUD/publgl_en.sdx'''.split())


def pack(name, raw):
    # .pack avoids automatic HTTP gzip decoding on static servers.
    data = gzip.compress(raw, compresslevel=6, mtime=0)
    (out / f'{name}.pack').write_bytes(data)
    return [hashlib.sha256(data).hexdigest()[:24], len(data)]


def package(archive):
    index = []
    for item in archive.infolist():
        name = Path(item.filename)
        if name.is_absolute() or '..' in name.parts:
            raise ValueError(name)
        if name.suffix.lower() not in {'.bin', '.hdx', '.sdx', '.snd', '.txt', '.ini', '.wav'}:
            continue
        raw = archive.read(item)
        if name.suffix.lower() == '.wav':
            # Miles streams these by name. Trim IMA block padding before encoding
            # so a looping track or a dialogue cue ends on the original sample.
            if raw[40:44] != b'fact':
                raise ValueError(f'Missing sample count: {name}')
            frames, = struct.unpack_from('<I', raw, 48)
            rate = '128k' if '__MUSIC' in name.parts else '48k'
            raw = subprocess.run([
                'ffmpeg', '-v', 'error', '-i', 'pipe:0', '-af', f'atrim=end_sample={frames}',
                '-c:a', 'libopus', '-b:a', rate, '-bitexact', '-f', 'ogg', 'pipe:1',
            ], input=raw, stdout=subprocess.PIPE, check=True).stdout
        index.append([str(name), len(raw), *pack(len(index), raw)])
    return index


manifest = out / 'index.json'
if not manifest.exists() or any(p.stat().st_mtime_ns > manifest.stat().st_mtime_ns
                                for p in (Path(__file__), Path(sys.argv[1]))):
    with zipfile.ZipFile(sys.argv[1]) as archive:
        manifest.write_text(json.dumps(package(archive), separators=(',', ':')))

startup = {name: pack(name, (out.parent / name).read_bytes()) for name in ('game.wasm', 'image.bin')}
startup['index'] = pack('index', manifest.read_bytes())
# Concatenate in index order so the existing sizes delimit files without a second index.
files = json.loads(manifest.read_bytes())


def group(name, ids):
    return pack(name, b''.join(gzip.decompress((out / f'{i}.pack').read_bytes()) for i in ids))


members = [i for i, entry in enumerate(files) if entry[0] in menu]
startup['menu'] = group('menu', members)
startup['members'] = members
# Bundle short command responses, not story conversations or music.
startup['voices'] = {}
for scene in ('img', 'mrd', 'msi', 'msw'):
    ids = []
    for i, (path, *_) in enumerate(files):
        parts = path.lower().split('/')
        if len(parts) != 4 or parts[:2] != ['sounds', scene] or not parts[3].startswith('v' + scene):
            continue
        if scene != 'img' or int(parts[3][-6:-4]) <= 12:
            ids.append(i)
    startup['voices'][scene] = [*group('voices-' + scene, ids), ids]
startup['movies'] = {p.stem: [hashlib.sha256(p.read_bytes()).hexdigest()[:24], p.stat().st_size]
                     for p in sorted((out.parent / 'movies').glob('*.mp4'))}
(out / 'startup.json').write_text(json.dumps(startup))
