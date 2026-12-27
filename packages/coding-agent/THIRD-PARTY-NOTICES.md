# Third-Party Notices

Volt uses third-party software under its own license terms. The authoritative
versioned dependency inventory for the npm CLI is `npm-shrinkwrap.json`;
npm-installed dependencies retain the license files shipped in their own
packages.

## Standalone binary inventory

Standalone releases are built as Node.js Single Executable Applications
(SEA), using the official Node.js 22.23.1 runtime archive pinned for each
target in `compliance/standalone-runtime.json`. Every standalone archive
includes the exact consolidated Node.js license and third-party notices as
`LICENSES/node-v22.23.1-LICENSE.txt`. The committed source copy and SHA-256
checksum are recorded in the runtime configuration.

The JavaScript bundle has a separate, build-derived inventory:

- `binary-metafile.json` records the exact source inputs embedded by esbuild.
- `binary-license-manifest.json` records the metafile checksum, every embedded
  npm package identity, its declared license, the copied license files, and
  their SHA-256 checksums.
- `LICENSES/npm/` contains the license files referenced by that manifest.
- `standalone-file-manifest.json` records the path, mode, size, and SHA-256
  checksum of every other staged archive file.

The HTML export assets also redistribute vendored Highlight.js 11.9.0 and
Marked 18.0.5 browser bundles under `export-html/vendor/`. Their exact licenses
are included as `LICENSES/highlight.js-11.9.0-BSD-3-Clause.txt` and
`LICENSES/marked-18.0.5-LICENSE.txt`. These copies track the staged browser
assets independently of the server bundle inventory.

License collection fails when an embedded npm package has no authoritative
license file. The small number of packages whose npm tarballs omit their
repository-level license use checksum-pinned, version- or commit-specific
authoritative copies declared in `compliance/npm-license-overrides.json`.

The native terminal launcher uses the Rust standard library and platform
terminal APIs. The Linux release launcher links musl statically. The Rust
standard library notices and the applicable musl copyright text are in
`dist/core/npm/terminal/LICENSES/` for npm and `LICENSES/terminal/` in the
standalone archive. The launcher has no Cargo dependencies.

The workspace filesystem foundation includes a Rust Node-API addon. Its
checksum-pinned artifact manifest is `native/workspace-fs/prebuilds/manifest.json`.
The generated `native/workspace-fs/licenses/inventory.json` records the exact
Cargo dependency versions, declared licenses, selected licenses, source/Cargo
fingerprint, and checksums of every redistributed Rust license text. The npm
package carries all eight supported prebuilds and this complete license tree;
each standalone archive carries only its matching addon plus the same native
license inventory and texts under `LICENSES/workspace-fs-rust/`.

Code mode runs scripts in `quickjs.wasm`, the WebAssembly engine of the MIT
`quickjs-wasi@3.6.3` npm package. The npm CLI loads it from that installed
dependency, whose package carries Vercel's license for its wrapper. Each
standalone archive carries the engine as `quickjs.wasm`, checksum-pinned in
`compliance/quickjs-wasi.json` and the only WebAssembly file the archive ships.
The engine embeds QuickJS-NG (MIT) with Unicode data tables (Unicode License
V3), the package's interface layer (MIT), and, from the wasi-sdk 32 sysroot,
wasi-libc (Apache-2.0 WITH LLVM-exception, Apache-2.0, or MIT) including musl
(MIT) and cloudlibc (BSD-2-Clause), and LLVM compiler-rt builtins
(Apache-2.0 WITH LLVM-exception). Those notices are not in the npm package;
the archive carries their checksum-pinned texts under `LICENSES/quickjs-wasi/`,
and `compliance/quickjs-wasi.json` records the commit each was taken from.

The npm CLI requires `@hansjm10/volt-iroh@1.1.1-volt.7`, Volt's
MIT/Apache-2.0 fork of Iroh FFI 1.1.0; npm selects its optional native platform
package. The wrapper and platform packages ship their own license texts and
provenance. Installing with `--omit=optional` keeps the wrapper but omits phone
transport; no Darwin x64 binding is published. The standalone archive carries
Volt's MIT license and this notice but intentionally does not bundle that
native adapter, so a standalone executable cannot host `volt daemon` or
provide remote/iOS access. Use the npm package or a source checkout for those
features.

`@hansjm10/volt-tui` and `@hansjm10/volt-coding-agent` require
`@hansjm10/volt-image@0.2.1` (MIT OR Apache-2.0), Volt's pure-Rust Node-API
image probing, resizing, PNG conversion, and terminal graphics encoder; npm
selects its optional native platform package across all eight supported targets,
and standalone archives stage the matching platform prebuild under
`native/volt-image/prebuilds/` alongside `LICENSES/volt-image-LICENSE-{MIT,APACHE}.txt`
and the checksum-pinned Rust dependency license tree under `LICENSES/volt-image-rust/`
(recorded in `compliance/volt-image.json`). Installing with `--omit=optional`
disables native image resizing/conversion and falls back to text image
descriptions.

This notice is not a substitute for the applicable license texts or the
release owner's review. Before creating a public release tag, verify the
runtime archive checksum, generated metafile and license manifest, copied
license bytes, staged-file manifest, archive exclusions, and final release
checksums for that exact release.
