import {texturePack} from './hd.js';
import {createDevice} from '../d3d8-device.js';

// Run in Chrome on localhost, without game assets or a generated pack.
export async function testTexturePack() {
  const device = createDevice({exclusive:true});
  const {gl, renderer} = device;
  const originalFetch = window.fetch;
  const pixels = new Uint8Array(64 * 64 * 4).fill(255);
  const hash = await crypto.subtle.digest('SHA-256', pixels);
  const key = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
  const red = new OffscreenCanvas(256, 256);
  const ctx = red.getContext('2d');
  ctx.fillStyle = 'red';
  ctx.fillRect(0, 0, 256, 256);
  const image = await red.convertToBlob();
  const texture = renderer.robinTextureCreate(gl, 1);
  const upload = allocated => renderer.robinManagedTextureUpload(gl, texture, gl.RGBA8, 4, allocated,
    new Uint32Array([64, 64, 0, pixels.length]), pixels);
  const check = (x, expected, level=0) => {
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, level);
    const pixel = new Uint8Array(4);
    gl.readPixels(x, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
    if (gl.getError() || String(pixel) !== String(expected)) throw Error(`Unexpected pixel: ${pixel}`);
  };
  try {
    gl.bindFramebuffer(gl.FRAMEBUFFER, gl.createFramebuffer());
    let requests = 0;
    window.fetch = async url => {
      if (url.endsWith('index.json')) return Response.json({[key]:'red', terrain:['red']});
      requests++;
      return new Response(image);
    };
    const pack = renderer.robinHD = texturePack();
    upload(false);
    pixels.fill(0); // WASM can reuse its upload buffer immediately.
    check(0, [255, 255, 255, 255]);
    if (requests) throw Error('Fetched an unused texture');
    await pack.bind(gl, texture);
    await pack.bind(gl, texture);
    if (requests !== 1 || gl.getParameter(gl.TEXTURE_BINDING_2D)) throw Error('Unexpected request or binding');
    check(255, [255, 0, 0, 255]);
    check(63, [255, 0, 0, 255], 2);
    if (pack.material(texture) !== 1) throw Error('Missing terrain detail');
    upload(true);
    if (pack.material(texture)) throw Error('Stale terrain detail after rewrite');
    check(0, [0, 0, 0, 0]);
    check(255, [0, 0, 0, 0]); // Outside the restored 64 × 64 allocation.

    // A 2x cutout must retain unpremultiplied color and partial coverage.
    const cutout = new OffscreenCanvas(128, 128);
    const paint = cutout.getContext('2d');
    paint.fillStyle = 'rgba(0, 255, 0, 0.5)';
    paint.fillRect(0, 0, 128, 128);
    const alpha = await cutout.convertToBlob();
    window.fetch = async url => url.endsWith('index.json') ? Response.json({[key]:'wall', stone:['wall']}) : new Response(alpha);
    const wall = renderer.robinHD = texturePack();
    pixels.fill(255);
    upload(false);
    await wall.bind(gl, texture);
    if (wall.material(texture) !== 2) throw Error('Missing stone detail');
    check(127, [0, 255, 0, 128]);
    upload(true);

    window.fetch = async url => {
      if (url.endsWith('normals/index.json')) return Response.json({red:'relief.webp'});
      if (url.endsWith('index.json')) return Response.json({[key]:'red', terrain:['red']});
      return new Response(image);
    };
    const cinematic = renderer.robinHD = texturePack(true);
    upload(false);
    await cinematic.bind(gl, texture);
    const normal = cinematic.normal(texture);
    if (!gl.isTexture(normal) || normal === texture) throw Error('Missing separate normal texture');
    upload(true);
    if (cinematic.normal(texture) || gl.isTexture(normal)) throw Error('Normal survived guest rewrite');
    window.fetch = async url => url.endsWith('relief.webp') ? new Response(null, {status:404}) : new Response(image);
    upload(false);
    await cinematic.bind(gl, texture);
    check(255, [255, 0, 0, 255]);
    if (cinematic.normal(texture)) throw Error('Missing normal should leave HD color alone');
    upload(true);
    renderer.robinHD = pack;

    pixels.fill(255);
    upload(false);
    window.fetch = async () => {
      pixels.fill(42);
      upload(true); // A late replacement must lose to a guest update.
      return new Response(image);
    };
    await pack.bind(gl, texture);
    check(0, [42, 42, 42, 42]);

    window.fetch = async () => new Response(null, {status:404});
    pixels.fill(255);
    for (const optional of [pack, texturePack()]) {
      renderer.robinHD = optional;
      upload(false);
      await optional.bind(gl, texture);
      check(0, [255, 255, 255, 255]);
    }
    return true;
  } finally {
    window.fetch = originalFetch;
    device.destroy();
  }
}
