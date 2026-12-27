// Shade the world before the game clears its depth for portraits and UI.
export function createOcclusion(gl, ambient, shadows, mapped, cinematic) {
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
    void main() {
      vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
      gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
    }`);
  attach(gl.FRAGMENT_SHADER, `
    precision highp float;
    uniform highp sampler2D sceneDepth;
    uniform vec2 projection;
    uniform vec4 sun;
    out vec4 color;
    ${cinematic ? `
    uniform sampler2D sceneColor;
    uniform bool grade;
    vec3 highlight(vec2 uv) {
      vec3 c = texture(sceneColor, uv).rgb;
      return max(c - 0.54, 0.0);
    }
    vec3 finishScene(vec2 uv, float z, vec3 c) {
      // The source is already display-referred. Keep the highlight roll-off
      // gentle and leave black letterbox bars untouched.
      vec2 r = vec2(0.003, 0.003) * vec2(textureSize(sceneColor, 0).y) / vec2(textureSize(sceneColor, 0));
      vec3 glow = highlight(uv + r) + highlight(uv - r);
      r.x = -r.x;
      glow += highlight(uv + r) + highlight(uv - r);
      float luma = dot(c, vec3(0.2126, 0.7152, 0.0722));
      c = mix(vec3(luma), c, 0.93);
      c += c * (1.0 - c) * (0.44 * (c - 0.32) + vec3(0.11, 0.025, -0.065));
      c += (1.0 - c) * glow * 0.13;
      // Distance in near-plane units spans orders of magnitude across scenes.
      float haze = smoothstep(4.5, 13.0, -log2(projection.x - z));
      return mix(c, vec3(0.64, 0.73, 0.79), 0.15 * haze * smoothstep(0.0, 0.12, luma));
    }` : ''}
    ${mapped ? `
    uniform highp sampler2DShadow shadowMap;
    uniform mat4 lightMatrix;
    uniform vec3 clip;
    uniform vec4 viewport;
    float mappedShadow(float z) {
      // Undo the game's half-pixel viewport offset and perspective divide.
      vec2 uv = (gl_FragCoord.xy - viewport.xy) / viewport.zw;
      vec2 xy = (uv * 2.0 - 1.0 - clip.yz) / vec2(sun.w, projection.y);
      vec3 view = vec3(xy, 1.0) * (clip.x / (projection.x - z));
      vec3 p = (lightMatrix * vec4(view, 1.0)).xyz * 0.5 + 0.5;
      vec3 edge = min(p, 1.0 - p);
      float fade = smoothstep(0.0, 0.06, min(min(edge.x, edge.y), edge.z));
      vec2 texel = 1.0 / vec2(textureSize(shadowMap, 0));
      p.z -= 0.00018 + 0.00000006 * abs(p.z - 0.5) / (projection.x - z);
      float lit = 0.0;
      for (int i = -1; i <= 1; i++) for (int j = -1; j <= 1; j++)
        lit += texture(shadowMap, p + vec3(vec2(i,j) * texel, 0.0));
      return fade * (1.0 - lit / 9.0) * 0.38;
    }` : ''}

    // Project a view-space ray toward the light. Distances are fractions of
    // the receiver's view depth, so the same trace works at different scales.
    float shadow(vec2 uv, float z, float uncertainty) {
      vec3 light = normalize(sun.xyz);
      vec2 ray = 0.5 * vec2(sun.w, projection.y) * light.xy - (uv - 0.5) * light.z;
      float reach = min(0.16, 0.075 / max(length(ray), 0.001));
      // Stagger samples between neighboring pixels to break up repeated edges
      // behind thin objects. Keep the pattern constant between frames.
      float jitter = fract(52.982 * fract(dot(gl_FragCoord.xy, vec2(0.06711, 0.00584))));
      float blocked = 0.0;
      for (int i = 0; i < 16; i++) {
        float fraction = (float(i) + jitter) / 16.0;
        float distance = fraction * fraction * reach;
        float depth = 1.0 + light.z * distance;
        vec2 sampleUV = uv + ray * (distance / depth);
        vec2 edge = min(sampleUV, 1.0 - sampleUV);
        float visible = smoothstep(0.0, 0.012, min(edge.x, edge.y));
        float other = textureLod(sceneDepth, sampleUV, 0.0).r;
        float gap = depth - (projection.x - z) / (projection.x - other);
        // Reject self-hits and unrelated foreground objects. Fade the end of
        // the ray so casters don't leave a hard cutoff at the tracing limit.
        float hit = smoothstep(0.002, 0.009, gap - uncertainty)
                  * (1.0 - smoothstep(0.05, 0.15, gap));
        blocked = max(blocked, visible * hit * (1.0 - smoothstep(0.5, 1.0, fraction)));
      }
      return blocked * 0.32;
    }

    // For D3D perspective depth z = A + B/d, B cancels in the ratio
    // between two distances. Reject unrelated silhouettes across large gaps.
    float horizon(vec2 uv, float z, float span) {
      float other = texture(sceneDepth, uv).r;
      float dz = (z - other) / (projection.x - other);
      float slope = dz * inversesqrt(dz * dz + span * span);
      return slope * (1.0 - smoothstep(0.035, 0.14, abs(dz)));
    }
    void main() {
      vec2 size = vec2(textureSize(sceneDepth, 0));
      vec2 uv = gl_FragCoord.xy / size;
      float z = texture(sceneDepth, uv).r;
      ${cinematic ? 'vec4 base = texture(sceneColor, uv);' : ''}
      if (z >= 1.0) { color = ${cinematic ? 'base' : 'vec4(0.0)'}; return; }
      // One quantization step of the 24-bit depth buffer can look like a
      // steep ledge on the sky dome. Ignore slopes below that precision.
      float uncertainty = 2.0 / (16777215.0 * (projection.x - z));
      float occlusion = 0.0;
      vec2 direction = vec2(1.0, 0.0);
      if (${ambient}) for (int i = 0; i < 4; i++) {
        for (int j = 0; j < 2; j++) {
          vec2 stepPx = round(direction * size.y * (j == 0 ? 0.004 : 0.012));
          vec2 offset = stepPx / size;
          float span = 2.0 * length(stepPx) / (size.y * projection.y);
          // Opposed samples cancel on a sloping plane.
          float pair = horizon(uv + offset, z, span) + horizon(uv - offset, z, span);
          occlusion += max(pair - 0.06 - uncertainty / span, 0.0);
        }
        direction = mat2(1, 1, -1, 1) * direction * 0.70710678;
      }
      float shade = min(0.42, occlusion * 0.065);
      if (${shadows} && sun.w != 0.0) shade += (1.0 - shade) * shadow(uv, z, uncertainty);
      ${mapped ? 'if (sun.w != 0.0) shade += (1.0 - shade) * mappedShadow(z);' : ''}
      ${cinematic ? `vec3 c = base.rgb * (1.0 - shade);
      color = vec4(grade ? finishScene(uv, z, c) : c, base.a);` : 'color = vec4(0.0, 0.0, 0.0, shade);'}
    }`);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program));
  const projection = gl.getUniformLocation(program, 'projection');
  const sun = gl.getUniformLocation(program, 'sun');
  const matrix = gl.getUniformLocation(program, 'lightMatrix');
  const clip = gl.getUniformLocation(program, 'clip');
  const viewport = gl.getUniformLocation(program, 'viewport');
  const width = gl.drawingBufferWidth, height = gl.drawingBufferHeight;
  const depth = gl.createTexture(), copy = gl.createFramebuffer();
  gl.activeTexture(gl.TEXTURE4);
  gl.bindTexture(gl.TEXTURE_2D, depth);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.DEPTH24_STENCIL8, width, height);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, copy);
  gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.DEPTH_STENCIL_ATTACHMENT, gl.TEXTURE_2D, depth, 0);
  gl.useProgram(program);
  const grade = gl.getUniformLocation(program, 'grade');
  const sceneColor = cinematic && gl.createTexture();
  if (sceneColor) {
    gl.activeTexture(gl.TEXTURE6);
    gl.bindTexture(gl.TEXTURE_2D, sceneColor);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, width, height);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, sceneColor, 0);
    gl.uniform1i(gl.getUniformLocation(program, 'sceneColor'), 6);
    gl.activeTexture(gl.TEXTURE0);
  } else gl.drawBuffers([gl.NONE]);
  gl.uniform1i(gl.getUniformLocation(program, 'sceneDepth'), 4);
  if (mapped) gl.uniform1i(gl.getUniformLocation(program, 'shadowMap'), 5);
  return {
    draw(scene, a, focal, light, lightMatrix, worldClip, grading) {
      // Resolve MSAA and avoid sampling a texture attached to the draw target.
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, scene);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, copy);
      const mask = gl.DEPTH_BUFFER_BIT | (sceneColor ? gl.COLOR_BUFFER_BIT : 0);
      gl.blitFramebuffer(0, 0, width, height, 0, 0, width, height, mask, gl.NEAREST);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, scene);
      gl.useProgram(program);
      gl.uniform2f(projection, a, focal);
      if (lightMatrix) {
        gl.uniformMatrix4fv(matrix, false, lightMatrix);
        gl.uniform3fv(clip, worldClip, 0, 3);
        gl.uniform4fv(viewport, worldClip, 3, 4);
      }
      if (light && (!mapped || lightMatrix)) gl.uniform4fv(sun, light);
      else gl.uniform4f(sun, 0, 0, 0, 0);
      gl.bindVertexArray(null);
      gl.viewport(0, 0, width, height);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.CULL_FACE);
      if (sceneColor) {
        gl.uniform1i(grade, grading);
        gl.disable(gl.BLEND);
      } else {
        gl.enable(gl.BLEND);
        gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ZERO, gl.ONE);
      }
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    },
    destroy() {
      gl.deleteFramebuffer(copy);
      if (sceneColor) gl.deleteTexture(sceneColor);
      gl.deleteTexture(depth);
      gl.deleteProgram(program);
    }
  };
}
