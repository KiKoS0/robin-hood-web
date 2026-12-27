// Public standalone device contract, run in a real browser without Wine/WASM.
export function testDevice(createDevice) {
  const device=createDevice({width:8,height:6});
  const {gl,renderer}=device;
  const check=(actual,expected)=>{
    if(actual.some((v,i)=>Math.abs(v-expected[i])>1))throw Error(JSON.stringify({actual,expected}));
  };
  const pixel=(x,y)=>{const p=new Uint8Array(4);gl.readPixels(x,y,1,1,gl.RGBA,gl.UNSIGNED_BYTE,p);return [...p];};
  const texture=renderer.robinTextureCreate(gl,1);
  gl.bindTexture(gl.TEXTURE_2D,texture);
  gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA8,1,1,0,gl.RGBA,gl.UNSIGNED_BYTE,new Uint8Array([255,255,255,255]));
  const vertices=renderer.robinBufferCreate(gl,84,gl.ARRAY_BUFFER,gl.STATIC_DRAW);
  const data=new ArrayBuffer(84),f=new Float32Array(data),bytes=new Uint8Array(data);
  function draw(w,h) {
    [[0,0],[w,0],[0,h]].forEach(([x,y],i)=>{
      f.set([x,y,0,1],i*7);bytes.set([32,64,192,255],i*28+16);f.set([0,0],i*7+5);
    });
    renderer.robinBufferUpload(gl,vertices,0,bytes);
    const p=new Uint32Array(512);p[0]=3;p[1]=4;p[2]=3;p[9]=0x144;p[10]=28;
    p[11]=1;p[13]=8;p[16]=w;p[17]=h;new Float32Array(p.buffer)[19]=1;
    p[26]=p[27]=p[28]=p[29]=1;p[487]=1;
    device.clear([0,0,0.5,1]);device.submit(p,vertices,null,texture);device.present();
    // Asymmetric coordinates check the D3D top-left -> canvas presentation flip.
    check(pixel(1,h-2),[192,64,32,255]);check(pixel(w-1,0),[0,0,128,255]);
  }
  try {
    draw(8,6);
    testPackets(createDevice,check,1);
    testPackets(createDevice,check,2);
    testPackets(createDevice,check,4,4);
    testPackets(createDevice,check,3,0,true);
    const other=createDevice({width:3,height:2});
    try {
      if(other.gl===gl||other.gl.isTexture(texture))throw Error('Devices share a context/resource namespace');
      other.clear([0,1,0,1]);other.present();
      device.present();check(pixel(1,4),[192,64,32,255]);
    } finally {other.destroy();}
    const old=device.backbuffer;
    try {device.reset(0,9);throw Error('Invalid reset accepted');}
    catch(error) {if(!(error instanceof RangeError))throw error;}
    if(device.backbuffer!==old)throw Error('Failed reset replaced the backbuffer');
    device.reset(5,9);
    if(gl.isTexture(old)||!gl.isTexture(texture)||!gl.isBuffer(vertices))throw Error('Reset resource lifetimes incorrect');
    draw(5,9);
    if(gl.getError()!==gl.NO_ERROR||renderer.robinBridgeStats.errors.length)throw Error('Device GL error');
    const image=device.canvas.toDataURL();
    device.destroy();device.destroy();
    if(!gl.isContextLost())throw Error('Destroy did not release context');
    try {device.present();throw Error('Destroyed device accepted presentation');}
    catch(error) {if(!error.message.includes('destroyed'))throw error;}
    return {passed:true,image,draws:renderer.robinBridgeStats.draws,presents:renderer.robinFrameStats.presents};
  } finally {device.destroy();}
}

