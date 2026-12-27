#include "d3d8-texture-convert.h"
#include <cassert>
#include <cmath>
#include <cstdio>
#include <cstring>
int main() {
    const uint8_t bgr[]={9,47,203, 81,12,129};uint8_t out[8]={};
    robinConvertTextureRow(1,bgr,out,2);
    const uint8_t rgb[]={203,47,9,129,12,81};assert(!std::memcmp(out,rgb,6));
    const uint8_t bgra[]={9,47,203,17, 81,12,129,231};
    for(unsigned format=2;format<=3;format++) {
        robinConvertTextureRow(format,bgra,out,2);
        assert(out[0]==203&&out[1]==47&&out[2]==9&&out[3]==(format==2?17:255));
        assert(out[4]==129&&out[5]==12&&out[6]==81&&out[7]==(format==2?231:255));
    }
    // Independently normalize every packed value: catches rounding, red/blue
    // swaps, alpha-vs-X handling, and unaligned input across all 16-bit formats.
    for(unsigned format=4;format<=8;format++)for(unsigned value=0;value<65536;value++) {
        const uint8_t bytes[]={99,uint8_t(value),uint8_t(value>>8)};
        robinConvertTextureRow(format,bytes+1,out,1);
        const unsigned bits=format>=7?4:5,gbits=format==4?6:bits;
        auto channel=[&](unsigned shift,unsigned width){return std::lround(double((value>>shift)&((1u<<width)-1))*255/((1u<<width)-1));};
        assert(out[0]==channel(bits+gbits,bits)&&out[1]==channel(bits,gbits)&&out[2]==channel(0,bits));
        if(format!=4)assert(out[3]==(format==6||format==8?255:format==5?channel(15,1):channel(12,4)));
    }
    const uint8_t readback[]={203,47,9,127,129,12,81,128};
    const uint8_t packed[8][8]={{9,47,203,81,12,129},{9,47,203,127,81,12,129,128},
        {9,47,203,127,81,12,129,128},{0x61,0xc9,0x6a,0x80},{0xa1,0x64,0x2a,0xc0},
        {0xa1,0x64,0x2a,0xc0},{0x20,0x7c,0x05,0x88},{0x20,0x7c,0x05,0x88}};
    for(unsigned format=1;format<=8;format++) {
        robinPackTextureRow(format,readback,out,2);
        assert(!std::memcmp(out,packed[format-1],2*robinTextureSourceBytes(format)));
    }
    uint8_t block[16]={},rgba[64];
    const uint8_t colors[]={0,248,31,0,228,228,228,228}; // red, blue; indices 0,1,2,3 per row
    std::memcpy(block,colors,8);robinConvertTextureBlock(9,block,rgba);
    const uint8_t row[]={255,0,0,255, 0,0,255,255, 170,0,85,255, 85,0,170,255};
    for(unsigned y=0;y<4;y++)assert(!std::memcmp(rgba+16*y,row,16));
    block[0]=31;block[1]=0;block[2]=0;block[3]=248;
    robinConvertTextureBlock(9,block,rgba);
    const uint8_t transparent[]={0,0,255,255,255,0,0,255,127,0,127,255,0,0,0,0};
    assert(!std::memcmp(rgba,transparent,16));
    std::memcpy(block+8,colors,8);
    for(unsigned i=0;i<8;i++)block[i]=uint8_t(2*i|((2*i+1)<<4));
    robinConvertTextureBlock(10,block,rgba);
    for(unsigned i=0;i<16;i++)assert(rgba[4*i+3]==i*17);
    for(unsigned ascending=0;ascending<2;ascending++) {
        block[0]=ascending?20:200;block[1]=ascending?200:20;
        uint64_t bits=0;for(unsigned i=0;i<16;i++)bits|=uint64_t(i%8)<<(3*i);
        for(unsigned i=0;i<6;i++)block[i+2]=uint8_t(bits>>(8*i));
        robinConvertTextureBlock(11,block,rgba);
        const uint8_t expected[2][8]={{200,20,174,148,122,97,71,45},{20,200,56,92,128,164,0,255}};
        for(unsigned i=0;i<16;i++)assert(rgba[4*i+3]==expected[ascending][i%8]);
    }
    std::puts("Packed colors and DXT1/3/5 interpolation/alpha passed");
}
