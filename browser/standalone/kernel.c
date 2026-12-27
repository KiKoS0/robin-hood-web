#include "host.h"

#include <stdint.h>
#include <string.h>
#include <strings.h>
#include <time.h>

#define PTR(p) ((void *)(uintptr_t)(p))
#define IS(api) (strcmp(name, #api) == 0)
#define RETURN(argc, result) do { *out = (result); return (argc); } while (0)

static const char executable[] = "C:\\files\\DotC.exe";
static uint32_t command_line, error_mode, exception_filter;
static uint32_t tls[64];
static uint8_t tls_used[64];
static char environment[4096] = "PATH=C:\\files\0TEMP=C:\\files\0";

static uint32_t fail(uint32_t error) {
    guest_error = error;
    return 0;
}

static uint32_t heap_alloc(uint32_t size, uint32_t flags) {
    uint32_t p = guest_alloc(size ? size : 1);
    if (p && (flags & 8)) memset(PTR(p), 0, size);
    return p;
}

// The CRT reserves 1 MiB regions and independently commits/decommits 32 KiB
// groups inside them. Keep the original allocation for MEM_RELEASE only.
typedef struct Region {
    struct Region *next;
    uint32_t base, size;
} Region;
static Region *regions;

static uint32_t virtual_memory(uint32_t address, uint32_t size, uint32_t op) {
    if (!address && (op & 0x3000) && size && size <= 0x7ffe0000) {
        size = (size + 4095) & ~4095u;
        uint32_t raw = guest_alloc(size + 65535 + sizeof(Region));
        if (!raw) return fail(8);
        Region *r = PTR(raw);
        r->base = (raw + sizeof(Region) + 65535) & ~65535u;
        r->size = size;
        r->next = regions;
        regions = r;
        memset(PTR(r->base), 0, size);
        return r->base;
    }
    for (Region **link = &regions; *link; link = &(*link)->next) {
        Region *r = *link;
        uint32_t offset = address - r->base;
        if (offset >= r->size || size > r->size - offset) continue;
        if (op == 0x1000 && size) return address;
        if (op == 0x4000) {
            memset(PTR(address), 0, size);
            return 1;
        }
        if (op == 0x8000 && !offset && !size) {
            *link = r->next;
            guest_free((uint32_t)(uintptr_t)r);
            return 1;
        }
        break;
    }
    return fail(487);
}

static uint32_t set_environment(const char *key, const char *value) {
    if (!key || !*key || strchr(key, '=')) return fail(87);
    size_t length = strlen(key);
    char *end = environment, *old = NULL;
    while (*end) {
        if (!strncasecmp(end, key, length) && end[length] == '=') old = end;
        end += strlen(end) + 1;
    }
    size_t removed = old ? strlen(old) + 1 : 0;
    size_t added = value ? length + strlen(value) + 2 : 0;
    if ((size_t)(end - environment) - removed + added >= sizeof(environment)) return fail(8);
    if (old) {
        end -= removed;
        memmove(old, old + removed, end - old + 1);
        if (end == environment) end[1] = 0;
    }
    if (value) {
        memcpy(end, key, length);
        end[length] = '=';
        strcpy(end + length + 1, value);
        end[added] = 0;
    }
    return 1;
}

static uint32_t environment_block(int wide) {
    size_t n = 0;
    while (environment[n]) n += strlen(environment + n) + 1;
    n = n ? n + 1 : 2;
    uint32_t p = guest_alloc(wide ? n * 2 : n);
    if (!p) return fail(8);
    if (wide) {
        uint16_t *w = PTR(p);
        for (size_t i = 0; i < n; ++i) w[i] = (uint8_t)environment[i];
    } else memcpy(PTR(p), environment, n);
    return p;
}

