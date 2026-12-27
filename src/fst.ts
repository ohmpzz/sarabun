import { toCodePoints } from "./text.js";
import { ByteReader, ByteWriter } from "./varint.js";

const EMPTY_ROOT_ADDR = 0xffffffff;
const MAX_INLINE_TRANSITIONS = 63;
const DEFAULT_MAX_STEPS = 100_000;
const DEFAULT_MAX_DEPTH = 512;
const FROM_CODE_POINT_CHUNK = 4096;

export interface StepBudget {
  remaining: number;
}

export interface NodeHeader {
  isFinal: boolean;
  finalOut: number;
  tCount: number;
}

export interface Transition {
  label: number;
  target: number;
  out: number;
}

export interface FstEntry {
  readonly term: string;
  readonly value: number;
}

interface BuilderTransition {
  label: number;
  target: number;
  output: number;
}

interface BuilderState {
  isFinal: boolean;
  finalOutput: number;
  transitions: BuilderTransition[];
}

interface SubtreeFrame {
  addr: number;
  accOutput: number;
  pos: number;
  remaining: number;
  prevLabel: number;
  hasLabel: boolean;
}

function createBuilderState(): BuilderState {
  return { isFinal: false, finalOutput: 0, transitions: [] };
}

/**
 * Convert a code-point array to a JS string safely without overflowing
 * the JS argument stack on very long tokens.
 */
export function fromCodePoints(cps: readonly number[]): string {
  if (cps.length <= FROM_CODE_POINT_CHUNK) {
    return String.fromCodePoint(...cps);
  }
  let out = "";
  for (let i = 0; i < cps.length; i += FROM_CODE_POINT_CHUNK) {
    out += String.fromCodePoint(...cps.slice(i, i + FROM_CODE_POINT_CHUNK));
  }
  return out;
}

/**
 * Compare two code-point arrays in strict lexicographical order.
 */
export function compareCodePoints(
  a: readonly number[],
  b: readonly number[],
): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return a.length - b.length;
}

/**
 * Decode an FST node header at `addr` into reusable `out`.
 * Leaves `reader.pos` pointing to the first transition.
 */
export function decodeNodeHeader(
  reader: ByteReader,
  addr: number,
  out: NodeHeader,
): void {
  reader.pos = addr;
  const flags = reader.readU8();
  out.isFinal = (flags & 1) !== 0;
  const inlineCount = flags >>> 2;
  out.tCount =
    inlineCount === MAX_INLINE_TRANSITIONS ? reader.readVarint() : inlineCount;
  out.finalOut = (flags & 2) !== 0 ? reader.readVarint() : 0;
}

/**
 * Decode the next FST transition from `reader` into reusable `out`, validating
 * that relative targets strictly precede `nodeAddr` (preventing loops/OOB).
 */
export function decodeTransition(
  reader: ByteReader,
  nodeAddr: number,
  prevLabel: number,
  out: Transition,
): void {
  const delta = reader.readVarint();
  out.label = prevLabel < 0 ? delta : prevLabel + delta;
  const targetAndFlag = reader.readVarint();
  const relTarget = Math.floor(targetAndFlag / 2);
  if (relTarget < 1 || relTarget > nodeAddr) {
    throw new RangeError("Corrupted FST: invalid transition target");
  }
  out.target = nodeAddr - relTarget;
  out.out = (targetAndFlag & 1) === 1 ? reader.readVarint() : 0;
}

/**
 * Incremental Minimal Acyclic Finite State Transducer (FST) builder
 * based on Daciuk / Mihov construction with output pushing and suffix sharing.
 *
 * Keys must be inserted in strictly increasing Unicode code-point order.
 */
export class FstBuilder {
  private readonly writer = new ByteWriter(4096);
  private readonly registry = new Map<string, number>();
  private readonly frontier: BuilderState[] = [createBuilderState()];
  private prevKey: number[] = [];
  private count = 0;
  private finished = false;

  insert(term: string, value: number): void {
    this.insertCodePoints(toCodePoints(term), value);
  }

