#include <stdint.h>
#include "host.h"

#include <ctype.h>
#include <dirent.h>
#include <emscripten.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <strings.h>
#include <sys/stat.h>
#include <unistd.h>

typedef uint32_t Word;
#define PTR(x) ((void *)(uintptr_t)(x))

static Word load(Word address) {
    Word value;
    memcpy(&value, PTR(address), sizeof value);
    return value;
}

static void store(Word address, Word value) {
    if (address) memcpy(PTR(address), &value, sizeof value);
}

static Word fail(Word error, Word result) {
    guest_error = error;
    return result;
}

enum { PATH_CAP = 512, BASE = 0x11000, LIMIT = 256 };

EM_JS_DEPS(asset_deps, "$UTF8ToString");
EM_JS(int, pending_size, (const char *path), {
    return Module.pendingAssetSize(UTF8ToString(path));
});
EM_ASYNC_JS(void, load_asset, (const char *path), {
    await Module.loadAsset(UTF8ToString(path));
});

static void ensure_asset(const char *path) {
    if (pending_size(path) >= 0) load_asset(path);
}

// Resolve each component against the actual archive spelling. Only a final
// component may be missing (for save creation); never follow a MEMFS link.
static int game_path(Word address, int wide, char *path) {
    if (!address) return 0;
    char input[PATH_CAP];
    for (size_t i = 0; ; i++) {
        if (i == sizeof input) return 0;
        unsigned c = ((unsigned char *)PTR(address))[i * (1 + wide)];
        if (wide && ((unsigned char *)PTR(address))[2*i + 1]) return 0;
        input[i] = c == '\\' ? '/' : c;
        if (!c) break;
    }
    char *s = input;
    if (!*s || !strncmp(s, "//", 2)) return 0;
    if (isalpha((unsigned char)*s) && s[1] == ':') s += 2;
    if (strchr(s, ':')) return 0;
    strcpy(path, "/game");
    struct stat st;
    if (lstat(path, &st) || !S_ISDIR(st.st_mode)) return 0;
    char *state, *part = strtok_r(s, "/", &state);
    if (part && (!strcasecmp(part, "files") || !strcasecmp(part, "game")))
        part = strtok_r(NULL, "/", &state);
    for (; part; part = strtok_r(NULL, "/", &state)) {
        if (!strcmp(part, ".")) continue;
        if (!strcmp(part, "..")) {
            char *end = strrchr(path, '/');
            if (end == path) return 0;
            *end = 0;
            continue;
        }
        size_t n = strlen(path);
        if (n + 2 + strlen(part) > PATH_CAP) return 0;
        DIR *dir = opendir(path);
        if (!dir) return 0;
        struct dirent *entry;
        while ((entry = readdir(dir)) && strcasecmp(entry->d_name, part)) {}
        path[n] = '/';
        strcpy(path + n + 1, entry ? entry->d_name : part);
        closedir(dir);
        if (lstat(path, &st)) return errno == ENOENT && (!state || !*state);
        if (S_ISLNK(st.st_mode)) return 0;
    }
    return 1;
}

enum Kind { FREE, CONSOLE, DISK, MAPPING };
typedef struct { enum Kind kind; int fd; Word size; } Handle;
static Handle handles[LIMIT] = {{CONSOLE, 0, 0}, {CONSOLE, 1, 0}, {CONSOLE, 2, 0}};
static Word standard[] = {BASE, BASE+1, BASE+2};

static Word add_handle(enum Kind kind, int fd, Word size) {
    for (int i = 3; i < LIMIT; i++) {
        if (!handles[i].kind) {
            handles[i] = (Handle){kind, fd, size};
            return BASE + i;
        }
    }
    if (fd >= 0) close(fd);
    return fail(4, kind == DISK ? UINT32_MAX : 0);
}

