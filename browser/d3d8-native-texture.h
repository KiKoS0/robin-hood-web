#pragma once
#include "d3d8-texture-convert.h"
#include <algorithm>
#include <cstring>
#include <memory>
#include <new>

// The resource owner holds both the guest allocation and the WebGL object.
// Only offsets and lock state survive a call; KMemory mappings can move.
struct RobinNativeTexture {
    U32 width=0,height=0,format=0,levels=0,size=0;
    bool dirty=false;

private:
    struct Mip {
        U32 w,h,offset,pitch,bytes;
        bool mapped,write;
    } mip[15]={}; // 16384 through 1
    U32 wire=0,unit=0,block=0,components=0;
    bool allocated=false;

    static U32 converter(U32 f) {
        switch(f) {
        case 20:case 21:case 22:case 23:return f-19;
        case 24:return 6; // X1R5G5B5
        case 25:return 5; // A1R5G5B5
        case 26:return 7;
        case 30:return 8;
        case 0x31545844:return 9;  // DXT1
        case 0x33545844:return 10; // DXT3
        case 0x35545844:return 11; // DXT5
        case 60:return 12; // V8U8
        default:return 0;
        }
    }
    static bool range(U32 address,U32 bytes) {
        return address&&bytes&&uint64_t(address)+bytes<=0x100000000ull;
    }

public:
    static bool supported(U32 f) {return converter(f)!=0;}

    bool init(U32 w,U32 h,U32 count,U32 f) {
        if(levels||!w||!h||w>16384||h>16384||!supported(f))return false;
        U32 full=0;
        for(U32 n=std::max(w,h);n;n>>=1)++full;
        if(count>full)return false;
        if(!count)count=full;
        width=w;height=h;levels=count;format=f;wire=converter(f);
        block=wire>=9&&wire<=11?4:1;
        unit=block==4?(wire==9?8:16):wire==12?2:robinTextureSourceBytes(wire);
        components=wire==12?3:robinTextureOutputBytes(wire);
        // DWORD-aligned rows. Even the largest 4-byte full chain fits in
        // signed 32 bits at the dimension limit above (under 1.34 GiB).
        for(U32 i=0;i<levels;++i) {
            const U32 pitch=(((w+block-1)/block)*unit+3)&~3u;
            const U32 bytes=pitch*((h+block-1)/block);
            mip[i]={w,h,size,pitch,bytes,false,false};size+=bytes;
            w=std::max(1u,w>>1);h=std::max(1u,h>>1);
        }
        dirty=true;return true;
    }

    bool desc(CPU* cpu,U32 level,U32 out,U32 usage,U32 pool) const {
        if(level>=levels||!range(out,32))return false;
        const auto& m=mip[level];
        U32 surface[8]={format,1,usage,pool,m.bytes,0,m.w,m.h}; // D3DSURFACE_DESC
        cpu->memory->memcpy(out,surface,sizeof(surface));return true;
    }

    bool lock(CPU* cpu,U32 base,U32 level,U32 out,U32 rect,U32 flags) {
        if(level>=levels||mip[level].mapped||!range(base,size)||!range(out,8))return false;
        auto& m=mip[level];
        U32 offset=m.offset;
        if(rect) {
            if(!range(rect,16))return false;
            U32 r[4];cpu->memory->memcpy(r,rect,sizeof(r));
            if(r[0]>=r[2]||r[2]>m.w||r[1]>=r[3]||r[3]>m.h
                    ||r[0]%block||r[1]%block||(r[2]!=m.w&&r[2]%block)
                    ||(r[3]!=m.h&&r[3]%block))return false;
            offset+=(r[1]/block)*m.pitch+(r[0]/block)*unit;
        }
        U32 result[2]={m.pitch,base+offset};
        cpu->memory->memcpy(out,result,sizeof(result));
        m.mapped=true;m.write=!(flags&(0x10u|0x8000u)); // READONLY, NO_DIRTY_UPDATE
        return true;
    }

    bool unlock(U32 level) {
        if(level>=levels||!mip[level].mapped)return false;
        auto& m=mip[level];
        if(m.write)dirty=true;
        m.mapped=m.write=false;return true;
    }

    bool locked() const {
        for(U32 i=0;i<levels;++i)if(mip[i].mapped)return true;
        return false;
    }

    bool upload(CPU* cpu,U32 base,U32 id) {
        if(!id||!range(base,size)||locked())return false;
        if(allocated&&!dirty)return true;
        // The JS uploader indexes mips by array position. Submit all supplied
        // levels together, including edits to nonzero levels, never regenerate.
        U32 chain[15*4],bytes=0;
        for(U32 i=0;i<levels;++i) {
            const auto& m=mip[i];
            chain[i*4]=m.w;chain[i*4+1]=m.h;chain[i*4+2]=bytes;
            chain[i*4+3]=m.w*m.h*components;bytes+=chain[i*4+3];
        }
        std::unique_ptr<U8[]> pixels(new(std::nothrow) U8[bytes]);
        std::unique_ptr<U8[]> row(new(std::nothrow) U8[mip[0].pitch]);
        if(!pixels||!row)return false;
        for(U32 i=0;i<levels;++i) {
            const auto& m=mip[i];
            for(U32 y=0;y<m.h;y+=block) {
                cpu->memory->memcpy(row.get(),base+m.offset+(y/block)*m.pitch,m.pitch);
                U8* dst=pixels.get()+chain[i*4+2]+y*m.w*components;
                if(block==4) {
                    for(U32 x=0;x<m.w;x+=4) {
                        U8 rgba[64];robinConvertTextureBlock(wire,row.get()+(x/4)*unit,rgba);
                        for(U32 j=0;j<4&&y+j<m.h;++j)
                            std::memcpy(dst+(j*m.w+x)*4,rgba+j*16,std::min(4u,m.w-x)*4);
                    }
                } else if(wire==12) {
                    // The bump shader unbiases the signed U,V pair from RGB8.
                    for(U32 x=0;x<m.w;++x) {
                        dst[3*x]=row[2*x]^128;dst[3*x+1]=row[2*x+1]^128;dst[3*x+2]=0;
                    }
                } else robinConvertTextureRow(wire,row.get(),dst,m.w);
            }
        }
        if(!EM_ASM_INT({
            const device=Module.robinOwnedDevice;
            const texture=Module.robinNativeResources&&Module.robinNativeResources.get($0>>>0);
            if(!device||!texture||!Module.robinManagedTextureUpload)return 0;
            const gl=device.gl;
            if($7>device.limits.textureSize)return 0;
            return Module.robinManagedTextureUpload(gl,texture,$1===3?gl.RGB8:gl.RGBA8,$1,$2,
                HEAPU32.subarray($3>>>2,($3>>>2)+$4*4),HEAPU8.subarray($5>>>0,($5>>>0)+$6));
        },id,components,allocated?1:0,chain,levels,pixels.get(),bytes,std::max(width,height)))return false;
        allocated=true;dirty=false;return true;
    }
};
