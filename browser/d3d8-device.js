import {install} from './d3d8-bridge.js';

// Standalone host device. No Wine, Emscripten Module, SDL or guest resource
// tables are required. The guest adapter can supply its existing renderer.
export function createDevice({width=640,height=480,renderer,exclusive=false,scale=1,samples=0}={}) {
  if(![1,2,3,4].includes(scale))throw RangeError('Unsupported render scale');
  if(![0,2,4].includes(samples))throw RangeError('Unsupported sample count');
  const canvas=document.createElement('canvas');
  const gl=canvas.getContext('webgl2',{alpha:false,antialias:false,depth:false,stencil:false});
  if(!gl)throw Error('WebGL2 is unavailable');
  renderer ||= {robinBridgeCanDefer:true};
  if(!renderer.robinD3d8Bridge)install(renderer);
  if(exclusive)renderer.robinOwnContext(gl);
  const limits=Object.freeze({textureSize:gl.getParameter(gl.MAX_TEXTURE_SIZE),
    renderbufferSize:gl.getParameter(gl.MAX_RENDERBUFFER_SIZE),viewport:gl.getParameter(gl.MAX_VIEWPORT_DIMS)});
  if(samples) {
    const counts=[gl.RGBA8,gl.DEPTH24_STENCIL8].map(format=>
      gl.getInternalformatParameter(gl.RENDERBUFFER,format,gl.SAMPLES));
    samples=[4,2].find(n=>n<=samples&&counts.every(list=>list.includes(n)))??0;
  }
  let color=null,depth=null,resolve=null,destroyed=false;
  function release(...targets) {
    for(const target of targets)if(target)renderer.robinTextureDelete(gl,target);
  }
  function ready() {
    if(destroyed||gl.isContextLost())throw Error('Device is destroyed or its context is lost');
  }
  function reset(logicalWidth,logicalHeight) {
    ready();
    const w=Math.round(logicalWidth*scale*(renderer.robinWide?4/3:1)),h=logicalHeight*scale;
    const max=Math.min(limits.textureSize,limits.renderbufferSize);
    if(!Number.isInteger(logicalWidth)||!Number.isInteger(logicalHeight)||w<1||h<1||w>max||h>max
      ||w>limits.viewport[0]||h>limits.viewport[1])throw RangeError('Unsupported backbuffer dimensions');
    const texture=()=>renderer.robinTextureCreate(gl,1,scale);
    const target=format=>samples?renderer.robinMultisampleTarget(gl,format,w,h,samples,scale):texture();
    const nextColor=target(gl.RGBA8),nextDepth=target(gl.DEPTH24_STENCIL8),nextResolve=samples?texture():null;
    try {
      if(!nextColor||!nextDepth)throw Error('Backbuffer allocation failed');
      const p=new Uint32Array(21),f=new Float32Array(p.buffer);
      p.set([0,0,logicalWidth,logicalHeight],7);p[1]=1;p[13]=1;f[17]=1;
      if(!renderer.robinTextureMaterialize(gl,samples?nextResolve:nextColor,gl.RGBA8,gl.RGBA,gl.UNSIGNED_BYTE,1,w,h,false,p,!samples))
        throw Error('Color backbuffer initialization failed');
      p[3]=1;p[5]=24;p[6]=8;f[18]=1;
      if(samples) {
        p[13]=7;
        if(!renderer.robinClearTargets(gl,p,nextColor,nextDepth,[]))throw Error('Multisample initialization failed');
      } else {
        p[1]=0;p[13]=6;
        if(!renderer.robinTextureMaterialize(gl,nextDepth,gl.DEPTH24_STENCIL8,gl.DEPTH_STENCIL,
        gl.UNSIGNED_INT_24_8,1,w,h,false,p,true))throw Error('Depth backbuffer initialization failed');
      }
    } catch(error) {
      release(nextColor,nextDepth,nextResolve);
      throw error;
    }
    renderer.robinDeviceReset(gl);
    release(color,depth,resolve);
    width=logicalWidth;height=logicalHeight;
    color=nextColor;depth=nextDepth;resolve=nextResolve;canvas.width=w;canvas.height=h;
  }
  function destroy() {
    if(destroyed)return;
    renderer.robinDeviceReset(gl);
    release(color,depth,resolve);
    destroyed=true;color=depth=resolve=null;
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
  try {reset(width,height);} catch(error) {destroy();throw error;}
  return {
    canvas,gl,renderer,limits,samples,reset,destroy,
    get backbuffer(){return color;},get depthBuffer(){return depth;},
    clear(rgba=[0,0,0,1],z=1,stencil=0) {
      ready();const p=new Uint32Array(21),f=new Float32Array(p.buffer);
      p[5]=24;p[6]=8;p.set([0,0,width,height],7);p[13]=7;
      f.set(rgba,14);f[18]=z;p[19]=stencil;
      if(!renderer.robinClearTargets(gl,p,color,depth,[]))throw Error('Device clear failed');
    },
    submit(packet,vertices,indices,texture,texture1) {
      ready();const p=packet.slice();p[480]=1;p[482]=p[484]=0;p[483]=1;p[485]=24;p[486]=8;
      if(!renderer.robinD3d8Bridge(gl,p,vertices,indices,texture,texture1,color,depth))
        throw Error('Unsupported draw packet'); // No Wine fallback in this device.
    },
    present() {
      ready();const p=new Uint32Array([29,0,0,0,canvas.width,canvas.height,0,canvas.height,canvas.width,0,0]);
      if(!renderer.robinPresent(gl,p,color,null,resolve))throw Error('Device presentation failed');
    }
  };
}
