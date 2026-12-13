/**
 * The Basis Universal transcoder's WebAssembly module, as the engine calls
 * it: start it, and read a KTX2 file's size, mips and transcoded blocks.
 *
 * The module is C++ compiled by Emscripten. Its exported classes are not
 * WebAssembly exports: on start it calls `register_*` imports that describe
 * each one, and every call goes through an invoker those named. This is the
 * JavaScript side of that protocol ("embind"), written for the one class the
 * engine uses, so whatever else the module registers is ignored.
 *
 * The wasm is minified: its imports and exports are single letters, which
 * belong to this build of it. `README.md` says how to update both.
 */
import { fetchBinary } from '../../../nav/fetchBinary.ts';

/** A KTX2 file inside the module. It is the module's memory: `delete` it when done. */
export interface KTX2File {
  isValid(): boolean;
  getWidth(): number;
  getHeight(): number;
  getLevels(): number;
  startTranscoding(): boolean;
  getImageTranscodedSizeInBytes(level: number, layer: number, face: number, format: number): number;
  transcodeImage(
    dst: Uint8Array, level: number, layer: number, face: number, format: number,
    getAlphaForOpaqueFormats: number, channel0: number, channel1: number
  ): boolean;
  close(): void;
  delete(): void;
}

export interface BasisModule {
  openKTX2(bytes: Uint8Array): KTX2File;
}

/** Every value crosses as a number: itself, an address, or a handle to a JavaScript value. */
type WasmFunction = (...args: number[]) => number;

/** How a C++ type crosses, each way, and where one is read from memory. */
interface CType {
  toJS(wire: number): unknown;
  toWasm(value: unknown): number;
  read(address: number): unknown;
}

/** A C++ function: called through `invoker`, which takes the function's own pointer first. */
interface Bound { invoker: WasmFunction; target: number; types: number[] }

interface WasmExports {
  L: WebAssembly.Memory;
  /** Runs the C++ constructors, which register the bindings. */
  M: () => void;
  P: WebAssembly.Table;
}

const KTX2_CLASS = 'KTX2File';
const MAX_MEMORY = 2 ** 31;
const WASM_PAGE = 65536;
/** An argument's slot in a list the module builds for a JavaScript call. */
const ARGUMENT_SLOT = 8;

/** JavaScript values the module holds, by handle: even numbers, the first four of them fixed. */
class Handles {
  #values: unknown[] = [undefined, undefined, null, true, false];
  #counts: number[] = [];
  #free: number[] = [];
  #fixed = this.#values.length;

  get(handle: number): unknown {
    return this.#values[handle / 2];
  }

