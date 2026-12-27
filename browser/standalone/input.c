#include "host.h"
#include <emscripten.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

typedef uint32_t U32;
#define PTR(p) ((void *)(uintptr_t)(p))

static U32 read32(U32 p) {
    U32 v;
    memcpy(&v, PTR(p), sizeof v);
    return v;
}

static void write32(U32 p, U32 v) { memcpy(PTR(p), &v, sizeof v); }

// Bytes 0..255 are DIK codes, followed by DIMOUSESTATE2 buttons. Bit 0
// latches short presses between frames; bit 7 tracks the current state.
static uint8_t keys[264];
static int32_t x, y, dx, dy, wheel;
static uint8_t absolute, moved;

EM_JS(void, install_input, (uint8_t *state, int32_t *px, int32_t *py,
                           int32_t *pdx, int32_t *pdy, int32_t *pz,
                           uint8_t *absPending, uint8_t *dirty), {
    if (Module['dotcKeys']) return;
    const codes = Module['dotcKeys'] = [];
    function row(start, names) {
        names.split(' ').forEach((name, i) => codes[start+i] = name);
    }
    row(1, 'Escape Digit1 Digit2 Digit3 Digit4 Digit5 Digit6 Digit7 Digit8 Digit9 Digit0 Minus Equal Backspace Tab');
    row(16, 'KeyQ KeyW KeyE KeyR KeyT KeyY KeyU KeyI KeyO KeyP BracketLeft BracketRight Enter ControlLeft');
    row(30, 'KeyA KeyS KeyD KeyF KeyG KeyH KeyJ KeyK KeyL Semicolon Quote Backquote ShiftLeft Backslash');
    row(44, 'KeyZ KeyX KeyC KeyV KeyB KeyN KeyM Comma Period Slash ShiftRight NumpadMultiply AltLeft Space CapsLock');
    row(59, 'F1 F2 F3 F4 F5 F6 F7 F8 F9 F10 NumLock ScrollLock');
    row(71, 'Numpad7 Numpad8 Numpad9 NumpadSubtract Numpad4 Numpad5 Numpad6 NumpadAdd Numpad1 Numpad2 Numpad3 Numpad0 NumpadDecimal');
    row(86, 'IntlBackslash F11 F12');
    row(156, 'NumpadEnter ControlRight');
    row(181, 'NumpadDivide');
    row(183, 'PrintScreen AltRight');
    row(197, 'Pause');
    row(199, 'Home ArrowUp PageUp');
    row(203, 'ArrowLeft');
    row(205, 'ArrowRight');
    row(207, 'End ArrowDown PageDown Insert Delete');
    const canvas = document.getElementById('canvas');
    if (!canvas) return;
    canvas.tabIndex = 0;
    canvas.style.cursor = 'none';
    function press(i, down) {
        if (down) HEAPU8[state+i] = 129;
        else HEAPU8[state+i] &= 1;
    }
    function keyboard(e) {
        if (Module['robinMoviePlaying'] && e.type === 'keydown') return;
        const i = codes.indexOf(e.code);
        if (i < 0 || e.repeat) return;
        if (e.type === 'keydown' && document.activeElement !== canvas &&
            document.activeElement !== document.body) return;
        press(i, e.type === 'keydown');
        if (!e.ctrlKey && !e.metaKey && !e.altKey) e.preventDefault();
    }
    window.addEventListener('keydown', keyboard);
    window.addEventListener('keyup', keyboard);
    let rx = 0, ry = 0;
    function move(e) {
        if (Module['robinMoviePlaying']) return false;
        if (document.pointerLockElement === canvas) {
            if (e.type !== 'mousemove') return;
            rx += e.movementX;
            ry += e.movementY;
            const mx = Math.trunc(rx), my = Math.trunc(ry);
            rx -= mx;
            ry -= my;
            HEAP32[pdx>>2] += mx;
            HEAP32[pdy>>2] += my;
            HEAP32[px>>2] = Math.min(639, Math.max(0, HEAP32[px>>2]+mx));
            HEAP32[py>>2] = Math.min(479, Math.max(0, HEAP32[py>>2]+my));
        } else {
            const r = canvas.getBoundingClientRect();
            if (!r.width || !r.height) return;
            const width = Module.robinWide ? r.width*0.75 : r.width;
            const ax = Math.floor((e.clientX-r.left-(r.width-width)/2)*640/width);
            const ay = Math.floor((e.clientY-r.top)*480/r.height);
            if (ax < 0 || ay < 0 || ax >= 640 || ay >= 480) return false;
            HEAP32[px>>2] = ax;
            HEAP32[py>>2] = ay;
            HEAPU8[absPending] = 1;
        }
        HEAPU8[dirty] = 1;
    }
    canvas.addEventListener('mousemove', move);
    function button(e) {
        const index = [0,2,1,3,4][e.button];
        if (index === undefined) return;
        if (e.type === 'mousedown') {
            if (move(e) === false) return;
            canvas.focus({preventScroll:true});
            e.preventDefault();
        }
        press(256+index, e.type === 'mousedown');
    }
    canvas.addEventListener('mousedown', button);
    window.addEventListener('mouseup', button);
    canvas.addEventListener('contextmenu', e => e.preventDefault());
    canvas.addEventListener('wheel', e => {
        if (Module['robinMoviePlaying']) return;
        HEAP32[pz>>2] -= Math.sign(e.deltaY)*120;
        e.preventDefault();
    }, {passive:false});
    function resetMotion() {
        rx = ry = 0;
        HEAP32[pdx>>2] = HEAP32[pdy>>2] = HEAP32[pz>>2] = 0;
        HEAPU8[absPending] = 0;
    }
    document.addEventListener('pointerlockchange', resetMotion);
    window.addEventListener('blur', () => {
        resetMotion();
        HEAPU8.fill(0, state, state+264);
    });
});

