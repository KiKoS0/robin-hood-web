# Robin Hood: Defender of the Crown in the browser

[Play the game](https://robinhood.kikos.dev/) · [Read how I ported it](https://kikos.dev/blog/robin-hood/)

I wanted to replay a game from my childhood. I ended up translating its 32-bit Windows executable to C, compiling it to WebAssembly and implementing the Direct3D 8 calls it uses in WebGL 2.

This is a snapshot of the standalone port. It contains the tools and runtime, but no game files or compiled game. [Building locally](BUILD.md) requires a specific version of the executable and your own game data.

I’m sharing the code for anyone curious about how it works. I’m not accepting pull requests or providing support. Feel free to fork it.

## License

My code is [MIT licensed](LICENSE). The build uses [th0mk’s NFSU2 Web](https://github.com/th0mk/nfsu2-web/tree/9e0230212776f6c9a4d0db30c1963e9730138553), based on [Talha Müderrisoğlu’s NFSU2Recomp](https://github.com/TalhaMudo/NFSU2Recomp) ([MIT notices](LICENSE.nfsu2-web)). [Cinzel](browser/standalone/cinzel-license.txt) uses the SIL Open Font License.

This is an unofficial project. The license does not cover Cinemaware’s original game or its assets.