int kernel_call(const char *name, uint32_t *a, uint32_t *out) {
    if (IS(timeGetTime)) RETURN(0, guest_ticks());
    if (IS(QueryPerformanceCounter) || IS(QueryPerformanceFrequency)) {
        uint64_t ticks = IS(QueryPerformanceCounter) ? guest_ticks() : 1000;
        memcpy(PTR(a[0]), &ticks, sizeof ticks);
        RETURN(1, 1);
    }
    if (IS(Sleep)) RETURN(1, 0); // Browser scheduling belongs to the host.
    if (IS(GetTimeZoneInformation)) {
        memset(PTR(a[0]), 0, 172); // UTC, no DST
        RETURN(1, 0);
    }
    if (IS(FileTimeToLocalFileTime)) {
        memmove(PTR(a[1]), PTR(a[0]), 8);
        RETURN(2, 1);
    }
    if (IS(FileTimeToSystemTime)) {
        uint64_t ft;
        memcpy(&ft, PTR(a[0]), sizeof ft);
        if (ft > INT64_MAX) RETURN(2, fail(87));
        time_t seconds = (int64_t)(ft / 10000000) - 11644473600LL;
        struct tm t;
        if (!gmtime_r(&seconds, &t)) RETURN(2, fail(87));
        uint16_t st[] = {t.tm_year + 1900, t.tm_mon + 1, t.tm_wday, t.tm_mday,
                         t.tm_hour, t.tm_min, t.tm_sec, ft / 10000 % 1000};
        memcpy(PTR(a[1]), st, sizeof st);
        RETURN(2, 1);
    }

    if (IS(HeapCreate)) RETURN(3, 1);
    if (IS(HeapDestroy)) RETURN(1, 1);
    if (IS(HeapAlloc)) RETURN(3, heap_alloc(a[2], a[1]));
    if (IS(HeapSize)) RETURN(3, a[2] ? guest_size(a[2]) : UINT32_MAX);
    if (IS(HeapFree)) {
        if (a[2]) guest_free(a[2]);
        RETURN(3, 1);
    }
    if (IS(HeapReAlloc)) {
        uint32_t old = a[2], size = a[3];
        if (!old) RETURN(4, 0);
        uint32_t previous = guest_size(old);
        if (size == previous || ((a[1] & 16) && size < previous)) RETURN(4, old);
        if (a[1] & 16) RETURN(4, 0);
        uint32_t p = heap_alloc(size, a[1]);
        if (p) {
            memcpy(PTR(p), PTR(old), size < previous ? size : previous);
            guest_free(old);
        }
        RETURN(4, p);
    }
    if (IS(VirtualAlloc)) RETURN(4, virtual_memory(a[0], a[1], a[2]));
    if (IS(VirtualFree)) RETURN(3, virtual_memory(a[0], a[1], a[2]));
    if (IS(IsBadReadPtr) || IS(IsBadWritePtr) || IS(IsBadCodePtr)) {
        int code = IS(IsBadCodePtr);
        uint32_t size = code ? 1 : a[1];
        uint64_t limit = (uint64_t)__builtin_wasm_memory_size(0) << 16;
        RETURN(code ? 1 : 2, size && (!a[0] || (uint64_t)a[0] + size > limit));
    }
    if (IS(lstrcpyA) || IS(lstrcatA)) {
        if (IS(lstrcpyA)) strcpy(PTR(a[0]), PTR(a[1]));
        else strcat(PTR(a[0]), PTR(a[1]));
        RETURN(2, a[0]);
    }

    if (IS(GetLastError)) RETURN(0, guest_error);
    if (IS(SetLastError)) {
        guest_error = a[0];
        RETURN(1, 0);
    }
    if (IS(TlsAlloc)) {
        for (unsigned i = 0; i < sizeof tls_used; ++i) {
            if (tls_used[i]) continue;
            tls_used[i] = 1;
            tls[i] = 0;
            RETURN(0, i);
        }
        guest_error = 8;
        RETURN(0, UINT32_MAX);
    }
    if (IS(TlsGetValue) || IS(TlsSetValue) || IS(TlsFree)) {
        unsigned i = a[0];
        if (i >= sizeof tls_used || !tls_used[i]) RETURN(IS(TlsSetValue) ? 2 : 1, fail(87));
        if (IS(TlsGetValue)) {
            guest_error = 0;
            RETURN(1, tls[i]);
        }
        if (IS(TlsFree)) {
            tls_used[i] = 0;
            RETURN(1, 1);
        }
        tls[i] = a[1];
        RETURN(2, 1);
    }
    // A single guest thread runs synchronously between host calls.
    if (IS(InitializeCriticalSection) || IS(DeleteCriticalSection) ||
        IS(EnterCriticalSection) || IS(LeaveCriticalSection)) RETURN(1, 0);
    if (IS(InterlockedIncrement) || IS(InterlockedDecrement)) {
        uint32_t value;
        memcpy(&value, PTR(a[0]), 4);
        value += IS(InterlockedIncrement) ? 1 : -1;
        memcpy(PTR(a[0]), &value, 4);
        RETURN(1, value);
    }
    if (IS(GetCurrentThreadId)) RETURN(0, 1);
    if (IS(GetCurrentThread)) RETURN(0, UINT32_MAX - 1);
    if (IS(GetCurrentProcess)) RETURN(0, UINT32_MAX);
    if (IS(SetThreadPriority) || IS(SetConsoleCtrlHandler)) RETURN(2, 1);
    if (IS(CreateProcessA)) RETURN(10, fail(2));
    if (IS(GetExitCodeProcess)) {
        if (a[0] != UINT32_MAX) RETURN(2, fail(6));
        uint32_t active = 259;
        memcpy(PTR(a[1]), &active, 4);
        RETURN(2, 1);
    }
    if (IS(WaitForSingleObject)) {
        if (a[0] >= UINT32_MAX - 1) RETURN(2, 258);
        guest_error = 6;
        RETURN(2, UINT32_MAX);
    }
    if (IS(ExitProcess)) {
        guest_exit(a[0]);
        RETURN(1, 0);
    }
    if (IS(TerminateProcess)) {
        if (a[0] != UINT32_MAX) RETURN(2, fail(6));
        guest_exit(a[1]);
        RETURN(2, 1);
    }

    if (IS(GetCommandLineA)) {
        if (!command_line) {
            command_line = guest_alloc(sizeof executable);
            if (command_line) memcpy(PTR(command_line), executable, sizeof executable);
        }
        RETURN(0, command_line);
    }
    if (IS(GetModuleFileNameA)) {
        if (!a[2]) RETURN(3, fail(122));
        uint32_t n = a[2] < sizeof executable ? a[2] : sizeof executable;
        memcpy(PTR(a[1]), executable, n - 1);
        *(char *)PTR(a[1] + n - 1) = 0;
        if (a[2] < sizeof executable) {
            guest_error = 122;
            RETURN(3, n);
        }
        RETURN(3, n - 1);
    }
    if (IS(GetModuleHandleA)) {
        if (!a[0] || !strcasecmp(PTR(a[0]), "DotC.exe") || !strcasecmp(PTR(a[0]), executable))
            RETURN(1, 0x400000);
        RETURN(1, fail(126));
    }
    if (IS(LoadLibraryA)) RETURN(1, fail(126));
    if (IS(GetProcAddress)) RETURN(2, fail(127));
    if (IS(GetStartupInfoA)) {
        uint32_t startup[17] = {68};
        memcpy(PTR(a[0]), startup, sizeof startup);
        RETURN(1, 0);
    }
    if (IS(GetVersion)) RETURN(0, (2600u << 16) | 0x105);
    if (IS(GetVersionExA)) {
        uint32_t size;
        memcpy(&size, PTR(a[0]), 4);
        if (size != 148 && size != 156) RETURN(1, fail(87));
        uint32_t version[39] = {size, 5, 1, 2600, 2};
        memcpy(PTR(a[0]), version, size);
        RETURN(1, 1);
    }
    if (IS(IsProcessorFeaturePresent)) RETURN(1, 0);
    if (IS(GetEnvironmentStrings) || IS(GetEnvironmentStringsW))
        RETURN(0, environment_block(IS(GetEnvironmentStringsW)));
    if (IS(FreeEnvironmentStringsA) || IS(FreeEnvironmentStringsW)) {
        guest_free(a[0]);
        RETURN(1, 1);
    }
    if (IS(SetEnvironmentVariableA)) RETURN(2, set_environment(PTR(a[0]), PTR(a[1])));
    if (IS(CoInitialize)) {
        static int initialized;
        int previous = initialized;
        initialized = 1;
        RETURN(1, previous);
    }
    if (IS(SetErrorMode) || IS(SetUnhandledExceptionFilter)) {
        uint32_t *slot = IS(SetErrorMode) ? &error_mode : &exception_filter;
        uint32_t previous = *slot;
        *slot = a[0];
        RETURN(1, previous);
    }
    if (IS(UnhandledExceptionFilter)) RETURN(1, 1);
    // No guest SEH unwinder: stop instead of continuing with a corrupt stack.
    if (IS(FatalAppExitA) || IS(RaiseException) || IS(RtlUnwind)) {
        guest_exit(IS(RaiseException) ? a[0] : 1);
        RETURN(IS(FatalAppExitA) ? 2 : 4, 0);
    }
    return -1;
}
