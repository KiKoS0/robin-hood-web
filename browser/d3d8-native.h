#pragma once
#include "d3d8-native-state.h"
#include "d3d8-native-texture.h"

// Only the vtable pointer and lock storage are guest-visible. A mip surface
// is another interface on its texture's page and keeps the same storage alive.
struct RobinNative {
    enum : U32 { D3D=1, Device, Texture, Surface, Vertex, Index,
        invalid=0x8876086c, unavailable=0x8876086a, noMemory=0x8007000e };
    struct Object {
        U32 type,refs=1,bindings=0,size,usage=0,pool=0,format=0,offset=0,length=0;
        RobinNativeTexture texture;
    };
    std::unordered_map<U32,Object> objects;
    RobinNativeState state;
    U32 tables[6],adapter=0,device=0,vb=0,ib=0,stride=0,base=0,textures[8]={};
    std::vector<U8> staging;
    // Each row is the exact RGBA32UI shader input. Submit before mutating
    // storage, never just because a binding or a transform changed.
    U32 packets[128][512],pending=0;
    void flush() {
        if(!pending)return;
        if(leafMode&2048) {
            // Only adjacent indexed draws with identical non-shader state
            // can share gl_DrawID. Word 511 is CPU-only run metadata.
            for(U32 i=0;i<pending;) {
                U32* a=packets[i++];a[511]=1;
                if(a[487]||a[410])continue;
                while(i<pending) {
                    const U32* b=packets[i];
                    if(a[1]!=b[1]||a[3]!=b[3]||a[4]!=b[4]||a[5]!=b[5]||b[487]||b[410]||
                        memcmp(a+7,b+7,14*4)||memcmp(a+26,b+26,5*4)||a[32]!=b[32])break;
                    ++a[511];++i;
                }
            }
        }
        EM_ASM({
            Module.robinSubmitPackets(HEAPU32.subarray($0>>>2,($0>>>2)+$1*512));
        },packets[0],pending);
        pending=0;
    }

