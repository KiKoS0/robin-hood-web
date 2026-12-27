#include "host.h"
#include "../d3d8-bridge-math.h"
#include <emscripten.h>
#include <vector>

using U8 = uint8_t;
using U32 = uint32_t;

struct FlatMemory {
    void memcpy(void* dst,U32 src,U32 size) {
        std::memcpy(dst,reinterpret_cast<const void*>(src),size);
    }
    void memcpy(U32 dst,const void* src,U32 size) {
        std::memcpy(reinterpret_cast<void*>(dst),src,size);
    }
    U32 readd(U32 addr) {
        U32 value;
        memcpy(&value,addr,4);
        return value;
    }
    void writed(U32 addr,U32 value) { memcpy(addr,&value,4); }

    // RobinNative recovers a texture from any mip interface by masking
    // off the low 12 bits. Keep the original allocation just before it.
    U32 mmap(int,int,U32 size,int,int,int,int) {
        U32 raw=guest_alloc(size+4095+4);
        if(!raw)return 0xffffffffu;
        U32 page=(raw+4+4095)&~4095u;
        writed(page-4,raw);
        return page;
    }
    void unmap(U32 page,U32) { guest_free(readd(page-4)); }
};

// Compatibility surface for the shared header. Standalone calls go to
// invoke directly, bypassing the interrupt/stack entry point (call).
static FlatMemory memory;
struct CPU {
    FlatMemory* memory;
    static constexpr int thread=0;
    U32 peek32(int);
};
static CPU cpu{&memory};
enum { K_PROT_READ=1,K_PROT_WRITE=2,K_MAP_PRIVATE=1,K_MAP_ANONYMOUS=2 };
static U32 ECX,EDX,deviceCalls[2],robinDeviceStart;
static constexpr U32 leafMode=2048; // Group adjacent compatible indexed draws.
struct RobinDrawTimer {
    explicit RobinDrawTimer(int) {}
    void finish() {}
};
#include "../d3d8-native.h"

// d3d8-thunks.S stdcall word counts, including this. The low 16 bits of
// each synthetic PC are RobinNative's (interface << 8) | slot.
static constexpr U32 pcBase=0x10000000;
static constexpr U8 words[][97]={
    {3,1,1,2,1,4,2,4,3,6,7,6,6,4,2,7},
    {3,1,1,1,1,2,2,2,2,2,
     4,4,2,3,2,5,4,2,3,2,
     8,9,7,6,6,7,6,5,6,3,
     2,3,2,2,1,1,7,3,3,3,
     2,2,2,2,3,3,3,3,3,3,
     3,3,1,2,2,2,2,3,2,2,
     3,3,4,4,2,4,3,3,2,2,
     4,6,5,9,6,5,2,2,2,4,
     4,4,4,4,4,3,3,3,2,2,
     2,4,4,4,4,4,2},
    {3,1,1,2,5,4,2,2,1,1,1,2,1,1,3,3,5,2,2},
    {3,1,1,2,5,4,2,3,2,4,1},
    {3,1,1,2,5,4,2,2,1,1,1,5,1,2},
    {3,1,1,2,5,4,2,2,1,1,1,5,1,2}
};

extern "C" int graphics_call(const char* name,U32*,U32* out) {
    if(std::strcmp(name,"Direct3DCreate8"))return -1;
    if(!robinNative.tables[0]) {
        static U32 vtables[6][97];
        for(U32 i=0;i<6;++i) {
            robinNative.tables[i]=reinterpret_cast<U32>(vtables[i]);
            for(U32 slot=0;slot<97&&words[i][slot];++slot)
                vtables[i][slot]=pcBase+((i+1)<<8)+slot;
        }
    }
    *out=robinNative.create(&cpu,RobinNative::D3D);
    return 1;
}

extern "C" int graphics_method(U32 pc,U32* a,U32* out) {
    U32 method=pc-pcBase,type=method>>8,slot=method&255;
    if(!type||type>6||slot>=97)return -1;
    int count=words[type-1][slot];
    if(!count)return -1;
    if(type==RobinNative::Device&&slot==15) {
        // Present to the host canvas instead of the legacy DOM target.
        if(!robinNative.device||a[0]!=robinNative.device) {
            *out=RobinNative::invalid;
            return count;
        }
        robinNative.flush();
        EM_ASM({
            const d=Module.robinOwnedDevice;
            d.present();
            const c=Module.canvas;
            if(c.width!==d.canvas.width)c.width=d.canvas.width;
            if(c.height!==d.canvas.height)c.height=d.canvas.height;
            c.getContext('2d').drawImage(d.canvas,0,0);
            Module.robinNativePresenting=true;
            Module.robinFrameStats.swaps=(Module.robinFrameStats.swaps||0)+1;
        });
        *out=0;
    } else {
        // invoke snapshots nine words for diagnostics even on short calls.
        U32 args[9]={};
        std::memcpy(args,a,count*4);
        *out=robinNative.invoke(&cpu,method,args);
    }
    return count;
}
