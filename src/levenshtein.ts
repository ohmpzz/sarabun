import {
  decodeNodeHeader,
  decodeTransition,
  type FstReader,
  fromCodePoints,
  type NodeHeader,
  type StepBudget,
  type Transition,
} from "./fst.js";
import { toCodePoints } from "./text.js";
import { ByteReader } from "./varint.js";

const DEFAULT_MAX_STEPS = 200_000;
const DEFAULT_MAX_DEPTH = 512;

export interface FstFuzzyMatch {
  readonly term: string;
  readonly value: number;
  readonly distance: number;
}

export interface IntersectOptions {
  readonly maxDistance: 0 | 1 | 2;
  readonly minDistance?: number;
  readonly prefix?: boolean;
  readonly limit?: number;
  readonly maxSteps?: number;
  readonly budget?: StepBudget;
  readonly maxDepth?: number;
}

interface DfsFrame {
  addr: number;
  accOutput: number;
  depth: number;
  prevChar: number;
  bestPrefixDist: number;
  pos: number;
  remaining: number;
  prevLabel: number;
  hasLabel: boolean;
}

/**
 * Stream Optimal String Alignment (OSA) edit-distance matches incrementally over
 * a compiled binary FST, invoking `onMatch(term, value, distance)` for each match.
 * Stops early if `onMatch` returns `false`, `limit` is reached, or `budget` runs out.
 */