    U32 create(CPU* cpu,U32 type,U32 size=0) {
        if(size>0x60000000)return 0;
        auto m=cpu->memory;
        U32 id=m->mmap(cpu->thread,0,4096+size,K_PROT_READ|K_PROT_WRITE,K_MAP_PRIVATE|K_MAP_ANONYMOUS,-1,0);
        if(id>=0xfffff001u)return 0;
        m->writed(id,tables[type-1]);
        auto& o=objects[id];o.type=type;o.size=size;
        return id;
    }
    // External resource references keep the device alive. Internal bindings
    // keep storage alive without creating a reference cycle with the device.
    U32 retain(U32 id) {
        auto& o=objects.at(id);
        if(!o.refs&&o.type>=Texture)++objects.at(device).refs;
        return ++o.refs;
    }
    U32 release(CPU* cpu,U32 id,bool binding=false) {
        auto& o=objects.at(id);
        if(binding)--o.bindings;
        else if(--o.refs)return o.refs;
        const bool dropDevice=!binding&&o.type>=Texture;
        if(o.refs||o.bindings) {
            if(dropDevice)release(cpu,device);
            return 0;
        }
        if(o.type>=Device)flush();
        if(o.type==Device) {
            unbind(cpu);device=0;
            EM_ASM({
                Module.robinNativePresenting=false;
                Module.robinOwnedDevice.destroy();Module.robinOwnedDevice=null;
            });
            release(cpu,adapter);
        } else if(o.type>=Texture) {
            EM_ASM({
                const r=Module.robinNativeResources;
                const obj=r.get($0>>>0);
                if(obj) {
                    const gl=Module.robinOwnedDevice.gl;
                    if($1===3)Module.robinTextureDelete(gl,obj);
                    else Module.robinBufferDelete(gl,obj);
                    r.delete($0>>>0);
                }
            },id,o.type);
        }
        cpu->memory->unmap(id,4096+o.size);objects.erase(id);
        if(dropDevice)release(cpu,device);
        return 0;
    }
    U32 bind(CPU* cpu,U32& current,U32 next,U32 type) {
        if(current==next)return 0;
        if(next) {
            auto it=objects.find(next);
            if(it==objects.end()||it->second.type!=type)return invalid;
            ++it->second.bindings;
        }
        if(current)release(cpu,current,true);
        current=next;return 0;
    }
    void unbind(CPU* cpu) {
        bind(cpu,vb,0,Vertex);bind(cpu,ib,0,Index);
        for(auto& t:textures)bind(cpu,t,0,Texture);
        stride=base=0;
    }
    U32 resource(CPU* cpu,const U32* a,U32 type) {
        RobinNativeTexture tex;
        if(type==Texture&&!tex.init(a[1],a[2],a[3],a[5]))return invalid;
        U32 size=type==Texture?tex.size:a[1],out=a[type==Texture?7:5];
        if(!size||!out||!device)return invalid;
        U32 id=create(cpu,type,size);
        if(!id)return noMemory;
        retain(device);
        auto& o=objects.at(id);o.texture=tex;
        o.usage=a[type==Texture?4:2];o.pool=a[type==Texture?6:4];o.format=a[type==Texture?5:3];
        if(!EM_ASM_INT({
            const gl=Module.robinOwnedDevice.gl;
            const obj=$1===3?Module.robinTextureCreate(gl,$2):Module.robinBufferCreate(gl,$3,
                $1===5?gl.ARRAY_BUFFER:gl.ELEMENT_ARRAY_BUFFER,($4&512)?gl.DYNAMIC_DRAW:gl.STATIC_DRAW);
            if(!obj)return 0;
            Module.robinNativeResources.set($0>>>0,obj);return 1;
        },id,type,tex.levels,size,o.usage)){release(cpu,id);return noMemory;}
        cpu->memory->writed(out,id);return 0;
    }
    U32 draw(CPU* cpu,const U32* a,bool indexed) {
        RobinDrawTimer timer(1);
        U32* p=packets[pending];
        if(!vb||!stride||(indexed&&!ib)||!state.packet(p)||(a[1]!=4&&a[1]!=5))return invalid;
        for(unsigned i=0;i<=(p[410]?1u:0u);i++) {
            U32 t=textures[i];
            if(!t)return invalid;
            auto& tex=objects.at(t).texture;
            if(tex.dirty)flush();
            if(!tex.upload(cpu,t+4096,t))return invalid;
        }
        U32 count=a[indexed?5:3];
        p[1]=a[1];p[2]=a[1]==4?count*3:count+2;
        p[3]=vb;p[4]=(indexed?base:a[2])*stride;p[487]=!indexed;
        if(indexed){p[5]=ib;p[8]=objects.at(ib).format==102?4:2;p[6]=a[4]*p[8];}
        p[7]=textures[0];p[412]=textures[1];p[10]=stride;
        if(p[0]==5)robinPrepareDraw(p);
        else {
            const float w=p[16],h=p[17];
            const float projection[]={2/w,0,0,0,0,2/h,0,0,0,0,2,0,
                (1.f-2.f*p[14]-w)/w,(1.f-2.f*p[15]-h)/h,-1,1};
            memcpy(p+64,projection,sizeof(projection));
        }
        p[408]=0x3f800000;p[480]=p[483]=1;p[485]=24;p[486]=8;
        if(p!=packets[pending])memcpy(packets[pending],p,sizeof(packets[0]));
        timer.finish();
        if(++pending==128)flush();
        return 0;
    }
    // Compiled materials already hold the active device. Avoid a COM object
    // lookup for each of the bindings and setters preceding a single draw.
    U32 drawCommand(CPU* cpu,U32 slot,const U32* a) {
        switch(slot) {
        case 61:return a[1]<8?bind(cpu,textures[a[1]],a[2],Texture):invalid;
        case 70:case 71:return draw(cpu,a,slot==71);
        case 83:if(a[1])return invalid;stride=a[3];return bind(cpu,vb,a[2],Vertex);
        case 85:base=a[2];return bind(cpu,ib,a[1],Index);
        case 88:return a[1]?invalid:0; // Fixed-function pixel pipeline.
        default:{
            U32 result;
            return state.method(cpu,slot,a,result)?result:invalid;
        }}
    }
    U32 dispatch(CPU* cpu,U32 type,U32 slot,const U32* a) {
        auto m=cpu->memory;
        const U32 id=a[0]&~4095u;
        auto it=objects.find(id);
        if(it==objects.end())return invalid;
        auto& o=it->second;auto& tex=o.texture;
        U32 level=(a[0]-id)/4-1;
        if(type==Surface?(o.type!=Texture||level>=tex.levels):(type!=o.type||id!=a[0]))return invalid;
        auto get=[&](U32 ptr,U32 value)->U32 {
            if(!ptr)return invalid;
            if(value)retain(value&~4095u);
            m->writed(ptr,value);return 0;
        };
        if(slot==0) {
            if(!a[1]||!a[2])return invalid;
            // IUnknown, the six concrete D3D8 interfaces, Resource and BaseTexture.
            static constexpr U32 iid[][4]={
                {0,0,0xc0,0x46000000},{0x1dd9e8da,0x4d401c77,0xfe98cfb0,0x1295fffd},
                {0x7385e5df,0x41d58fe8,0xb4d7b686,0xcfb64785},{0xe4cdd575,0x4f012866,0xec7e2eb1,0x5893ece1},
                {0xb96eebca,0x4ea5b326,0xf52f2f88,0xdd21e0ba},{0x8aeeeac7,0x44d405f9,0x0b0091b5,0x95cbf10d},
                {0x0e689c9a,0x44a0053d,0x0edb929d,0x860f753d},{0x1b36bb7b,0x410a09b7,0x147d45b4,0x3fb3d730},
                {0xb4211cfa,0x4a9f51b9,0x99db78ab,0x8e67bbb2}};
            U32 requested[4];m->memcpy(requested,a[1],16);
            auto is=[&](U32 i){return !memcmp(requested,iid[i],16);};
            if(is(0)||is(type)||(type>=Texture&&type!=Surface&&is(7))||(type==Texture&&is(8)))return get(a[2],a[0]);
            m->writed(a[2],0);return 0x80004002;
        }
        if(slot==1)return retain(id);
        if(slot==2)return release(cpu,id);
        if((type==D3D&&slot==13)||(type==Device&&slot==7)) {
            // D3DCAPS8: fixed-function HAL, two sampled textures and eight lights.
            U32 caps[53]={};caps[0]=1;caps[7]=0x10000|0x80000;caps[10]=255;
            caps[15]=5;caps[16]=0x3030300;caps[19]=7;
            caps[22]=caps[23]=caps[25]=caps[26]=4096;caps[27]=1;
            caps[35]=8;caps[36]=0x20000f;caps[37]=3;caps[38]=2;caps[40]=8;
            caps[45]=caps[46]=0xfffff;caps[47]=1;caps[48]=255;
            m->memcpy(a[type==D3D?3:1],caps,sizeof(caps));return 0;
        }
        if((type==D3D&&(slot==7||slot==8))||(type==Device&&slot==8)) {
            if(type==D3D&&slot==7&&a[2])return invalid;
            U32 mode[]={640,480,60,22};m->memcpy(a[type==Device?1:slot==7?3:2],mode,sizeof(mode));return 0;
        }
        if(type==D3D)switch(slot) {
        case 4:case 6:return 1;
        case 9:return a[4]==22?0:unavailable;
        case 10:return (a[5]==3&&RobinNativeTexture::supported(a[6]))||(a[5]==1&&a[6]==75)?0:unavailable;
        case 11:return a[5]?unavailable:0;
        case 12:return a[5]==75?0:unavailable;
        case 15:{
            if(device||!a[5]||!a[6])return invalid;
            U32 w=m->readd(a[5]),h=m->readd(a[5]+4);
            if(!w)w=640;
            if(!h)h=480;
            U32 next=create(cpu,Device);if(!next)return noMemory;
            if(!EM_ASM_INT({
                try {
                    Module.robinOwnedDevice=Module.robinCreateOwnedDevice({width:$0,height:$1,renderer:Module,exclusive:true});
                    Module.robinNativeResources=new Map();Module.robinBridgeCanDefer=true;
                    return 1;
                } catch(e){Module.robinOwnedDeviceError=String(e);return 0;}
            },w,h)) {
                m->unmap(next,4096);objects.erase(next);return unavailable;
            }
            device=next;
            robinDeviceStart=m->readd(tables[Device-1]);
            adapter=id;++o.refs;state.reset(w,h);m->writed(a[6],device);return 0;
        }}
        if(type==Device) {
            switch(slot) {
            case 3:case 5:case 34:case 35:return 0;
            case 4:return 256<<20;
            case 6:return get(a[1],adapter);
            case 14:{
                U32 w=m->readd(a[1]),h=m->readd(a[1]+4);
                if(!w||!h)return invalid;
                flush();
                EM_ASM({Module.robinOwnedDevice.reset($0,$1);},w,h);
                unbind(cpu);state.reset(w,h);return 0;
            }
            case 15:
                flush();
                EM_ASM({
                    const d=Module.robinOwnedDevice;d.present();
                    const c=document.getElementById('boxedwine-webgl-canvas-0');
                    if(c.width!==d.canvas.width)c.width=d.canvas.width;
                    if(c.height!==d.canvas.height)c.height=d.canvas.height;
                    c.getContext('2d').drawImage(d.canvas,0,0);
                    if(!Module.robinNativePresenting) {
                        c.style.display='block';c.style.visibility='visible';
                        Module.robinNativePresenting=true;
                    }
                    Module.robinFrameStats.swaps=(Module.robinFrameStats.swaps||0)+1;
                });return 0;
            case 20:return resource(cpu,a,Texture);
            case 23:return resource(cpu,a,Vertex);
            case 24:return resource(cpu,a,Index);
            case 36:{
                if(a[1]>4096)return invalid;
                flush();
                std::vector<U32> rects(a[1]*4);if(a[1])m->memcpy(rects.data(),a[2],a[1]*16);
                U32 p[21]={};p[5]=24;p[6]=8;p[7]=state.viewport[0];p[8]=state.viewport[1];
                p[9]=p[7]+state.viewport[2];p[10]=p[8]+state.viewport[3];p[13]=a[3];
                float rgba[4];for(int i=0;i<4;i++)rgba[i]=((a[4]>>((2-i)&3)*8)&255)/255.f;
                memcpy(p+14,rgba,16);p[18]=a[5];p[19]=a[6];
                return EM_ASM_INT({
                    const d=Module.robinOwnedDevice;
                    return Module.robinClearTargets(d.gl,HEAPU32.subarray($0>>>2,($0>>>2)+21),d.backbuffer,d.depthBuffer,
                        HEAP32.subarray($1>>>2,($1>>>2)+$2));
                },p,rects.data(),rects.size())?0:invalid;
            }
            case 60:return a[1]<8?get(a[2],textures[a[1]]):invalid;
            default:return drawCommand(cpu,slot,a);
            }
        }
        if(type>=Texture&&slot==3)return get(a[1],device);
        if(type==Surface)switch(slot) {
        case 7:return get(a[2],id);
        case 8:return tex.desc(cpu,level,a[1],o.usage,o.pool)?0:invalid;
        case 9:return tex.lock(cpu,id+4096,level,a[1],a[2],a[3])?0:invalid;
        case 10:return tex.unlock(level)?0:invalid;
        }
        if(type>=Texture&&slot==10)return type==Texture?3:type==Vertex?6:7;
        if(type==Texture)switch(slot) {
        case 9:if(tex.dirty)flush();return tex.upload(cpu,id+4096,id)?0:invalid;
        case 13:return tex.levels;
        case 14:return tex.desc(cpu,a[1],a[2],o.usage,o.pool)?0:invalid;
        case 15:if(a[1]>=tex.levels)return invalid;
            m->writed(id+4+a[1]*4,tables[Surface-1]);return get(a[2],id+4+a[1]*4);
        case 16:return tex.lock(cpu,id+4096,a[1],a[2],a[3],a[4])?0:invalid;
        case 17:return tex.unlock(a[1])?0:invalid;
        case 18:tex.dirty=true;return 0;
        }
        if(type==Vertex||type==Index)switch(slot) {
        case 11:
            if(o.length||a[1]>=o.size||a[2]>o.size-a[1]||!a[3])return invalid;
            o.offset=a[1];o.length=a[2]?a[2]:o.size-a[1];m->writed(a[3],id+4096+o.offset);return 0;
        case 12:
            if(!o.length)return invalid;
            flush();
            staging.resize(o.length);m->memcpy(staging.data(),id+4096+o.offset,o.length);
            if(!EM_ASM_INT({
                return Module.robinBufferUpload(Module.robinOwnedDevice.gl,Module.robinNativeResources.get($0>>>0),$1,
                    HEAPU8.subarray($2>>>0,($2>>>0)+$3));
            },id,o.offset,staging.data(),o.length))return invalid;
            o.length=0;return 0;
        case 13:{U32 desc[]={type==Vertex?100u:o.format,type==Vertex?6u:7u,o.usage,o.pool,o.size,o.format};
            m->memcpy(a[1],desc,type==Vertex?24:20);return 0;}
        }
        return invalid;
    }
    U32 call(CPU* cpu,U32 method) {
        if(!method){cpu->memory->memcpy(tables,EDX,sizeof(tables));return create(cpu,D3D);}
        if(method>=0x200)++deviceCalls[0];
        U32 a[9]={};if(!ECX||ECX>9)return invalid;
        cpu->memory->memcpy(a,cpu->peek32(1),ECX*4);
        return invoke(cpu,method,a);
    }
    U32 invoke(CPU* cpu,U32 method,const U32* a) {
        U32 hr=dispatch(cpu,method>>8,method&255,a);
        if(hr==invalid)EM_ASM({
            const errors=Module.robinNativeErrors||=Object.create(null);
            if(!errors[$0])errors[$0]=({count:0,args:Array.from(HEAPU32.subarray($1>>>2,($1>>>2)+9))});
            errors[$0].count++;
        },method,a);
        return hr;
    }
};
static RobinNative robinNative;
