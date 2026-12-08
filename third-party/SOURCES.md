# Native image libraries

The Windows x64 plugin includes unmodified sharp 0.35.6 and the corresponding
`@img/sharp-win32-x64` native module and shared libvips 8.18.8 DLLs. They can be
replaced in `node_modules/` with ABI-compatible builds. The npm package's
`versions.json` lists the component versions used in these binaries.

- sharp source and Apache-2.0 license: https://github.com/lovell/sharp/tree/v0.35.6
- libvips source: https://github.com/libvips/libvips/tree/v8.18.8
- Windows build scripts and corresponding source archives:
  https://github.com/libvips/build-win64-mxe/releases/tag/v8.18.8
- Packaging scripts: https://github.com/lovell/sharp-libvips
- `SHARP-LIBVIPS-NOTICES.md` matches the upstream notices for v1.3.5:
  https://github.com/lovell/sharp-libvips/blob/v1.3.5/THIRD-PARTY-NOTICES.md

The installer retains each npm package's license. Its third-party notices cover
libvips dependencies; `LGPL-3.0.txt` and `GPL-3.0.txt` contain the GNU license
texts downloaded from https://www.gnu.org/licenses/.
