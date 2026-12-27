#pragma once
#include <cstdint>
// Wire formats: BGR24, BGRA32, BGRX32, RGB565, ARGB1555, XRGB1555,
// ARGB4444, XRGB4444. Output is tightly packed RGB or RGBA, no premultiplication.
inline unsigned robinTextureSourceBytes(unsigned format) {
    return format==1?3:format==2||format==3?4:format>=4&&format<=8?2:0;
}
inline unsigned robinTextureOutputBytes(unsigned format) { return format==1||format==4?3:4; }
// RGBA8 readback to the guest's packed layout. X channels retain the GPU's
// alpha bits, matching Wine's readback contract (upload supplies opaque X).
inline void robinPackTextureRow(unsigned format,const uint8_t* src,uint8_t* dst,unsigned width) {
    const unsigned bytes=robinTextureSourceBytes(format);
    for(unsigned x=0;x<width;x++,src+=4,dst+=bytes) {
        if(format<=3) {
            dst[0]=src[2];dst[1]=src[1];dst[2]=src[0];if(bytes==4)dst[3]=src[3];
        } else {
            unsigned value;
            if(format==4)value=(unsigned(src[0]>>3)<<11)|(unsigned(src[1]>>2)<<5)|(src[2]>>3);
            else if(format<=6)value=(unsigned(src[3]>=128)<<15)|(unsigned(src[0]>>3)<<10)
                |(unsigned(src[1]>>3)<<5)|(src[2]>>3);
            else value=(unsigned(src[3]>>4)<<12)|(unsigned(src[0]>>4)<<8)|(unsigned(src[1]>>4)<<4)|(src[2]>>4);
            dst[0]=uint8_t(value);dst[1]=uint8_t(value>>8);
        }
    }
}
// DXT1/3/5 wire formats 9/10/11. Decode one 4x4 block to row-major RGBA.
// RGB565 endpoints use bit replication; interpolation truncates, matching
// Wine's S3TC conversion rather than the packed-color normalization below.
inline void robinConvertTextureBlock(unsigned format,const uint8_t* src,uint8_t* dst) {
    const uint8_t* colors=src+(format==9?0:8);
    const unsigned a=colors[0]|unsigned(colors[1])<<8,b=colors[2]|unsigned(colors[3])<<8;
    uint8_t table[4][4]={{0,0,0,255},{0,0,0,255},{0,0,0,255},{0,0,0,255}};
    for(unsigned i=0;i<2;i++) {
        const unsigned c=i?b:a,r=c>>11,g=(c>>5)&63,blue=c&31;
        table[i][0]=(r<<3)|(r>>2);table[i][1]=(g<<2)|(g>>4);table[i][2]=(blue<<3)|(blue>>2);
    }
    const bool transparent=format==9&&a<=b;
    for(unsigned c=0;c<3;c++) {
        table[2][c]=transparent?(table[0][c]+table[1][c])/2:(2*table[0][c]+table[1][c])/3;
        table[3][c]=transparent?0:(table[0][c]+2*table[1][c])/3;
    }
    if(transparent)table[3][3]=0;
    uint8_t alpha[8]={src[0],src[1],0,0,0,0,0,255};
    uint64_t indices=0;
    if(format==11) {
        const unsigned n=alpha[0]>alpha[1]?7:5;
        for(unsigned i=1;i<n;i++)alpha[i+1]=((n-i)*alpha[0]+i*alpha[1])/n;
        for(unsigned i=0;i<6;i++)indices|=uint64_t(src[i+2])<<(8*i);
    }
    for(unsigned i=0;i<16;i++) {
        const unsigned index=(colors[4+i/4]>>((i%4)*2))&3;
        for(unsigned c=0;c<4;c++)dst[4*i+c]=table[index][c];
        if(format==10)dst[4*i+3]=((src[i/2]>>((i%2)*4))&15)*17;
        else if(format==11)dst[4*i+3]=alpha[(indices>>(3*i))&7];
    }
}
inline void robinConvertTextureRow(unsigned format,const uint8_t* src,uint8_t* dst,unsigned width) {
    const unsigned input=robinTextureSourceBytes(format),output=robinTextureOutputBytes(format);
    for(unsigned x=0;x<width;x++,src+=input,dst+=output) {
        if(format<=3) {
            dst[0]=src[2];dst[1]=src[1];dst[2]=src[0];
            if(output==4)dst[3]=format==2?src[3]:255;
        } else {
            const unsigned v=src[0]|unsigned(src[1])<<8;
            if(format==4) {
                dst[0]=(((v>>11)&31)*255+15)/31;
                dst[1]=(((v>>5)&63)*255+31)/63;
                dst[2]=((v&31)*255+15)/31;
            } else if(format<=6) {
                dst[0]=(((v>>10)&31)*255+15)/31;
                dst[1]=(((v>>5)&31)*255+15)/31;
                dst[2]=((v&31)*255+15)/31;
                dst[3]=format==6||(v&0x8000)?255:0;
            } else {
                dst[0]=((v>>8)&15)*17;dst[1]=((v>>4)&15)*17;dst[2]=(v&15)*17;
                dst[3]=format==8?255:((v>>12)&15)*17;
            }
        }
    }
}
