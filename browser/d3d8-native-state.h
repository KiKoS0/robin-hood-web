#pragma once
#include "d3d8-bridge-stages.h"
#include <cmath>
#include <cstring>
#include <unordered_map>

// Fixed-function IDirect3DDevice8 state. Guest structs are copied by value;
// nothing in the device depends on a guest object or a Wine layout.
struct RobinNativeState {
    U32 width, height, viewport[6], material[17], fvf;
    U32 rs[174], tss[8][18], sampler[8][14];
    float world[16], view[16], projection[16], texture[8][16];

    struct Light {
        // The first 104 bytes are D3DLIGHT8, unchanged for GetLight.
        struct Params {
            U32 type=3;
            float colors[12]={1,1,1}, position[3]={}, direction[3]={0,0,1};
            float range=0, falloff=0, attenuation[3]={}, theta=0, phi=0;
        } params;
        static_assert(sizeof(Params)==104, "D3DLIGHT8 layout");
        bool enabled=false;
        int index=-1;

        void write(U32* dst) const {
            // Seven float4 registers, before view transform and type sorting.
            const auto& l=params;
            float c[28]={};
            memcpy(c,l.colors,sizeof(l.colors));
            if(l.type!=3) {
                memcpy(c+12,l.position,sizeof(l.position));
                c[15]=1;
            }
            if(l.type==2||l.type==3)
                for(unsigned i=0;i<3;++i)c[16+i]=l.type==3?-l.direction[i]:l.direction[i];
            c[20]=l.range;c[21]=l.falloff;
            c[22]=std::cos(l.theta*0.5f);c[23]=std::cos(l.phi*0.5f);
            memcpy(c+24,l.attenuation,sizeof(l.attenuation));
            memcpy(dst,c,sizeof(c));
        }
    };
    std::unordered_map<U32,Light> lights;
    U32 occupied;

    void reset(U32 w,U32 h) {
        *this=RobinNativeState{};
        width=viewport[2]=w;height=viewport[3]=h;
        const U32 one=0x3f800000;
        viewport[5]=one;
        for(unsigned i=0;i<16;i+=5) {
            world[i]=view[i]=projection[i]=1;
            for(auto& m:texture)m[i]=1;
        }
        // D3DRS defaults (including Z enabled for the depth-backed target).
        rs[7]=1;rs[8]=3;rs[9]=2;rs[14]=rs[16]=1;
        rs[19]=2;rs[20]=1;rs[22]=3;rs[23]=4;rs[25]=8;
        rs[37]=rs[38]=one;rs[53]=rs[54]=rs[55]=1;rs[56]=8;
        rs[58]=rs[59]=rs[60]=0xffffffff;
        rs[136]=rs[137]=rs[141]=rs[142]=rs[145]=1;rs[146]=2;
        rs[154]=rs[155]=rs[158]=rs[164]=one;
        rs[161]=1;rs[162]=0xffffffff;rs[165]=0xbaadcafe;
        rs[168]=15;rs[171]=1;rs[172]=3;rs[173]=1;
        for(unsigned i=0;i<8;++i) {
            auto t=tss[i],s=sampler[i];
            t[0]=i?1:4;t[3]=i?1:2;t[1]=t[4]=2;
            t[2]=t[5]=t[14]=t[15]=t[16]=1;t[10]=i;
            s[1]=s[2]=s[3]=s[5]=s[6]=s[10]=1;
        }
    }

