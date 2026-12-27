import {cached, waitForPacks} from './assets.js';

const root = './runtime/Standalone/hd/';

export async function textureUrls(signal) {
  async function index(path) {
    const response = await fetch(root + path, {signal, priority:'low'});
    if (response.status === 404) return {};
    if (!response.ok) throw Error('Cannot read texture index.');
    return response.json();
  }
  const files = await index('index.json');
  const normals = await index('normals/index.json');
  const paths = new Set(Object.values(files).filter(id => typeof id === 'string').map(id => `${id}.webp`));
  for (const file of Object.values(normals)) paths.add('normals/' + file);
  for (const [hash, members] of Object.entries(files.bundles || {})) {
    for (const [path] of members) paths.delete(path);
    paths.add(`${hash}.bundle`);
  }
  return Array.from(paths, path => root + path);
}

// Pack grass blades, gravel and stone in RGB so mixed terrain needs only
// one lookup per scale. Wrap strokes across the tile before mip filtering.
function detailTile() {
  let seed = 1;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  const pixels = new Uint8ClampedArray(256 * 256 * 3);
  for (let i = 0; i < pixels.length; i += 3) {
    pixels[i] = pixels[i + 1] = 128;
    pixels[i + 2] = random() * 255;
  }
  const at = (x, y) => ((Math.floor(y) & 255) * 256 + (Math.floor(x) & 255)) * 3;
  for (let i = 0; i < 18000; i++) {
    const x = random() * 256, y = random() * 256;
    const slope = random() * 2 - 1, length = 3 + random() * 5;
    const light = random() * 280 - 140;
    for (let j = 0; j < length; j++) {
      pixels[at(x + j * slope, y + j)] += light * (1 - j / length);
    }
  }
  for (let i = 0; i < 5000; i++) {
    const x = random() * 256, y = random() * 256;
    const radius = 1 + random() * 1.6, tone = random() * 170 - 85;
    for (let v = -2; v <= 2; v++) for (let u = -2; u <= 2; u++) {
      if (u*u + v*v <= radius*radius) pixels[at(x + u, y + v) + 1] = 128 + tone - v * 35;
    }
  }
  return new Uint8Array(pixels.buffer);
}

export function texturePack(cinematic = false) {
  const manifest = path => fetch(root + path, {cache:'no-cache'})
    .then(response => response.ok ? response.json() : null)
    .catch(() => null);
  const slices = new Map();
  const index = manifest('index.json').then(files => {
    for (const [hash, members] of Object.entries(files?.bundles || {})) {
      const bundle = {path:`${hash}.bundle`, size:0};
      for (const [path, size] of members) {
        slices.set(path, {bundle, offset:bundle.size, size});
        bundle.size += size;
      }
    }
    return files;
  });
  const normalIndex = cinematic && manifest('normals/index.json');
  const pending = new WeakMap();
  const replaced = new WeakSet();
  const materials = new WeakMap();
  const normals = new WeakMap();

  // A frame can bind dozens of textures. Reserve network capacity for
  // game files until each image body has finished, not just its headers.
  const queue = [];
  let slots = 2;
  async function download(path) {
    const hit = await cached(root + path);
    if (hit) return hit.blob();
    if (slots) slots--;
    else await new Promise(resolve => queue.push(resolve));
    try {
      await waitForPacks();
      const response = await fetch(root + path, {cache:'force-cache', priority:'low'});
      return response.ok ? await response.blob() : null;
    } finally {
      if (queue.length) queue.shift()();
      else slots++;
    }
  }

  async function load(path) {
    const slice = slices.get(path);
    let image;
    if (slice) {
      const {bundle, offset, size} = slice;
      // Share concurrent requests. Leave long-term storage to the HTTP cache.
      bundle.request ??= download(bundle.path).catch(() => null)
        .finally(() => { bundle.request = null; });
      const data = await bundle.request;
      if (data?.size === bundle.size) image = data.slice(offset, offset + size, 'image/webp');
    }
    image ??= await download(path);
    if (!image) return null;
    return createImageBitmap(image, {
      colorSpaceConversion:'none', premultiplyAlpha:'none'
    });
  }

  async function replace(gl, texture, entry) {
    const [files, hash] = await Promise.all([index, entry.hash]);
    if (!files || !hash || pending.get(texture) !== entry) return;
    const textureHash = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
    // The campaign's moving wave layer is deliberately excluded from upscaling.
    if (cinematic && textureHash === '37aa5efc4f01012270e9064a7987fc851e7de016b7d4586a6a7ca4d8d7e4ce77') {
      materials.set(texture, 3);
      return;
    }
    const id = files[textureHash];
    if (!id) return;
    const image = await load(`${id}.webp`);
    if (!image) return;
    try {
      // The scene may have released or rewritten this resource during the fetch.
      const scale = image.width / entry.width;
      if (pending.get(texture) !== entry || !gl.isTexture(texture) ||
          (scale !== 2 && scale !== 4) || image.height !== entry.height * scale) return;
      const previous = gl.getParameter(gl.TEXTURE_BINDING_2D);
      try {
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, image);
        // Allow mip-filtered draws to shrink back to the original resolution.
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, Math.log2(scale));
        gl.generateMipmap(gl.TEXTURE_2D);
        replaced.add(texture);
        if (files.terrain?.includes(id)) materials.set(texture, 1);
        else if (files.stone?.includes(id)) materials.set(texture, 2);
      } finally {
        gl.bindTexture(gl.TEXTURE_2D, previous);
      }
    } finally {
      image.close();
    }
    if (!cinematic || !materials.has(texture)) return;
    const file = (await normalIndex)?.[id];
    if (!file) return;
    const normal = await load(`normals/${file}`);
    if (!normal) return;
    try {
      if (pending.get(texture) !== entry || !gl.isTexture(texture)) return;
      const previous = gl.getParameter(gl.TEXTURE_BINDING_2D);
      const map = gl.createTexture();
      try {
        gl.bindTexture(gl.TEXTURE_2D, map);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, normal);
        gl.generateMipmap(gl.TEXTURE_2D);
        normals.set(texture, map);
      } finally {
        gl.bindTexture(gl.TEXTURE_2D, previous);
      }
    } finally {
      normal.close();
    }
  }

  return {
    detailTile,
    material: texture => materials.get(texture) || 0,
    normal: texture => normals.get(texture),
    // Web Crypto snapshots the bytes before the WASM upload buffer is freed.
    upload(texture, components, chain, pixels) {
      const [width, height] = chain;
      if (components === 4 && chain.length === 4 && Math.min(width, height) >= 32 &&
          Math.max(width, height) <= 512 && crypto.subtle) {
        const hash = crypto.subtle.digest('SHA-256', pixels).catch(() => null);
        pending.set(texture, {width, height, hash});
      }
    },
    bind(gl, texture) {
      const entry = pending.get(texture);
      if (!entry || entry.loading) return;
      entry.loading = true;
      return replace(gl, texture, entry).catch(error => console.warn('Using original texture:', error))
        .finally(() => { if (pending.get(texture) === entry) pending.delete(texture); });
    },
    // A subsequent guest write must restore the original allocation size.
    rewrite(texture, gl) {
      pending.delete(texture);
      materials.delete(texture);
      if (normals.has(texture)) {
        gl.deleteTexture(normals.get(texture));
        normals.delete(texture);
      }
      return replaced.delete(texture);
    }
  };
}
