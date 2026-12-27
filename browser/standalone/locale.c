#include "host.h"
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#define PTR(x) ((uint8_t *)(uintptr_t)(x))

static uint32_t fail(uint32_t error) {
    guest_error = error;
    return 0;
}

static unsigned page(unsigned cp) {
    if (cp == 0 || cp == 3 || cp == 1252) return 1252;
    if (cp == 1 || cp == 437) return 437;
    return 0;
}

static uint16_t decode(unsigned cp, uint8_t c) {
    static const uint16_t ansi[] = {
        0x20ac, 0x81, 0x201a, 0x192, 0x201e, 0x2026, 0x2020, 0x2021,
        0x2c6, 0x2030, 0x160, 0x2039, 0x152, 0x8d, 0x17d, 0x8f,
        0x90, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014,
        0x2dc, 0x2122, 0x161, 0x203a, 0x153, 0x9d, 0x17e, 0x178
    };
    static const uint16_t oem[] =
        u"ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒ"
        u"áíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐"
        u"└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀"
        u"αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0";
    if (c < 128) return c;
    if (cp == 437) return oem[c - 128];
    return c < 160 ? ansi[c - 128] : c;
}

static uint8_t encode(unsigned cp, uint16_t c, uint8_t fallback, uint32_t *used) {
    if (c < 128 || (cp == 1252 && c >= 160 && c <= 255)) return c;
    for (unsigned i = 128; i < (cp == 437 ? 256 : 160); ++i)
        if (decode(cp, i) == c) return i;
    *used = 1;
    return fallback;
}

// Guest WCHARs are 16 bits and may be unaligned.
static uint16_t read_char(uint32_t src, unsigned i, int wide) {
    if (!wide) return decode(1252, PTR(src)[i]);
    uint16_t c;
    memcpy(&c, PTR(src) + 2*i, 2);
    return c;
}

static void write_char(uint32_t dst, unsigned i, int wide, uint16_t c) {
    uint32_t used;
    if (wide) memcpy(PTR(dst) + 2*i, &c, 2);
    else PTR(dst)[i] = encode(1252, c, '?', &used);
}

static unsigned length(uint32_t src, int32_t count, int wide) {
    if (count >= 0) return count;
    unsigned n = 0;
    while (read_char(src, n, wide)) ++n;
    return n + 1;
}

static uint32_t convert(const uint32_t *a, int from_wide) {
    unsigned cp = page(a[0]);
    if (!cp || !a[2] || !a[3] || (int32_t)a[3] < -1 || (int32_t)a[5] < 0 ||
        (a[5] && (!a[4] || a[4] == a[2]))) return fail(87);
    unsigned n = length(a[2], a[3], from_wide);
    if (a[5] && a[5] < n) return fail(122);
    uint32_t used = 0;
    uint8_t fallback = from_wide && a[6] ? *PTR(a[6]) : '?';
    if (a[5] || (from_wide && a[7])) {
        for (unsigned i = 0; i < n; ++i) {
            if (from_wide) {
                uint8_t b = encode(cp, read_char(a[2], i, 1), fallback, &used);
                if (a[5]) PTR(a[4])[i] = b;
            } else write_char(a[4], i, 1, decode(cp, PTR(a[2])[i]));
        }
    }
    if (from_wide && a[7]) memcpy(PTR(a[7]), &used, 4);
    return n;
}

static uint16_t change_case(uint16_t c, int upper) {
    static const uint16_t pairs[] = u"ŒœŠšŸÿŽž";
    for (unsigned i = 0; i < 8; i += 2)
        if (c == pairs[i + upper]) return pairs[i + !upper];
    unsigned base = upper ? c - 32u : c;
    if ((base >= 'A' && base <= 'Z') || (base >= 192 && base <= 222 && base != 215))
        return upper ? base : base + 32;
    return c;
}

static uint16_t ctype1(uint16_t c) {
    unsigned bits = 0;
    if (c < 32 || (c >= 127 && c <= 159)) bits |= 0x20;
    if (c == ' ' || c == 160 || (c >= 9 && c <= 13)) bits |= 8;
    if (c == ' ' || c == 160 || c == 9) bits |= 0x40;
    if (change_case(c, 0) != c) bits |= 0x101;
    if (change_case(c, 1) != c || c == 223 || c == 181 || c == 402) bits |= 0x102;
    if (c >= '0' && c <= '9') bits |= 0x84;
    if ((c >= 'A' && c <= 'F') || (c >= 'a' && c <= 'f')) bits |= 0x80;
    return bits ? bits : 0x10;
}

static uint32_t string_type(const uint32_t *a, int wide) {
    if (a[0] != 1) return fail(1004); // CT_CTYPE1
    if (!a[1] || !a[3] || !a[2]) return fail(87);
    unsigned n = length(a[1], a[2], wide);
    for (unsigned i = 0; i < n; ++i)
        write_char(a[3], i, 1, ctype1(read_char(a[1], i, wide)));
    return 1;
}

static uint32_t map_string(const uint32_t *a, int wide) {
    if (!a[2] || !a[3] || (int32_t)a[5] < 0 || (a[5] && !a[4])) return fail(87);
    unsigned n = length(a[2], a[3], wide);
    int sort = (a[1] & 0x400) != 0;
    if (!sort && !(a[1] & 0x300)) return fail(1004);
    // Sort keys are byte strings even for LCMapStringW.
    if (sort && read_char(a[2], n - 1, wide)) ++n;
    if (!a[5]) return n;
    if (a[5] < n) return fail(122);
    for (unsigned i = 0; i < n - sort; ++i) {
        uint16_t c = read_char(a[2], i, wide);
        if (!sort || (a[1] & 1)) c = change_case(c, (a[1] & 0x200) != 0);
        write_char(a[4], i, wide && !sort, c);
    }
    if (sort) PTR(a[4])[n - 1] = 0;
    return n;
}

