// Orthographic light camera in the game's view space. The campaign and
// first-person scenes use very different units, despite identical near planes.
function lightMatrix(sun, distance) {
  const length = Math.hypot(sun[0], sun[1], sun[2]);
  const x = -sun[0]/length, y = -sun[1]/length, z = -sun[2]/length;
  const side = Math.hypot(x,z);
  const u = side ? z/side : 1, v = side ? -x/side : 0;
  const scale = 1 / (distance * Math.max(0.9, 1.5 / Math.abs(sun[3])));
  const depth = 0.25 / distance;
  return new Float32Array([
    u*scale, y*v*scale, x*depth, 0,
    0, side*scale, y*depth, 0,
    v*scale, -y*u*scale, z*depth, 0,
    -distance*v*scale, distance*y*u*scale, -distance*z*depth, 1
  ]);
}

export function createShadowMap(gl) {
  const size = 2048;
  const program = gl.createProgram();
  function attach(type, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, '#version 300 es\n' + source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(shader));
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  attach(gl.VERTEX_SHADER, `
    layout(location=0) in vec3 position;
    layout(location=2) in vec2 uv;
    uniform mat4 lightMatrix, modelView, textureMatrix;
    out vec2 coord;
    void main() {
      gl_Position = lightMatrix * modelView * vec4(position, 1.0);
      coord = (textureMatrix * vec4(uv, 0.0, 1.0)).xy;
    }`);
  attach(gl.FRAGMENT_SHADER, `
    precision highp float;
    in vec2 coord;
    uniform sampler2D image;
    uniform float cutoff;
    void main() {
      if (cutoff >= 0.0 && texture(image, coord).a <= cutoff) discard;
    }`);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program));
  const light = gl.getUniformLocation(program, 'lightMatrix');
  const model = gl.getUniformLocation(program, 'modelView');
  const uv = gl.getUniformLocation(program, 'textureMatrix');
  const cutoff = gl.getUniformLocation(program, 'cutoff');
  const vao = gl.createVertexArray(), target = gl.createFramebuffer(), map = gl.createTexture();
  gl.activeTexture(gl.TEXTURE5);
  gl.bindTexture(gl.TEXTURE_2D, map);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.DEPTH_COMPONENT24, size, size);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.activeTexture(gl.TEXTURE0);
  const previous = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING);
  gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, target);
  gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, map, 0);
  gl.drawBuffers([gl.NONE]);
  gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, previous);
  const clear = new Float32Array([1]);
  const sampler = gl.createSampler();
  gl.samplerParameteri(sampler, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  let early = new Uint32Array(128 * 512), used = 0;
  return {
    matrix: null,
    reset() {
      this.matrix = null;
      used = 0;
    },
    cast(p, resources, sun, hudFocal, distance) {
      let replayed = false;
      if (sun && used) {
        const pending = early.subarray(0, used);
        used = 0;
        replayed = this.cast(pending, resources, sun, hudFocal, distance);
      }
      const f = new Float32Array(p.buffer, p.byteOffset, p.length);
      let started = false;
      for (let i = 0; i < p.length; i += 512) {
        // Only two-sided cutouts: the campaign sky also uses an alpha test.
        const foliage = p[i+9] === 0x142 && p[i+11] === 1 && p[i+23] && p[i+25];
        const lit = p[i+40] && (p[i+9] === 0x112 || p[i+9] === 0x152);
        if (!(lit || foliage) || !p[i+12] || !p[i+30] || f[i+75] !== 1 ||
            Math.abs(f[i+64]) >= hudFocal || (p[i+20] && !p[i+23])) continue;
        // The forest submits static cutouts before the first lit mesh. Keep
        // their transforms until this frame's light is known.
        if (!sun) {
          if (!foliage) continue;
          if (used === early.length) {
            const larger = new Uint32Array(used * 2);
            larger.set(early);
            early = larger;
          }
          early.set(p.subarray(i, i+512), used);
          used += 512;
          continue;
        }
        const vertices = resources.get(p[i+3]), indices = resources.get(p[i+5]), texture = resources.get(p[i+7]);
        if (!vertices || !texture || (!p[i+487] && !indices)) continue;
        if (!started) {
          started = true;
          gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, target);
          gl.useProgram(program);
          gl.bindSampler(0, sampler);
          gl.bindVertexArray(vao);
          gl.enableVertexAttribArray(0);
          gl.enableVertexAttribArray(2);
          gl.viewport(0, 0, size, size);
          gl.disable(gl.CULL_FACE);
          gl.enable(gl.DEPTH_TEST);
          gl.depthRange(0, 1);
          gl.depthFunc(gl.LESS);
          gl.depthMask(true);
          gl.enable(gl.POLYGON_OFFSET_FILL);
          gl.polygonOffset(2, 4);
          if (!this.matrix) {
            gl.clearBufferfv(gl.DEPTH, 0, clear);
            this.matrix = lightMatrix(sun, 2 ** Math.round(Math.log2(Math.max(1, distance))));
            gl.uniformMatrix4fv(light, false, this.matrix);
          }
        }
        gl.uniformMatrix4fv(model, false, f, i+80, 16);
        gl.uniformMatrix4fv(uv, false, f, i+112, 16);
        gl.uniform1f(cutoff, p[i+23] ? p[i+25]/255 : -1);
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.bindBuffer(gl.ARRAY_BUFFER, vertices);
        gl.vertexAttribPointer(0, 3, gl.FLOAT, false, p[i+10], p[i+4]);
        gl.vertexAttribPointer(2, 2, gl.FLOAT, false, p[i+10], p[i+4]+(foliage ? 16 : p[i+9] === 0x112 ? 24 : 28));
        const mode = p[i+1] === 4 ? gl.TRIANGLES : gl.TRIANGLE_STRIP;
        if (p[i+487]) gl.drawArrays(mode, 0, p[i+2]);
        else {
          gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indices);
          gl.drawElements(mode, p[i+2], p[i+8] === 4 ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT, p[i+6]);
        }
      }
      if (started) gl.disable(gl.POLYGON_OFFSET_FILL);
      return started || replayed;
    },
    destroy() {
      gl.deleteVertexArray(vao);
      gl.deleteSampler(sampler);
      gl.deleteProgram(program);
      gl.deleteTexture(map);
      gl.deleteFramebuffer(target);
    }
  };
}
