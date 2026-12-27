#include "d3d8-bridge-math.h"
#include <array>
#include <cassert>
#include <cstdio>

using Packet = std::array<std::uint32_t, 512>;
static void put(Packet &p, unsigned offset, std::initializer_list<float> data) {
    std::memcpy(p.data() + offset, data.begin(), data.size() * sizeof(float));
}
static void check(const Packet &p, unsigned offset, std::initializer_list<float> expected) {
    for (float value : expected) {
        float actual;
        std::memcpy(&actual, p.data() + offset++, sizeof(actual));
        assert(std::isfinite(actual) && std::fabs(actual - value) < 0.000001f);
    }
}
static Packet packet() {
    Packet p{};
    p[0] = 5; p[9] = 0x112; p[40] = 1; p[51] = 2; p[52] = 0x7f204080;
    put(p, 80, {2,0,0,0, 0,3,0,0, 0,0,4,0, 5,7,11,1});
    put(p, 96, {0,1,0,0, -1,0,0,0, 0,0,1,0, 13,17,19,1});
    put(p, 112, {1,2,3,4, 5,6,7,8, 9,10,11,12, 13,14,15,16});
    p[400] = 4; p[401] = 1; p[405] = 2; p[406] = 3;
    put(p, 168 + 12, {2,3,4,0});
    put(p, 168 + 28 + 12, {7,11,13,1});
    put(p, 168 + 5*28 + 12, {4,5,6,1});
    put(p, 168 + 5*28 + 16, {-2,7,11,0});
    put(p, 168 + 6*28 + 16, {2,3,5,0});
    return p;
}
int main() {
    auto p = packet();
    robinPrepareDraw(p.data());
    assert(p[0] == 3 && p[42] == 0 && p[51] == 0 && p[52] == 0);
    check(p, 80, {0,2,0,0, -3,0,0,0, 0,0,4,0, 6,22,30,1});
    check(p, 96, {0,.5f,0,0, -1.0f/3,0,0,0, 0,0,.25f,0, 0,0,0,0});
    check(p, 112, {1,2,0,0, 5,6,0,0, 9,10,0,0, 9,10,0,0});
    check(p, 164, {32.0f/255,64.0f/255,128.0f/255,127.0f/255});
    for (unsigned i = 0; i < 8; ++i) assert(p[400+i] == (i < 4 ? i+1 : 0));
    check(p, 168 + 12, {2,24,32,1});
    check(p, 168 + 28 + 12, {8,21,25,1});
    check(p, 168 + 28 + 16, {-7,-2,11,0});
    check(p, 168 + 2*28 + 16, {-3,2,5,0});
    check(p, 168 + 3*28 + 12, {-3,2,4,0});

    p = packet(); p[51] = 0; p[9] = 0x142;
    robinPrepareDraw(p.data());
    check(p, 112, {1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,0});
    check(p, 96, {0,0,0,0, 0,0,0,0, 0,0,0,0, 0,0,0,0});

    // Singular modelview: retain its upper 3x3 transpose, not NaNs or identity.
    p = packet(); put(p, 80 + 5, {0});
    robinPrepareDraw(p.data());
    check(p, 96, {0,0,0,0, 2,0,0,0, 0,0,4,0, 0,0,0,0});
    p = packet(); p[40] = 0;
    robinPrepareDraw(p.data());
    check(p, 96, {0,0,0,0, 0,0,0,0, 0,0,0,0, 0,0,0,0});
    std::puts("Native draw preparation: matrices, normals, texture coordinates, ambient and all light types passed");
}