  insertCodePoints(key: readonly number[], value: number): void {
    if (this.finished) {
      throw new Error("Cannot insert into a finished FstBuilder");
    }
    if (value < 0 || !Number.isSafeInteger(value)) {
      throw new RangeError(
        `FST output must be a non-negative safe integer, got ${value}`,
      );
    }
    if (this.count > 0 && compareCodePoints(this.prevKey, key) >= 0) {
      throw new Error(
        "FST keys must be inserted in strictly increasing code-point order",
      );
    }

    let prefixLen = 0;
    const minLen = Math.min(this.prevKey.length, key.length);
    while (prefixLen < minLen && this.prevKey[prefixLen] === key[prefixLen]) {
      prefixLen++;
    }

    // Freeze (compile + minimize) states after the common prefix
    for (let i = this.prevKey.length; i > prefixLen; i--) {
      const state = this.frontier[i];
      const parent = this.frontier[i - 1];
      if (state === undefined || parent === undefined) continue;
      const last = parent.transitions[parent.transitions.length - 1];
      if (last !== undefined) last.target = this.compileState(state);
      this.frontier[i] = createBuilderState();
    }

    // Push outputs down along the common prefix before adding new suffix edges
    let remaining = value;
    for (let i = 0; i < prefixLen; i++) {
      const state = this.frontier[i];
      const child = this.frontier[i + 1];
      const t = state?.transitions[state.transitions.length - 1];
      if (child === undefined || t === undefined) continue;

      const common = Math.min(t.output, remaining);
      const diff = t.output - common;
      t.output = common;
      if (diff > 0) {
        for (const ct of child.transitions) ct.output += diff;
        if (child.isFinal) child.finalOutput += diff;
      }
      remaining -= common;
    }

    // Add new suffix states and transitions
    while (this.frontier.length <= key.length) {
      this.frontier.push(createBuilderState());
    }
    for (let i = prefixLen; i < key.length; i++) {
      const parent = this.frontier[i];
      const cp = key[i];
      if (parent === undefined || cp === undefined) continue;
      parent.transitions.push({
        label: cp,
        target: -1,
        output: i === prefixLen ? remaining : 0,
      });
    }

    const leaf = this.frontier[key.length];
    if (leaf !== undefined) {
      leaf.isFinal = true;
      leaf.finalOutput = prefixLen === key.length ? remaining : 0;
    }

    this.prevKey = key.slice();
    this.count++;
  }

  finish(): Uint8Array {
    if (this.finished) {
      throw new Error("FstBuilder has already been finished");
    }
    this.finished = true;

    if (this.count === 0) {
      this.writer.writeU32(EMPTY_ROOT_ADDR);
      return this.writer.toUint8Array();
    }

    for (let i = this.prevKey.length; i > 0; i--) {
      const state = this.frontier[i];
      const parent = this.frontier[i - 1];
      const last = parent?.transitions[parent.transitions.length - 1];
      if (state !== undefined && last !== undefined) {
        last.target = this.compileState(state);
      }
    }

    const root = this.frontier[0];
    this.writer.writeU32(
      root !== undefined ? this.compileState(root) : EMPTY_ROOT_ADDR,
    );
    this.registry.clear();
    return this.writer.toUint8Array();
  }

  private compileState(state: BuilderState): number {
    const tList = state.transitions;
    let sig = state.isFinal ? `1:${state.finalOutput}` : "0";
    for (const t of tList) {
      sig += `|${t.label},${t.target},${t.output}`;
    }

    const existing = this.registry.get(sig);
    if (existing !== undefined) return existing;

    const addr = this.writer.length;
    const isFinalBit = state.isFinal ? 1 : 0;
    const hasFinalOut = state.isFinal && state.finalOutput > 0;
    const hasFinalOutBit = hasFinalOut ? 2 : 0;
    const tCount = tList.length;

    if (tCount < MAX_INLINE_TRANSITIONS) {
      this.writer.writeU8((tCount << 2) | hasFinalOutBit | isFinalBit);
    } else {
      this.writer.writeU8(
        (MAX_INLINE_TRANSITIONS << 2) | hasFinalOutBit | isFinalBit,
      );
      this.writer.writeVarint(tCount);
    }
    if (hasFinalOut) {
      this.writer.writeVarint(state.finalOutput);
    }

    let prevLabel = 0;
    for (let i = 0; i < tCount; i++) {
      const t = tList[i];
      if (t === undefined) continue;
      this.writer.writeVarint(i === 0 ? t.label : t.label - prevLabel);
      prevLabel = t.label;

      const relTarget = addr - t.target;
      const hasOut = t.output > 0 ? 1 : 0;
      this.writer.writeVarint(relTarget * 2 + hasOut);
      if (hasOut === 1) this.writer.writeVarint(t.output);
    }

    this.registry.set(sig, addr);
    return addr;
  }
}

/**
 * Zero-allocation binary reader over a compiled FST Uint8Array.
 */
export class FstReader {
  readonly bytes: Uint8Array;
  readonly dataEnd: number;
  readonly rootAddr: number;

  constructor(bytes: Uint8Array) {
    if (bytes.length < 4) {
      throw new RangeError("Invalid FST buffer: too short");
    }
    this.bytes = bytes;
    this.dataEnd = bytes.length - 4;
    this.rootAddr = new DataView(
      bytes.buffer,
      bytes.byteOffset + this.dataEnd,
      4,
    ).getUint32(0, true);
    if (this.rootAddr !== EMPTY_ROOT_ADDR && this.rootAddr >= this.dataEnd) {
      throw new RangeError("Invalid FST buffer: root address out of bounds");
    }
  }

  get isEmpty(): boolean {
    return this.rootAddr === EMPTY_ROOT_ADDR;
  }

