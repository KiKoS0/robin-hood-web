#pragma once
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstring>

// Fixed-function packet preparation, compiled directly to WASM rather than
// executed as guest x86. Keep float operation order consistent with Wine's
// pivoted elimination; a singular inverse leaves the input matrix unchanged.
inline bool robinInvertMatrix(float *out, const float *input) {
    float storage[4][8] = {};
    float *rows[4] = {storage[0], storage[1], storage[2], storage[3]};
    for (unsigned r = 0; r < 4; ++r) {
        std::memcpy(rows[r], input + 4 * r, 4 * sizeof(float));
        rows[r][4 + r] = 1;
    }
    for (unsigned column = 0; column < 3; ++column) {
        for (unsigned r = 3; r > column; --r)
            if (std::fabs(rows[r][column]) > std::fabs(rows[r - 1][column]))
                std::swap(rows[r], rows[r - 1]);
        if (rows[column][column] == 0) return false;
        for (unsigned r = column + 1; r < 4; ++r) {
            const float factor = rows[r][column] / rows[column][column];
            for (unsigned j = column + 1; j < 8; ++j) {
                if (column < 2 && j >= 4 && rows[column][j] == 0) continue;
                rows[r][j] -= factor * rows[column][j];
            }
        }
    }
    if (rows[3][3] == 0) return false;
    for (int column = 3; column >= 0; --column) {
        const float scale = 1.0f / rows[column][column];
        for (unsigned j = 4; j < 8; ++j) rows[column][j] *= scale;
        for (int r = column - 1; r >= 0; --r)
            for (unsigned j = 4; j < 8; ++j)
                rows[r][j] -= rows[column][j] * rows[r][column];
    }
    for (unsigned r = 0; r < 4; ++r)
        std::memcpy(out + 4 * r, rows[r] + 4, 4 * sizeof(float));
    return true;
}

// Version 5 carries raw world/view/texture matrices and unsorted light
// constants. Version 3 is the prepared packet consumed by the renderer.
inline void robinPrepareDraw(std::uint32_t *p) {
    float world[16], view[16], modelview[16], normal[16] = {}, texture[16];
    std::memcpy(world, p + 80, sizeof(world));
    std::memcpy(view, p + 96, sizeof(view));
    std::memcpy(texture, p + 112, sizeof(texture));
    for (unsigned col = 0; col < 4; ++col)
        for (unsigned row = 0; row < 4; ++row)
            modelview[col * 4 + row] = view[row] * world[col * 4]
                + view[4 + row] * world[col * 4 + 1]
                + view[8 + row] * world[col * 4 + 2]
                + view[12 + row] * world[col * 4 + 3];
    if ((p[9] == 0x112 || p[9] == 0x152) && (p[40] || p[410])) {
        float inverse[16];
        std::memcpy(inverse, modelview, sizeof(inverse));
        robinInvertMatrix(inverse, modelview);
        for (unsigned col = 0; col < 3; ++col)
            for (unsigned row = 0; row < 3; ++row)
                normal[col * 4 + row] = inverse[row * 4 + col];
    }
    if (p[51] == 0) {
        std::memset(texture, 0, sizeof(texture));
        texture[0] = texture[5] = texture[10] = 1;
    } else {
        // Supported FVF declarations supply two texture coordinates. D3D8
        // supplies their implicit 1 in Z; GLSL supplies it in W instead.
        for (unsigned i = 0; i < 4; ++i) texture[12 + i] = texture[8 + i];
        for (unsigned i = 0; i < 4; ++i) texture[4 * i + 2] = texture[4 * i + 3] = 0;
    }
    std::memcpy(p + 80, modelview, sizeof(modelview));
    std::memcpy(p + 96, normal, sizeof(normal));
    std::memcpy(p + 112, texture, sizeof(texture));
    const float ambient[4] = {float((p[52] >> 16) & 255) / 255,
        float((p[52] >> 8) & 255) / 255, float(p[52] & 255) / 255, float(p[52] >> 24) / 255};
    std::memcpy(p + 164, ambient, sizeof(ambient));
    float lights[224];
    std::uint32_t types[8];
    std::memcpy(lights, p + 168, sizeof(lights));
    std::memcpy(types, p + 400, sizeof(types));
    std::memset(p + 400, 0, sizeof(types));
    unsigned next = 0;
    for (unsigned type = 1; type <= 4; ++type) {
        for (unsigned i = 0; i < 8; ++i) {
            if (types[i] != type) continue;
            float *light = lights + i * 28;
            for (unsigned offset : {12u, 16u}) {
                if (offset == 12 ? type == 3 : (type != 2 && type != 3)) continue;
                float input[4];
                std::memcpy(input, light + offset, sizeof(input));
                for (unsigned row = 0; row < 4; ++row)
                    light[offset + row] = view[row] * input[0] + view[4 + row] * input[1]
                        + view[8 + row] * input[2] + view[12 + row] * input[3];
            }
            std::memcpy(p + 168 + next * 28, light, 28 * sizeof(float));
            p[400 + next++] = type;
        }
    }
    p[0] = 3;
    p[42] = p[51] = p[52] = 0;
}