static Word create_file(Word *a, int wide) {
    char path[PATH_CAP];
    if (!game_path(a[0], wide, path)) return fail(3, UINT32_MAX);
    struct stat st;
    int exists = !stat(path, &st);
    int flags = (a[1] & 0x40000000) ? O_RDWR : O_RDONLY;
    switch (a[4]) {
    case 1: flags |= O_CREAT | O_EXCL; break;
    case 2: flags |= O_CREAT | O_TRUNC; break;
    case 3: break;
    case 4: flags |= O_CREAT; break;
    case 5: flags |= O_TRUNC; break;
    default: return fail(87, UINT32_MAX);
    }
    if (exists && !S_ISREG(st.st_mode)) return fail(5, UINT32_MAX);
    if ((flags & O_TRUNC) && !(flags & O_RDWR)) return fail(5, UINT32_MAX);
    if (exists && !(flags & O_EXCL)) ensure_asset(path);
    int fd = open(path, flags, 0666);
    if (fd < 0) return fail(errno == ENOENT ? 2 : errno == EEXIST ? 80 : 5, UINT32_MAX);
    guest_error = exists && (a[4] == 2 || a[4] == 4) ? 183 : 0;
    return add_handle(DISK, fd, 0);
}

static Word transfer(Handle *h, Word *a, int writing) {
    Word ov = a[4];
    store(a[3], 0);
    if (h->kind != DISK && h->kind != CONSOLE) return fail(6, 0);
    if (a[2] && !a[1]) return fail(87, 0);
    ssize_t done;
    if (ov) {
        if (load(ov+12)) return fail(87, 0);
        Word offset = load(ov+8);
        done = writing ? pwrite(h->fd, PTR(a[1]), a[2], offset)
                       : pread(h->fd, PTR(a[1]), a[2], offset);
    } else {
        done = writing ? write(h->fd, PTR(a[1]), a[2]) : read(h->fd, PTR(a[1]), a[2]);
    }
    // OVERLAPPED.Internal and InternalHigh describe synchronous completion.
    int eof = ov && !writing && a[2] && done == 0;
    if (ov) {
        store(ov, done < 0 ? 0xc0000001 : eof ? 0xc0000011 : 0);
        store(ov+4, done < 0 ? 0 : done);
    }
    if (done < 0 || eof) return fail(eof ? 38 : 5, 0);
    store(a[3], done);
    return 1;
}

static Word create_mapping(Handle *h, Word *a) {
    Word size = a[4];
    if (a[3]) return fail(87, 0);
    int fd = -1;
    if (a[0] != UINT32_MAX) {
        struct stat st;
        if (h->kind != DISK || fstat(h->fd, &st)) return fail(6, 0);
        if (!size) size = st.st_size;
        if (!size) return fail(1006, 0);
        if (size > st.st_size && (a[2] != 4 || ftruncate(h->fd, size))) return fail(5, 0);
        fd = dup(h->fd);
        if (fd < 0) return fail(4, 0);
    } else if (!size) return fail(87, 0);
    // WinMain checks GetLastError for a pre-existing named mapping.
    guest_error = 0;
    return add_handle(MAPPING, fd, size);
}

// Views are independent guest buffers and can outlive both handles.
typedef struct { Word base, length, offset; int write_fd; } View;
static View views[LIMIT];

static Word map_view(Handle *h, Word *a) {
    if (h->kind != MAPPING) return fail(6, 0);
    Word offset = a[3];
    if (a[2] || offset >= h->size || a[4] > h->size - offset) return fail(87, 0);
    Word length = a[4] ? a[4] : h->size - offset;
    for (int i = 0; i < LIMIT; i++) {
        if (views[i].base) continue;
        Word base = guest_alloc(length);
        if (!base) return fail(8, 0);
        int fd = -1;
        if (h->fd < 0) memset(PTR(base), 0, length);
        else if (pread(h->fd, PTR(base), length, offset) != (ssize_t)length ||
                 ((a[1] & 2) && (fd = dup(h->fd)) < 0)) {
            guest_free(base);
            return fail(5, 0);
        }
        views[i] = (View){base, length, offset, fd};
        return base;
    }
    return fail(8, 0);
}

static Word unmap(Word base) {
    for (int i = 0; base && i < LIMIT; i++) {
        View *v = &views[i];
        if (v->base != base) continue;
        if (v->write_fd >= 0) {
            if (pwrite(v->write_fd, PTR(base), v->length, v->offset) != (ssize_t)v->length)
                return fail(5, 0);
            close(v->write_fd);
        }
        guest_free(base);
        v->base = 0;
        return 1;
    }
    return fail(487, 0);
}