  add(value: unknown): number {
    const fixed = this.#values.indexOf(value, 1);
    if (fixed > 0 && fixed < this.#fixed) return fixed * 2;
    const index = this.#free.pop() ?? this.#values.length;
    this.#values[index] = value;
    this.#counts[index] = 1;
    return index * 2;
  }

  retain(handle: number): void {
    const index = handle / 2;
    if (index >= this.#fixed) this.#counts[index]!++;
  }

  release(handle: number): void {
    const index = handle / 2;
    if (index < this.#fixed || --this.#counts[index]! > 0) return;
    this.#values[index] = undefined;
    this.#free.push(index);
  }
}

/** Fetch, compile and start the module. */
export async function loadTranscoder(url: string): Promise<BasisModule> {
  const handles = new Handles();
  const types = new Map<number, CType>();
  const functions = new Map<string, Bound>();
  const methods = new Map<string, Bound>();
  const callers: ((self: unknown, callee: unknown, args: number) => number)[] = [];
  let exports: WasmExports;
  let ktx2Class = 0;
  let ktx2Constructor: Bound | null = null;
  let ktx2Destructor: WasmFunction;

  // Made anew for each read: growing the memory detaches every view of it.
  const view = () => new DataView(exports.L.buffer);
  const bytes = () => new Uint8Array(exports.L.buffer);
  const pointer = (address: number) => view().getUint32(address, true);
  const pointers = (count: number, address: number) => Array.from({ length: count }, (_, i) => pointer(address + i * 4));
  const string = (address: number) => {
    const memory = bytes();
    let text = '';
    for (let at = address; memory[at]; at++) text += String.fromCharCode(memory[at]!);
    return text;
  };
  const wasmFunction = (address: number) => exports.P.get(address) as WasmFunction;
  const typeOf = (id: number): CType => {
    const type = types.get(id);
    if (!type) throw new Error('M2D: the Basis transcoder used a type the engine does not bind');
    return type;
  };

  const call = ({ invoker, target, types: [result, ...parameters] }: Bound, args: unknown[], self?: number): unknown => {
    const wire = parameters.slice(self === undefined ? 0 : 1).map((type, i) => typeOf(type).toWasm(args[i]));
    const answer = self === undefined ? invoker(target, ...wire) : invoker(target, self, ...wire);
    return typeOf(result!).toJS(answer);
  };

  const registerInteger = (id: number, _name: number, size: number, min: number) => {
    const unsigned = min === 0;
    const unused = 32 - 8 * size;
    types.set(id, {
      toJS: (wire) => (unsigned ? (wire << unused) >>> unused : wire),
      toWasm: Number,
      read: (address) => {
        const memory = view();
        if (size === 1) return unsigned ? memory.getUint8(address) : memory.getInt8(address);
        if (size === 2) return unsigned ? memory.getUint16(address, true) : memory.getInt16(address, true);
        return unsigned ? memory.getUint32(address, true) : memory.getInt32(address, true);
      }
    });
  };

  /** A JavaScript function the module calls: with a `this`, as a plain function, or as a constructor. */
  const methodCaller = (count: number, typeList: number, kind: number): number => {
    const [result, ...parameters] = pointers(count, typeList).map(typeOf);
    return callers.push((self, callee, args) => {
      const values = parameters.map((type, i) => type.read(args + i * ARGUMENT_SLOT));
      const answer: unknown = kind === 1
        ? Reflect.construct(callee as new (...values: unknown[]) => unknown, values)
        : Reflect.apply(callee as (...values: unknown[]) => unknown, kind === 0 ? self : undefined, values);
      return result!.toWasm(answer);
    }) - 1;
  };

  const growMemory = (requested: number): boolean => {
    const wanted = requested >>> 0;
    const size = exports.L.buffer.byteLength;
    for (const target of [Math.max(wanted, size * 1.2), wanted]) {
      if (target > MAX_MEMORY) continue;
      try {
        exports.L.grow(Math.ceil((target - size) / WASM_PAGE));
        return true;
      } catch { /* The next target asks for less. */ }
    }
    return false;
  };

  /** What the module prints: problems with a file it was given. */
  const write = (_file: number, buffers: number, count: number, written: number): number => {
    let text = '';
    let total = 0;
    for (let i = 0; i < count; i++) {
      const start = pointer(buffers + i * 8);
      const length = pointer(buffers + i * 8 + 4);
      text += new TextDecoder().decode(bytes().slice(start, start + length));
      total += length;
    }
    if (text.trim()) console.warn(`M2D: Basis transcoder: ${text.trim()}`);
    view().setUint32(written, total, true);
    return 0;
  };

  const ignore = () => {};
  const fail = () => { throw new Error('M2D: the Basis transcoder stopped on an error'); };

  const imports = {
    // What the module registers as it starts.
    J: (id: number) => { types.set(id, { toJS: ignore, toWasm: () => 0, read: ignore }); },               // void
    I: (id: number, _name: number, yes: number, no: number) => {                                        // bool
      types.set(id, { toJS: Boolean, toWasm: (value) => (value ? yes : no), read: (address) => Boolean(view().getUint8(address)) });
    },
    l: registerInteger,
    H: (id: number) => {                                                                                // a JavaScript value
      types.set(id, {
        toJS: (handle) => { const value = handles.get(handle); handles.release(handle); return value; },
        toWasm: (value) => handles.add(value),
        read: (address) => { const handle = pointer(address); const value = handles.get(handle); handles.release(handle); return value; }
      });
    },
    i: (name: number, count: number, typeList: number, _signature: number, invoker: number, target: number) => {
      functions.set(string(name).split('(')[0]!, { invoker: wasmFunction(invoker), target, types: pointers(count, typeList) });
    },
    w: (id: number, _pointer: number, _constPointer: number, _base: number, _s1: number, _actual: number, _s2: number, _up: number,
      _s3: number, _down: number, name: number, _s4: number, destructor: number) => {                   // class
      if (string(name) !== KTX2_CLASS) return;
      ktx2Class = id;
      ktx2Destructor = wasmFunction(destructor);
    },
    v: (id: number, count: number, typeList: number, _signature: number, invoker: number, target: number) => { // constructor
      if (id === ktx2Class) ktx2Constructor = { invoker: wasmFunction(invoker), target, types: pointers(count, typeList) };
    },
    d: (id: number, name: number, count: number, typeList: number, _signature: number, invoker: number, target: number) => { // method
      if (id === ktx2Class) methods.set(string(name).split('(')[0]!, { invoker: wasmFunction(invoker), target, types: pointers(count, typeList) });
    },
    // Enums, constants, records, strings, floats and typed views: nothing the engine calls takes one.
    o: ignore, a: ignore, m: ignore, t: ignore, c: ignore, s: ignore, z: ignore, u: ignore, A: ignore, C: ignore, f: ignore,

    // What C++ does with a JavaScript value it was given.
    k: (handle: number) => handles.retain(handle),
    b: (handle: number) => handles.release(handle),
    h: (text: number) => handles.add(string(text)),
    g: (handle: number, key: number) => handles.add((handles.get(handle) as Record<string, unknown>)[handles.get(key) as string]),
    n: (handle: number, type: number) => typeOf(type).toWasm(handles.get(handle)),
    x: (name: number) => handles.add((globalThis as Record<string, unknown>)[string(name)]),
    // The one property it asks its own module for is a view of its memory.
    r: () => handles.add(new Int8Array(exports.L.buffer)),
    j: methodCaller,
    q: (caller: number, callee: number, _destructors: number, args: number) => callers[caller]!(undefined, handles.get(callee), args),
    p: (caller: number, self: number, method: number, _destructors: number, args: number) => {
      const object = handles.get(self) as Record<string, unknown>;
      return callers[caller]!(object, object[string(method)], args);
    },
    e: ignore,                                                                                          // destructors: no type here has one

    // What the C library asks of its host.
    F: (to: number, from: number, length: number) => { bytes().copyWithin(to, from, from + length); },
    D: growMemory,
    y: write, E: () => 0, B: () => 0,
    K: fail, G: fail
  };

  const { instance } = await WebAssembly.instantiate(await fetchBinary(url) as BufferSource, { a: imports });
  exports = instance.exports as unknown as WasmExports;
  exports.M();

  const start = functions.get('initializeBasis');
  if (!start || !ktx2Constructor) throw new Error('M2D: basis_transcoder.wasm is not the build this loader was written for');
  call(start, []);

  const constructorOf = ktx2Constructor as Bound;
  const { types: [, ...constructorTypes] } = constructorOf;
  return {
    openKTX2(file) {
      const self = constructorOf.invoker(constructorOf.target, ...constructorTypes.map((type) => typeOf(type).toWasm(file)));
      const method = (name: string, ...args: unknown[]) => call(methods.get(name)!, args, self);
      return {
        isValid: () => Boolean(method('isValid')),
        getWidth: () => Number(method('getWidth')),
        getHeight: () => Number(method('getHeight')),
        getLevels: () => Number(method('getLevels')),
        startTranscoding: () => Boolean(method('startTranscoding')),
        getImageTranscodedSizeInBytes: (...args) => Number(method('getImageTranscodedSizeInBytes', ...args)),
        transcodeImage: (...args) => Boolean(method('transcodeImage', ...args)),
        close: () => { method('close'); },
        delete: () => { ktx2Destructor(self); }
      };
    }
  };
}
