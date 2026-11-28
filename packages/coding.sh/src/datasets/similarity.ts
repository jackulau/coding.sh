// Deterministic zero-dependency near-duplicate similarity primitives:
// 64-bit SimHash (with multi-band LSH candidate indexing) and 64-permutation
// MinHash (with LSH banding), alongside exact 5-character shingle Jaccard.
import { jaccardSets, shingles } from "../refine/mine.ts";
import { DatasetError } from "./dataset.ts";

export const DEDUPE_METHODS = ["jaccard", "simhash", "minhash"] as const;
export type DedupeMethod = (typeof DEDUPE_METHODS)[number];

export const DEFAULT_DEDUPE_METHOD: DedupeMethod = "jaccard";
export const DEFAULT_MINHASH_PERMS = 64;
const DEFAULT_SHINGLE_WIDTH = 5;

const MASK64 = 0xffff_ffff_ffff_ffffn;
const FNV64_OFFSET = 0xcbf2_9ce4_8422_2325n;
const FNV64_PRIME = 0x0000_0100_0000_01b3n;

/** Mersenne prime 2^31 - 1 for universal MinHash permutations. */
const MINHASH_PRIME = 2_147_483_647n;

export function isDedupeMethod(v: unknown): v is DedupeMethod {
  return typeof v === "string" && (DEDUPE_METHODS as readonly string[]).includes(v);
}

export function validateDedupeMethod(v: unknown, label = "--dedupe-method"): DedupeMethod {
  if (!isDedupeMethod(v)) {
    throw new DatasetError(`${label} must be one of ${DEDUPE_METHODS.join(", ")}, got ${JSON.stringify(v)}`);
  }
  return v;
}