static Word attributes(Word *a, int extended) {
    char path[PATH_CAP];
    struct stat st;
    if (!game_path(a[0], 0, path) || stat(path, &st)) return fail(2, extended ? 0 : UINT32_MAX);
    Word attr = S_ISDIR(st.st_mode) ? 16 : 32;
    if (!extended) return attr;
    if (a[1] || !a[2]) return fail(87, 0);
    uint64_t ticks = (st.st_mtime + 11644473600LL) * 10000000LL;
    int size = pending_size(path);
    if (size < 0) size = S_ISDIR(st.st_mode) ? 0 : st.st_size;
    Word info[] = {attr, ticks, ticks >> 32, ticks, ticks >> 32, ticks, ticks >> 32,
                   0, size};
    memcpy(PTR(a[2]), info, sizeof info);
    return 1;
}

static char *trim(char *s) {
    s += strspn(s, " \t");
    size_t n = strlen(s);
    while (n && isspace((unsigned char)s[n-1])) s[--n] = 0;
    return s;
}

static Word profile(Word *a) {
    if (!a[3] || !a[4]) return 0;
    char path[PATH_CAP], line[1024];
    char *value = a[2] ? PTR(a[2]) : "";
    FILE *f = NULL;
    if (game_path(a[5], 0, path)) {
        ensure_asset(path);
        f = fopen(path, "rb");
    }
    if (f) {
        int active = 0;
        while (a[0] && a[1] && fgets(line, sizeof line, f)) {
            char *s = trim(line);
            if (*s == '[') {
                s[strcspn(s, "]")] = 0;
                active = !strcasecmp(trim(s+1), PTR(a[0]));
                continue;
            }
            char *eq = strchr(s, '=');
            if (!active || !eq || *s == ';') continue;
            *eq = 0;
            if (strcasecmp(trim(s), PTR(a[1]))) continue;
            value = trim(eq+1);
            size_t n = strlen(value);
            if (n >= 2 && (*value == '\'' || *value == '"') && value[n-1] == *value) {
                value[n-1] = 0;
                value++;
            }
            break;
        }
        fclose(f);
    }
    size_t len = strlen(value);
    if (len >= a[4]) len = a[4]-1;
    memmove(PTR(a[3]), value, len);
    ((char *)PTR(a[3]))[len] = 0;
    return len;
}

enum { VENDOR = 0x12000, DATA };
static Word reg_open(Word root, Word key, Word dest) {
    if (!key || !dest) return 87;
    const char *s = PTR(key);
    if (root == 0x80000002 && !strcasecmp(s, "Software\\Atomic Planet")) store(dest, VENDOR);
    else if ((root == VENDOR && !strcasecmp(s, "Robin Hood DOTC\\Data")) ||
             (root == 0x80000002 && !strcasecmp(s, "Software\\Atomic Planet\\Robin Hood DOTC\\Data")))
        store(dest, DATA);
    else return 2;
    return 0;
}

static Word reg_query(Word *a) {
    if (a[0] != DATA || !a[1]) return 2;
    const char *s = PTR(a[1]);
    if (strcasecmp(s, "Lang") && strcasecmp(s, "MoviesOnCD") && strcasecmp(s, "SoundsOnCD")) return 2;
    if (a[4] && !a[5]) return 87;
    Word cap = a[5] ? load(a[5]) : 0;
    store(a[3], 4); // REG_DWORD
    store(a[5], 4);
    if (a[4] && cap < 4) return 234;
    store(a[4], 0);
    return 0;
}

#define IS(api) (!strcmp(name, #api))
#define RESULT(argc, value) do { *out = (value); return (argc); } while (0)