EM_JS(int, key_name, (int code, char *dest, unsigned size), {
    const name = (Module['dotcKeys'][code] || "").replace(/^(Key|Digit|Arrow)/, "");
    if (size <= 0) return 0;
    const n = Math.min(name.length, size-1);
    for (let i=0; i<n; ++i) HEAPU8[dest+i] = name.charCodeAt(i);
    HEAPU8[dest+n] = 0;
    return n;
});

enum { INPUT = 0x10010000, MOUSE = INPUT+0x100, KEYBOARD = INPUT+0x200 };

// Each guest COM object owns a vtable immediately after its pointer and refcount.
static U32 create_object(U32 base, U32 result) {
    unsigned slots = base == INPUT ? 11 : 32;
    U32 obj = guest_alloc(8 + slots*4);
    write32(result, obj);
    if (!obj) return 0x8007000e;
    write32(obj, obj+8);
    write32(obj+4, 1);
    for (unsigned i = 0; i < slots; ++i) write32(obj+8+i*4, base+i*4);
    return 0;
}

static void sample(uint8_t *dst, unsigned start, unsigned n) {
    for (unsigned i = 0; i < n; ++i) {
        dst[i] = keys[start+i] ? 0x80 : 0;
        keys[start+i] &= 0x80;
    }
}

int input_method(U32 pc, U32 *a, U32 *out) {
    U32 base = pc & ~255u;
    if ((pc & 3) || (base != INPUT && base != MOUSE && base != KEYBOARD)) return -1;
    unsigned slot = (pc-base)/4;
    if (slot <= 2) {
        if (!slot) write32(a[2], a[0]);
        U32 refs = read32(a[0]+4) + (slot == 2 ? -1 : 1);
        if (!refs) guest_free(a[0]);
        else write32(a[0]+4, refs);
        *out = slot ? refs : 0;
        return slot ? 1 : 3;
    }
    if (base == INPUT) {
        if (slot == 4) { *out = 0; return 5; } // EnumDevices: no attached joystick.
        if (slot != 3) return -1; // CreateDevice
        switch (read32(a[1])) {
        case 0x6f1d2b60: *out = create_object(MOUSE, a[2]); break;
        case 0x6f1d2b61: *out = create_object(KEYBOARD, a[2]); break;
        default: *out = 0x80070002; break;
        }
        return 4;
    }
    *out = 0;
    switch (slot) {
    case 7: case 8: case 25: return 1; // Acquire, Unacquire, Poll
    case 11: return 2; // SetDataFormat
    case 13: return 3; // SetCooperativeLevel
    case 9: // GetDeviceState
        if (base == KEYBOARD && a[1] == 256) {
            sample(PTR(a[2]), 0, 256);
        } else if (base == MOUSE && (a[1] == 16 || a[1] == 20)) {
            // 0x47f8f1 adds relative deltas to these cursor coordinates.
            // Rebase unlocked motion after game-driven warps and clamping.
            write32(a[2], absolute ? (U32)x-read32(0x67fb2c) : (U32)dx);
            write32(a[2]+4, absolute ? (U32)y-read32(0x67fb28) : (U32)dy);
            write32(a[2]+8, wheel);
            sample(PTR(a[2]+12), 256, a[1]-12);
            absolute = dx = dy = wheel = 0;
        } else *out = 0x80070057;
        return 3;
    default: return -1;
    }
}

