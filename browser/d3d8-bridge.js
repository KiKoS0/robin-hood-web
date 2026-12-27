// Renderer for the observed fixed-function subset, including reflection/bump
// textures and the normal-plus-color 0x152 vertex layout.
// No WineD3D draw/state translation executes for an accepted packet. Unsupported
// packets return 0 so the guest retains its ordinary WineD3D path.
export function install(module) {
  // Portraits and health bars use a narrow perspective camera too (horizontal
  // focal scales 10.73 and 21.02). Keep their off-screen geometry clipped.
  const hudFocalScale=10;
  const contexts = new WeakMap();
  const shadows = new WeakMap();
  const targetContexts = new WeakMap();
  // This context has no guest GL callers. Only the legacy bridge has to
  // intercept arbitrary GL calls and restore the state it borrowed from Wine.
  module.robinOwnContext=gl=>shadows.set(gl,{
    exclusive:true,external(){},get:key=>key===gl.COPY_WRITE_BUFFER_BINDING?null:gl.getParameter(key),
    multi:gl.getExtension('WEBGL_multi_draw')
  });
  const frameStats=module.robinFrameStats={targets:0,retiredTargets:0,clears:0,targetDraws:0,presents:0};
  function retireTargets(gl,texture) {
    const targets=targetContexts.get(gl);
    if(!targets)return;
    for(let i=targets.length-1;i>=0;i--)if(targets[i].color===texture||targets[i].depth===texture) {
      gl.deleteFramebuffer(targets[i].fbo);targets.splice(i,1);frameStats.retiredTargets++;
    }
  }
  // Caller restores DRAW_FRAMEBUFFER. Read bindings and Wine's cached FBO
  // records are untouched; these objects belong only to the browser renderer.
  function targetFramebuffer(gl,color,colorLevel,depth,depthLevel,stencil) {
    let targets=targetContexts.get(gl);
    if(!targets){targets=[];targetContexts.set(gl,targets);}
    const previous=targets.find(t=>t.color===color&&t.colorLevel===colorLevel
      &&t.depth===depth&&t.depthLevel===depthLevel&&t.stencil===stencil);
    if(previous){
      if(shadow(gl).exclusive||shadow(gl).get(gl.DRAW_FRAMEBUFFER_BINDING)!==previous.fbo)gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER,previous.fbo);
      return previous.fbo;
    }
    const fbo=gl.createFramebuffer();if(!fbo)return null;
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER,fbo);
    function attach(point,object,level) {
      if(object instanceof WebGLRenderbuffer)gl.framebufferRenderbuffer(gl.DRAW_FRAMEBUFFER,point,gl.RENDERBUFFER,object);
      else gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER,point,gl.TEXTURE_2D,object,level);
    }
    if(color)attach(gl.COLOR_ATTACHMENT0,color,colorLevel);
    if(depth)attach(stencil?gl.DEPTH_STENCIL_ATTACHMENT:gl.DEPTH_ATTACHMENT,depth,depthLevel);
    gl.drawBuffers([color?gl.COLOR_ATTACHMENT0:gl.NONE]);
    if(gl.checkFramebufferStatus(gl.DRAW_FRAMEBUFFER)!==gl.FRAMEBUFFER_COMPLETE){gl.deleteFramebuffer(fbo);return null;}
    targets.push({color,colorLevel,depth,depthLevel,stencil,fbo});frameStats.targets++;return fbo;
  }
  // Diagnostic only: CPU stages and asynchronous GPU elapsed intervals are
  // different clocks. Never add GPU time to CPU time or synchronously wait.
  let timing=null,timingActive=false,gpuPending=[];
  const gpuExtensions=new WeakMap();
  const raw=(gl,name,...args)=>WebGL2RenderingContext.prototype[name].call(gl,...args);
  function pollGpu() {
    const disjoint=new Map();
    gpuPending=gpuPending.filter(item=>{
      const {gl,query,ext,draws}=item;
      if(!disjoint.has(gl))disjoint.set(gl,raw(gl,'getParameter',ext.GPU_DISJOINT_EXT));
      if(disjoint.get(gl)||gl.isContextLost()) {
        timing.discarded++;raw(gl,'deleteQuery',query);return false;
      }
      if(!raw(gl,'getQueryParameter',query,gl.QUERY_RESULT_AVAILABLE))return true;
      timing.gpuMs+=raw(gl,'getQueryParameter',query,gl.QUERY_RESULT)/1e6;
      timing.gpuDraws+=draws;timing.gpuQueries++;
      raw(gl,'deleteQuery',query);return false;
    });
  }
  function beginGpu(gl,draws) {
    if(!timingActive)return null;
    if(!gpuExtensions.has(gl))gpuExtensions.set(gl,raw(gl,'getExtension','EXT_disjoint_timer_query_webgl2'));
    const ext=gpuExtensions.get(gl);
    if(!ext){timing.gpuUnavailable=true;return null;}
    if(gpuPending.length>=32)pollGpu();
    // Do not interfere with a query owned by Wine or another diagnostic.
    if(raw(gl,'getQuery',ext.TIME_ELAPSED_EXT,gl.CURRENT_QUERY)){timing.busy++;return null;}
    const query=raw(gl,'createQuery');
    raw(gl,'beginQuery',ext.TIME_ELAPSED_EXT,query);
    return {gl,query,ext,draws};
  }
  module.robinDrawTimingStart=()=>{
    module.robinBridgeFlush();
    for(const {gl,query} of gpuPending)raw(gl,'deleteQuery',query);
    gpuPending=[];
    timing={enqueueMs:0,flushMs:0,flushOuterMs:0,flushes:0,flushDraws:0,gpuMs:0,gpuDraws:0,gpuQueries:0,discarded:0,busy:0,gpuUnavailable:false};
    timingActive=true;
    module.robinD3d8Bridge=timedDraw;
  };
  module.robinDrawTimingStop=()=>{module.robinBridgeFlush();timingActive=false;module.robinD3d8Bridge=draw;};
  module.robinDrawTimingRead=()=>{pollGpu();return {...timing,pendingQueries:gpuPending.length};};
  // Copy accepted packets before their WASM stack storage is reused. Upload
  // constants in bounded batches, but submit every draw in its original order.
  // Native GL dispatch flushes before presentation/context changes; the shadow
  // also flushes before external WebGL reads, writes and resource deletion.
  let queue=[],batch=null,row=0,flushing=false;
  module.robinBridgeFlush=()=>{
    if(flushing||!queue.length)return;
    const outerStart=timingActive?performance.now():0;
    const items=queue;queue=[];module.robinBridgePending=false;
    batch={items,uploaded:false};flushing=true;
    const gpu=timingActive?beginGpu(items[0][0],items.length):null,start=timingActive?performance.now():0;
    try {
      for(row=0;row<items.length;row++) {
        const [gl,p,v,i,t,t1,color,depth]=items[row];
        if(!draw(gl,p,v,i,t,t1,color,depth))throw Error('Queued bridge draw failed');
      }
    } finally {
      if(timingActive){timing.flushMs+=performance.now()-start;timing.flushes++;timing.flushDraws+=items.length;}
      if(gpu){raw(gpu.gl,'endQuery',gpu.ext.TIME_ELAPSED_EXT);gpuPending.push(gpu);}
      if(timingActive)timing.flushOuterMs+=performance.now()-outerStart;
      batch=null;flushing=false;
    }
  };
  const reject=()=>{module.robinBridgeFlush();return 0;};
  // Track state setters from both Emscripten/Wine and this bridge. Querying the
  // driver on every draw stalls WSL's GPU process; restoring tracked state does
  // not. Unknown state is queried once, before we first modify it.
  function shadow(gl) {
    if(shadows.has(gl)) return shadows.get(gl);
    const values=new Map(),enabled=new Map(),textures=new Map(),samplers=new Map();
    const get=key=>{
      if(!values.has(key)) values.set(key,gl.getParameter(key));
      return values.get(key);
    };
    const isEnabled=key=>{
      if(!enabled.has(key)) enabled.set(key,gl.isEnabled(key));
      return enabled.get(key);
    };
    const wrap=(name,update)=>{const original=gl[name];gl[name]=function(...args){
      const result=original.apply(this,args);update(...args);return result;
    };};
    // Reuse tracked scalar state only inside the bridge. Wine's calls still
    // reach WebGL, including validation, before updating the same state map.
    for(const [name,key] of [['useProgram',gl.CURRENT_PROGRAM],['bindVertexArray',gl.VERTEX_ARRAY_BINDING],
      ['activeTexture',gl.ACTIVE_TEXTURE],['depthFunc',gl.DEPTH_FUNC],['depthMask',gl.DEPTH_WRITEMASK],
      ['cullFace',gl.CULL_FACE_MODE],['frontFace',gl.FRONT_FACE]]) {
      const original=gl[name];gl[name]=function(v) {
        if(inside&&values.get(key)===v) return;
        const result=original.call(this,v);values.set(key,v);return result;
      };
    }
    for(const [name,key] of [['viewport',gl.VIEWPORT],['colorMask',gl.COLOR_WRITEMASK],['depthRange',gl.DEPTH_RANGE]])
      wrap(name,(...v)=>values.set(key,v));
    wrap('bindBuffer',(target,v)=>{
      if(target===gl.ARRAY_BUFFER) values.set(gl.ARRAY_BUFFER_BINDING,v);
      if(target===gl.PIXEL_UNPACK_BUFFER) values.set(gl.PIXEL_UNPACK_BUFFER_BINDING,v);
      if(target===gl.COPY_WRITE_BUFFER) values.set(gl.COPY_WRITE_BUFFER_BINDING,v);
    });
    wrap('pixelStorei',(key,value)=>values.set(key,
      key===gl.UNPACK_FLIP_Y_WEBGL||key===gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL?!!value:value));
    wrap('bindFramebuffer',(target,v)=>{if(target!==gl.READ_FRAMEBUFFER) values.set(gl.DRAW_FRAMEBUFFER_BINDING,v);});
    for(const [name,value] of [['enable',true],['disable',false]]) {
      const original=gl[name];gl[name]=function(key) {
        if(inside&&enabled.get(key)===value) return;
        const result=original.call(this,key);enabled.set(key,value);return result;
      };
    }
    const blend=(a,b,c,d)=>{
      values.set(gl.BLEND_SRC_RGB,a);values.set(gl.BLEND_DST_RGB,b);
      values.set(gl.BLEND_SRC_ALPHA,c);values.set(gl.BLEND_DST_ALPHA,d);
    };
    wrap('blendFunc',(a,b)=>blend(a,b,a,b));wrap('blendFuncSeparate',blend);
    const equation=(a,b)=>{values.set(gl.BLEND_EQUATION_RGB,a);values.set(gl.BLEND_EQUATION_ALPHA,b);};
    wrap('blendEquation',a=>equation(a,a));wrap('blendEquationSeparate',equation);
    wrap('bindTexture',(target,v)=>{if(target===gl.TEXTURE_2D) textures.set(get(gl.ACTIVE_TEXTURE),v);});
    wrap('bindSampler',(unit,v)=>samplers.set(gl.TEXTURE0+unit,v));
    for(const [name,map] of [['deleteTexture',textures],['deleteSampler',samplers]])
      wrap(name,v=>{for(const [key,value] of map) if(value===v) map.set(key,null);});
    wrap('deleteTexture',texture=>retireTargets(gl,texture));
    for(const [name,key] of [['deleteBuffer',gl.ARRAY_BUFFER_BINDING],
      ['deleteBuffer',gl.PIXEL_UNPACK_BUFFER_BINDING],
      ['deleteBuffer',gl.COPY_WRITE_BUFFER_BINDING],
      ['deleteVertexArray',gl.VERTEX_ARRAY_BINDING],['deleteFramebuffer',gl.DRAW_FRAMEBUFFER_BINDING]])
      wrap(name,v=>{if(values.get(key)===v) values.set(key,null);});
    const binding=(map,key)=>{
      const unit=get(gl.ACTIVE_TEXTURE);
      if(!map.has(unit)) map.set(unit,gl.getParameter(key));
      return map.get(unit);
    };
    const verify=()=>{
      const equal=(a,b)=>a===b||(a?.length!==undefined&&a.length===b?.length&&Array.from(a).every((x,i)=>x===b[i]));
      for(const [key,value] of values) if(!equal(value,gl.getParameter(key))) throw Error('GL shadow mismatch: '+key);
      for(const [key,value] of enabled) if(value!==gl.isEnabled(key)) throw Error('GL enable mismatch: '+key);
      const unit=get(gl.ACTIVE_TEXTURE);
      for(const [map,key] of [[textures,gl.TEXTURE_BINDING_2D],[samplers,gl.SAMPLER_BINDING]])
        if(map.has(unit)&&map.get(unit)!==gl.getParameter(key)) throw Error('GL binding mismatch: '+key);
    };
    // Consecutive bridge draws need not restore Wine's state between them.
    // Restore before any external WebGL call, including reads and resource
    // operations, so Wine never observes the bridge's program/VAO/bindings.
    let inside=false, saved=null, pending=null;
    const external=()=>{
      if(!inside&&!flushing)module.robinBridgeFlush();
      if(!inside&&pending) {
        const restore=pending;pending=null;saved=null;inside=true;
        try { restore(); } finally { inside=false; }
      }
    };
    const methods=new Set();
    for(let proto=Object.getPrototypeOf(gl);proto&&proto!==Object.prototype;proto=Object.getPrototypeOf(proto))
      for(const name of Object.getOwnPropertyNames(proto))
        if(name!=='constructor'&&name!=='isContextLost'&&typeof Object.getOwnPropertyDescriptor(proto,name)?.value==='function') methods.add(name);
    for(const name of methods) {
      const original=gl[name];
      gl[name]=function(...args) {
        external();
        return original.apply(this,args);
      };
    }
    const s={get,isEnabled,verify,external,texture:()=>binding(textures,gl.TEXTURE_BINDING_2D),sampler:()=>binding(samplers,gl.SAMPLER_BINDING),
      begin:()=>{inside=true;return saved;},finish:(state,restore)=>{saved=state;pending=restore;inside=false;}};
    shadows.set(gl,s);return s;
  }
  const stats = module.robinBridgeStats = { calls: 0, draws: 0, earlyDraws: 0, resourceReuseDraws: 0, fogDraws: 0, index32Draws: 0, specularDraws: 0, fvfs: {}, errors: [] };
  // Device reset/destruction retires renderer-private state, not application
  // textures or buffers. Managed resources must survive Reset. The next draw
  // lazily creates a fresh pipeline against the current context.
  module.robinDeviceReset=(gl)=>{
    shadow(gl).external();
    const targets=targetContexts.get(gl)||[];
    for(const target of targets)gl.deleteFramebuffer(target.fbo);
    frameStats.retiredTargets+=targets.length;
    targetContexts.delete(gl);
    const r=contexts.get(gl);
    if(r) {
      gl.deleteVertexArray(r.vao);gl.deleteProgram(r.program);
      gl.deleteSampler(r.sampler);gl.deleteSampler(r.sampler1);
      gl.deleteSampler(r.packetSampler);gl.deleteTexture(r.packetTexture);
      if(r.detailTexture)gl.deleteTexture(r.detailTexture);
      r.ao?.destroy();
      r.shadowMap?.destroy();
      contexts.delete(gl);
    }
    module.robinDeviceResets=(module.robinDeviceResets||0)+1;
    return 1;
  };
  const ownedBuffers=new WeakSet();
  const resources=module.robinBufferStats={created:0,deleted:0,allocatedBytes:0};
  module.robinBufferCreate=(gl,size,target,usage)=>{
    if(gl.isContextLost()||!Number.isInteger(size)||size<=0
      ||![gl.ARRAY_BUFFER,gl.ELEMENT_ARRAY_BUFFER].includes(target)
      ||![gl.STATIC_DRAW,gl.DYNAMIC_DRAW,gl.STREAM_DRAW].includes(usage))return null;
    const s=shadow(gl);s.external();
    const binding=target===gl.ARRAY_BUFFER?gl.ARRAY_BUFFER_BINDING:gl.ELEMENT_ARRAY_BUFFER_BINDING;
    const old=gl.getParameter(binding),buffer=gl.createBuffer();
    if(!buffer)return null;
    try {
      gl.bindBuffer(target,buffer);gl.bufferData(target,size,usage);
      // Boxedwine's WebGL adapter may pad vertex storage. It must cover the
      // requested bytes; a larger allocation is not an allocation failure.
      if(gl.getBufferParameter(target,gl.BUFFER_SIZE)<size) {
        gl.deleteBuffer(buffer);return null;
      }
      ownedBuffers.add(buffer);resources.created++;resources.allocatedBytes+=size;
      return buffer;
    } finally { gl.bindBuffer(target,old); }
  };
  module.robinBufferDelete=(gl,buffer)=>{
    if(!ownedBuffers.has(buffer)||gl.isContextLost())return false;
    shadow(gl).external(); // Submit users before WebGL retires the storage.
    gl.deleteBuffer(buffer);ownedBuffers.delete(buffer);resources.deleted++;
    return true;
  };
  const storage=module.robinStorageStats={textures:0,levels:0,attachments:0,uploads:0,uploadBytes:0,formats:{},transitions:0};
  // Only the display attachments scale. Packet coordinates, projection and
  // ordinary texture dimensions stay in the game's logical pixel space.
  const ownedTextures=new WeakMap();
  module.robinMultisampleTarget=(gl,format,w,h,samples,scale)=>{
    const buffer=gl.createRenderbuffer();
    if(!buffer)return null;
    const old=gl.getParameter(gl.RENDERBUFFER_BINDING);
    gl.bindRenderbuffer(gl.RENDERBUFFER,buffer);
    gl.renderbufferStorageMultisample(gl.RENDERBUFFER,samples,format,w,h);
    gl.bindRenderbuffer(gl.RENDERBUFFER,old);
    ownedTextures.set(buffer,scale);
    return buffer;
  };
  module.robinTextureCreate=(gl,levels,scale=1)=>{
    if(gl.isContextLost()||!levels||levels>32)return null;
    shadow(gl).external();
    const previous=gl.getParameter(gl.TEXTURE_BINDING_2D),texture=gl.createTexture();
    if(!texture)return null;
    try {
      gl.bindTexture(gl.TEXTURE_2D,texture);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAX_LEVEL,levels-1);
      ownedTextures.set(texture,scale);return texture;
    } finally {gl.bindTexture(gl.TEXTURE_2D,previous);}
  };
  module.robinTextureDelete=(gl,texture)=>{
    if(!ownedTextures.has(texture)||gl.isContextLost())return false;
    shadow(gl).external();
    module.robinHD?.rewrite(texture,gl);
    if(shadow(gl).exclusive)retireTargets(gl,texture);
    if(texture instanceof WebGLRenderbuffer)gl.deleteRenderbuffer(texture);
    else gl.deleteTexture(texture);
    ownedTextures.delete(texture);return true;
  };
  module.robinManagedTextureUpload=(gl,texture,internal,components,allocated,chain,pixels)=>{
    if(!texture||gl.isContextLost()||!chain.length||chain.length%4||![3,4,9,10,11].includes(components))return false;
    const compressed=components>=9;
    if(compressed&&!gl.getExtension('WEBGL_compressed_texture_s3tc'))return false;
    const resize=allocated&&module.robinHD?.rewrite(texture,gl);
    shadow(gl).external();
    const previous=gl.getParameter(gl.TEXTURE_BINDING_2D),unpack=gl.getParameter(gl.PIXEL_UNPACK_BUFFER_BINDING);
    const keys=[gl.UNPACK_ALIGNMENT,gl.UNPACK_ROW_LENGTH,gl.UNPACK_SKIP_PIXELS,gl.UNPACK_SKIP_ROWS,
      gl.UNPACK_IMAGE_HEIGHT,gl.UNPACK_SKIP_IMAGES,gl.UNPACK_FLIP_Y_WEBGL,gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL];
    const saved=keys.map(key=>gl.getParameter(key)),format=components===3?gl.RGB:gl.RGBA;
    try {
      gl.bindTexture(gl.TEXTURE_2D,texture);gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER,null);
      if(resize)gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAX_LEVEL,0);
      keys.forEach((key,i)=>gl.pixelStorei(key,i===0?1:0));
      for(let i=0;i<chain.length;i+=4) {
        const [width,height,offset,length]=chain.subarray(i,i+4),data=pixels.subarray(offset,offset+length);
        if(compressed) {
          if(allocated)gl.compressedTexSubImage2D(gl.TEXTURE_2D,i/4,0,0,width,height,internal,data);
          else gl.compressedTexImage2D(gl.TEXTURE_2D,i/4,internal,width,height,0,data);
        } else if(allocated&&!resize)gl.texSubImage2D(gl.TEXTURE_2D,i/4,0,0,width,height,format,gl.UNSIGNED_BYTE,data);
        else gl.texImage2D(gl.TEXTURE_2D,i/4,internal,width,height,0,format,gl.UNSIGNED_BYTE,data);
        storage.uploads++;storage.uploadBytes+=length;
        if(compressed)storage.compressedUploads=(storage.compressedUploads||0)+1;
      }
      if(module.robinBridgeValidate&&gl.getError()!==gl.NO_ERROR)throw Error('Managed texture upload failed');
      if(!allocated)module.robinHD?.upload(texture,components,chain,pixels);
      if(!allocated){storage.textures++;storage.levels+=chain.length/4;}
      return true;
    } finally {
      keys.forEach((key,i)=>gl.pixelStorei(key,saved[i]));
      gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER,unpack);gl.bindTexture(gl.TEXTURE_2D,previous);
    }
  };
  module.robinTextureUpload=(gl,p,pixels)=>{
    if(gl.isContextLost()||p[2]!==gl.TEXTURE_2D||p[11]!==gl.UNSIGNED_BYTE)return false;
    const s=shadow(gl);s.external();
    if(!gl.getParameter(gl.TEXTURE_BINDING_2D)||gl.getParameter(gl.PIXEL_UNPACK_BUFFER_BINDING))return false;
    gl.pixelStorei(gl.UNPACK_ALIGNMENT,1);
    try {
      gl.texSubImage2D(p[2],p[3],p[5],p[6],p[7],p[8],p[10],p[11],pixels);
      if(module.robinBridgeValidate&&gl.getError()!==gl.NO_ERROR)throw Error('Native texture upload failed');
      storage.uploads++;storage.uploadBytes+=pixels.length;storage.formats[p[1]]=(storage.formats[p[1]]||0)+1;
      return true;
    } finally { gl.pixelStorei(gl.UNPACK_ALIGNMENT,4); } // Wine's upload postcondition.
  };
  module.robinTargetBind=(gl,target,framebuffer,drawFramebuffer,defaultFramebuffer)=>{
    if(gl.isContextLost())return false;
    shadow(gl).external();
    if(target===gl.READ_FRAMEBUFFER) {
      // Preserve the existing presentation workaround: force the underlying
      // transfer bindings back into sync even when exposed bindings match.
      gl.bindFramebuffer(gl.FRAMEBUFFER,defaultFramebuffer);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER,framebuffer);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER,drawFramebuffer);
    } else gl.bindFramebuffer(target,framebuffer);
    storage.transitions++;return true;
  };
  module.robinClearTargets=(gl,p,color,depth,rects)=>{
    if(gl.isContextLost()||(!color&&!depth)||p[13]&~7)return false;
    const s=shadow(gl);s.external();
    const save=!s.exclusive;
    const old=save&&gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING),scissor=save&&gl.isEnabled(gl.SCISSOR_TEST);
    const box=save&&gl.getParameter(gl.SCISSOR_BOX),colorMask=save&&gl.getParameter(gl.COLOR_WRITEMASK),depthMask=save&&gl.getParameter(gl.DEPTH_WRITEMASK);
    const frontMask=save&&gl.getParameter(gl.STENCIL_WRITEMASK),backMask=save&&gl.getParameter(gl.STENCIL_BACK_WRITEMASK);
    const f=new Float32Array(p.buffer,p.byteOffset,p.length),rgba=f.slice(14,18);
    if(p[20])for(let i=0;i<3;i++)rgba[i]=rgba[i]<=0.0031308?12.92*rgba[i]:1.055*Math.pow(rgba[i],1/2.4)-0.055;
    try {
      const scene=targetFramebuffer(gl,color,p[2],depth,p[4],!!p[6]);
      if(!scene)return false;
      if(module.robinAO&&color===module.robinOwnedDevice?.backbuffer&&(p[13]&2)) {
        const r=contexts.get(gl);
        if(r?.worldFocal) {
          if(!(p[13]&1)&&!rects.length&&(module.robinAmbient||r.sun||module.robinCinematic)) {
            r.ao??=module.robinAO(gl,module.robinAmbient,module.robinShadows,!!module.robinShadowMap,!!module.robinCinematic);
            r.ao.draw(scene,r.worldDepth,r.worldFocal,r.sun,r.shadowMap?.matrix,r.worldClip,module.robinCinematic);
            r.last=null; // Rebind the packet pipeline after the fullscreen draw.
          }
          r.worldFocal=0;
          r.sun=null;
          r.shadowMap?.reset();
        }
      }
      gl.enable(gl.SCISSOR_TEST);gl.colorMask(true,true,true,true);gl.depthMask(true);gl.stencilMask(0xffffffff);
      const draw=Array.from(p.subarray(7,11),v=>v|0);
      const scale=ownedTextures.get(color||depth)??1;
      const clear=rect=>{
        const x=Math.max(draw[0],rect[0]),y=Math.max(draw[1],rect[1]);
        const right=Math.min(draw[2],rect[2]),bottom=Math.min(draw[3],rect[3]);
        if(right<=x||bottom<=y)return;
        const leftPixel=module.robinWide?Math.round(x*scale*4/3):x*scale;
        const rightPixel=module.robinWide?Math.round(right*scale*4/3):right*scale;
        gl.scissor(leftPixel,y*scale,rightPixel-leftPixel,(bottom-y)*scale);
        if(p[13]&1&&color)gl.clearBufferfv(gl.COLOR,0,rgba);
        const z=!!(p[13]&2)&&!!p[5],s=!!(p[13]&4)&&!!p[6];
        if(z&&s)gl.clearBufferfi(gl.DEPTH_STENCIL,0,f[18],p[19]);
        else if(z)gl.clearBufferfv(gl.DEPTH,0,new Float32Array([f[18]]));
        else if(s)gl.clearBufferiv(gl.STENCIL,0,new Int32Array([p[19]]));
      };
      if(rects.length)for(let i=0;i<rects.length;i+=4)clear(rects.subarray(i,i+4));
      else clear(draw);
      if(module.robinBridgeValidate&&gl.getError()!==gl.NO_ERROR)throw Error('Native target clear failed');
      frameStats.clears++;return true;
    } finally {
      if(save) {
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER,old);gl.scissor(...box);gl[scissor?'enable':'disable'](gl.SCISSOR_TEST);
        gl.colorMask(...colorMask);gl.depthMask(depthMask);
        gl.stencilMaskSeparate(gl.FRONT,frontMask);gl.stencilMaskSeparate(gl.BACK,backMask);
      } else {
        gl.disable(gl.SCISSOR_TEST);
        const last=contexts.get(gl)?.last;
        if(last)last.depthMask=1;
      }
    }
  };
  module.robinTextureReadback=(gl,texture,level,width,height,pixels)=>{
    if(!texture||gl.isContextLost()||pixels.length!==width*height*4)return false;
    shadow(gl).external();
    const read=gl.getParameter(gl.READ_FRAMEBUFFER_BINDING),draw=gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING);
    const pack=gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING);
    const keys=[gl.PACK_ALIGNMENT,gl.PACK_ROW_LENGTH,gl.PACK_SKIP_PIXELS,gl.PACK_SKIP_ROWS];
    const saved=keys.map(key=>gl.getParameter(key));
    try {
      const source=targetFramebuffer(gl,texture,level,null,0,false);if(!source)return false;
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER,source);gl.readBuffer(gl.COLOR_ATTACHMENT0);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER,null);keys.forEach((key,i)=>gl.pixelStorei(key,i===0?1:0));
      gl.readPixels(0,0,width,height,gl.RGBA,gl.UNSIGNED_BYTE,pixels);
      if(module.robinBridgeValidate&&gl.getError()!==gl.NO_ERROR)throw Error('Native texture readback failed');
      storage.readbacks=(storage.readbacks||0)+1;return true;
    } finally {
      keys.forEach((key,i)=>gl.pixelStorei(key,saved[i]));gl.bindBuffer(gl.PIXEL_PACK_BUFFER,pack);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER,read);gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER,draw);
    }
  };
  module.robinTextureCopy=(gl,p,source,destination,shape,components,pixels)=>{
    if(!ownedTextures.has(destination)||source===destination||gl.isContextLost())return false;
    const [levels,width,height,allocated]=shape,w=p[9]-p[7],h=p[10]-p[8];
    if(!source&&pixels.length!==w*h*components)return false;
    shadow(gl).external();
    const read=gl.getParameter(gl.READ_FRAMEBUFFER_BINDING),draw=gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING);
    const texture=gl.getParameter(gl.TEXTURE_BINDING_2D),unpack=gl.getParameter(gl.PIXEL_UNPACK_BUFFER_BINDING);
    const keys=[gl.UNPACK_ALIGNMENT,gl.UNPACK_ROW_LENGTH,gl.UNPACK_SKIP_PIXELS,gl.UNPACK_SKIP_ROWS,
      gl.UNPACK_IMAGE_HEIGHT,gl.UNPACK_SKIP_IMAGES,gl.UNPACK_FLIP_Y_WEBGL,gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL];
    const saved=keys.map(key=>gl.getParameter(key)),format=components===3?gl.RGB:gl.RGBA;
    try {
      if(source) {
        const fbo=targetFramebuffer(gl,source,p[5],null,0,false);if(!fbo)return false;
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER,fbo);gl.readBuffer(gl.COLOR_ATTACHMENT0);
      }
      gl.bindTexture(gl.TEXTURE_2D,destination);gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER,null);
      keys.forEach((key,i)=>gl.pixelStorei(key,i===0?1:0));
      if(!allocated)for(let level=0;level<levels;level++)
        gl.texImage2D(gl.TEXTURE_2D,level,p[17],Math.max(1,width>>>level),Math.max(1,height>>>level),0,format,gl.UNSIGNED_BYTE,null);
      if(source)gl.copyTexSubImage2D(gl.TEXTURE_2D,p[6],p[11],p[12],p[7],p[8],w,h);
      else gl.texSubImage2D(gl.TEXTURE_2D,p[6],p[11],p[12],w,h,format,gl.UNSIGNED_BYTE,pixels);
      if(module.robinBridgeValidate&&gl.getError()!==gl.NO_ERROR)throw Error('Native texture copy failed');
      storage.copies=(storage.copies||0)+1;return true;
    } finally {
      keys.forEach((key,i)=>gl.pixelStorei(key,saved[i]));
      gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER,unpack);gl.bindTexture(gl.TEXTURE_2D,texture);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER,read);gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER,draw);
    }
  };
  module.robinTextureMaterialize=(gl,texture,internal,format,type,levels,width,height,allocated,clear,initialized)=>{
    if(!ownedTextures.has(texture)||gl.isContextLost()||!levels||levels>16||!width||!height)return false;
    shadow(gl).external();
    const previous=gl.getParameter(gl.TEXTURE_BINDING_2D),unpack=gl.getParameter(gl.PIXEL_UNPACK_BUFFER_BINDING);
    try {
      if(!allocated) {
        gl.bindTexture(gl.TEXTURE_2D,texture);gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER,null);
        for(let level=0;level<levels;level++)
          gl.texImage2D(gl.TEXTURE_2D,level,internal,Math.max(1,width>>>level),Math.max(1,height>>>level),0,format,type,null);
        storage.textures++;storage.levels+=levels;
      }
      if(initialized&&!module.robinClearTargets(gl,clear,clear[1]?texture:null,clear[3]?texture:null,[]))return false;
      if(module.robinBridgeValidate&&gl.getError()!==gl.NO_ERROR)throw Error('Target materialization failed');
      frameStats.materializations=(frameStats.materializations||0)+1;return true;
    } finally {
      gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER,unpack);gl.bindTexture(gl.TEXTURE_2D,previous);
    }
  };
  module.robinPresent=(gl,p,texture,destination,resolve)=>{
    if(!texture||gl.isContextLost())return false;
    const s=shadow(gl);s.external();
    const read=!s.exclusive&&gl.getParameter(gl.READ_FRAMEBUFFER_BINDING),draw=!s.exclusive&&gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING);
    const scissor=!s.exclusive&&gl.isEnabled(gl.SCISSOR_TEST);
    try {
      let source=targetFramebuffer(gl,texture,0,null,0,false);if(!source)return false;
      gl.disable(gl.SCISSOR_TEST);
      if(resolve) {
        // WebGL requires identical rectangles for a multisample resolve.
        // Flip vertically only in the following single-sample blit.
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER,source);gl.readBuffer(gl.COLOR_ATTACHMENT0);
        source=targetFramebuffer(gl,resolve,0,null,0,false);if(!source)return false;
        gl.blitFramebuffer(0,0,p[4],p[5],0,0,p[4],p[5],gl.COLOR_BUFFER_BIT,gl.NEAREST);
      }
      // Reset the transfer binding pair, as required by the browser adapter
      // after presentation. Wine's cached bindings still see their old pair.
      gl.bindFramebuffer(gl.FRAMEBUFFER,destination);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER,source);gl.readBuffer(gl.COLOR_ATTACHMENT0);
      gl.blitFramebuffer(p[2]|0,p[3]|0,p[4]|0,p[5]|0,p[6]|0,p[7]|0,p[8]|0,p[9]|0,
        gl.COLOR_BUFFER_BIT,p[10]?gl.LINEAR:gl.NEAREST);
      if(module.robinBridgeValidate&&gl.getError()!==gl.NO_ERROR)throw Error('Native present blit failed');
      frameStats.presents++;return true;
    } finally {
      if(!s.exclusive) {
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER,read);gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER,draw);
        gl[scissor?'enable':'disable'](gl.SCISSOR_TEST);
      }
    }
  };
  module.robinTextureStorage=(gl,p)=>{
    if(gl.isContextLost()||p[2]!==gl.TEXTURE_2D||p[1]>1||!p[3]||p[3]>32||!p[5]||!p[6])return false;
    shadow(gl).external();
    if(!gl.getParameter(gl.TEXTURE_BINDING_2D))return false;
    // The mutable Wine caller already unbound its unpack buffer. Leave all
    // bindings untouched; the immutable path does not use an unpack buffer.
    if(!p[1]&&gl.getParameter(gl.PIXEL_UNPACK_BUFFER_BINDING))return false;
    if(p[1])gl.texStorage2D(p[2],p[3],p[4],p[5],p[6]);
    else for(let level=0;level<p[3];level++)
      gl.texImage2D(p[2],level,p[4],Math.max(1,p[5]>>>level),Math.max(1,p[6]>>>level),0,p[7],p[8],null);
    if(module.robinBridgeValidate&&gl.getError()!==gl.NO_ERROR)throw Error('Texture allocation failed');
    storage.textures++;storage.levels+=p[3];return true;
  };
  module.robinTargetAttach=(gl,target,rbMask,flags,objects,textures,renderbuffers)=>{
    if(gl.isContextLost()||![gl.FRAMEBUFFER,gl.READ_FRAMEBUFFER,gl.DRAW_FRAMEBUFFER].includes(target))return false;
    const resolved=[];
    // Validate the entire set first. Layered/cube/3D attachments retain Wine.
    for(let i=0;i<objects.length/4;i++) {
      const [id,type,level,layer]=objects.subarray(i*4,i*4+4),rb=!!(rbMask&(1<<i));
      if(id&&(!rb&&(type!==gl.TEXTURE_2D||layer!==0)))return false;
      const object=id?(rb?renderbuffers[id]:textures[id]):null;
      if(id&&!object)return false;
      resolved.push({object,rb,level});
    }
    const s=shadow(gl);s.external();
    if(!gl.getParameter(target===gl.READ_FRAMEBUFFER?gl.READ_FRAMEBUFFER_BINDING:gl.DRAW_FRAMEBUFFER_BINDING))return false;
    const attach=(slot,r)=>{
      if(r?.object&&r.rb)gl.framebufferRenderbuffer(target,slot,gl.RENDERBUFFER,r.object);
      else gl.framebufferTexture2D(target,slot,gl.TEXTURE_2D,r?.object||null,r?.object?r.level:0);
    };
    for(let i=1;i<resolved.length;i++)attach(gl.COLOR_ATTACHMENT0+i-1,resolved[i]);
    attach(gl.DEPTH_ATTACHMENT,flags&2?resolved[0]:null);
    attach(gl.STENCIL_ATTACHMENT,flags&4?resolved[0]:null);
    if(module.robinBridgeValidate&&gl.getError()!==gl.NO_ERROR)throw Error('Target attachment failed');
    storage.attachments++;return true;
  };
  module.robinBufferUpload=(gl,buffer,offset,bytes)=>{
    if(!buffer||gl.isContextLost())return false;
    const s=shadow(gl);s.external();
    const old=s.get(gl.COPY_WRITE_BUFFER_BINDING);
    try {
      gl.bindBuffer(gl.COPY_WRITE_BUFFER,buffer);
      gl.bufferSubData(gl.COPY_WRITE_BUFFER,offset,bytes);
      if(module.robinBridgeValidate&&gl.getError()!==gl.NO_ERROR)throw Error('Native buffer upload failed');
      return true;
    } finally { gl.bindBuffer(gl.COPY_WRITE_BUFFER,old); }
  };
  // Adjacent indexed draws may share one GL call when all non-shader state
  // matches. gl_DrawID selects a separate packet for each primitive range.
  const fixed=[1,3,4,5,7,8,9,10,11,12,13,14,15,16,17,18,19,20,26,27,28,29,30,32,410,487];
  const counts=new Int32Array(128),offsets=new Int32Array(128);
  function compatible(data,a,b) {
    for(let i=0;i<fixed.length;i++)if(data[a+fixed[i]]!==data[b+fixed[i]])return false;
    return true;
  }
  stats.batches=stats.submissions=0;
  module.robinSubmitPackets=data=>{
    const d=module.robinOwnedDevice,gl=d.gl,resources=module.robinNativeResources;
    const multi=shadow(gl).multi,n=data.length/512;
    const gpu=timingActive?beginGpu(gl,n):null,start=timingActive?performance.now():0;
    stats.batches++;stats.calls+=n;
    try {
      for(let i=0;i<n;) {
        const at=i*512,p=data.subarray(at,at+512);
        let length=1;
        if(multi&&!p[487]&&!p[410]) {
          if(p[511])length=p[511];
          else while(i+length<n&&compatible(data,at,at+length*512))length++;
          if(length>1)for(let j=0;j<length;j++) {
            counts[j]=data[at+j*512+2];offsets[j]=data[at+j*512+6];
          }
        }
        if(!draw(gl,p,resources.get(p[3]),resources.get(p[5]),resources.get(p[7]),resources.get(p[412]),
            d.backbuffer,d.depthBuffer,data,i,length))throw Error('Native packet submission failed');
        stats.submissions++;i+=length;
      }
      // Replay before the next upload can overwrite streamed geometry.
      if(module.robinShadowMap) {
        const r=contexts.get(gl);
        if(r?.worldFocal) {
          r.shadowMap??=module.robinShadowMap(gl);
          if(r.shadowMap.cast(data,resources,r.sun,hudFocalScale,r.lightDistance))r.last=null;
        }
      }
    } finally {
      if(timingActive){timing.flushMs+=performance.now()-start;timing.flushes++;timing.flushDraws+=n;}
      if(gpu){raw(gl,'endQuery',gpu.ext.TIME_ELAPSED_EXT);gpuPending.push(gpu);}
    }
  };
  const draw = (gl, p, vertices, indices, texture, texture1, targetColor, targetDepth,stream,first=0,length=1) => {
    if(!flushing&&!stream)stats.calls++;
    if (module.robinBridgeDisabled&&!flushing) return reject();
    if (!(gl instanceof WebGL2RenderingContext) || gl.isContextLost()) return reject();
    if (!vertices || (!p[487] && !indices) || !texture) return reject();
    if(p[480]&&(!targetColor||(p[483]&&!targetDepth)))return reject();
    if(p[8]!==0 && p[8]!==2 && p[8]!==4) return reject();
    if(p[33] && (![0x112,0x152].includes(p[9]) || !p[40])) return reject();
    const floats=new Float32Array(p.buffer,p.byteOffset,p.length);
    if(p[59]>3 || (p[59] && p[9]===0x144)
      || (p[59]===3 && floats[61]===floats[62])) return reject();
    const wraps = {1:gl.REPEAT, 2:gl.MIRRORED_REPEAT, 3:gl.CLAMP_TO_EDGE};
    if (!(p[26] in wraps) || !(p[27] in wraps) || ![1,2].includes(p[28]) || ![1,2].includes(p[29]) || p[32]>2) return reject();
    if(p[410] && (!texture1 || ![4,13].includes(p[410]) || ![2,3,4].includes(p[411])
      || !(p[433] in wraps) || !(p[434] in wraps) || ![1,2].includes(p[438]) || ![1,2].includes(p[437]) || p[439]>2)) return reject();
    if(queue.length&&queue[0][0]!==gl)module.robinBridgeFlush();
    const s=shadow(gl);
    // Older runtimes cannot flush before a swap/context switch. They must
    // submit immediately, even when they load this newer JavaScript renderer.
    if(!stream&&!flushing&&module.robinBridgeCanDefer&&contexts.has(gl)) {
      queue.push([gl,p.slice(),vertices,indices,texture,texture1,targetColor,targetDepth]);module.robinBridgePending=true;
      if(queue.length===128)module.robinBridgeFlush();
      return 1;
    }
    const previous=stream?contexts.get(gl)?.last:s.begin();
    const state = stream || previous || {
      program: s.get(gl.CURRENT_PROGRAM), vao: s.get(gl.VERTEX_ARRAY_BINDING),
      framebuffer: s.get(gl.DRAW_FRAMEBUFFER_BINDING),
      buffer: s.get(gl.ARRAY_BUFFER_BINDING), active: s.get(gl.ACTIVE_TEXTURE),
      viewport: s.get(gl.VIEWPORT), color: s.get(gl.COLOR_WRITEMASK),
      depth: [s.get(gl.DEPTH_FUNC),s.get(gl.DEPTH_WRITEMASK),s.get(gl.DEPTH_RANGE)],
      cull: [s.get(gl.CULL_FACE_MODE),s.get(gl.FRONT_FACE)],
      blend: [gl.BLEND_SRC_RGB,gl.BLEND_DST_RGB,gl.BLEND_SRC_ALPHA,gl.BLEND_DST_ALPHA,
        gl.BLEND_EQUATION_RGB,gl.BLEND_EQUATION_ALPHA].map(x=>s.get(x)),
      enable: [gl.BLEND,gl.DEPTH_TEST,gl.CULL_FACE,gl.SCISSOR_TEST,gl.STENCIL_TEST,gl.RASTERIZER_DISCARD,
        gl.POLYGON_OFFSET_FILL,gl.SAMPLE_ALPHA_TO_COVERAGE,gl.SAMPLE_COVERAGE]
        .map(x=>[x,s.isEnabled(x)])
    };
    if(!stream&&!previous) {
      gl.activeTexture(gl.TEXTURE2);
      state.texture1=s.texture();state.sampler1=s.sampler();
      gl.activeTexture(gl.TEXTURE1);
      state.packetTexture=s.texture();state.packetSampler=s.sampler();
      gl.activeTexture(gl.TEXTURE0);
      state.texture = s.texture(); state.sampler = s.sampler();
    }
    try {
      if(!stream&&module.robinBridgeValidate && (stats.draws+1)%251===0) s.verify();
      if(p[480]) {
        if(!first&&!targetFramebuffer(gl,targetColor,p[482],targetDepth,p[484],!!p[486]))return 0;
      } else if(s.get(gl.DRAW_FRAMEBUFFER_BINDING)!==state.framebuffer)
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER,state.framebuffer);
      let r = contexts.get(gl);
      if (!r) {
        // Integer texels preserve packet bits, including floats, without CPU
        // conversion. Both shader stages address the same immutable draw row.
        const packetShader=`
              precision highp float; precision highp int;
              uniform highp usampler2D packets; uniform int packetRow;
              uvec4 raw(int x){return texelFetch(packets,ivec2(x,drawRow),0);}
              vec4 value(int x){return uintBitsToFloat(raw(x));}
              uint word(int x){return raw(x/4)[x%4];}
              float scalar(int x){return uintBitsToFloat(word(x));}
              mat4 matrix(int x){return mat4(value(x),value(x+1),value(x+2),value(x+3));}
              vec4 material(int x){return value(36+x);}
              vec4 light(int x){return value(42+x);}
              vec4 rgba(uint x){return vec4((x>>16)&255u,(x>>8)&255u,x&255u,x>>24)/255.0;}
              #define projection matrix(16)
              #define modelview matrix(20)
              #define normalMatrix matrix(24)
              #define textureMatrix matrix(28)
              #define transformed (word(9)==324u)
              #define hasNormal (word(9)==274u || word(9)==338u)
              #define hasColor (word(9)!=274u)
              #define lighting (word(40)!=0u)
              #define normalizeNormal (word(43)!=0u)
              #define specularEnabled (word(33)!=0u)
              #define localViewer (word(34)!=0u)
              #define shininess scalar(160)
              #define viewport vec4(word(14),word(15),word(16),word(17))
              #define ySign scalar(408)
              #define ambient value(41)
              #define sources ivec3(word(44)!=0u&&hasColor&&word(45)==1u?1:0,word(44)!=0u&&hasColor&&word(46)==1u?1:0,word(44)!=0u&&hasColor&&word(48)==1u?1:0)
              #define alphaRef (word(23)!=0u?float(word(25))/255.0:-1.0)
              #define textureFactor rgba(word(50)!=0u?word(49):0xffffffffu)
              #define fogMode int(word(59))
              #define fogColor rgba(word(60)).rgb
              #define fogParameters vec3(scalar(62),word(59)==3u?1.0/(scalar(62)-scalar(61)):0.0,scalar(63))
            `;
        const compile = (type, text) => {
          const rowSource=!s.multi?'#define drawRow packetRow\n':type===gl.VERTEX_SHADER
            ?'#extension GL_ANGLE_multi_draw : require\nflat out highp int drawRow;\n'
            :'flat in highp int drawRow;\n';
          text='#version 300 es\n'+rowSource+packetShader+text;
          const shader = gl.createShader(type); gl.shaderSource(shader,text); gl.compileShader(shader);
          if (!gl.getShaderParameter(shader,gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(shader));
          return shader;
        };
        const hd=s.exclusive&&module.robinHD;
        const cinematic=hd&&module.robinCinematic;
        const vs = compile(gl.VERTEX_SHADER, `
          layout(location=0) in vec4 position;
          layout(location=1) in vec4 color;
          layout(location=2) in vec2 uv;
          layout(location=3) in vec3 normal;
          invariant gl_Position;
          ${cinematic?'out vec3 viewPosition;':''}
          out vec4 diffuse; out vec3 specular; out vec2 texcoord; out vec2 reflectionCoord; out float fogDepth;
          vec3 norm(vec3 v) { float d=dot(v,v); return d==0.0?v:v*inversesqrt(d); }
          vec4 source(int s,vec4 m,vec4 c) { return s==1?c:m; }
          void main() {
            ${s.multi?'drawRow=packetRow+gl_DrawID;':''}
            vec4 ec=vec4(position.xyz,1.0);
            vec4 vertexColor=hasColor?color.bgra:vec4(1.0);
            if(transformed) {
              gl_Position=projection*ec;
              if(position.w!=0.0) gl_Position/=position.w;
              texcoord=uv;
            } else {
              ec=modelview*ec;
              gl_Position=projection*ec;
              gl_Position=vec4(gl_Position.x+gl_Position.w/viewport.z,
                ySign*(-gl_Position.y+gl_Position.w/viewport.w),
                2.0*gl_Position.z-gl_Position.w,gl_Position.w);
              ${module.robinWide?`if(projection[2].w!=0.0 && abs(projection[0].x)<${hudFocalScale}.0) gl_Position.x*=0.75;`:''}
              ec/=ec.w;
              texcoord=(textureMatrix*vec4(uv,0.0,1.0)).xy;
            }
            ${cinematic?'viewPosition=ec.xyz;':''}
            // Match Wine's table-fog coordinate, including its orthographic
            // projection test and D3D-to-GL clip-depth conversion.
            bool ortho=projection[0].w==0.0 && projection[1].w==0.0
              && projection[2].w==0.0 && projection[3].w==1.0;
            fogDepth=ortho?gl_Position.z*0.5+0.5:abs(ec.z);
            diffuse=vertexColor;
            specular=vec3(0.0);
            vec3 n=hasNormal?mat3(normalMatrix)*normal:vec3(0.0);
            if(normalizeNormal) n=norm(n);
            reflectionCoord=vec2(0.0);
            if(word(410)!=0u) reflectionCoord=(matrix(104)*vec4(reflect(norm(ec.xyz),n),1.0)).xy;
            if(lighting) {
              vec3 a=ambient.rgb,d=vec3(0.0);
              for(int i=0;i<8;i++) {
                int t=int(word(400+i)),o=i*7;
                if(t==0) continue;
                vec3 dir; float att=1.0;
                if(t==1 || t==2) {
                  dir=light(o+3).xyz-ec.xyz;
                  float distance=length(dir);
                  if(distance>light(o+5).x) continue;
                  att=1.0/dot(vec3(1.0,distance,distance*distance),light(o+6).xyz);
                  dir=norm(dir);
                  if(t==2) {
                    float c=dot(-dir,norm(light(o+4).xyz));
                    vec4 cone=light(o+5);
                    att*=c>cone.z?1.0:c<=cone.w?0.0:pow((c-cone.w)/(cone.z-cone.w),cone.y);
                  }
                } else dir=norm(t==3?light(o+4).xyz:light(o+3).xyz);
                a+=light(o+2).rgb*att;
                d+=clamp(dot(dir,n),0.0,1.0)*light(o).rgb*att;
                if(specularEnabled) {
                  vec3 viewer=localViewer?-norm(ec.xyz):vec3(0.0,0.0,-1.0);
                  float h=dot(n,norm(dir+viewer));
                  if(dot(dir,n)>0.0 && h>0.0)
                    specular+=pow(h,shininess)*light(o+1).rgb*att;
                }
              }
              vec4 md=source(sources.x,material(0),vertexColor);
              diffuse=clamp(vec4(source(sources.y,material(1),vertexColor).rgb*a
                +md.rgb*d+source(sources.z,material(3),vertexColor).rgb,md.a),0.0,1.0);
              vec4 ms=source(word(44)!=0u&&hasColor&&word(447)==1u?1:0,material(2),vertexColor);
              specular=clamp(ms.rgb*specular,0.0,1.0);
            }
          }`);
        const fs = compile(gl.FRAGMENT_SHADER, `
          uniform sampler2D image; uniform sampler2D reflectionImage;
          ${hd?'uniform sampler2D grain; uniform int surface;':''}
          ${cinematic?`in vec3 viewPosition;
          uniform sampler2D relief;
          uniform bool hasRelief;
          // Reconstruct the texture axes from the triangle, including mirrored
          // UVs. Prelit terrain has no vertex normals or active D3D lights.
          float reliefLight(vec2 uv) {
            vec3 dx=dFdx(viewPosition),dy=dFdy(viewPosition);
            vec2 u=dFdx(uv),v=dFdy(uv);
            float handed=sign(u.x*v.y-u.y*v.x);
            vec3 tangent=dx*v.y-dy*u.y, up=dx*v.x-dy*u.x;
            tangent*=handed*inversesqrt(max(dot(tangent,tangent),1e-24));
            up*=handed*inversesqrt(max(dot(up,up),1e-24));
            vec2 n=texture(relief,uv).xy*2.0-1.0;
            vec3 key=word(400)==3u?light(4).xyz:vec3(-0.55,-0.75,-0.37);
            return clamp(dot(tangent*n.x+up*n.y,key),-0.45,0.45);
          }`:''}
          in float fogDepth;
          in vec4 diffuse; in vec3 specular; in vec2 texcoord; in vec2 reflectionCoord; out vec4 result;
          void main() {
            vec4 t=texture(image,texcoord);
            ${hd?`if(surface==1 || surface==2) {
              // Masonry UVs repeat across a wall, unlike the large ground tiles.
              vec2 uvDetail=texcoord*(surface==2?0.5:2.0);
              vec3 coarse=texture(grain,uvDetail).rgb-0.5;
              vec3 fine=texture(grain,uvDetail*3.0).rgb-0.5;
              vec3 detail=coarse*0.23+fine*0.38;
              // Grass and paths share a sheet. Blend before lighting and fog.
              float grass=smoothstep(-0.015,0.075,t.g-max(t.r,t.b));
              t.rgb*=1.0+(surface==2?detail.b:mix(detail.g,detail.r,grass));
              ${cinematic?'if(hasRelief)t.rgb*=1.0+reliefLight(texcoord)*(surface==2?0.85:0.55);':''}
            }`:''}
            ${cinematic?`if(surface==3) {
              // Cross two scales of the campaign's scrolling ocean texture.
              // Keep the game's shoreline blend and cloud reflections intact.
              vec3 ripple=texture(image,vec2(-texcoord.y,texcoord.x)*2.7).rgb;
              float crest=dot(t.rgb+ripple,vec3(0.14,0.29,0.07));
              t.rgb=mix(t.rgb,ripple,0.22)*vec3(0.58,0.94,1.02);
              t.rgb+=vec3(0.48,0.63,0.7)*smoothstep(0.65,0.94,crest);
            }`:''}
            result=t*diffuse;
            if(word(488)==2u)result.a=t.a;
            else if(word(488)==3u)result.a=diffuse.a;
            vec2 coord=reflectionCoord;
            if(word(409)==22u) {
              // Wine's WebGL V8U8 upload biases signed components into RGB8.
              // BUMPENVMAP changes coordinates, not the current RGBA value.
              coord+=mat2(value(112).xy,value(112).zw)*(t.xy*2.0-1.0);
              result=diffuse;
            }
            if(word(410)!=0u) {
              vec4 r=texture(reflectionImage,coord);
              result.rgb=word(410)==13u?mix(result.rgb,r.rgb,r.a):result.rgb*r.rgb;
              result.a=word(411)==2u?r.a:word(411)==3u?result.a:result.a*r.a;
            }
            result*=textureFactor;
            result.rgb+=specular;
            if(result.a<=alphaRef) discard;
            if(fogMode!=0) {
              float f=fogMode==3?(fogParameters.x-fogDepth)*fogParameters.y
                :fogMode==1?exp(-fogParameters.z*fogDepth)
                :exp(-fogParameters.z*fogParameters.z*fogDepth*fogDepth);
              result.rgb=mix(fogColor,result.rgb,clamp(f,0.0,1.0));
            }
          }`);
        const program=gl.createProgram(); gl.attachShader(program,vs); gl.attachShader(program,fs); gl.linkProgram(program);
        if(!gl.getProgramParameter(program,gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program));
        gl.deleteShader(vs); gl.deleteShader(fs);
        r={program,vao:gl.createVertexArray(),sampler:gl.createSampler(),sampler1:gl.createSampler()};
        if(s.exclusive&&module.robinAnisotropy>1) {
          const ext=gl.getExtension('EXT_texture_filter_anisotropic');
          if(ext) {
            const limit=gl.getParameter(ext.MAX_TEXTURE_MAX_ANISOTROPY_EXT);
            if(Number.isFinite(limit)&&limit>1) {
              r.anisotropyKey=ext.TEXTURE_MAX_ANISOTROPY_EXT;
              r.anisotropy=Math.min(module.robinAnisotropy,limit);
              r.currentAnisotropy=1;
            }
          }
        }
        r.packetTexture=gl.createTexture();r.packetSampler=gl.createSampler();
        r.packetData=new Uint32Array(128*512);
        r.packetRow=gl.getUniformLocation(program,'packetRow');
        r.packets=gl.getUniformLocation(program,'packets');
        r.reflectionImage=gl.getUniformLocation(program,'reflectionImage');
        if(hd) {
          r.grain=gl.getUniformLocation(program,'grain');
          r.surface=gl.getUniformLocation(program,'surface');
          if(cinematic) {
            r.relief=gl.getUniformLocation(program,'relief');
            r.hasRelief=gl.getUniformLocation(program,'hasRelief');
          }
          r.detailTexture=gl.createTexture();
          gl.activeTexture(gl.TEXTURE3);gl.bindTexture(gl.TEXTURE_2D,r.detailTexture);
          gl.texImage2D(gl.TEXTURE_2D,0,gl.RGB8,256,256,0,gl.RGB,gl.UNSIGNED_BYTE,hd.detailTile());
          gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR_MIPMAP_LINEAR);
          gl.generateMipmap(gl.TEXTURE_2D);
        }
        gl.activeTexture(gl.TEXTURE1);gl.bindTexture(gl.TEXTURE_2D,r.packetTexture);
        gl.texStorage2D(gl.TEXTURE_2D,1,gl.RGBA32UI,128,128);
        gl.samplerParameteri(r.packetSampler,gl.TEXTURE_MIN_FILTER,gl.NEAREST);
        gl.samplerParameteri(r.packetSampler,gl.TEXTURE_MAG_FILTER,gl.NEAREST);
        gl.activeTexture(gl.TEXTURE0);
        contexts.set(gl,r);
      }
      if(stream) {
        if(!first) {
          gl.activeTexture(gl.TEXTURE1);gl.bindTexture(gl.TEXTURE_2D,r.packetTexture);
          gl.bindSampler(1,r.packetSampler);
          gl.texSubImage2D(gl.TEXTURE_2D,0,0,0,128,stream.length/512,gl.RGBA_INTEGER,gl.UNSIGNED_INT,stream);
          gl.activeTexture(gl.TEXTURE0);
        }
      } else if(!batch||!batch.uploaded) {
        const items=batch?.items||[[gl,p,vertices,indices,texture]];
        const data=r.packetData,f=new Float32Array(data.buffer);
        for(let n=0;n<items.length;n++) {
          const packet=items[n][1],offset=n*512,sy=packet[480]||state.framebuffer?1:-1;
          data.set(packet,offset);f[offset+408]=sy;
          if(packet[9]===0x144)f.set([
            2/packet[16],0,0,0,0,sy*2/packet[17],0,0,0,0,2,0,
            (1-2*packet[14]-packet[16])/packet[16],sy*(1-2*packet[15]-packet[17])/packet[17],-1,1],offset+64);
        }
        const unpack=[gl.UNPACK_ALIGNMENT,gl.UNPACK_ROW_LENGTH,gl.UNPACK_SKIP_PIXELS,gl.UNPACK_SKIP_ROWS,
          gl.UNPACK_IMAGE_HEIGHT,gl.UNPACK_SKIP_IMAGES,gl.UNPACK_FLIP_Y_WEBGL,gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL];
        const old=unpack.map(x=>s.get(x)),pbo=s.get(gl.PIXEL_UNPACK_BUFFER_BINDING);
        gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER,null);
        unpack.forEach((key,i)=>gl.pixelStorei(key,i===0?4:0));
        gl.activeTexture(gl.TEXTURE1);gl.bindTexture(gl.TEXTURE_2D,r.packetTexture);
        gl.bindSampler(1,r.packetSampler);
        gl.texSubImage2D(gl.TEXTURE_2D,0,0,0,128,items.length,gl.RGBA_INTEGER,gl.UNSIGNED_INT,data);
        unpack.forEach((key,i)=>gl.pixelStorei(key,old[i]));gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER,pbo);
        gl.activeTexture(gl.TEXTURE0);
        if(batch)batch.uploaded=true;
      }
      // With no intervening Wine GL call, fixed bridge state is still bound.
      // Only compare consecutive draws in our owned state. External GL calls
      // restore Wine's state and make `previous` null, invalidating this cache.
      const last=previous&&!module.robinSubmissionReference?r.last:null;
      if(!previous) {
        gl.useProgram(r.program); gl.bindVertexArray(r.vao);
        gl.uniform1i(r.packets,1);
        gl.uniform1i(r.reflectionImage,2);
        if(r.detailTexture)gl.uniform1i(r.grain,3);
        if(r.relief)gl.uniform1i(r.relief,7);
        gl.enableVertexAttribArray(0); gl.enableVertexAttribArray(2);
        gl.bindSampler(0,r.sampler);
        gl.blendFunc(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA);gl.blendEquation(gl.FUNC_ADD);
        gl.colorMask(true,true,true,true);
      }
      const transformed=p[9]===0x144, hasNormal=p[9]===0x112||p[9]===0x152,hasColor=p[9]!==0x112;
      if(module.robinAO&&stream&&!transformed&&p[12]&&p[30]&&floats[75]===1&&
          floats[74]>1&&Math.abs(floats[64])<hudFocalScale) {
        r.worldDepth=floats[74];r.worldFocal=Math.abs(floats[69]);
        // Use the first directional key light, not the fill lights or HUD camera.
        // Packets are reused before the world depth clear, so copy the vector.
        if((module.robinShadows||module.robinShadowMap)&&!r.sun&&p[40]) {
          for(let i=0;i<8&&p[400+i];i++)if(p[400+i]===3) {
            const j=184+i*28;
            r.sun=[floats[j],floats[j+1],floats[j+2],floats[64]*(module.robinWide?0.75:1)];
            if(module.robinShadowMap) {
              r.lightDistance=Math.abs(floats[94]);
              // Reconstruct from the actual inset viewport, not the entire canvas.
              const scale=ownedTextures.get(targetColor)??1,wide=module.robinWide?0.75:1;
              r.worldClip=[-floats[78],wide/p[16],1/p[17],
                Math.round(p[14]*scale/wide),p[15]*scale,Math.round(p[16]*scale/wide),p[17]*scale];
            }
            break;
          }
        }
      }
      if(!last||last.vertices!==vertices||last.fvf!==p[9]||last.stride!==p[10]||last.offset!==p[4]) {
        gl.bindBuffer(gl.ARRAY_BUFFER,vertices);
        gl.vertexAttribPointer(0,transformed?4:3,gl.FLOAT,false,p[10],p[4]);
        gl[hasColor?'enableVertexAttribArray':'disableVertexAttribArray'](1);
        if(hasColor) gl.vertexAttribPointer(1,4,gl.UNSIGNED_BYTE,true,p[10],p[4]+(transformed?16:hasNormal?24:12));
        gl.vertexAttribPointer(2,2,gl.FLOAT,false,p[10],p[4]+(transformed?20:hasNormal?(hasColor?28:24):16));
        gl[hasNormal?'enableVertexAttribArray':'disableVertexAttribArray'](3);
        if(hasNormal) gl.vertexAttribPointer(3,3,gl.FLOAT,false,p[10],p[4]+12);
      }
      if(!last||last.indices!==indices)gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,indices);
      if(!last||last.texture!==texture) {
        gl.bindTexture(gl.TEXTURE_2D,texture);
        module.robinHD?.bind(gl,texture);
      }
      if(r.detailTexture) {
        let surface=transformed?0:module.robinHD.material(texture);
        if(r.relief) {
          const map=module.robinCinematic&&surface?module.robinHD.normal(texture):null;
          if(!module.robinCinematic&&surface===3)surface=0;
          if(r.lastMap!==map) {
            gl.uniform1i(r.hasRelief,!!map);
            gl.activeTexture(gl.TEXTURE7);gl.bindTexture(gl.TEXTURE_2D,map||r.detailTexture);
            gl.activeTexture(gl.TEXTURE0);r.lastMap=map;
          }
        }
        if(surface!==r.lastSurface) {
          gl.uniform1i(r.surface,surface);
          r.lastSurface=surface;
        }
      }
      const minFilters=[[gl.NEAREST,gl.LINEAR],[gl.NEAREST_MIPMAP_NEAREST,gl.LINEAR_MIPMAP_NEAREST],
        [gl.NEAREST_MIPMAP_LINEAR,gl.LINEAR_MIPMAP_LINEAR]];
      const min=minFilters[p[32]][p[28]-1],mag=p[29]===1?gl.NEAREST:gl.LINEAR;
      if(!last||last.min!==min)gl.samplerParameteri(r.sampler,gl.TEXTURE_MIN_FILTER,min);
      if(!last||last.mag!==mag)gl.samplerParameteri(r.sampler,gl.TEXTURE_MAG_FILTER,mag);
      if(r.anisotropy) {
        // Restore the shared primary sampler for screen-space UI and point-filtered draws.
        const level=!transformed&&p[32]&&p[28]===2&&p[29]===2?r.anisotropy:1;
        if(level!==r.currentAnisotropy) {
          gl.samplerParameterf(r.sampler,r.anisotropyKey,level);
          r.currentAnisotropy=level;
        }
      }
      if(!last||last.wrapS!==p[26])gl.samplerParameteri(r.sampler,gl.TEXTURE_WRAP_S,wraps[p[26]]);
      if(!last||last.wrapT!==p[27])gl.samplerParameteri(r.sampler,gl.TEXTURE_WRAP_T,wraps[p[27]]);
      // Bind a valid non-target texture even when the dynamic shader branch
      // is off: WebGL validates all statically active sampler uniforms.
      const secondary=p[410]?texture1:texture;
      if(!last||last.secondary!==secondary||last.stage1!==p[410]||p[410]) {
        gl.activeTexture(gl.TEXTURE2);gl.bindTexture(gl.TEXTURE_2D,secondary);
        gl.bindSampler(2,p[410]?r.sampler1:r.sampler);
        if(p[410]) {
          gl.samplerParameteri(r.sampler1,gl.TEXTURE_MIN_FILTER,minFilters[p[439]][p[438]-1]);
          gl.samplerParameteri(r.sampler1,gl.TEXTURE_MAG_FILTER,p[437]===1?gl.NEAREST:gl.LINEAR);
          gl.samplerParameteri(r.sampler1,gl.TEXTURE_WRAP_S,wraps[p[433]]);
          gl.samplerParameteri(r.sampler1,gl.TEXTURE_WRAP_T,wraps[p[434]]);
        }
        gl.activeTexture(gl.TEXTURE0);
      }
      if(!stream&&!previous) for(const [key] of state.enable)
        if(key!==gl.BLEND&&key!==gl.DEPTH_TEST&&key!==gl.CULL_FACE) gl.disable(key);
      if(!last||last.blend!==p[20])gl[p[20]?'enable':'disable'](gl.BLEND);
      if(!last||last.depth!==p[30])gl[p[30]?'enable':'disable'](gl.DEPTH_TEST);
      if(!last||last.cull!==p[11])gl[p[11]!==1?'enable':'disable'](gl.CULL_FACE);
      if(!last||last.depthFunc!==p[13])gl.depthFunc(gl.NEVER+p[13]-1);
      if(!last||last.depthMask!==p[12])gl.depthMask(!!p[12]);
      if(!last||last.near!==p[18]||last.far!==p[19])gl.depthRange(floats[18],floats[19]);
      const offscreen=!!stream||!!s.get(gl.DRAW_FRAMEBUFFER_BINDING);
      const scale=ownedTextures.get(targetColor)??1;
      let x=p[14]*scale,width=p[16]*scale;
      const height=p[17]*scale;
      if(module.robinWide) {
        if(!transformed&&floats[75]!==0&&Math.abs(floats[64])<hudFocalScale) {
          x=Math.round(x*4/3);width=Math.round(width*4/3);
        } else x+=Math.round(gl.drawingBufferWidth/8);
      }
      const y=offscreen?p[15]*scale:gl.drawingBufferHeight-p[15]-height;
      if(!last||last.x!==x||last.y!==y||last.width!==width||last.height!==height)
        gl.viewport(x,y,width,height);
      if(p[11]!==1&&(!last||last.cull!==p[11]||last.offscreen!==offscreen)) {
        gl.cullFace(gl.BACK);gl.frontFace(p[11]===(offscreen?3:2)?gl.CCW:gl.CW);
      }
      gl.uniform1i(r.packetRow,batch?row:first);
      if(length>1)s.multi.multiDrawElementsWEBGL(p[1]===4?gl.TRIANGLES:gl.TRIANGLE_STRIP,counts,0,
        p[8]===4?gl.UNSIGNED_INT:gl.UNSIGNED_SHORT,offsets,0,length);
      else if(p[487])gl.drawArrays(p[1]===4?gl.TRIANGLES:gl.TRIANGLE_STRIP,0,p[2]);
      else gl.drawElements(p[1]===4?gl.TRIANGLES:gl.TRIANGLE_STRIP,p[2],p[8]===4?gl.UNSIGNED_INT:gl.UNSIGNED_SHORT,p[6]);
      r.last=module.robinSubmissionReference?null:{vertices,indices,texture,secondary,stage1:p[410],fvf:p[9],stride:p[10],offset:p[4],min,mag,
        wrapS:p[26],wrapT:p[27],near:p[18],far:p[19],x,y,width,height,
        blend:p[20],depth:p[30],cull:p[11],depthFunc:p[13],depthMask:p[12],offscreen};
      if(module.robinBridgeValidate) {
        const error=gl.getError();
        if(error!==gl.NO_ERROR) throw Error('WebGL error after bridge draw: '+error);
      }
      stats.draws+=length;
      if(p[480])frameStats.targetDraws+=length;
      if(p[41]) stats.earlyDraws+=length;
      if(p[53]) stats.resourceReuseDraws+=length;
      for(let j=0;j<length;j++) {
        const data=stream||p,at=(first+j)*512;
        if(data[at+59])stats.fogDraws++;
        if(data[at+33])stats.specularDraws++;
      }
      if(p[8]===4) stats.index32Draws+=length;
      stats.fvfs[p[9]]=(stats.fvfs[p[9]]||0)+length;
      return 1;
    } catch(error) {
      if(stats.errors.length<10) stats.errors.push(String(error));
      return 0;
    } finally {
      if(!stream)s.finish(state,()=>{
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER,state.framebuffer);
        gl.useProgram(state.program);gl.bindVertexArray(state.vao);gl.bindBuffer(gl.ARRAY_BUFFER,state.buffer);
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D,state.texture1);gl.bindSampler(2,state.sampler1);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D,state.packetTexture);gl.bindSampler(1,state.packetSampler);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D,state.texture);gl.bindSampler(0,state.sampler);gl.activeTexture(state.active);
        gl.viewport(...state.viewport);gl.colorMask(...state.color);
        gl.depthFunc(state.depth[0]);gl.depthMask(state.depth[1]);gl.depthRange(...state.depth[2]);
        gl.cullFace(state.cull[0]);gl.frontFace(state.cull[1]);
        gl.blendFuncSeparate(...state.blend.slice(0,4));gl.blendEquationSeparate(...state.blend.slice(4));
        for(const [key,value] of state.enable) gl[value?'enable':'disable'](key);
      });
    }
  };
  const timedDraw=(...args)=>{
    const flushed=timing.flushOuterMs,start=performance.now();
    try { return draw(...args); }
    finally { timing.enqueueMs+=performance.now()-start-(timing.flushOuterMs-flushed); }
  };
  module.robinD3d8Bridge=draw;
}