int files_call(const char *name, uint32_t *a, uint32_t *out) {
    if (IS(CreateFileA) || IS(CreateFileW)) RESULT(7, create_file(a, IS(CreateFileW)));
    if (IS(GetFileAttributesA)) RESULT(1, attributes(a, 0));
    if (IS(GetFileAttributesExA)) RESULT(3, attributes(a, 1));
    if (IS(GetVolumeInformationA)) {
        if ((a[1] && a[2] < 5) || (a[6] && a[7] < 5)) RESULT(8, fail(234, 0));
        if (a[1]) strcpy(PTR(a[1]), "GAME");
        if (a[6]) strcpy(PTR(a[6]), "NTFS");
        store(a[3], 1);
        store(a[4], 255);
        store(a[5], 2);
        RESULT(8, 1);
    }
    if (IS(GetPrivateProfileStringA)) RESULT(6, profile(a));
    if (IS(RegOpenKeyExA)) RESULT(5, reg_open(a[0], a[1], a[4]));
    if (IS(RegOpenKeyA)) RESULT(3, reg_open(a[0], a[1], a[2]));
    if (IS(RegQueryValueExA)) RESULT(6, reg_query(a));
    if (IS(RegCloseKey)) RESULT(1, a[0] == VENDOR || a[0] == DATA ? 0 : 6);
    if (IS(SetHandleCount)) RESULT(1, a[0] > LIMIT ? LIMIT : a[0]);
    if (IS(GetStdHandle) || IS(SetStdHandle)) {
        Word i = (Word)-10 - a[0];
        if (i >= 3) RESULT(IS(GetStdHandle) ? 1 : 2, fail(87, IS(GetStdHandle) ? UINT32_MAX : 0));
        if (IS(GetStdHandle)) RESULT(1, standard[i]);
        standard[i] = a[1];
        RESULT(2, 1);
    }
    static Handle invalid;
    Handle *h = a[0] - BASE < LIMIT ? &handles[a[0]-BASE] : &invalid;
    if (IS(GetFileType)) RESULT(1, h->kind == CONSOLE ? 2 : h->kind == DISK ? 1 : fail(6, 0));
    if (IS(CloseHandle)) {
        if (!h->kind) RESULT(1, fail(6, 0));
        if (h->kind != CONSOLE && h->fd >= 0) close(h->fd);
        h->kind = FREE;
        RESULT(1, 1);
    }
    if (IS(CreateFileMappingA)) RESULT(6, create_mapping(h, a));
    if (IS(MapViewOfFile)) RESULT(5, map_view(h, a));
    if (IS(UnmapViewOfFile)) RESULT(1, unmap(a[0]));
    if (IS(ReadFile) || IS(WriteFile)) RESULT(5, transfer(h, a, IS(WriteFile)));
    if (IS(GetOverlappedResult)) {
        if (h->kind != DISK || !a[1]) RESULT(4, fail(6, 0));
        store(a[2], load(a[1]+4));
        Word status = load(a[1]);
        RESULT(4, status ? fail(status == 0xc0000011 ? 38 : 5, 0) : 1);
    }
    if (IS(GetFileSize)) {
        struct stat st;
        if (h->kind != DISK || fstat(h->fd, &st)) RESULT(2, fail(6, UINT32_MAX));
        store(a[1], 0);
        RESULT(2, st.st_size);
    }
    if (IS(SetFilePointer)) {
        if (h->kind != DISK) RESULT(4, fail(6, UINT32_MAX));
        if (a[3] > 2) RESULT(4, fail(87, UINT32_MAX));
        int64_t delta = (int32_t)a[1];
        if (a[2]) delta = (int64_t)(int32_t)load(a[2]) * 4294967296LL + a[1];
        off_t pos = lseek(h->fd, delta, a[3]);
        if (pos < 0) RESULT(4, fail(131, UINT32_MAX));
        store(a[2], (uint64_t)pos >> 32);
        RESULT(4, pos);
    }
    if (IS(SetEndOfFile)) {
        if (h->kind != DISK) RESULT(1, fail(6, 0));
        RESULT(1, ftruncate(h->fd, lseek(h->fd, 0, SEEK_CUR)) ? fail(5, 0) : 1);
    }
    if (IS(FlushFileBuffers)) RESULT(1, h->kind == DISK || h->kind == CONSOLE ? 1 : fail(6, 0));
    return -1;
}