static U32 wndproc, instance, cursor, quit_code;
static int quit;

int input_call(const char *name, U32 *a, U32 *out) {
#define IS(s) (!strcmp(name, s))
    if (IS("DirectInput8Create")) {
        *out = create_object(INPUT, a[3]);
        return 5;
    }
    if (IS("RegisterClassA")) {
        wndproc = read32(a[0]+4);
        instance = read32(a[0]+16);
        install_input(keys, &x, &y, &dx, &dy, &wheel, &absolute, &moved);
        *out = 1;
        return 1;
    }
    if (IS("PeekMessageA")) {
        *out = quit || moved;
        if (*out) {
            U32 msg[7] = {1, 0x200, 0, (U32)x | ((U32)y<<16), guest_ticks(), x, y};
            if (quit) {
                msg[0] = 0;
                msg[1] = 0x12;
                msg[2] = quit_code;
                msg[3] = 0;
            }
            memcpy(PTR(a[0]), msg, sizeof msg);
            if (a[4]&1) {
                if (quit) quit = 0;
                else moved = 0;
            }
        }
        return 5;
    }
    if (IS("DispatchMessageA")) {
        U32 args[4];
        memcpy(args, PTR(a[0]), sizeof args);
        if (args[0] && wndproc) guest_callback(wndproc, args, 4);
        *out = 0;
        return 1;
    }
    if (IS("PostQuitMessage")) {
        quit = 1;
        quit_code = a[0];
        *out = 0;
        return 1;
    }
    if (IS("GetKeyNameTextA")) {
        U32 code = (a[0]>>16 & 127) | (a[0]>>17 & 128);
        *out = key_name(code, PTR(a[1]), a[2]);
        return 3;
    }
    if (IS("GetWindowLongA")) {
        *out = a[1] == (U32)-6 ? instance : 0;
        return 2;
    }
    if (IS("SetCursor")) {
        *out = cursor;
        cursor = a[0];
        return 1;
    }
    if (IS("MessageBoxA")) {
        fprintf(stderr, "MessageBox: %s: %s\n", a[2] ? (char *)PTR(a[2]) : "",
                a[1] ? (char *)PTR(a[1]) : "");
        *out = 1;
        return 4;
    }
    if (IS("DefWindowProcA")) { *out = 0; return 4; }
    if (IS("TranslateMessage")) { *out = 0; return 1; }
    *out = 1;
    if (IS("GetClientRect") || IS("GetWindowRect")) {
        const U32 rect[] = {0, 0, 640, 480};
        memcpy(PTR(a[1]), rect, sizeof rect);
        return 2;
    }
    if (IS("SystemParametersInfoA")) {
        // The five accessibility structures queried at 0x480ca0 start
        // with cbSize and dwFlags. Report all features disabled.
        if (a[2] && !(a[0]&1)) write32(a[2]+4, 0);
        return 4;
    }
    if (IS("CreateWindowExA")) return 12;
    if (IS("SetWindowPos")) return 7;
    if (IS("ClientToScreen") || IS("ShowWindow") || IS("LoadCursorA") || IS("LoadIconA")) return 2;
    if (IS("UpdateWindow") || IS("SetFocus") || IS("GetStockObject") || IS("DeleteObject")) return 1;
    return -1;
#undef IS
}
