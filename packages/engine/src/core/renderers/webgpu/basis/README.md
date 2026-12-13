# Basis Universal transcoder

`basis_transcoder.wasm` is Binomial LLC's Basis Universal transcoder,
Apache-2.0 (see `LICENSES/Apache-2.0-basis_universal.txt` at the repository
root), unchanged. It turns the KTX2 textures the model compiler writes into
whichever GPU-compressed format the adapter has (BC7, ASTC, ETC2), or RGBA8
as the last resort.

`transcoder.ts` is the engine's own loader for it, in place of the script
Emscripten generates beside the wasm. `../basis.ts` is what the engine
calls.

Taken from the build three.js ships, which is the widely exercised one:

- Source: npm package `three@0.187.0`, `examples/jsm/libs/basis/`
- sha256 `basis_transcoder.wasm`:
  `6cf17dc889352c42e9acf8897107978d127005fe3386c36a0e3845e27967630a`

To update the wasm, copy it from a newer three release and refresh the
checksum. Its imports and exports are single letters that may change with
each build: in the `basis_transcoder.js` beside it, `var wasmImports={...}`
maps each letter to a function's name, and `wasmExports["L"]` and its
neighbours are the exports. Carry both into `transcoder.ts`, then run
`test/basis.test.ts` and the KTX2 tests in `test/gpu/webgpu.smoke.test.ts`.