export function forEachFstLevenshtein(
  fst: FstReader,
  queryTerm: string,
  options: IntersectOptions,
  onMatch: (term: string, value: number, distance: number) => boolean,
): void {
  const limit = options.limit ?? Infinity;
  const stepBudget = options.budget ?? {
    remaining: options.maxSteps ?? DEFAULT_MAX_STEPS,
  };
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
  const minDist = options.minDistance ?? 0;
  const maxDist = options.maxDistance;
  const prefix = options.prefix ?? false;

  if (
    fst.isEmpty ||
    limit <= 0 ||
    stepBudget.remaining <= 0 ||
    minDist > maxDist
  ) {
    return;
  }

  // Fast path: exact match (distance = 0, no prefix)
  if (maxDist === 0 && !prefix) {
    stepBudget.remaining--;
    const val = fst.get(queryTerm);
    if (val >= 0) onMatch(queryTerm, val, 0);
    return;
  }

  let emitted = 0;
  const emit = (term: string, value: number, distance: number): boolean => {
    emitted++;
    return onMatch(term, value, distance) && emitted < limit;
  };

  // Fast path: exact prefix match (distance = 0, prefix = true)
  if (maxDist === 0 && prefix) {
    const prefixCps = toCodePoints(queryTerm);
    if (prefixCps.length > maxDepth) return;
    const reader = new ByteReader(fst.bytes, 0, fst.dataEnd);
    const hdr: NodeHeader = { isFinal: false, finalOut: 0, tCount: 0 };
    const tr: Transition = { label: 0, target: 0, out: 0 };
    let addr = fst.rootAddr;
    let totalOutput = 0;
    for (const targetCp of prefixCps) {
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
        if (tr.label > targetCp) return;
      }
      if (!found) return;
    }
    fst.collectSubtree(
      addr,
      totalOutput,
      prefixCps.slice(),
      (term, value) => emit(term, value, 0),
      stepBudget,
      maxDepth,
    );
    return;
  }

  const query = toCodePoints(queryTerm);
  const m = query.length;
  const cap = maxDist + 1;

  // Reusable DP row stack indexed by traversal depth to minimize GC allocations
  const rowPool: Uint8Array[] = [];
  const getRow = (depth: number): Uint8Array => {
    let r = rowPool[depth];
    if (r === undefined) {
      r = new Uint8Array(m + 1);
      rowPool[depth] = r;
    }
    return r;
  };

  const rootRow = getRow(0);
  for (let j = 0; j <= m; j++) rootRow[j] = Math.min(j, cap);

  const pathCps: number[] = [];
  const reader = new ByteReader(fst.bytes, 0, fst.dataEnd);
  const hdr: NodeHeader = { isFinal: false, finalOut: 0, tCount: 0 };
  const tr: Transition = { label: 0, target: 0, out: 0 };
  const dfsStack: DfsFrame[] = [];

  const enterDfs = (
    addr: number,
    accOutput: number,
    depth: number,
    prevChar: number,
    bestPrefixDist: number,
    hasLabel: boolean,
  ): boolean => {
    if (emitted >= limit || stepBudget.remaining <= 0) return false;
    stepBudget.remaining--;

    const row = getRow(depth);
    const prevRow = depth > 0 ? getRow(depth - 1) : undefined;
    const endDist = row[m] ?? cap;
    const nextBestPrefix =
      prefix && endDist < bestPrefixDist ? endDist : bestPrefixDist;

    let minPossible = cap;
    for (let j = 0; j <= m; j++) {
      const v = row[j] ?? cap;
      if (v < minPossible) minPossible = v;
    }
    if (prevRow !== undefined && minPossible > 0) {
      for (let j = 0; j < m - 1; j++) {
        if (query[j + 1] === prevChar) {
          const transPossible = (prevRow[j] ?? cap) + 1;
          if (transPossible < minPossible) minPossible = transPossible;
        }
      }
    }

    // Fast-path subtree when prefix mode has achieved an unimprovable distance
    if (prefix && nextBestPrefix <= maxDist && minPossible >= nextBestPrefix) {
      const ok =
        nextBestPrefix < minDist
          ? true
          : fst.collectSubtree(
              addr,
              accOutput,
              pathCps,
              (term, value) => emit(term, value, nextBestPrefix),
              stepBudget,
              maxDepth,
            );
      if (hasLabel) pathCps.pop();
      return ok;
    }

    if (minPossible > maxDist && (!prefix || nextBestPrefix > maxDist)) {
      if (hasLabel) pathCps.pop();
      return true;
    }

    decodeNodeHeader(reader, addr, hdr);

    if (hdr.isFinal) {
      const matchDist = prefix ? nextBestPrefix : endDist;
      if (matchDist <= maxDist && matchDist >= minDist) {
        if (
          !emit(fromCodePoints(pathCps), accOutput + hdr.finalOut, matchDist)
        ) {
          if (hasLabel) pathCps.pop();
          return false;
        }
      }
    }

    if (hdr.tCount > 0 && depth < maxDepth) {
      dfsStack.push({
        addr,
        accOutput,
        depth,
        prevChar,
        bestPrefixDist: nextBestPrefix,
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

  if (!enterDfs(fst.rootAddr, 0, 0, -1, cap, false)) return;

  while (dfsStack.length > 0) {
    const top = dfsStack[dfsStack.length - 1];
    if (top === undefined) break;

    if (top.remaining === 0) {
      dfsStack.pop();
      if (top.hasLabel) pathCps.pop();
      continue;
    }

    reader.pos = top.pos;
    decodeTransition(reader, top.addr, top.prevLabel, tr);
    top.pos = reader.pos;
    top.remaining--;
    top.prevLabel = tr.label;

    const nextDepth = top.depth + 1;
    const row = getRow(top.depth);
    const prevRow = top.depth > 0 ? getRow(top.depth - 1) : undefined;
    const nextRow = getRow(nextDepth);

    nextRow[0] = Math.min(nextDepth, cap);
    for (let j = 1; j <= m; j++) {
      const qj = query[j - 1];
      let best = Math.min(
        (row[j] ?? cap) + 1,
        (nextRow[j - 1] ?? cap) + 1,
        (row[j - 1] ?? cap) + (tr.label === qj ? 0 : 1),
      );
      if (
        prevRow !== undefined &&
        j >= 2 &&
        tr.label === query[j - 2] &&
        top.prevChar === qj
      ) {
        const trans = (prevRow[j - 2] ?? cap) + 1;
        if (trans < best) best = trans;
      }
      nextRow[j] = Math.min(best, cap);
    }

    pathCps.push(tr.label);
    if (
      !enterDfs(
        tr.target,
        top.accOutput + tr.out,
        nextDepth,
        tr.label,
        top.bestPrefixDist,
        true,
      )
    ) {
      break;
    }
  }
}

/**
 * Evaluate Optimal String Alignment (OSA) edit distance (insert, delete, substitute,
 * and adjacent transposition) incrementally over a compiled binary FST.
 */
export function intersectFstLevenshtein(
  fst: FstReader,
  queryTerm: string,
  options: IntersectOptions,
): FstFuzzyMatch[] {
  const results: FstFuzzyMatch[] = [];
  forEachFstLevenshtein(fst, queryTerm, options, (term, value, distance) => {
    results.push({ term, value, distance });
    return true;
  });
  return results;
}