// Two indexed ranges share bindings, but use different vertex and fragment rows.
function testPackets(createDevice,check,scale,samples=0,wide=false) {
  const device=createDevice({width:8,height:4,exclusive:true,scale,samples,renderer:{robinWide:wide}});
  const {gl,renderer:r}=device;
  try {
    const texture=r.robinTextureCreate(gl,1);
    gl.bindTexture(gl.TEXTURE_2D,texture);
    gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA8,1,1,0,gl.RGBA,gl.UNSIGNED_BYTE,new Uint8Array(4).fill(255));
    const vertices=r.robinBufferCreate(gl,84,gl.ARRAY_BUFFER,gl.STATIC_DRAW);
    const indices=r.robinBufferCreate(gl,12,gl.ELEMENT_ARRAY_BUFFER,gl.STATIC_DRAW);
    const v=new Float32Array(21);
    [[-1,-1],[0,-1],[-1,1]].forEach(([x,y],i)=>{
      v.set([x,y,0,1],7*i);new Uint8Array(v.buffer,28*i+16,4).fill(255);
    });
    r.robinBufferUpload(gl,vertices,0,new Uint8Array(v.buffer));
    r.robinBufferUpload(gl,indices,0,new Uint16Array([0,1,2,0,1,2]));
    r.robinOwnedDevice=device;r.robinNativeResources=new Map([[1,vertices],[2,indices],[3,texture]]);
    const data=new Uint32Array(1024);
    for(let i=0;i<2;i++) {
      const p=data.subarray(i*512);
      p.set([3,4,3,1,0,2,i*6,3,2,0x144,28,1,0,8,0,0,8,4]);
      p[26]=p[27]=p[28]=p[29]=1;p[49]=i?0xff00ff00:0xffff0000;p[50]=1;
      p.set([1,0,0,1,0,24,8],480);
      p[488]=3; // Diffuse alpha is independent of the multi-draw run length.
      const f=new Float32Array(p.buffer,p.byteOffset,512);f[19]=1;
      f.set([1,0,0,0,0,1,0,0,0,0,1,0,i,0,0,1],64);
    }
    const pixel=new Uint8Array(4);
    for(const run of [0,2]) {
      data[511]=run;
      const before=r.robinBridgeStats.draws;
      device.clear();r.robinSubmitPackets(data);device.present();
      if(r.robinBridgeStats.draws-before!==2)throw Error('Incorrect packet run length');
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER,null);
      const inset=wide?4:0; // The 24-pixel HUD stays centered on a 32-pixel target.
      if(wide) {
        if(device.canvas.width!==32)throw Error('Expected widescreen target');
        gl.readPixels(3,11,1,1,gl.RGBA,gl.UNSIGNED_BYTE,pixel);check(pixel,[0,0,0,255]);
      }
      gl.readPixels(inset,4*scale-1,1,1,gl.RGBA,gl.UNSIGNED_BYTE,pixel);check(pixel,[255,0,0,255]);
      gl.readPixels(inset+4*scale,4*scale-1,1,1,gl.RGBA,gl.UNSIGNED_BYTE,pixel);check(pixel,[0,255,0,255]);
      if(device.samples) {
        gl.readPixels(2*scale,2*scale,1,1,gl.RGBA,gl.UNSIGNED_BYTE,pixel);
        if(!pixel[0]||pixel[0]===255)throw Error('Expected partial coverage at the diagonal');
      }
    }
    device.reset(5,3);
    device.clear([0,0,1,1]);
    const clear=new Uint32Array(21);
    clear.set([0,0,5,3],7);clear[13]=1;
    new Float32Array(clear.buffer).set([1,0,0,1],14);
    r.robinClearTargets(gl,clear,device.backbuffer,null,new Int32Array([2,1,5,3]));
    device.present();
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER,null);
    gl.readPixels(2*scale-1,0,1,1,gl.RGBA,gl.UNSIGNED_BYTE,pixel);check(pixel,[0,0,255,255]);
    gl.readPixels(device.canvas.width-1,2*scale-1,1,1,gl.RGBA,gl.UNSIGNED_BYTE,pixel);check(pixel,[255,0,0,255]);
    if(gl.getError()!==gl.NO_ERROR)throw Error('Packet rendering GL error');
  } finally {device.destroy();}
}
