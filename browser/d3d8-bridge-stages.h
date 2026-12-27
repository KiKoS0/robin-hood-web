#pragma once
/* Shared C/C++ packet contract for the observed fixed-function texture stages.
 * 409: stage-0 color op; 410: stage-1 color op; 411: stage-1 alpha op;
 * 412: second texture GL name; 416..431: reflection texture matrix;
 * 432..445: second sampler; 447: specular material source; 448..451: bump
 * matrix. Slots 49/50 apply the final constant tint (stage 1 or stage 2).
 * Zero stage-0 op preserves older packets.
 */
static int robinReadStages(const unsigned int *a, const unsigned int *b,
        const unsigned int *c, const unsigned int *d, const unsigned int *sampler, unsigned int factor,
        unsigned int fvf, void *packet)
{
    unsigned int *p = (unsigned int *)packet;
    if (a[10] || a[16] != 1 || (a[13] != 0 && a[13] != 2)) return 0;
    if ((a[0] != 4 && a[0] != 22) || a[1] != 2 || (a[2] != 0 && a[2] != 1)
            || a[3] < 2 || a[3] > 4 || (a[0] == 22 && a[3] != 4) || (a[3] != 3 && a[4] != 2)
            || (a[3] != 2 && a[5] != 0 && a[5] != 1)) return 0;
    p[409] = a[0];
    p[488] = a[3]; /* Stage-0 alpha: texture, diffuse/current, or modulate. */
    if (a[0] == 22) for (unsigned int i = 0; i < 4; ++i) p[448+i] = a[6+i];
    if (b[0] == 1) return a[0] != 22;
    if (b[16] != 1) return 0;
    if (c[0] != 1)
    {
        if (d[0] != 1 || c[0] != 4 || c[1] != 1 || c[2] != 3
                || c[3] != 4 || c[4] != 1 || c[5] != 3 || c[16] != 1) return 0;
        p[49] = factor; p[50] = 1;
    }
    if (b[0] == 4 && b[1] == 1 && b[2] == 3
            && b[3] == 4 && b[4] == 1 && b[5] == 3)
    {
        if (c[0] != 1 || a[0] == 22) return 0;
        p[49] = factor; p[50] = 1;
        return 1;
    }
    if ((fvf != 0x112 && fvf != 0x152) || b[10] != 0x30000 || b[13] != 2
            || (b[0] != 4 && b[0] != 13) || b[1] != 2 || b[2] != 1
            || b[3] < 2 || b[3] > 4 || b[4] != 2 || b[5] != 1
            || sampler[8] || sampler[9] || sampler[11]) return 0;
    p[410] = b[0]; p[411] = b[3];
    return 1;
}
