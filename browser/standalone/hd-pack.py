"""Generate optional WebGL replacements from the player's local archive."""
from collections import Counter, defaultdict
import hashlib
import io
import json
from pathlib import Path
import re
import struct
import sys
import zipfile

import numpy as np
from PIL import Image, ImageFilter
from safetensors.torch import load_file
import spandrel
import torch


# Actor prefixes, not every a_ asset: wagons, horses and siege equipment
# share the namespace. Alternate costumes and expressions share names.
actors = set('ara foa fob ftap gga ggap kna ljap mea mmbp pea pja pjap rha rhaf rhap sna snap wiap wsap'.split())
weights_sha256 = '4fa0d38905f75ac06eb49a7951b426670021be3018265fd191d2125df9d682f1'
textures_sha256 = '11ae0fdafe0c7cef12b0be71761fd03c6319c787ca678a9120df59e2d66e5607'
browser = Path(__file__).resolve().parents[1]


def textures(archive):
    for entry in archive.infolist():
        if not entry.filename.lower().endswith('.bin'):
            continue
        data = archive.read(entry)
        # Each embedded DDS header follows a fixed-size name and metadata record.
        for match in re.finditer(re.escape(b'DDS |\0\0\0'), data):
            start = match.start()
            name = data[start-76:start-44].split(b'\0')[0].decode('ascii').lower()
            size, = struct.unpack_from('<I', data, start-4)
            image = Image.open(io.BytesIO(data[start:start+size])).convert('RGBA')
            yield entry.filename, name, image


def category(name, image):
    # Preserve data textures, font atlases, controls and animated effects.
    if min(image.size) < 32 or name.startswith(('font', 'cur_', 'e_', 'ame_', 'hand_', 'i_shl_hud')):
        return 'original'
    if re.search(r'shadow|shd|glow|_num_|pallete|_env|emap|refmap|_waves|_water|_cloud|_mist|_fade|_scope', name):
        return 'original'
    if image.getchannel('A').getbbox() is None or not any(lo != hi for lo, hi in image.getextrema()):
        return 'original'
    if '_load_' in name and image.getextrema()[3][0] == 255:
        return 'loading'
    if name.startswith('i_') or 'logo' in name:
        return 'interface'
    if image.getextrema()[3][0] < 255:
        if name == 's_mga_tree':
            return 'canopy'
        if re.search(r'_t_(dogb|birc|oake|scpa)_|_tree|_rdctree|_leaf|_leaves|_bush|'
                     r'_tbranch|_oaka_fola|_rhtree|_pine_|_fern|_branch', name):
            return 'foliage'
        return 'cutout'
    if name.startswith('a_') and name.split('_')[1] in actors and min(image.size) >= 64:
        return 'character'
    if re.search(r'_ter_|_terrain|_grnd|_ground|ape_eng_|ape_scot|_flr', name):
        return 'terrain'
    if 'sky' in name or 'horizon' in name or max(image.size) > 256:
        return 'background'
    return 'world'


# Mixed building atlases also contain wood, doors and roofs. Only tag the
# dedicated masonry and rock sheets from the archive.
stone = set('''m_swe_rock m_uua_r_rock m_mgs_cliff ape_mgs_bricksfull
    m_sib_cas_wala p_mga_castlewn p_mga_castletp p_mga_castlewl p_mga_castleed
    ape_mgs_castle m_mea_rock m_ofa_cas_wala m_sib_tur_wala m_sib_kep_wala
    m_sib_gat_wala ape_m_sib_gat_wala02 ape_m_sib_gat_wala m_sic_kepa
    m_sic_walc m_sid_walc m_sic_cliff m_sic_gata m_sic_wall_target m_sid_wala
    ape_m_sie_wala castlemain m_swb_tw_walc m_swb_tw_walf m_swb_tw_walw
    m_swc_wal_b m_swc_wal_d m_swc_wal_c m_swd_wall_b s_swd_brick m_swd_wall
    m_swg_walc m_swh_castle m_swh_cliff'''.split())


def enhance(image, model, device):
    rgb = torch.from_numpy(np.array(image.convert('RGB'))).permute(2, 0, 1)
    source = rgb.unsqueeze(0).to(device).float() / 255
    with torch.autocast('cuda', enabled=device == 'cuda' and model.architecture.id == 'RGT'):
        result = model(source)
    if not torch.isfinite(result).all():
        raise ValueError('Non-finite model output')
    pixels = result[0].permute(1, 2, 0).mul(255).round().clamp(0, 255).byte().cpu().numpy()
    return Image.fromarray(pixels)


