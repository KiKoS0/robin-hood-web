#include <cassert>
#include <cstdint>

using U32 = std::uint32_t;
struct Memory {
    void memcpy(void*, U32, U32);
    void memcpy(U32, const void*, U32);
    void writed(U32, U32);
};
struct CPU { Memory* memory; };
#include "d3d8-native-state.h"

int main() {
    RobinNativeState state;
    state.reset(640, 480);
    U32 packet[512];

    // Norwich siege switches to a screen-space overlay without resetting
    // the previous draw's two-coordinate scrolling texture transform.
    state.tss[0][13] = 2;
    state.texture[0][9] = 0.0056f;
    state.fvf = 0x144;
    assert(state.packet(packet));
    assert(packet[51] == 0);

    state.fvf = 0x112;
    assert(state.packet(packet));
    assert(packet[51] == 2);
    assert(!std::memcmp(packet + 112, state.texture[0], sizeof(state.texture[0])));
}
