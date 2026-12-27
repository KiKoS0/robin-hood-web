"""Run after hd-pack.py: python normal-pack.py /path/to/1x-PBRify_NormalV3.pth"""
import hashlib
import io
import json
from pathlib import Path
import sys
import time

import numpy as np
from PIL import Image
import spandrel
import torch
import torch.nn.functional as F


# Kim2091, CC0: https://github.com/Kim2091/PBRify_Remix/tree/main/Models
weights_sha256 = 'b0a18270da765f02eaae3c228203bee0677fc28b2854a562515e4aae9c61223b'
hd = Path(__file__).resolve().parents[1] / 'runtime/Standalone/hd'


def normal_map(image, terrain, model, device):
    rgb = torch.from_numpy(np.array(image.convert('RGB'))).permute(2, 0, 1)
    source = rgb.unsqueeze(0).to(device).float() / 255
    # Terrain borders meet different tiles; masonry can repeat in both axes.
    pad = 24
    padded = F.pad(source, (pad,) * 4, mode='reflect' if terrain else 'circular')
    normal = model(padded)[0, :, pad:-pad, pad:-pad] * 2 - 1
    if not torch.isfinite(normal).all():
        raise ValueError('Non-finite model output')
    # NormalV3 predicts +Y down. Convert to OpenGL tangent space (+Y up).
    normal[1].neg_()
    normal[2].clamp_(min=1 / 255)
    if terrain:
        # Match the eight-pixel blend in hd-pack.py, fading to flat normals.
        x = torch.arange(image.width, device=device)
        y = torch.arange(image.height, device=device)
        edge = torch.minimum(torch.minimum(x, x.flip(0)), torch.minimum(y, y.flip(0))[:, None])
        normal[:2] *= edge.clamp(max=8) / 8
    # reliefLight samples only XY. Round around neutral 128 so flat borders
    # stay flat. Repeating green in blue costs almost nothing in lossless WebP.
    xy = F.normalize(normal, dim=0)[:2]
    xy = (((xy + 1) * 127.5 / 8).round() * 8).clamp(max=255).byte()
    return Image.fromarray(xy[[0, 1, 1]].permute(1, 2, 0).cpu().numpy())


@torch.inference_mode()
def build(weights):
    start = time.perf_counter()
    data = weights.read_bytes()
    if hashlib.sha256(data).hexdigest() != weights_sha256:
        raise SystemExit('Expected the official 1x-PBRify_NormalV3.pth weights')
    state = torch.load(io.BytesIO(data), map_location='cpu', weights_only=True)
    device = 'cuda' if torch.cuda.is_available() else 'cpu'
    model = spandrel.ModelLoader().load_from_state_dict(state).eval().to(device)
    materials = json.loads((hd / 'index.json').read_text())
    terrain = set(materials['terrain'])
    stone = set(materials['stone'])
    if not terrain and not stone:
        raise SystemExit('No HD terrain or stone textures found')
    out = hd / 'normals'
    out.mkdir(exist_ok=True)
    index = {}
    for key in sorted(terrain | stone):
        with Image.open(hd / f'{key}.webp') as image:
            result = normal_map(image, key in terrain, model, device)
        # Lossy WebP subsamples chroma, destroying fine directional detail.
        encoded = io.BytesIO()
        result.save(encoded, 'WEBP', lossless=True, method=4)
        data = encoded.getvalue()
        filename = hashlib.sha256(data).hexdigest()[:24] + '.webp'
        (out / filename).write_bytes(data)
        index[key] = filename
    manifest = out / 'index.tmp'
    manifest.write_text(json.dumps(index, sort_keys=True))
    manifest.replace(out / 'index.json')
    print(f'Built {len(index)} normals ({len(terrain)} terrain, {len(stone)} stone) '
          f'on {device} in {time.perf_counter() - start:.1f}s')


if __name__ == '__main__':
    build(Path(sys.argv[1]))
