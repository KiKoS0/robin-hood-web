#include "host.h"
#include "cpu.h"
#include <emscripten.h>
#include <malloc.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

guest_fn_t g_dtab[DISPATCH_TEXT_SIZE];
static CPU game;
uint32_t guest_error;
static const char *const names[]={
#include "imports.inc"
};
void install_functions(void);
void start_game(CPU *);

static unsigned scene_ticks;
static double input_ready_at;

// Sample once per scene update, so every actor sees the same elapsed time.
static void update_scene_clock(void) {
    static double last, fraction;
    double now=emscripten_get_now(), elapsed=now-last;
    last=now;
    // Discard time spent loading or suspended rather than firing on resume.
    fraction += elapsed>100 ? 1 : elapsed*60/1000;
    scene_ticks=(unsigned)fraction;
    fraction-=scene_ticks;
}

void guest_hook(CPU *c, uint32_t ip) {
    if (ip==0x46117c) {
        update_scene_clock();
        return;
    }
    if (ip==0x4ae955) {
        // Preserve three updates at 60 Hz regardless of presentation rate.
        input_ready_at=emscripten_get_now()+50;
        return;
    }
    if (ip==0x4ae227 || ip==0x4ae93d) {
        // Both input paths compare the frame difference in EAX against 2.
        c->eax=emscripten_get_now()>=input_ready_at ? 3 : 0;
        return;
    }
    if (ip==0x44e4dc) {
        // Siege input state 5 returns to the previous state after 200 ticks.
        c->edx=c->edx-1+scene_ticks;
        // Firing stops the arm script. Clear its latched direction too, so
        // a continuous pull creates a new direction edge after reload (0x44e1d9).
        MR32(c->eax+0x198)=0;
        return;
    }
    if (ip==0x492935) {
        // Only integer ADD through the script VM's setter, not assignment
        // or random reset. Each record is a 32-byte name, type and value.
        if (MR32(c->esp)!=0x4c6e3c || MR32(c->esp+16)!=0x4c9d8a) return;
        uint32_t var=c->ecx, old=MR32(var+36);
        if (c->edx!=old+1 || memcmp((void *)var,"nTime",6)) return;
        uint32_t table=MR32(c->esp+4), index=MR32(c->esp+8);
        if (index+1>=MR32(table+36) || memcmp((void *)(var+40),"nFireRate",10)) return;
        c->edx=old+scene_ticks;
        return;
    }
    // Same mouse-only aiming curve as mouse-aim.s, after the camera reloads
    // its tuning. Leave keyboard and controller axes on their original curves.
    uint32_t keys=MR32(0x623660+4*(MR32(0x5da5e4)+MR32(0x5da5e0)));
    if (!(keys&0x280) && MR32(0x696980)==MR32(0x5c0928)) {
        MR32(0x696a98)=0; MR32(0x696aa0)=1; MRF32(0x696aac)*=0.5f;
    }
    uint32_t y=MR32(0x5c0924)^(MR32(0x6949e4)?0x80000000u:0);
    if (!(keys&0x140) && MR32(0x696984)==y) {
        MR32(0x696a9c)=0; MR32(0x696aa4)=1; MRF32(0x696aa8)*=0.5f;
    }
}

uint32_t guest_alloc(uint32_t size) { return (uintptr_t)malloc(size); }
void guest_free(uint32_t p) { free((void *)(uintptr_t)p); }
uint32_t guest_size(uint32_t p) { return malloc_usable_size((void *)(uintptr_t)p); }
uint32_t guest_ticks(void) { return (uint32_t)emscripten_get_now(); }
void guest_exit(uint32_t code) { exit(code); }
uint64_t rdtsc_shim(void) { return (uint64_t)(emscripten_get_now()*1000000); }
void cpuid_shim(CPU *c) {
    if(!c->eax) {
        c->eax=1;c->ebx=0x756e6547;c->edx=0x49656e69;c->ecx=0x6c65746e;
    } else {
        c->eax=0x633;c->ebx=c->ecx=0;c->edx=0x00800011;
    }
}

static void stop(CPU *c,uint32_t pc,const char *reason) {
    fprintf(stderr,"%s at %08x (esp %08x, caller %08x)\n",reason,pc,c->esp,MR32(c->esp));
    abort();
}

