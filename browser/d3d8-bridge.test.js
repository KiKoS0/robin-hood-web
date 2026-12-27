// Runs against the public renderer callback in a real WebGL2 context.
export function testBridge(install) {
  const canvas=document.createElement('canvas');canvas.width=8;canvas.height=8;
  const gl=canvas.getContext('webgl2',{antialias:false,preserveDrawingBuffer:true});
  const m={robinBridgeValidate:true,robinBridgeCanDefer:true};install(m);
  // The game's WebGL adapter pads numeric vertex-buffer allocations. Accept
  // usable oversized stores rather than repeatedly allocating and rejecting.
  const bufferData=gl.bufferData;
  gl.bufferData=function(target,data,...args) {
    return bufferData.call(this,target,target===gl.ARRAY_BUFFER&&typeof data==='number'?data+256:data,...args);
  };
  const vertices=m.robinBufferCreate(gl,84,gl.ARRAY_BUFFER,gl.DYNAMIC_DRAW);
  const indices=m.robinBufferCreate(gl,6,gl.ELEMENT_ARRAY_BUFFER,gl.STATIC_DRAW),texture=gl.createTexture();
  if(!vertices||!indices||gl.getParameter(gl.ARRAY_BUFFER_BINDING)!==null
    ||gl.getParameter(gl.ELEMENT_ARRAY_BUFFER_BINDING)!==null)throw Error('Buffer allocation changed bindings');
  const bytes=new ArrayBuffer(84),f=new Float32Array(bytes),u=new Uint8Array(bytes);
  [[-1,-1],[16,-1],[-1,16]].forEach(([x,y],i)=>{
    f.set([x,y,0,1],i*7);u.fill(255,i*28+16,i*28+20);f.set([0,0],i*7+5);
  });
  gl.bindBuffer(gl.ARRAY_BUFFER,vertices);gl.bufferData(gl.ARRAY_BUFFER,bytes,gl.STATIC_DRAW);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,indices);gl.bufferData(gl.ELEMENT_ARRAY_BUFFER,new Uint16Array([0,1,2]),gl.STATIC_DRAW);
  gl.bindTexture(gl.TEXTURE_2D,texture);gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA8,1,1,0,gl.RGBA,gl.UNSIGNED_BYTE,new Uint8Array([200,100,50,240]));
  const ownedTexture=m.robinTextureCreate(gl,3);
  if(!ownedTexture||gl.getParameter(gl.TEXTURE_BINDING_2D)!==texture)throw Error('Texture creation changed bindings');
  gl.bindTexture(gl.TEXTURE_2D,ownedTexture);
  if(gl.getTexParameter(gl.TEXTURE_2D,gl.TEXTURE_MAX_LEVEL)!==2)throw Error('Texture mip count lost');
  gl.bindTexture(gl.TEXTURE_2D,texture);
  if(!m.robinTextureDelete(gl,ownedTexture)||gl.isTexture(ownedTexture)
    ||m.robinTextureDelete(gl,texture)||gl.getParameter(gl.TEXTURE_BINDING_2D)!==texture)
    throw Error('Texture deletion lost ownership or bindings');
  const baselineVAO=gl.createVertexArray(),baselineBuffer=gl.createBuffer(),baselineSampler=gl.createSampler();
  const packetUnitTexture=gl.createTexture(),packetUnitSampler=gl.createSampler(),unpackBuffer=gl.createBuffer();
  gl.activeTexture(gl.TEXTURE1);gl.bindTexture(gl.TEXTURE_2D,packetUnitTexture);gl.bindSampler(1,packetUnitSampler);
  gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER,unpackBuffer);gl.bufferData(gl.PIXEL_UNPACK_BUFFER,256,gl.STATIC_DRAW);
  const unpackState=[[gl.UNPACK_ALIGNMENT,8],[gl.UNPACK_ROW_LENGTH,7],[gl.UNPACK_SKIP_PIXELS,1],
    [gl.UNPACK_SKIP_ROWS,2],[gl.UNPACK_IMAGE_HEIGHT,19],[gl.UNPACK_SKIP_IMAGES,1],
    [gl.UNPACK_FLIP_Y_WEBGL,1],[gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL,1]];
  for(const [key,value] of unpackState)gl.pixelStorei(key,value);
  gl.bindVertexArray(baselineVAO);gl.bindBuffer(gl.ARRAY_BUFFER,baselineBuffer);
  gl.bindSampler(0,baselineSampler);gl.activeTexture(gl.TEXTURE3);
  gl.viewport(0,0,8,8);gl.clearColor(0,0,0,0);gl.clear(gl.COLOR_BUFFER_BIT);
  const p=new Uint32Array(512),floats=new Float32Array(p.buffer);
  p[0]=3;p[1]=4;p[2]=3;p[9]=0x144;p[10]=28;p[11]=1;p[13]=8;
  p[16]=4;p[17]=8;floats[19]=1;p[26]=p[27]=p[28]=p[29]=1;
  p[49]=0x80402010;p[50]=1;
  const draw=()=>{if(m.robinD3d8Bridge(gl,p,vertices,indices,texture)!==1)throw Error(JSON.stringify(m.robinBridgeStats));};
  draw();p[14]=4;p[50]=0;draw(); // No GL calls between consecutive bridge draws.
  const stateOK=gl.getParameter(gl.VERTEX_ARRAY_BINDING)===baselineVAO
    &&gl.getParameter(gl.ARRAY_BUFFER_BINDING)===baselineBuffer
    &&gl.getParameter(gl.ACTIVE_TEXTURE)===gl.TEXTURE3
    &&gl.getParameter(gl.CURRENT_PROGRAM)===null;
  gl.activeTexture(gl.TEXTURE0);
  if(!stateOK||gl.getParameter(gl.SAMPLER_BINDING)!==baselineSampler||gl.getParameter(gl.TEXTURE_BINDING_2D)!==texture)
    throw Error('Deferred state restoration failed');
  gl.activeTexture(gl.TEXTURE1);
  if(gl.getParameter(gl.TEXTURE_BINDING_2D)!==packetUnitTexture||gl.getParameter(gl.SAMPLER_BINDING)!==packetUnitSampler
    ||gl.getParameter(gl.PIXEL_UNPACK_BUFFER_BINDING)!==unpackBuffer
    ||unpackState.some(([key,value])=>Number(gl.getParameter(key))!==value))
    throw Error('Packet upload changed external texture/unpack state');
  gl.deleteBuffer(unpackBuffer);
  for(const [key] of unpackState)gl.pixelStorei(key,key===gl.UNPACK_ALIGNMENT?4:0);
  gl.activeTexture(gl.TEXTURE0);
  const pixel=(x)=>{const v=new Uint8Array(4);gl.readPixels(x,3,1,1,gl.RGBA,gl.UNSIGNED_BYTE,v);return [...v];};
  const tinted=pixel(1),untinted=pixel(5);
  const check=(actual,expected)=>{if(actual.some((v,i)=>Math.abs(v-expected[i])>1))throw Error(JSON.stringify({actual,expected}));};
  check(tinted,[50,13,3,120]);check(untinted,[200,100,50,240]);
  // Reset must submit deferred users before deleting its private pipeline,
  // preserve application resources/state, and rebuild on the next draw.
  gl.clear(gl.COLOR_BUFFER_BIT);p[14]=0;draw();
  if(!m.robinDeviceReset(gl)||!gl.isBuffer(vertices)||!gl.isTexture(texture)
    ||gl.getParameter(gl.VERTEX_ARRAY_BINDING)!==baselineVAO)
    throw Error('Device reset destroyed application resources/state');
  check(pixel(1),[200,100,50,240]);
  p[14]=4;draw();check(pixel(5),[200,100,50,240]);
  // Non-indexed draws accept no IB and must coexist with indexed draws in
  // the deferred queue without inheriting the previous element binding.
  gl.clear(gl.COLOR_BUFFER_BIT);p[14]=0;p[487]=1;
  if(m.robinD3d8Bridge(gl,p,vertices,null,texture)!==1)throw Error('Non-indexed draw rejected');
  p[14]=4;p[487]=0;draw();
  check(pixel(1),[200,100,50,240]);check(pixel(5),[200,100,50,240]);
  gl.bindBuffer(gl.ARRAY_BUFFER,vertices);
  for(let i=0;i<3;i++)gl.bufferSubData(gl.ARRAY_BUFFER,i*28+19,new Uint8Array([128]));
  for(const [op,alpha] of [[2,240],[3,128],[4,120]]) {
    p[488]=op;draw();check(pixel(5),[200,100,50,alpha]);
  }
  p[488]=0;
  for(let i=0;i<3;i++)gl.bufferSubData(gl.ARRAY_BUFFER,i*28+19,new Uint8Array([255]));
  gl.clear(gl.COLOR_BUFFER_BIT);p[14]=0;p[16]=8;p[50]=1;p[23]=1;p[25]=121;draw();
  const rejected=pixel(3);check(rejected,[0,0,0,0]);
  p[25]=119;draw();const accepted=pixel(3);check(accepted,[50,13,3,120]);
  // Wine may change fixed state between bridge draws. Re-establish the
  // bridge's write mask/scissor settings, then restore Wine's state on exit.
  gl.clear(gl.COLOR_BUFFER_BIT);
  gl.colorMask(false,false,false,false);
  gl.enable(gl.SCISSOR_TEST);gl.scissor(0,0,1,1);
  gl.useProgram(null);gl.bindVertexArray(baselineVAO);
  draw();const afterExternalState=pixel(3);check(afterExternalState,[50,13,3,120]);
  if(gl.getParameter(gl.COLOR_WRITEMASK).some(Boolean)||!gl.isEnabled(gl.SCISSOR_TEST))
    throw Error('External write-mask/scissor state was not restored');
  // Each pair changes a draw capability without intervening Wine GL calls.
  // The right half must not inherit blending/depth/culling from the left.
  gl.colorMask(true,true,true,true);gl.disable(gl.SCISSOR_TEST);
  p[16]=4;p[23]=0;
  const transitions=[];
  for(const [slot,on,expected] of [[20,1,[24,6,1,57]],[30,1,[0,0,0,0]],[11,2,[0,0,0,0]]]) {
    gl.clear(gl.COLOR_BUFFER_BIT);p[13]=1;p[14]=0;p[slot]=on;draw();
    p[14]=4;p[slot]=slot===11?1:0;draw();
    const left=pixel(1),right=pixel(5);
    check(left,expected);check(right,[50,13,3,120]);transitions.push({slot,left,right});
  }
  // Table fog blends RGB only, after texturing. Use an asymmetric fog color
  // and non-unit eye depth to distinguish channel order and the three modes.
  const fogBytes=new ArrayBuffer(72),fogF=new Float32Array(fogBytes),fogU=new Uint8Array(fogBytes);
  const geometry=z=>{
    [[-4,-4],[12,-4],[-4,12]].forEach(([x,y],i)=>{
      fogF.set([x,y,z],i*6);fogU.fill(255,i*24+12,i*24+16);
    });
    gl.bindBuffer(gl.ARRAY_BUFFER,vertices);gl.bufferData(gl.ARRAY_BUFFER,fogBytes,gl.STATIC_DRAW);
  };
  p[9]=0x142;p[10]=24;p[14]=0;p[16]=8;p[13]=8;p[50]=0;
  floats.fill(0,64,128);
  floats[64]=floats[69]=1;floats[74]=.5;floats[75]=1;
  for(const offset of [80,112])for(let i=0;i<16;i+=5)floats[offset+i]=1;
  p[60]=0x07143cb4;floats[61]=1;floats[62]=5;
  const fog=[];
  for(const [mode,z,density,expected] of [
    [3,2,0,[155,90,83,240]], [3,.5,0,[200,100,50,240]], [3,6,0,[20,60,180,240]],
    [1,2,Math.log(2)/2,[110,80,115,240]], [2,2,Math.sqrt(Math.log(2))/2,[110,80,115,240]],
    [0,2,0,[200,100,50,240]]
  ]) {
    geometry(z);p[59]=mode;floats[63]=density;gl.clear(gl.COLOR_BUFFER_BIT);draw();
    const actual=pixel(3);check(actual,expected);fog.push({mode,z,actual});
  }
  // Perspective interpolation must precede the exponential, not interpolate
  // already-fogged vertex colors. At pixel (3,3), screen barycentrics are
  // (0.53125,0.21875,0.25), yielding eye depth 1.6294200849.
  [[-2,-2,1],[24,-8,4],[-18,54,9]].forEach((v,i)=>fogF.set(v,i*6));
  gl.bindBuffer(gl.ARRAY_BUFFER,vertices);gl.bufferData(gl.ARRAY_BUFFER,fogBytes,gl.STATIC_DRAW);
  p[59]=1;floats[63]=Math.log(2)/2;draw();
  const gradientFog=pixel(3);check(gradientFog,[122,83,106,240]);
  geometry(2);
  // Orthographic table fog uses projected depth (.5), not eye-space depth (2).
  floats[75]=0;floats[79]=1;floats[74]=.25;
  p[59]=3;floats[61]=0;floats[62]=2;draw();
  const orthographicFog=pixel(3);check(orthographicFog,[155,90,83,240]);
  // Zero-width linear fog and transformed-vertex fog must fail before drawing.
  floats[61]=floats[62];gl.clear(gl.COLOR_BUFFER_BIT);
  if(m.robinD3d8Bridge(gl,p,vertices,indices,texture)!==0)throw Error('Equal fog endpoints accepted');
  floats[61]=0;p[9]=0x144;
  if(m.robinD3d8Bridge(gl,p,vertices,indices,texture)!==0)throw Error('Transformed fog accepted');
  check(pixel(3),[0,0,0,0]);
  // Values above 65535 and a nonzero index offset catch truncation and byte
  // offset mistakes. Then switch back to 16-bit indices over the same vertices.
  const largeVertices=new Uint8Array(65539*24);
  largeVertices.set(fogU,65536*24);
  gl.bindBuffer(gl.ARRAY_BUFFER,vertices);gl.bufferData(gl.ARRAY_BUFFER,largeVertices,gl.STATIC_DRAW);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,indices);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER,new Uint32Array([0xffffffff,65536,65537,65538]),gl.STATIC_DRAW);
  p[59]=0;p[9]=0x142;p[8]=4;p[6]=4;draw();
  const index32=pixel(3);check(index32,[200,100,50,240]);
  gl.clear(gl.COLOR_BUFFER_BIT);gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,indices);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER,new Uint16Array([0,1,2]),gl.STATIC_DRAW);
  p[8]=2;p[6]=0;p[4]=65536*24;draw();check(pixel(3),index32);
  // Specular is added after texture/tint, without changing alpha. A 60-degree
  // directional light gives a half-angle cosine of sqrt(.75), hence .5625
  // at power 4. Local-viewer results interpolate the three vertex highlights.
  const lit=new Float32Array([-4,-4,2,0,0,-1,0,0, 12,-4,2,0,0,-1,0,0, -4,12,2,0,0,-1,0,0]);
  gl.bindBuffer(gl.ARRAY_BUFFER,vertices);gl.bufferData(gl.ARRAY_BUFFER,lit,gl.STATIC_DRAW);
  p[9]=0x112;p[10]=32;p[4]=0;p[33]=1;p[40]=1;p[50]=1;
  for(let i=0;i<16;i+=5)floats[96+i]=1;
  floats.fill(0,144,392);floats[147]=.5;floats.set([.4,.8,.2,1],152);floats[160]=4;
  floats.set([.5,.25,.75,1],172);floats.set([0,Math.sqrt(.75),-.5,0],184);p[400]=3;
  const specular=[];
  for(const [enabled,local,expected] of [[1,0,[29,29,22,60]],[1,1,[10,10,7,60]],[0,0,[0,0,0,60]]]) {
    p[33]=enabled;p[34]=local;draw();const actual=pixel(3);check(actual,expected);specular.push(actual);
  }
  // Back-facing light must not produce a highlight even at zero power.
  p[33]=1;floats[160]=0;floats[186]=.5;draw();check(pixel(3),[0,0,0,60]);
  // D3D8 still permits a front-facing zero-power highlight. Clamp it at the
  // vertex, then apply fog after addition; neither stage changes alpha.
  floats[186]=-.5;floats.set([4,4,4,1],152);
  p[59]=3;floats[61]=0;floats[62]=1;draw();
  const foggedSpecular=pixel(3);check(foggedSpecular,[138,158,218,60]);
  // More than one submission batch, with no intervening GL calls. Reusing
  // and finally erasing the caller's packet must not change earlier draws.
  canvas.width=260;
  [[-1,-1],[1024,-1],[-1,1024]].forEach(([x,y],i)=>f.set([x,y,0,1],i*7));
  gl.bindBuffer(gl.ARRAY_BUFFER,vertices);gl.bufferData(gl.ARRAY_BUFFER,bytes,gl.STATIC_DRAW);
  p.fill(0);p[0]=3;p[1]=4;p[2]=3;p[9]=0x144;p[10]=28;p[11]=1;p[13]=8;
  p[16]=1;p[17]=8;floats[19]=1;p[26]=p[27]=p[28]=p[29]=1;p[50]=1;
  for(let i=0;i<257;i++) { p[14]=i;p[49]=i%2?0xffffffff:0xff404040;draw(); }
  p.fill(0);
  for(let i=0;i<257;i++)check(pixel(i),i%2?[200,100,50,240]:[50,25,13,240]);
  // Two overlapping transparent draws distinguish submission order. Then
  // mutate the source texture: previously accepted draws must retain its old
  // contents, not the replacement uploaded before their deferred submission.
  gl.clear(gl.COLOR_BUFFER_BIT);
  p[0]=3;p[1]=4;p[2]=3;p[9]=0x144;p[10]=28;p[11]=1;p[13]=8;
  p[16]=4;p[17]=8;floats[19]=1;p[26]=p[27]=p[28]=p[29]=1;p[50]=1;p[20]=1;
  gl.bindTexture(gl.TEXTURE_2D,texture);
  p[49]=0x80ff0000;draw();p[49]=0x800000ff;draw();
  gl.texSubImage2D(gl.TEXTURE_2D,0,0,0,1,1,gl.RGBA,gl.UNSIGNED_BYTE,new Uint8Array([10,20,30,255]));
  p[14]=4;p[20]=0;p[50]=0;draw();
  const orderedBlend=pixel(1),updatedTexture=pixel(5);
  check(orderedBlend,[50,0,24,86]);check(updatedTexture,[10,20,30,255]);
  // Consecutive submissions change both the vertex offset and texture without
  // an external GL call to invalidate cached bindings. The second triangle is
  // red, so a stale offset or texture produces a different pixel.
  const pair=new Uint8Array(168);pair.set(new Uint8Array(bytes));pair.set(new Uint8Array(bytes),84);
  for(let i=0;i<3;i++)pair.set([0,0,255,255],84+i*28+16);
  const pairedVertices=gl.createBuffer(),otherTexture=gl.createTexture();
  gl.bindBuffer(gl.ARRAY_BUFFER,pairedVertices);gl.bufferData(gl.ARRAY_BUFFER,pair,gl.STATIC_DRAW);
  gl.bindTexture(gl.TEXTURE_2D,otherTexture);
  gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA8,1,1,0,gl.RGBA,gl.UNSIGNED_BYTE,new Uint8Array([90,70,40,255]));
  gl.clear(gl.COLOR_BUFFER_BIT);p[14]=0;p[4]=0;
  if(!m.robinD3d8Bridge(gl,p,pairedVertices,indices,otherTexture))throw Error('First binding draw rejected');
  p[14]=4;p[4]=84;
  if(!m.robinD3d8Bridge(gl,p,pairedVertices,indices,texture))throw Error('Second binding draw rejected');
  const changedBindings=[pixel(1),pixel(5)];
  check(changedBindings[0],[90,70,40,255]);check(changedBindings[1],[10,0,0,255]);
  gl.clear(gl.COLOR_BUFFER_BIT);p[14]=0;p[4]=0;draw();
  // Updating only colors must flush the earlier draw and preserve positions,
  // UVs and unrelated buffer bindings. No full-buffer orphaning is allowed.
  for(let i=0;i<3;i++)if(!m.robinBufferUpload(gl,vertices,i*28+16,new Uint8Array([0,255,0,255])))
    throw Error('Partial native upload rejected');
  p[14]=4;draw();
  const bufferUpload=[pixel(1),pixel(5)];
  check(bufferUpload[0],[10,20,30,255]);check(bufferUpload[1],[0,20,0,255]);
  // Normal + diffuse FVF and two-texture operations. Non-white vertex color,
  // non-opaque textures and distinct texels distinguish argument order, alpha
  // selection and the second matrix from stage zero's UV coordinates.
  canvas.width=8;
  const normalColorBytes=new ArrayBuffer(108),nf=new Float32Array(normalColorBytes),nu=new Uint8Array(normalColorBytes);
  [[-4,-4],[12,-4],[-4,12]].forEach(([x,y],i)=>{
    nf.set([x,y,.5,0,0,1],i*9);nu.set([64,128,192,128],i*36+24);
  });
  gl.bindBuffer(gl.ARRAY_BUFFER,vertices);gl.bufferData(gl.ARRAY_BUFFER,normalColorBytes,gl.STATIC_DRAW);
  gl.bindTexture(gl.TEXTURE_2D,texture);
  gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA8,1,1,0,gl.RGBA,gl.UNSIGNED_BYTE,new Uint8Array([100,60,20,128]));
  gl.activeTexture(gl.TEXTURE2);gl.bindTexture(gl.TEXTURE_2D,otherTexture);gl.bindSampler(2,packetUnitSampler);
  gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA8,2,1,0,gl.RGBA,gl.UNSIGNED_BYTE,new Uint8Array([20,100,200,64,160,40,80,192]));
  p.fill(0);p[0]=3;p[1]=4;p[2]=3;p[9]=0x152;p[10]=36;p[11]=1;p[13]=8;
  p[16]=p[17]=8;floats[19]=1;p[26]=p[27]=p[28]=p[29]=1;
  for(const o of [64,80,96,112])for(let i=0;i<16;i+=5)floats[o+i]=1;
  p[433]=p[434]=3;p[437]=p[438]=1;floats[428]=.25;floats[429]=.5;
  const twoStage=[];
  for(const [op0,op1,alpha,expected] of [
    [4,13,3,[61,48,54,64]], [22,4,2,[15,50,50,64]], [4,4,4,[6,12,4,16]]
  ]) {
    p[409]=op0;p[410]=op1;p[411]=alpha;
    if(!m.robinD3d8Bridge(gl,p,vertices,indices,texture,otherTexture))throw Error('Two-stage draw rejected');
    const actual=pixel(3);check(actual,expected);twoStage.push(actual);
  }
  floats[428]=.75;p[410]=13;p[411]=2;
  if(!m.robinD3d8Bridge(gl,p,vertices,indices,texture,otherTexture))throw Error('Second matrix draw rejected');
  const secondMatrix=pixel(3);check(secondMatrix,[139,38,61,192]);
  // Signed bump Y displaces X through the off-diagonal matrix entry. This
  // selects the right texel only with signed decoding and column-major math.
  floats[428]=.25;p[409]=22;p[410]=4;floats[450]=-.5;
  p[50]=1;p[49]=0x804080ff;
  if(!m.robinD3d8Bridge(gl,p,vertices,indices,texture,otherTexture))throw Error('Bump draw rejected');
  const bump=pixel(3);check(bump,[30,10,20,96]);
  gl.activeTexture(gl.TEXTURE2);
  if(gl.getParameter(gl.TEXTURE_BINDING_2D)!==otherTexture||gl.getParameter(gl.SAMPLER_BINDING)!==packetUnitSampler)
    throw Error('Second texture state was not restored');
  const ownedColor=gl.createTexture(),ownedRead=gl.createFramebuffer();
  gl.bindTexture(gl.TEXTURE_2D,ownedColor);gl.texStorage2D(gl.TEXTURE_2D,1,gl.RGBA8,8,8);
  // One queue alternates owned/offscreen and ordinary/default targets. Bump
  // matrix words remain independent of the attachment descriptor at 480.
  p[480]=1;
  if(!m.robinD3d8Bridge(gl,p,vertices,indices,texture,otherTexture,ownedColor))throw Error('Owned draw rejected');
  p[480]=0;
  if(!m.robinD3d8Bridge(gl,p,vertices,indices,texture,otherTexture))throw Error('Ordinary draw after owned rejected');
  check(pixel(3),bump);
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER,ownedRead);
  gl.framebufferTexture2D(gl.READ_FRAMEBUFFER,gl.COLOR_ATTACHMENT0,gl.TEXTURE_2D,ownedColor,0);
  check(pixel(3),bump);
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER,null);gl.deleteFramebuffer(ownedRead);gl.deleteTexture(ownedColor);
  // Final release must execute queued users first and allow ordinary WebGL
  // operations on surviving buffers. Unowned resources retain their fallback.
  gl.clear(gl.COLOR_BUFFER_BIT);
  if(!m.robinD3d8Bridge(gl,p,vertices,indices,texture,otherTexture))throw Error('Retirement draw rejected');
  if(!m.robinBufferDelete(gl,vertices)||gl.isBuffer(vertices))throw Error('Buffer retirement failed');
  check(pixel(3),bump);
  if(m.robinBufferDelete(gl,vertices)||m.robinBufferDelete(gl,baselineBuffer))throw Error('Unowned deletion accepted');
  if(!m.robinBufferDelete(gl,indices)||!gl.isBuffer(baselineBuffer))throw Error('Retirement affected another buffer');
  // Allocate non-square mip chains, attach a nonzero level and a depth RB,
  // then replace attachments. Unsupported layered input must not mutate them.
  const target=gl.createFramebuffer(),depth=gl.createRenderbuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER,target);gl.bindRenderbuffer(gl.RENDERBUFFER,depth);
  gl.renderbufferStorage(gl.RENDERBUFFER,gl.DEPTH_COMPONENT16,4,2);
  const storagePixels=[];
  for(const immutable of [0,1]) {
    const image=gl.createTexture();gl.bindTexture(gl.TEXTURE_2D,image);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAX_LEVEL,2); // Wine sets the declared mip count before allocation.
    if(!m.robinTextureStorage(gl,new Uint32Array([15,immutable,gl.TEXTURE_2D,3,gl.RGBA8,8,4,gl.RGBA,gl.UNSIGNED_BYTE,0])))
      throw Error('Mip allocation rejected');
    const attachments=new Uint32Array([1,0,0,0,1,gl.TEXTURE_2D,1,0]);
    if(!m.robinTargetAttach(gl,gl.FRAMEBUFFER,1,2,attachments,[null,image],[null,depth])
      ||gl.checkFramebufferStatus(gl.FRAMEBUFFER)!==gl.FRAMEBUFFER_COMPLETE)throw Error('Mip/depth target incomplete');
    gl.clearColor(17/255,83/255,149/255,1);gl.clear(gl.COLOR_BUFFER_BIT);
    const actual=new Uint8Array(4);gl.readPixels(3,1,1,1,gl.RGBA,gl.UNSIGNED_BYTE,actual);
    check([...actual],[17,83,149,255]);storagePixels.push([...actual]);
    // Partial RGBA upload into a nonzero mip, followed by a read/draw split.
    const uploadPacket=new Uint32Array([17,2,gl.TEXTURE_2D,1,0,1,1,2,1,0,gl.RGBA,gl.UNSIGNED_BYTE]);
    if(!m.robinTextureUpload(gl,uploadPacket,new Uint8Array([21,99,177,93, 203,45,7,61])))throw Error('Texture upload rejected');
    if(gl.getParameter(gl.UNPACK_ALIGNMENT)!==4)throw Error('Upload alignment postcondition lost');
    if(!m.robinTargetBind(gl,gl.READ_FRAMEBUFFER,target,null,null)
      ||gl.getParameter(gl.READ_FRAMEBUFFER_BINDING)!==target||gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING)!==null)
      throw Error('Read/draw split lost');
    gl.readPixels(2,1,1,1,gl.RGBA,gl.UNSIGNED_BYTE,actual);check([...actual],[203,45,7,61]);
    gl.readPixels(0,1,1,1,gl.RGBA,gl.UNSIGNED_BYTE,actual);check([...actual],[17,83,149,255]);
    if(!m.robinTargetBind(gl,gl.FRAMEBUFFER,target,null,null))throw Error('Combined target bind failed');
    attachments[7]=0xffffffff;
    if(m.robinTargetAttach(gl,gl.FRAMEBUFFER,1,2,attachments,[null,image],[null,depth])
      ||gl.getFramebufferAttachmentParameter(gl.FRAMEBUFFER,gl.COLOR_ATTACHMENT0,gl.FRAMEBUFFER_ATTACHMENT_OBJECT_NAME)!==image)
      throw Error('Rejected attachment mutated target');
  }
  // Managed chains allocate once, then replace every mip without leaking
  // foreign unpack-buffer/pixel-store state into the transfer or its caller.
  const managed=m.robinTextureCreate(gl,2),foreignUnpack=gl.createBuffer();
  gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER,foreignUnpack);gl.bufferData(gl.PIXEL_UNPACK_BUFFER,256,gl.STATIC_DRAW);
  gl.pixelStorei(gl.UNPACK_ROW_LENGTH,7);gl.pixelStorei(gl.UNPACK_SKIP_ROWS,2);
  const previousTexture=gl.getParameter(gl.TEXTURE_BINDING_2D);
  const chain=new Uint32Array([2,1,0,8,1,1,8,4]);
  for(const allocated of [false,true]) {
    const color=allocated?[19,73,141,205]:[173,39,91,217];
    if(!m.robinManagedTextureUpload(gl,managed,gl.RGBA8,4,allocated,chain,
      new Uint8Array([11,31,61,255, ...color, 7,109,191,251])))throw Error('Managed chain rejected');
    if(gl.getParameter(gl.TEXTURE_BINDING_2D)!==previousTexture
      ||gl.getParameter(gl.PIXEL_UNPACK_BUFFER_BINDING)!==foreignUnpack
      ||gl.getParameter(gl.UNPACK_ROW_LENGTH)!==7||gl.getParameter(gl.UNPACK_SKIP_ROWS)!==2)
      throw Error('Managed upload changed external bindings');
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER,gl.DEPTH_ATTACHMENT,gl.RENDERBUFFER,null);
    for(const level of [0,1]) {
      gl.framebufferTexture2D(gl.FRAMEBUFFER,gl.COLOR_ATTACHMENT0,gl.TEXTURE_2D,managed,level);
      const actual=new Uint8Array(4);
      gl.readPixels(level?0:1,0,1,1,gl.RGBA,gl.UNSIGNED_BYTE,actual);
      check([...actual],level?[7,109,191,251]:color);
    }
  }
  gl.deleteBuffer(foreignUnpack);m.robinTextureDelete(gl,managed);
  gl.pixelStorei(gl.UNPACK_ROW_LENGTH,0);gl.pixelStorei(gl.UNPACK_SKIP_ROWS,0);
  const clearColor=m.robinTextureCreate(gl,1),clearDepth=m.robinTextureCreate(gl,1);
  const clearPacket=new Uint32Array(21),clearFloats=new Float32Array(clearPacket.buffer);
  clearPacket[5]=24;clearPacket[6]=8;clearPacket.set([0,0,4,4],7);clearPacket[13]=7;
  clearFloats.set([0,0,1,1,1],14);clearPacket[19]=23;
  gl.colorMask(false,true,false,false);gl.depthMask(false);gl.stencilMaskSeparate(gl.FRONT,3);gl.stencilMaskSeparate(gl.BACK,5);
  const initialColor=clearPacket.slice(),initialDepth=clearPacket.slice();
  initialColor[1]=1;initialColor[5]=initialColor[6]=0;initialColor[13]=1;
  initialDepth[3]=1;initialDepth[13]=6;
  if(!m.robinTextureMaterialize(gl,clearColor,gl.RGBA8,gl.RGBA,gl.UNSIGNED_BYTE,1,4,4,false,initialColor,true)
    ||!m.robinTextureMaterialize(gl,clearDepth,gl.DEPTH24_STENCIL8,gl.DEPTH_STENCIL,gl.UNSIGNED_INT_24_8,
      1,4,4,false,initialDepth,true))throw Error('Target initialization rejected');
  clearPacket.set([1,1,4,4],7);clearFloats.set([1,0,0,1],14);
  m.robinDeviceReset(gl);
  if(m.robinFrameStats.targets!==m.robinFrameStats.retiredTargets
    ||!gl.isTexture(clearColor)||!gl.isTexture(clearDepth))throw Error('Reset lost target storage');
  if(!m.robinClearTargets(gl,clearPacket,clearColor,clearDepth,new Int32Array([0,0,3,2,4,4,2,2])))
    throw Error('Clipped clear rejected');
  if(gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING)!==target||gl.getParameter(gl.DEPTH_WRITEMASK)
    ||gl.getParameter(gl.STENCIL_WRITEMASK)!==3||gl.getParameter(gl.STENCIL_BACK_WRITEMASK)!==5
    ||String(gl.getParameter(gl.COLOR_WRITEMASK))!=='false,true,false,false')throw Error('Clear changed external state');
  gl.framebufferTexture2D(gl.FRAMEBUFFER,gl.COLOR_ATTACHMENT0,gl.TEXTURE_2D,clearColor,0);
  const packBuffer=gl.createBuffer(),readback=new Uint8Array(4*4*4);
  gl.bindBuffer(gl.PIXEL_PACK_BUFFER,packBuffer);gl.bufferData(gl.PIXEL_PACK_BUFFER,256,gl.STREAM_READ);
  gl.pixelStorei(gl.PACK_ROW_LENGTH,7);gl.pixelStorei(gl.PACK_SKIP_ROWS,1);
  if(!m.robinTextureReadback(gl,clearColor,0,4,4,readback)
    ||gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING)!==packBuffer||gl.getParameter(gl.PACK_ROW_LENGTH)!==7
    ||gl.getParameter(gl.PACK_SKIP_ROWS)!==1||gl.getParameter(gl.READ_FRAMEBUFFER_BINDING)!==target
    ||gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING)!==target)throw Error('Readback lost external state');
  gl.deleteBuffer(packBuffer);gl.pixelStorei(gl.PACK_ROW_LENGTH,0);gl.pixelStorei(gl.PACK_SKIP_ROWS,0);
  for(const [x,y,expected] of [[1,1,[255,0,0,255]],[0,1,[0,0,255,255]],[2,2,[0,0,255,255]]]) {
    check([...readback.subarray((y*4+x)*4,(y*4+x+1)*4)],expected);
  }
  const copyTexture=m.robinTextureCreate(gl,1),copyPacket=new Uint32Array(23),copyPixels=new Uint8Array(24);
  copyPacket.set([0,0,2,3],7);copyPacket.set([0,0,2,3],11);copyPacket[17]=gl.RGBA8;
  for(let i=0;i<6;i++)copyPixels.set([17,131,73,255],i*4);
  if(!m.robinTextureCopy(gl,copyPacket,null,copyTexture,[1,2,3,0],4,copyPixels))throw Error('CPU surface copy rejected');
  copyPacket.set([1,1,2,3],7);copyPacket.set([0,0,1,2],11);
  if(!m.robinTextureCopy(gl,copyPacket,clearColor,copyTexture,[1,2,3,1],4,[]))throw Error('GPU surface copy rejected');
  if(!m.robinTextureReadback(gl,copyTexture,0,2,3,copyPixels))throw Error('Copied texture readback rejected');
  check([...copyPixels.subarray(0,4)],[255,0,0,255]);check([...copyPixels.subarray(8,12)],[0,0,255,255]);
  check([...copyPixels.subarray(20,24)],[17,131,73,255]);
  m.robinTextureDelete(gl,copyTexture);
  const presentPacket=new Uint32Array([29,0,0,0,4,4,0,4,4,0,0]);
  gl.enable(gl.SCISSOR_TEST);gl.scissor(0,0,1,1);
  if(!m.robinPresent(gl,presentPacket,clearColor,null)||gl.getParameter(gl.READ_FRAMEBUFFER_BINDING)!==target
    ||gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING)!==target||!gl.isEnabled(gl.SCISSOR_TEST))throw Error('Present lost state');
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER,null);
  for(const [y,expected] of [[2,[255,0,0,255]],[1,[0,0,255,255]]]) {
    const actual=new Uint8Array(4);gl.readPixels(1,y,1,1,gl.RGBA,gl.UNSIGNED_BYTE,actual);check([...actual],expected);
  }
  gl.deleteTexture(clearColor);gl.deleteTexture(clearDepth);
  if(m.robinFrameStats.targets!==m.robinFrameStats.retiredTargets)throw Error('Owned target not retired');
  if(gl.getError()!==gl.NO_ERROR)throw Error('WebGL error');
  gl.getExtension('WEBGL_lose_context').loseContext();
  return {tinted,untinted,rejected,accepted,afterExternalState,transitions,fog,gradientFog,orthographicFog,index32,specular,foggedSpecular,orderedBlend,updatedTexture,changedBindings,bufferUpload,twoStage,secondMatrix,bump,storagePixels,stateOK,errors:m.robinBridgeStats.errors};
}