/** Normalized text used for shingle, SimHash, and MinHash comparisons. */
export function normalizeText(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

/** Deterministic 64-bit FNV-1a + SplitMix64 finalizer hash of a string. */
export function hash64(text: string): bigint {
  let h = FNV64_OFFSET;
  for (let i = 0; i < text.length; i++) {
    h ^= BigInt(text.charCodeAt(i));
    h = (h * FNV64_PRIME) & MASK64;
  }
  // SplitMix64 avalanche so nearby shingles produce independent bits.
  h = ((h ^ (h >> 30n)) * 0xbf58_476d_1ce4_e5b9n) & MASK64;
  h = ((h ^ (h >> 27n)) * 0x94d0_49bb_1331_11ebn) & MASK64;
  return (h ^ (h >> 31n)) & MASK64;
}

/** Extracts normalized character shingles for SimHash / MinHash. */
function featureSet(norm: string, shingleSize = DEFAULT_SHINGLE_WIDTH): Set<string> {
  if (!norm) return new Set();
  return shingles(norm, shingleSize);
}

// ---------------------------------------------------------------- SimHash

/** 64-bit SimHash fingerprint over normalized character shingles. */
export function simhash64(text: string, shingleSize = DEFAULT_SHINGLE_WIDTH): bigint {
  const norm = normalizeText(text);
  const features = featureSet(norm, shingleSize);
  if (features.size === 0) return 0n;
  const weights = new Int32Array(64);
  for (const feat of features) {
    const h = hash64(feat);
    for (let bit = 0; bit < 64; bit++) {
      weights[bit] = weights[bit]! + (((h >> BigInt(bit)) & 1n) === 1n ? 1 : -1);
    }
  }
  let fp = 0n;
  for (let bit = 0; bit < 64; bit++) {
    if (weights[bit]! >= 0) fp |= 1n << BigInt(bit);
  }
  return fp;
}

/** Hamming distance (0..64) between two 64-bit fingerprints. */
export function hammingDistance64(a: bigint, b: bigint): number {
  let x = (a ^ b) & MASK64;
  let dist = 0;
  while (x !== 0n) {
    x &= x - 1n;
    dist++;
  }
  return dist;
}

/** Normalized SimHash similarity in [0, 1]: `1 - hammingDistance64(a, b) / 64`. */
export function simhashSimilarity(a: bigint, b: bigint): number {
  return 1 - hammingDistance64(a, b) / 64;
}

/**
 * Multi-band LSH index for 64-bit SimHash fingerprints.
 * When `maxDist <= 3` (threshold >= 0.9375) uses 4 x 16-bit exact pigeonhole bands;
 * when `maxDist <= 7` (threshold >= 0.875) uses 8 x 8-bit exact pigeonhole bands;
 * for looser thresholds scans stored 64-bit BigInts directly.
 */
export class SimHashIndex<T> {
  private readonly maxDist: number;
  private readonly bandCount: number;
  private readonly bandBits: number;
  private readonly bandMask: bigint;
  private readonly bands: Map<number, number[]>[] = [];
  private readonly entries: { hash: bigint; value: T }[] = [];

  constructor(threshold: number) {
    // Allow distance d iff 1 - d / 64 >= threshold <=> d <= floor((1 - threshold) * 64 + 1e-12).
    this.maxDist = Math.floor((1 - threshold) * 64 + 1e-12);
    if (this.maxDist <= 3) {
      this.bandCount = 4;
      this.bandBits = 16;
    } else if (this.maxDist <= 7) {
      this.bandCount = 8;
      this.bandBits = 8;
    } else {
      this.bandCount = 0;
      this.bandBits = 0;
    }
    this.bandMask = this.bandBits > 0 ? (1n << BigInt(this.bandBits)) - 1n : 0n;
    for (let i = 0; i < this.bandCount; i++) this.bands.push(new Map());
  }

  add(hash: bigint, value: T): void {
    const idx = this.entries.length;
    this.entries.push({ hash, value });
    for (let b = 0; b < this.bandCount; b++) {
      const key = Number((hash >> BigInt(b * this.bandBits)) & this.bandMask);
      const bucket = this.bands[b]!.get(key);
      if (bucket) bucket.push(idx);
      else this.bands[b]!.set(key, [idx]);
    }
  }

  /** Finds the first stored match within `maxDist` bits, returning its value and similarity. */
  findMatch(hash: bigint): { value: T; similarity: number } | undefined {
    if (this.bandCount === 0) {
      for (const entry of this.entries) {
        const d = hammingDistance64(hash, entry.hash);
        if (d <= this.maxDist) return { value: entry.value, similarity: 1 - d / 64 };
      }
      return undefined;
    }
    const candidates = new Set<number>();
    for (let b = 0; b < this.bandCount; b++) {
      const key = Number((hash >> BigInt(b * this.bandBits)) & this.bandMask);
      const bucket = this.bands[b]!.get(key);
      if (!bucket) continue;
      for (const idx of bucket) candidates.add(idx);
    }
    if (!candidates.size) return undefined;
    const ordered = [...candidates].sort((a, b) => a - b);
    for (const idx of ordered) {
      const entry = this.entries[idx]!;
      const d = hammingDistance64(hash, entry.hash);
      if (d <= this.maxDist) return { value: entry.value, similarity: 1 - d / 64 };
    }
    return undefined;
  }
}

// ---------------------------------------------------------------- MinHash

const MINHASH_A: bigint[] = [];
const MINHASH_B: bigint[] = [];

function ensureMinHashCoeffs(numPerm: number): void {
  while (MINHASH_A.length < numPerm) {
    const k = MINHASH_A.length;
    const a = (hash64(`minhash-a-${k}`) % (MINHASH_PRIME - 1n)) + 1n;
    const b = hash64(`minhash-b-${k}`) % MINHASH_PRIME;
    MINHASH_A.push(a);
    MINHASH_B.push(b);
  }
}

/** Deterministic MinHash signature over normalized character shingles. */
export function minhashSignature(text: string, opts: { numPerm?: number; shingleSize?: number } = {}): Uint32Array {
  const numPerm = opts.numPerm ?? DEFAULT_MINHASH_PERMS;
  const shingleSize = opts.shingleSize ?? DEFAULT_SHINGLE_WIDTH;
  ensureMinHashCoeffs(numPerm);
  const norm = normalizeText(text);
  const features = featureSet(norm, shingleSize);
  const sig = new Uint32Array(numPerm);
  if (features.size === 0) return sig;
  sig.fill(0xffff_ffff);
  for (const feat of features) {
    const x = hash64(feat) % MINHASH_PRIME;
    for (let k = 0; k < numPerm; k++) {
      const v = Number((MINHASH_A[k]! * x + MINHASH_B[k]!) % MINHASH_PRIME);
      if (v < sig[k]!) sig[k] = v;
    }
  }
  return sig;
}

/** Estimated Jaccard similarity in [0, 1] from two equal-length MinHash signatures. */
export function minhashSimilarity(a: Uint32Array, b: Uint32Array): number {
  const n = Math.min(a.length, b.length);
  if (n === 0) return 1;
  let equal = 0;
  for (let i = 0; i < n; i++) {
    if (a[i] === b[i]) equal++;
  }
  return equal / n;
}

/**
 * LSH-banded MinHash index.
 * For small tables (< 256 entries) compares signatures directly so small datasets have zero
 * LSH false-negative variance; above 256 entries uses LSH bands for sub-linear lookup.
 */
export class MinHashIndex<T> {
  private readonly threshold: number;
  private readonly rowsPerBand: number;
  private readonly bandCount: number;
  private readonly bands: Map<string, number[]>[] = [];
  private readonly entries: { sig: Uint32Array; value: T }[] = [];

  constructor(threshold: number, numPerm = DEFAULT_MINHASH_PERMS) {
    this.threshold = threshold;
    // Choose rows per band so (1/b)^(1/r) approximates threshold while keeping recall high.
    this.rowsPerBand = threshold >= 0.8 ? 4 : threshold >= 0.5 ? 2 : 1;
    this.bandCount = Math.max(1, Math.floor(numPerm / this.rowsPerBand));
    for (let i = 0; i < this.bandCount; i++) this.bands.push(new Map());
  }

  private bandKey(sig: Uint32Array, band: number): string {
    const start = band * this.rowsPerBand;
    let key = "";
    for (let r = 0; r < this.rowsPerBand; r++) {
      if (r > 0) key += ":";
      key += String(sig[start + r]!);
    }
    return key;
  }

  add(sig: Uint32Array, value: T): void {
    const idx = this.entries.length;
    this.entries.push({ sig, value });
    for (let b = 0; b < this.bandCount; b++) {
      const key = this.bandKey(sig, b);
      const bucket = this.bands[b]!.get(key);
      if (bucket) bucket.push(idx);
      else this.bands[b]!.set(key, [idx]);
    }
  }

  /** Finds the first stored match whose MinHash similarity is at least `threshold`. */
  findMatch(sig: Uint32Array): { value: T; similarity: number } | undefined {
    if (this.entries.length < 256) {
      for (const entry of this.entries) {
        const sim = minhashSimilarity(sig, entry.sig);
        if (sim >= this.threshold) return { value: entry.value, similarity: sim };
      }
      return undefined;
    }
    const candidates = new Set<number>();
    for (let b = 0; b < this.bandCount; b++) {
      const bucket = this.bands[b]!.get(this.bandKey(sig, b));
      if (!bucket) continue;
      for (const idx of bucket) candidates.add(idx);
    }
    if (!candidates.size) return undefined;
    const ordered = [...candidates].sort((a, b) => a - b);
    for (const idx of ordered) {
      const entry = this.entries[idx]!;
      const sim = minhashSimilarity(sig, entry.sig);
      if (sim >= this.threshold) return { value: entry.value, similarity: sim };
    }
    return undefined;
  }
}

/** Similarity in [0, 1] between two texts using `jaccard`, `simhash`, or `minhash`. */
export function textSimilarity(
  a: string,
  b: string,
  opts: { method?: DedupeMethod; shingleSize?: number; numPerm?: number } = {},
): number {
  const method = opts.method ?? DEFAULT_DEDUPE_METHOD;
  const shingleSize = opts.shingleSize ?? DEFAULT_SHINGLE_WIDTH;
  const na = normalizeText(a);
  const nb = normalizeText(b);
  if (!na && !nb) return 1;
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  if (method === "simhash") {
    return simhashSimilarity(simhash64(na, shingleSize), simhash64(nb, shingleSize));
  }
  if (method === "minhash") {
    const permOpts = { shingleSize, numPerm: opts.numPerm ?? DEFAULT_MINHASH_PERMS };
    return minhashSimilarity(minhashSignature(na, permOpts), minhashSignature(nb, permOpts));
  }
  return jaccardSets(shingles(na, shingleSize), shingles(nb, shingleSize));
}
