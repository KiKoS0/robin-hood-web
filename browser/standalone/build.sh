#!/usr/bin/env bash
set -euo pipefail
src=$(realpath "$(dirname "$0")")
work=$src/../../.build
dep=$work/nfsu2-web
gen=$work/robin-aot
out=$src/../runtime/Standalone
archive=$src/../robin.zip
revision=9e0230212776f6c9a4d0db30c1963e9730138553
[[ -f $archive ]] || { echo 'Missing browser/robin.zip. See README.md.' >&2; exit 1; }
mkdir -p "$out" "$gen"
if [[ ! -d $dep ]]; then
    git clone https://github.com/th0mk/nfsu2-web.git "$dep"
    git -C "$dep" checkout --detach "$revision"
fi
[[ $(git -C "$dep" rev-parse HEAD) == "$revision" ]] || { echo "Expected nfsu2-web $revision" >&2; exit 1; }
if [[ $src/lift-game.py -nt $gen/complete || $archive -nt $gen/complete ]]; then
    rm -f "$gen"/unit*.o
    python3 "$src/lift-game.py" "$archive" "$dep" "$gen"
    export inc=$dep/runtime
    printf '%s\0' "$gen"/{unit*,table}.c | xargs -0 -n1 -P8 bash -c '
        emcc -O1 -mtail-call -msimd128 -fno-delete-null-pointer-checks -ffp-contract=off -I"$inc" -c "$0" -o "${0%.c}.o"'
    touch "$gen/complete"
fi
cp "$gen/image.bin" "$dep/LICENSE" "$out/"
flags=(-O1 -mtail-call -msimd128 -fno-delete-null-pointer-checks -ffp-contract=off -I"$dep/runtime" -I"$gen")
for file in "$src"/*.c; do
    emcc "${flags[@]}" -c "$file" -o "$gen/$(basename "$file" .c).o"
done
em++ "${flags[@]}" -c "$src/graphics.cpp" -o "$gen/graphics.o"
em++ -O1 --profiling-funcs -mtail-call -msimd128 "$gen"/*.o --no-entry -sGLOBAL_BASE=16777216 -sSTACK_SIZE=4194304 \
    -Wl,--wrap=sub_0047dde0 \
    -sINITIAL_MEMORY=134217728 -sALLOW_MEMORY_GROWTH=1 -sABORTING_MALLOC=0 -sFORCE_FILESYSTEM \
    -sJSPI -sJSPI_EXPORTS=run_game -sMODULARIZE -sEXPORT_ES6 -sENVIRONMENT=web \
    -sEXPORTED_RUNTIME_METHODS=FS,HEAPU8 -o "$out/game.js"
python3 "$src/convert-movies.py" "$archive" "$out/movies"
python3 "$src/package-assets.py" "$archive" "$out/assets"