def terrain_detail(base, prediction):
    # Real-ESRGAN smooths dirt and gravel. Transfer just its fine contrast
    # onto the original grain, limiting overshoot around shadows and paths.
    prediction = prediction.resize(base.size, Image.Resampling.LANCZOS)
    smooth = prediction.filter(ImageFilter.GaussianBlur(1.6))
    detail = np.asarray(prediction, dtype=np.int16) - np.asarray(smooth)
    pixels = np.asarray(base) + detail.clip(-20, 20)
    return Image.fromarray(pixels.clip(0, 255).astype(np.uint8))


def foliage(image, canopy):
    # The map packs nine tiny crowns into one sheet. Add fixed clusters at
    # two scales, keeping the original shading and gaps between sprites.
    scale = 4 if canopy else 2
    size = (image.width * scale, image.height * scale)
    enlarged = image.resize(size, Image.Resampling.BICUBIC)
    alpha = enlarged.getchannel('A')
    rgb = enlarged.convert('RGB')
    if canopy:
        rng = np.random.default_rng(42)
        relief = np.zeros((size[1], size[0]), dtype=np.float32)
        for step in (7, 3):
            noise = rng.standard_normal((size[1] // step, size[0] // step), dtype=np.float32)
            layer = np.asarray(Image.fromarray(noise).resize(size, Image.Resampling.BICUBIC))
            relief += layer - np.roll(layer, step // 2, axis=0)
        color = np.asarray(rgb) * (1 + 0.22 * relief.clip(-2, 2)[:, :, None])
        rgb = Image.fromarray(color.clip(0, 255).astype(np.uint8))
        alpha = alpha.point(lambda a: (a - 128) * 1.45 + 128)
    else:
        # Sharpen only inside leaves: filtering straight RGB against transparent
        # black would draw a bright outline around fine twigs.
        sharp = rgb.filter(ImageFilter.UnsharpMask(1.8, 130, 3))
        rgb = Image.composite(sharp, rgb, alpha.filter(ImageFilter.MinFilter(5)))
    # Extend nearby color under zero-alpha pixels for WebGL's linear sampler.
    bleed = enlarged.convert('RGBa').filter(ImageFilter.BoxBlur(2)).convert('RGBA')
    rgb = Image.composite(rgb, bleed.convert('RGB'), alpha.point(lambda a: min(a * 8, 255)))
    rgb.putalpha(alpha)
    return rgb


def upscale(image, kind, models, device):
    if kind in ('canopy', 'foliage'):
        return foliage(image, kind == 'canopy')
    if kind == 'character':
        return enhance(image, models['character'], device)
    width, height = image.width * 2, image.height * 2
    if kind in ('interface', 'cutout'):
        # Pillow resizes RGBA in premultiplied space. Keep coverage independent
        # of the RGB model so transparent silhouettes don't acquire dark halos.
        return image.resize((width, height), Image.Resampling.BICUBIC)
    rgb = image.convert('RGB')
    if kind == 'world' and max(image.size) <= 256 and min(image.size) >= 64:
        return enhance(image, models['world'], device)
    if kind == 'terrain' and max(image.size) <= 256 and min(image.size) >= 64:
        detail = enhance(image, models['world'], device).resize((width, height), Image.Resampling.LANCZOS)
    else:
        detail = rgb.resize((width, height), Image.Resampling.LANCZOS)
        detail = detail.filter(ImageFilter.UnsharpMask(1.2, 50, 3))
        if kind == 'terrain' and max(image.size) > 256:
            detail = terrain_detail(detail, enhance(image, models['character'], device))
    if kind in ('terrain', 'loading'):
        # Adjacent tiles have different resolutions. Fade to the game's
        # bilinear edge samples over four source texels on every side.
        x = np.minimum(np.arange(width), np.arange(width)[::-1])
        y = np.minimum(np.arange(height), np.arange(height)[::-1])
        mask = np.minimum(x, y[:, None]).clip(0, 8) * 255 // 8
        base = rgb.resize((width, height), Image.Resampling.BILINEAR)
        detail = Image.composite(detail, base, Image.fromarray(mask.astype(np.uint8)))
    return detail


@torch.inference_mode()
def build(weights, textures_path):
    if hashlib.sha256(weights.read_bytes()).hexdigest() != weights_sha256:
        raise SystemExit('Expected the official RealESRGAN_x4plus.pth weights')
    if hashlib.sha256(textures_path.read_bytes()).hexdigest() != textures_sha256:
        raise SystemExit('Expected 4xTextures_GTAV_rgt-s.safetensors')
    device = 'cuda' if torch.cuda.is_available() else 'cpu'
    state = torch.load(weights, map_location='cpu', weights_only=True)['params_ema']
    loader = spandrel.ModelLoader()
    models = {'character': loader.load_from_state_dict(state).eval().to(device),
              'world': loader.load_from_state_dict(load_file(textures_path)).eval().to(device)}
    out = browser / 'runtime/Standalone/hd'
    out.mkdir(parents=True, exist_ok=True)
    index = {}
    materials = {'terrain': [], 'stone': []}
    counts = Counter()
    seen = set()
    with zipfile.ZipFile(browser / 'robin.zip') as archive:
        for _, name, image in textures(archive):
            key = hashlib.sha256(image.tobytes()).hexdigest()
            if key in seen:
                continue
            seen.add(key)
            kind = category(name, image)
            counts[kind] += 1
            if kind == 'original':
                continue
            result = upscale(image, kind, models, device)
            encoded = io.BytesIO()
            quality = 86 if kind in ('world', 'terrain', 'loading', 'background') else 94
            result.save(encoded, 'WEBP', quality=quality, lossless=result.mode == 'RGBA', exact=True)
            data = encoded.getvalue()
            digest = hashlib.sha256(data).hexdigest()[:24]
            (out / f'{digest}.webp').write_bytes(data)
            index[key] = digest
            if kind == 'terrain':
                materials['terrain'].append(digest)
            elif kind == 'world' and name in stone:
                materials['stone'].append(digest)
            if len(index) % 100 == 0:
                print(f'{len(index)} textures built', flush=True)
    if not index:
        raise SystemExit('No matching textures found')
    manifest = out / 'index.tmp'
    manifest.write_text(json.dumps({**index, **materials}, sort_keys=True))
    manifest.replace(out / 'index.json')
    print(f'Built {len(index)} textures in {out} using {device}: {dict(counts)}')


def bundle():
    out = browser / 'runtime/Standalone/hd'
    index = json.loads((out / 'index.json').read_text())
    normals = out / 'normals/index.json'
    maps = json.loads(normals.read_text()) if normals.exists() else {}
    # A shared texture must not pull in a different scene's private assets.
    owners = defaultdict(set)
    with zipfile.ZipFile(browser / 'robin.zip') as archive:
        for scene, _, image in textures(archive):
            key = index.get(hashlib.sha256(image.tobytes()).hexdigest())
            if key:
                owners[key].add(scene)
    groups = defaultdict(list)
    for key, scenes in owners.items():
        group = tuple(sorted(scenes))
        groups[group, 'color'].append(f'{key}.webp')
        if key in maps:
            groups[group, 'normal'].append('normals/' + maps[key])

    bundles = {}
    def write_chunk(members, chunk):
        if len(members) < 3:
            return
        digest = hashlib.sha256(chunk).hexdigest()[:24]
        (out / f'{digest}.bundle').write_bytes(chunk)
        bundles[digest] = members

    for (scenes, _), paths in groups.items():
        # Leave large images and sparse character banks individually fetchable.
        if not 3 <= len(paths) <= 64:
            continue
        # The menu uses the entire set. Elsewhere visibility depends on the camera.
        limit = 256_000 if scenes == ('M_MEA.BIN',) else 64_000
        chunk = bytearray()
        members = []
        for path in dict.fromkeys(paths):
            data = (out / path).read_bytes()
            if len(data) > limit:
                continue
            members.append([path, len(data)])
            chunk.extend(data)
            if len(chunk) >= 3 * limit:
                write_chunk(members, chunk)
                chunk, members = bytearray(), []
        write_chunk(members, chunk)
    index['bundles'] = bundles
    manifest = out / 'index.tmp'
    manifest.write_text(json.dumps(index, sort_keys=True))
    manifest.replace(out / 'index.json')
    print(f'Grouped {sum(map(len, bundles.values()))} images into {len(bundles)} bundles')


if __name__ == '__main__':
    if sys.argv[1:] == ['--bundle']:
        bundle()
    else:
        build(Path(sys.argv[1]), Path(sys.argv[2]))