    bool method(CPU* cpu,U32 slot,const U32* a,U32& result) {
        auto memory=cpu->memory;
        result=0;
        auto invalid=[&](){result=0x8876086c;return true;}; // D3DERR_INVALIDCALL
        switch(slot) {
        case 37: case 38: { // Set/GetTransform
            const U32 id=a[1];
            float* m=id==2?view:id==3?projection:id==256?world:
                id>=16&&id<24?texture[id-16]:nullptr;
            if(!m)return false;
            if(!a[2])return invalid();
            if(slot==37)memory->memcpy(m,a[2],64);
            else memory->memcpy(a[2],m,64);
            return true;
        }
        case 40: { // SetViewport
            if(!a[1])return invalid();
            U32 v[6];memory->memcpy(v,a[1],sizeof(v));
            if(v[0]>width||v[2]>width-v[0]||v[1]>height||v[3]>height-v[1])return invalid();
            memcpy(viewport,v,sizeof(v));
            return true;
        }
        case 41: case 42: case 43: // GetViewport, Set/GetMaterial
            if(!a[1])return invalid();
            if(slot==41)memory->memcpy(a[1],viewport,sizeof(viewport));
            else if(slot==42)memory->memcpy(material,a[1],sizeof(material));
            else memory->memcpy(a[1],material,sizeof(material));
            return true;
        case 44: { // SetLight
            if(!a[2])return invalid();
            Light::Params l;memory->memcpy(&l,a[2],sizeof(l));
            if(l.type<1||l.type>4)return invalid();
            if(l.type<=2)for(float v:l.attenuation)if(v<0)return invalid();
            lights[a[1]].params=l;
            return true;
        }
        case 45: case 47: { // GetLight, GetLightEnable
            auto it=lights.find(a[1]);
            if(!a[2]||it==lights.end())return invalid();
            if(slot==45)memory->memcpy(a[2],&it->second.params,sizeof(Light::Params));
            else memory->writed(a[2],it->second.enabled?128:0);
            return true;
        }
        case 46: { // LightEnable implicitly defines even a disabled light.
            Light& l=lights[a[1]];
            l.enabled=a[2]!=0;
            if(!l.enabled&&l.index>=0) {
                occupied&=~(1u<<l.index);l.index=-1;
            } else if(l.enabled&&l.index<0) {
                // Wine reports enabled even if all eight slots are occupied.
                for(int i=0;i<8;++i)if(!(occupied&(1u<<i))) {
                    occupied|=1u<<i;l.index=i;break;
                }
            }
            return true;
        }
        case 50: case 51: { // Set/GetRenderState
            const U32 id=a[1];
            if(!((id>=7&&id<=10)||(id>=14&&id<=16)||id==19||id==20
                    ||(id>=22&&id<=30)||(id>=34&&id<=38)||id==47||id==48
                    ||(id>=52&&id<=60)||(id>=128&&id<=137)||(id>=139&&id<=143)
                    ||(id>=145&&id<=148)||(id>=151&&id<=165)||id==167||id==168
                    ||(id>=170&&id<=173)))return false;
            if(slot==50) {
                if(id==154&&a[2]==0x7fa05000)return false; // RESZ is a resource operation.
                rs[id]=a[2];
            } else if(a[2])memory->writed(a[2],rs[id]);
            else return invalid();
            return true;
        }
        case 62: case 63: { // Get/SetTextureStageState: D3D8 interleaves sampler states.
            const U32 i=a[1],id=a[2];
            if(i>=8||!id||id==12||id>28)return false;
            U32& value=id<=11?tss[i][id-1]:id<=14?sampler[i][id-12]:
                id<=21?sampler[i][id-11]:id<=24?tss[i][id-11]:
                id==25?sampler[i][3]:tss[i][id-12];
            if(slot==63)value=a[3];
            else if(a[3])memory->writed(a[3],value);
            else return invalid();
            return true;
        }
        case 76: // SetVertexShader (fixed-function declarations only)
            if(a[1]&&a[1]!=0x144&&a[1]!=0x142&&a[1]!=0x112&&a[1]!=0x152)return false;
            fvf=a[1];return true;
        case 77:
            if(!a[1])return invalid();
            memory->writed(a[1],fvf);return true;
        default:return false;
        }
    }

    // Build the raw state portion of robinReadDraw. Bindings, attachment and
    // texture format checks (including signed RG for bump) belong to the caller.
    bool packet(U32* p) const {
        if(!fvf||!viewport[2]||!viewport[3]||rs[47]||rs[52]||rs[152]||rs[151]||rs[167]
                ||rs[128]||rs[129]||!rs[136]||rs[8]!=3||rs[9]!=2||rs[168]!=15||rs[171]!=1
                ||rs[7]>1||rs[23]<1||rs[23]>8||rs[22]<1||rs[22]>3
                ||(rs[27]&&(rs[19]!=5||rs[20]!=6))||(rs[15]&&rs[25]!=5))return false;
        memset(p,0,512*sizeof(U32));
        const bool transformed=fvf==0x144;
        if(rs[29]) {
            if((fvf!=0x112&&fvf!=0x152)||!rs[137])return false;
            p[33]=1;p[34]=rs[142];
        }
        if(rs[28]) {
            if(transformed||rs[35]<1||rs[35]>3||(rs[35]==3&&rs[36]==rs[37]))return false;
            p[59]=rs[35];p[60]=rs[34];p[61]=rs[36];p[62]=rs[37];p[63]=rs[38];
        }
        if(!robinReadStages(tss[0],tss[1],tss[2],tss[3],sampler[1],rs[60],fvf,p))return false;
        for(unsigned i=0;i<=(p[410]?1u:0u);++i) {
            const auto s=sampler[i];
            if(s[1]<1||s[1]>3||s[2]<1||s[2]>3||s[5]<1||s[5]>2||s[6]<1||s[6]>2
                    ||s[7]>2||s[8]||s[9]||s[11])return false;
        }
        if(p[410]) {
            memcpy(p+416,texture[1],64);
            memcpy(p+432,sampler[1],sizeof(sampler[1]));
        }
        p[0]=transformed?3:5;p[9]=fvf;p[11]=rs[22];p[12]=rs[14];p[13]=rs[23];
        memcpy(p+14,viewport,sizeof(viewport));
        p[20]=rs[27];p[21]=rs[19];p[22]=rs[20];p[23]=rs[15];p[24]=rs[25];p[25]=rs[24];
        p[26]=sampler[0][1];p[27]=sampler[0][2];p[28]=sampler[0][6];p[29]=sampler[0][5];
        p[30]=rs[7];p[32]=sampler[0][7];p[40]=transformed?0:rs[137];p[41]=1;
        p[43]=rs[143];p[44]=rs[141];p[45]=rs[145];p[46]=rs[147];p[48]=rs[148];p[447]=rs[146];
        // XYZRHW vertices already carry final UVs. Siege overlays inherit a
        // scrolling texture matrix that only applies to subsequent 3D draws.
        if(!transformed) {
            p[51]=tss[0][13];p[52]=rs[139];
            memcpy(p+64,projection,64);memcpy(p+80,world,64);
            memcpy(p+96,view,64);memcpy(p+112,texture[0],64);
            memcpy(p+144,material,sizeof(material));
            for(const auto& entry:lights) {
                const auto& l=entry.second;
                if(l.index<0)continue;
                l.write(p+168+28*l.index);
                p[400+l.index]=l.params.type;
            }
        }
        return true;
    }
};
