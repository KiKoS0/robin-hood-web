# Building locally

The build targets one modified Windows executable. A stock retail installation may not match. [The translator](browser/standalone/lift-game.py) checks the SHA-256 before translating because the hooks depend on exact addresses. This repository does not supply an executable, a patch, or game data.

Use only files you have the right to use. The build expects `browser/robin.zip` with `DotC.exe`, `config.ini`, `BOOT.BIN` and the other English game files at the archive root, preserving subdirectories such as `SOUNDS/`, `strdb/` and `movies/`.

On Linux, activate Emscripten 5.0.7 and install Git, Python 3.11 and FFmpeg with libx264, AAC and libopus. From the repository root:

```sh
python3 -m venv .venv
source .venv/bin/activate
python3 -m pip install pefile==2024.8.26 capstone==5.0.7
bash browser/standalone/build.sh
python3 -m http.server 8000 --bind 127.0.0.1 --directory browser
```

Open [the local player](http://127.0.0.1:8000/play.html) in a recent desktop Chrome with WebGL 2 and WebAssembly JSPI. Keep the server local: it serves your archive as well as the build output. The build fetches the pinned recompiler into `.build/` and writes generated files under `.build/` and `browser/runtime/`. Keep both directories out of Git.

The HD texture and normal map generators are optional. The renderer falls back to the original textures without them. The model weights are not included.