static uint32_t compare(const uint32_t *a, int wide) {
    if (!a[2] || !a[4]) return fail(87);
    unsigned n = length(a[2], a[3], wide), m = length(a[4], a[5], wide);
    if (n && !read_char(a[2], n - 1, wide)) --n;
    if (m && !read_char(a[4], m - 1, wide)) --m;
    int secondary = 2;
    for (unsigned i = 0; i < n && i < m; ++i) {
        uint16_t x = read_char(a[2], i, wide), y = read_char(a[4], i, wide);
        uint16_t l = change_case(x, 0), r = change_case(y, 0);
        if (l != r) return l < r ? 1 : 3;
        if (x != y && !(a[1] & 1) && secondary == 2) secondary = x == l ? 1 : 3;
    }
    return n == m ? secondary : n < m ? 1 : 3;
}

static uint32_t locale_info(const uint32_t *a, int wide) {
    static const char *const values[] = {
        [1] = "0409", "English (United States)", "ENU", "English",
        "1", "United States", "USA", "United States", "0409", "1", "437",
        ",", "1", ".", ",", "3;0", "2", "1", "0123456789", "$", "USD", ".", ",",
        "3;0", "2", "2", "0", "0", "/", ":", "M/d/yyyy", "dddd, MMMM d, yyyy",
        "0", "0", "0", "1", "0", "0", "0", "AM", "PM",
        [0x2a] = "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday",
        "Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun",
        "January", "February", "March", "April", "May", "June", "July", "August",
        "September", "October", "November", "December",
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
        [0x50] = "", "-", "3", "0", "1", "0", "1", "0",
        [0x59] = "en", "US"
    };
    static const char *const extra[] = {
        [1] = "English", "United States", "h:mm:ss tt", "0", "1252", "1", "0",
        "0", "1", "0", "0", "6", "0", "", "", "1", "MMMM yyyy"
    };
    unsigned id = a[1] & 0xffff;
    const char *s = NULL;
    if (id < sizeof(values)/sizeof(*values)) s = values[id];
    if (id >= 0x1000 && id - 0x1000 < sizeof(extra)/sizeof(*extra)) s = extra[id - 0x1000];
    if (!s) return fail(1004);
    if ((int32_t)a[3] < 0 || (a[3] && !a[2])) return fail(87);
    int numeric = (a[1] & 0x20000000) != 0;
    unsigned n = numeric ? (wide ? 2 : 4) : strlen(s) + 1;
    if (!a[3]) return n;
    if (a[3] < n) return fail(122);
    if (numeric) {
        uint32_t value = strtoul(s, NULL, (id == 1 || id == 9) ? 16 : 10);
        memcpy(PTR(a[2]), &value, 4);
    } else {
        for (unsigned i = 0; i < n; ++i) write_char(a[2], i, wide, s[i]);
    }
    return n;
}

int locale_call(const char *name, uint32_t *a, uint32_t *out) {
#define CALL(api, argc, result) if (!strcmp(name, #api)) { *out = (result); return argc; }
    CALL(GetACP, 0, 1252)
    CALL(GetOEMCP, 0, 437)
    CALL(GetUserDefaultLCID, 0, 0x409)
    CALL(IsValidLocale, 2, a[0] == 0x409)
    CALL(IsValidCodePage, 1, a[0] == 1252 || a[0] == 437)
    if (!strcmp(name, "GetCPInfo")) {
        if (!page(a[0]) || !a[1]) *out = fail(87);
        else {
            memset(PTR(a[1]), 0, 20);
            PTR(a[1])[0] = 1;
            PTR(a[1])[4] = '?';
            *out = 1;
        }
        return 2;
    }
    if (!strcmp(name, "EnumSystemLocalesA")) {
        uint32_t id = a[0] ? guest_alloc(9) : 0;
        if (!id) *out = fail(a[0] ? 8 : 87);
        else {
            memcpy(PTR(id), "00000409", 9);
            guest_callback(a[0], &id, 1);
            guest_free(id);
            *out = 1;
        }
        return 2;
    }
    CALL(GetLocaleInfoA, 4, locale_info(a, 0))
    CALL(GetLocaleInfoW, 4, locale_info(a, 1))
    CALL(MultiByteToWideChar, 6, convert(a, 0))
    CALL(WideCharToMultiByte, 8, convert(a, 1))
    CALL(GetStringTypeA, 5, string_type(a + 1, 0))
    CALL(GetStringTypeW, 4, string_type(a, 1))
    CALL(LCMapStringA, 6, map_string(a, 0))
    CALL(LCMapStringW, 6, map_string(a, 1))
    CALL(CompareStringA, 6, compare(a, 0))
    CALL(CompareStringW, 6, compare(a, 1))
    // This executable has no PE resource directory (RVA and size are zero).
    CALL(FindResourceA, 3, fail(1812))
    CALL(FindResourceW, 3, fail(1812))
    CALL(SizeofResource, 2, fail(1812))
    CALL(LoadResource, 2, fail(1812))
    CALL(LockResource, 1, a[0])
#undef CALL
    return -1;
}