// The single-threaded CRT uses these for its allocation lock and to
// preserve the floating-point environment around math error callbacks.
void unsupported_insn(CPU *c,uint32_t pc,const char *reason) {
    switch(pc) {
    case 0x52be81:case 0x52bd93:++MR32(0x696e08);return;
    case 0x52be95:case 0x52bef3:case 0x52bda7:case 0x52bdf6:--MR32(0x696e08);return;
    case 0x525353:MR16(c->esp)=c->fcw;MR16(c->esp+4)=fsw_get(c);return;
    case 0x525362:c->fcw=MR16(c->esp);c->fsw=MR16(c->esp+4);return;
    case 0x51ced2:
        MR16(c->ecx+8)=c->fcw;MR16(c->ecx+12)=fsw_get(c);
        for(int i=0;i<8;i++)f80_store(g_mem+(c->ecx+36+i*10),ST(i));
        c->top=c->fsw=0;c->fcw=0x37f;return;
    case 0x51cede:
        c->fcw=MR16(c->ecx+8);c->fsw=MR16(c->ecx+12);c->top=(c->fsw>>11)&7;
        for(int i=0;i<8;i++)ST(i)=f80_load(g_mem+(c->ecx+36+i*10));
        return;
    default:stop(c,pc,reason);
    }
}

void guest_callback(uint32_t pc,uint32_t *args,unsigned count) {
    CPU *c=&game,saved=game;
    while(count)PUSH32(args[--count]);
    PUSH32(0);
    DISPATCH_CALL(c,pc);
    game=saved;
}

// Nested zero-delay timers cost ~4.7 ms per frame in Chrome. Yield a task
// instead so input and compositing can run without a minimum timer delay.
EM_ASYNC_JS(void, yield_frame, (), {
    // Firefox can run several consecutive message tasks before painting once.
    if (Module.paceToDisplay) {
        await new Promise(requestAnimationFrame);
        return;
    }
    const channel = Module.frameChannel ||= new MessageChannel();
    await new Promise(resolve => {
        channel.port1.onmessage = () => resolve();
        channel.port2.postMessage(null);
    });
});

void dispatch_indirect(CPU *c,uint32_t pc) {
    uint32_t *args=(uint32_t *)(uintptr_t)(c->esp+4),result=0;
    int count=-1;
    const char *name="Unresolved indirect call";
    if(pc-0x10100000u<sizeof(names)&&!(pc&3)) {
        name=names[(pc-0x10100000u)/4];
        count=kernel_call(name,args,&result);
        if(count<0)count=files_call(name,args,&result);
        if(count<0)count=locale_call(name,args,&result);
        if(count<0)count=input_call(name,args,&result);
        if(count<0)count=graphics_call(name,args,&result);
        if(count<0)count=media_call(name,args,&result);
        if(!strcmp(name,"Sleep"))emscripten_sleep(args[0]);
    } else if(pc>>16==0x1000) {
        count=graphics_method(pc,args,&result);
        if(pc==0x1000020f)yield_frame();
    } else if(pc>>16==0x1001)count=input_method(pc,args,&result);
    if(count<0)stop(c,pc,name);
    c->eax=result;POP32(c->eip);c->esp+=4*count;
}

void dispatch_tail(CPU *c) { dispatch_indirect(c,c->eip); }

void sub_00520b40(CPU *c) {
    c->eax=MR32(c->esp+4);
    memmove((void *)c->eax,(void *)MR32(c->esp+8),MR32(c->esp+12));
    POP32(c->eip);
}
void sub_00527480(CPU *c) { sub_00520b40(c); }

// All four cameras pass the inverse horizontal focal length as argument 3
// to the visibility-plane builder. Widen only those planes: picking and
// screen-space labels still need the original 640-wide camera coordinates.
static int widescreen;
void __real_sub_0047dde0(CPU *);
void __wrap_sub_0047dde0(CPU *c) {
    if (widescreen) MRF32(c->esp+12) *= 4.f/3.f;
    __real_sub_0047dde0(c);
}

EMSCRIPTEN_KEEPALIVE void run_game(void) {
    widescreen=EM_ASM_INT({return !!Module.robinWide;});
    install_functions();
    CPU *c=&game;
    c->esp=0x3fff00;c->fcw=0x37f;c->fs_base=0x10000;
    MR32(c->fs_base)=0xffffffff;MR32(c->fs_base+4)=0x400000;
    MR32(c->fs_base+8)=0x200000;MR32(c->fs_base+0x18)=c->fs_base;
    // 0x4b2190 treats a zero start stamp as a stopped timer. Startup can
    // finish within one millisecond, so give the game's elapsed-ms clock
    // a nonzero origin. Both ends of every interval include this offset.
    MRF64(0x5c3638)=1.0;
    PUSH32(0);start_game(c);
}