  private walkPath(
    cps: readonly number[],
    reader: ByteReader,
    hdr: NodeHeader,
  ): { addr: number; out: number } | undefined {
    let addr = this.rootAddr;
    let totalOutput = 0;
    const tr: Transition = { label: 0, target: 0, out: 0 };

    for (const targetCp of cps) {
      decodeNodeHeader(reader, addr, hdr);
      let found = false;
      let prevLabel = -1;
      for (let t = 0; t < hdr.tCount; t++) {
        decodeTransition(reader, addr, prevLabel, tr);
        prevLabel = tr.label;
        if (tr.label === targetCp) {
          addr = tr.target;
          totalOutput += tr.out;
          found = true;
          break;
        }
        if (tr.label > targetCp) return undefined;
      }
      if (!found) return undefined;
    }

    return { addr, out: totalOutput };
  }

  get(term: string): number {
    if (this.isEmpty) return -1;
    return this.getCodePoints(toCodePoints(term));
  }

  getCodePoints(cps: readonly number[]): number {
    if (this.isEmpty) return -1;
    const reader = new ByteReader(this.bytes, 0, this.dataEnd);
    const hdr: NodeHeader = { isFinal: false, finalOut: 0, tCount: 0 };
    const hit = this.walkPath(cps, reader, hdr);
    if (hit === undefined) return -1;
    decodeNodeHeader(reader, hit.addr, hdr);
    return hdr.isFinal ? hit.out + hdr.finalOut : -1;
  }

  /**
   * Return whether at least one term in the FST starts with `prefix`.
   */
  hasPrefix(prefix: string): boolean {
    if (this.isEmpty || prefix.length === 0) return false;
    const reader = new ByteReader(this.bytes, 0, this.dataEnd);
    const hdr: NodeHeader = { isFinal: false, finalOut: 0, tCount: 0 };
    return this.walkPath(toCodePoints(prefix), reader, hdr) !== undefined;
  }

  /**
   * Collect up to `limit` entries whose terms start with `prefix` (lexicographically).
   */
  collectPrefix(
    prefix: string,
    limit = Infinity,
    maxSteps = DEFAULT_MAX_STEPS,
    budget?: StepBudget,
    maxDepth = DEFAULT_MAX_DEPTH,
  ): FstEntry[] {
    const stepBudget = budget ?? { remaining: maxSteps };
    if (this.isEmpty || limit <= 0 || stepBudget.remaining <= 0) return [];

    const prefixCps = toCodePoints(prefix);
    if (prefixCps.length > maxDepth) return [];

    const reader = new ByteReader(this.bytes, 0, this.dataEnd);
    const hdr: NodeHeader = { isFinal: false, finalOut: 0, tCount: 0 };
    const hit = this.walkPath(prefixCps, reader, hdr);
    if (hit === undefined) return [];

    const results: FstEntry[] = [];
    this.collectSubtree(
      hit.addr,
      hit.out,
      prefixCps.slice(),
      (term, value) => {
        results.push({ term, value });
        return results.length < limit;
      },
      stepBudget,
      maxDepth,
    );
    return results;
  }

  /**
   * Iterative depth-first traversal invoking `onMatch(term, value)` for each accepting
   * state reachable from `startAddr`. Stops when `onMatch` returns `false` or budget runs out.
   * Returns `false` if stopped early by `onMatch` or budget exhaustion; restores `pathCps`.
   */
  collectSubtree(
    startAddr: number,
    startOutput: number,
    pathCps: number[],
    onMatch: (term: string, value: number) => boolean,
    budget: StepBudget = { remaining: DEFAULT_MAX_STEPS },
    maxDepth = DEFAULT_MAX_DEPTH,
  ): boolean {
    if (budget.remaining <= 0) return false;

    const reader = new ByteReader(this.bytes, 0, this.dataEnd);
    const hdr: NodeHeader = { isFinal: false, finalOut: 0, tCount: 0 };
    const tr: Transition = { label: 0, target: 0, out: 0 };
    const stack: SubtreeFrame[] = [];
    const basePathLen = pathCps.length;

    const enterNode = (
      addr: number,
      accOutput: number,
      hasLabel: boolean,
    ): boolean => {
      if (budget.remaining <= 0) return false;
      budget.remaining--;

      decodeNodeHeader(reader, addr, hdr);
      if (hdr.isFinal) {
        if (!onMatch(fromCodePoints(pathCps), accOutput + hdr.finalOut)) {
          return false;
        }
      }

      if (hdr.tCount > 0 && pathCps.length < maxDepth) {
        stack.push({
          addr,
          accOutput,
          pos: reader.pos,
          remaining: hdr.tCount,
          prevLabel: -1,
          hasLabel,
        });
      } else if (hasLabel) {
        pathCps.pop();
      }
      return true;
    };

    try {
      if (!enterNode(startAddr, startOutput, false)) return false;

      while (stack.length > 0) {
        const top = stack[stack.length - 1];
        if (top === undefined) break;
        if (top.remaining === 0) {
          stack.pop();
          if (top.hasLabel) pathCps.pop();
          continue;
        }

        reader.pos = top.pos;
        decodeTransition(reader, top.addr, top.prevLabel, tr);
        top.pos = reader.pos;
        top.remaining--;
        top.prevLabel = tr.label;

        pathCps.push(tr.label);
        if (!enterNode(tr.target, top.accOutput + tr.out, true)) {
          return false;
        }
      }
      return true;
    } finally {
      pathCps.length = basePathLen;
    }
  }
}
