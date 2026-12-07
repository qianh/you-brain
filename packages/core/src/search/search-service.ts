import { createHash } from "node:crypto";

import type { Database } from "bun:sqlite";

import { chunkText } from "./chunk-text.js";
import type { SearchDrive, SearchDriveEntry } from "./drive.js";
import { deviceOfInboxPath, excerptAround, queryTerms, stripFrontmatter } from "./remote.js";
import { inScope } from "./scope.js";
import {
  E5_SMALL,
  EMBED_MAX_CHARS,
  EMBED_PASSAGE_BATCH,
  clampEmbedText,
  splitEmbedBatches,
  type Embedder,
} from "./embedder.js";
import { isInboxSessionFile } from "../drive/inbox-file.js";
import { isModelDownloadError } from "./model-files.js";
import { chunkKey, indexBody, keywordHits, keywordScoresFrom } from "./fts.js";
import { redactText, type RedactionOptions } from "./redact.js";
import { ensureSearchSchema, SEARCH_DRIVE_CURSOR } from "./schema.js";
import { parseSearchRange, updatedAtInRange } from "./time-range.js";

interface Frontmatter {
  source: string;
  conversationId: string;
  startedAt: string;
  updatedAt: string;
  contentSha256: string;
}

interface IndexedChunk {
  driveFileId: string;
  drivePath: string;
  source: string;
  conversationId: string;
  startedAt: string;
  updatedAt: string;
  contentSha256: string;
  chunkId: string;
  text: string;
  vector: number[] | null;
  /** The encoded vector of an unchanged chunk from this file's previous index. Written when `vector` is null. */
  stored?: Uint8Array;
}

interface ChunkRow {
  drive_file_id: string;
  drive_path: string;
  source: string;
  conversation_id: string;
  started_at: string;
  updated_at: string;
  content_sha256: string;
  chunk_id: string;
  text: string;
  vector: Uint8Array | null;
}

/** A ranked candidate: cached vectors come packed, keyword-only rows have none. */
interface RankRow {
  drive_file_id: string;
  drive_path: string;
  source: string;
  conversation_id: string;
  started_at: string;
  updated_at: string;
  chunk_id: string;
  vector: PackedVector | null;
}

/** A chunk waiting for its vector. */
interface HoleKey {
  drive_file_id: string;
  chunk_id: string;
  updated_at: string;
}

/** A row of search_vectors as SQLite returns it. */
interface StoredVector {
  drive_file_id: string;
  chunk_id: string;
  vector: Uint8Array;
}

interface ChunkMeta {
  drive_file_id: string;
  drive_path: string;
  source: string;
  conversation_id: string;
  started_at: string;
  updated_at: string;
}

/** A resident vector: `length` floats of a shared block, starting at `at`. */
interface PackedVector {
  data: Float32Array;
  at: number;
  length: number;
}

/** A stored vector decoded once and kept resident between queries. */
interface VectorRow extends ChunkMeta {
  chunk_id: string;
  vector: PackedVector;
}

/** A row to add to the cache, with its vector as computed (numbers) or as stored (bytes). */
type NewVectorRow = Omit<VectorRow, "vector"> & { raw: ArrayLike<number> | Uint8Array };

interface VectorCache {
  rows: VectorRow[];
  keys: Set<string>;
  /** Blocks that patches packed; repacked into one once there are too many. */
  patchBlocks: Set<Float32Array>;
}

/** A scored row still carrying where its text lives; text is fetched for the page only. */
type RankedHit = SearchOutput["results"][number] & { fileId?: string; chunkId?: string };

interface CountRow {
  count: number;
}

interface MetadataRow {
  key: string;
  value: string;
}

export interface SearchOutput {
  query: string;
  indexStatus: "fresh" | "stale";
  searchMode: "semantic" | "keyword";
  results: Array<{
    score: number;
    source: string;
    conversationId: string;
    startedAt: string;
    updatedAt: string;
    excerpt: string;
    /** Set for a hit found on Drive in another device's folder. */
    device?: string;
    driveFileId?: string;
  }>;
  warnings: Array<{ code: string; message: string }>;
}

export interface SearchStatus {
  ready: boolean;
  documents: number;
  /** How far a multi-pass indexing job (such as the rebuild after a 410) has got. Absent when there is none. */
  progress?: { done: number; total: number };
  cursor?: string;
  generatedAt?: string;
}

/** Documents indexed per committed batch. A pass stops between batches when its budget is spent. */
const SYNC_BATCH_ENTRIES = 10;
/** Chunks embedded per backfill batch. The time budget is checked after each batch. */
export const BACKFILL_CHUNK_BATCH = 8;
/** Missing-vector keys picked per lookup; their text is read one chunk batch at a time. */
const BACKFILL_KEY_BATCH = 256;
/** One embed call must not stall a tick longer than this. A timeout is a missing model. */
const EMBED_CALL_TIMEOUT_MS = 60_000;
/** Without a model, rows stay vectorless. Do not rebuild the index to fill them more often than this. */
const VECTOR_RETRY_MS = 6 * 60 * 60 * 1000;
/** A model still downloading, or a download that failed, is worth another look much sooner. */
const MODEL_DOWNLOAD_RETRY_MS = 2 * 60 * 1000;
/**
 * Retry windows written before this epoch came from a model load that needed
 * huggingface.co even with the files on disk. They are dropped once.
 */
const VECTOR_RETRY_EPOCH_KEY = "vector_retry_epoch";
const VECTOR_RETRY_EPOCH = "2";
const PENDING_KEY = "pending_sync";
const PENDING_DONE_KEY = "pending_done";
/** File count of the pending job, kept apart so `status()` need not parse the whole job. */
const PENDING_TOTAL_KEY = "pending_total";
const VECTOR_RETRY_KEY = "vector_retry_after";
/** `backfill` fills vectors in the background. `eager` may rebuild when vectors are missing. */
const VECTOR_MODE_KEY = "vector_mode";

/** Work found by one Drive listing that is still being indexed. Survives a restart. */
interface PendingSync {
  fingerprint: string;
  /** The whole index is rebuilt: the first committed batch clears it. */
  reset: boolean;
  removed: string[];
  cursor: string;
  entries: SearchDriveEntry[];
}

interface SyncBatch {
  work: PendingSync;
  /** True only for offset 0. A resumed pass must not clear or replay removals. */
  applyListing: boolean;
  batch: SearchDriveEntry[];
  chunks: IndexedChunk[];
  next: number;
  /** False once this pass has fallen back to keywords. */
  modelAvailable: boolean;
  /** False stores chunks and FTS only. Vectors stay empty for a later backfill. */
  embed: boolean;
}

const keywordFallback = {
  code: "MODEL_UNAVAILABLE_KEYWORD_FALLBACK",
  message: "Embedding model is unavailable; using keyword search",
} as const;

const remoteUnavailable = {
  code: "REMOTE_SEARCH_UNAVAILABLE",
  message: "Searching other devices' sessions on Drive failed; showing this device only",
} as const;

/** Query embeddings kept in memory. One entry is a few kilobytes. */
const QUERY_VECTOR_CACHE = 64;

/** Resident decoded vectors are kept only under this budget; beyond it every query re-reads. */
const VECTOR_CACHE_MAX_BYTES = 256 * 1024 * 1024;

/**
 * Resident vectors share a few large blocks instead of one buffer each. Every garbage
 * collection visits each ArrayBuffer; with one per vector (about 100 thousand on a real
 * library) collection was most of the daemon's idle CPU. Blocks start small and double.
 */
const VECTOR_BLOCK_MIN_FLOATS = 1 << 16;
const VECTOR_BLOCK_MAX_FLOATS = 1 << 20;
/** Each patch packs its rows into a block of their own; past this many they are merged. */
const VECTOR_PATCH_BLOCKS_MAX = 32;

/** Copies vectors into shared blocks. */
class VectorPacker {
  readonly blocks: Float32Array[] = [];
  #data: Float32Array | null = null;
  #bytes: Uint8Array | null = null;
  #used = 0;
  #next: number;

  /** `floats`: size of the first block, when the total is known up front. */
  constructor(floats: number = VECTOR_BLOCK_MIN_FLOATS) {
    this.#next = floats;
  }

  /** A vector as SQLite stores it: native-endian float32 bytes. */
  addBytes(bytes: Uint8Array): PackedVector {
    const length = bytes.byteLength >>> 2;
    const { data, at } = this.#reserve(length);
    this.#bytes ??= new Uint8Array(data.buffer);
    this.#bytes.set(length * 4 === bytes.byteLength ? bytes : bytes.subarray(0, length * 4), at * 4);
    return { data, at, length };
  }

  add(values: ArrayLike<number>): PackedVector {
    const { data, at } = this.#reserve(values.length);
    data.set(values, at);
    return { data, at, length: values.length };
  }

  addRaw(raw: ArrayLike<number> | Uint8Array): PackedVector {
    return raw instanceof Uint8Array ? this.addBytes(raw) : this.add(raw);
  }

  #reserve(length: number): { data: Float32Array; at: number } {
    if (this.#data === null || this.#used + length > this.#data.length) {
      const size = Math.max(this.#next, length);
      this.#data = new Float32Array(size);
      this.#bytes = null;
      this.#used = 0;
      this.blocks.push(this.#data);
      this.#next = Math.min(size * 2, VECTOR_BLOCK_MAX_FLOATS);
    }
    const at = this.#used;
    this.#used += length;
    return { data: this.#data, at };
  }
}

function rawFloats(raw: ArrayLike<number> | Uint8Array): number {
  return raw instanceof Uint8Array ? raw.byteLength >>> 2 : raw.length;
}

/**
 * Documents in the index: files with at least one chunk. COUNT(DISTINCT drive_file_id) over
 * search_chunks walked the whole 130-thousand-entry key index, about 0.1 s on the daemon's
 * thread on every status poll; this probes the chunk index once per file. ensureSearchSchema
 * guarantees every file with chunks has a search_files row.
 */
const DOCUMENT_COUNT_SQL = `
  SELECT COUNT(*) AS count FROM search_files f
  WHERE EXISTS (SELECT 1 FROM search_chunks c WHERE c.drive_file_id = f.drive_file_id)
`;

/** Vectors read per page while warming the cache: a few megabytes, tens of milliseconds. */
const WARM_PAGE_ROWS = 2_000;
/** Warm-up builds a write may cut short before the first query is left to build the cache. */
const WARM_ATTEMPTS = 3;
/** Files whose metadata is read per page while warming the cache. */
const WARM_PAGE_FILES = 300;

/** Hits read from Drive per query; each costs one download. */
const REMOTE_HITS = 6;
const REMOTE_SEARCH_TIMEOUT_MS = 8_000;

const staleIndex = {
  code: "INDEX_STALE",
  message: "Search index refresh failed; using the last local index",
} as const;

function parseFrontmatter(markdown: string): Frontmatter {
  const match = /^---\n([\s\S]*?)\n---\n/u.exec(markdown);
  const fields = new Map<string, string>();
  for (const line of match?.[1]?.split("\n") ?? []) {
    const separator = line.indexOf(":");
    if (separator > 0) {
      fields.set(
        line.slice(0, separator).trim(),
        line.slice(separator + 1).trim(),
      );
    }
  }
  const contentSha256 =
    fields.get("content_sha256") ??
    createHash("sha256").update(markdown).digest("hex");
  return {
    source: fields.get("source") ?? "unknown",
    conversationId: fields.get("conversation_id") ?? contentSha256,
    startedAt: fields.get("started_at") ?? new Date(0).toISOString(),
    updatedAt: fields.get("updated_at") ?? new Date(0).toISOString(),
    contentSha256,
  };
}

function stripImages(markdown: string): string {
  return markdown
    .replace(/!\[[^\]]*\]\([^)]*\)/gu, "[image omitted]")
    .replace(/<img\b[^>]*>/giu, "[image omitted]");
}

function dot(query: Float32Array, vector: PackedVector): number {
  if (query.length !== vector.length || query.length === 0) return -1;
  const { data, at } = vector;
  let sum = 0;
  for (let index = 0; index < query.length; index += 1) {
    sum += query[index]! * data[at + index]!;
  }
  return sum;
}

function encodeVector(vector: number[]): Uint8Array {
  return new Uint8Array(new Float32Array(vector).buffer);
}

function addWarning(
  warnings: SearchOutput["warnings"],
  warning: SearchOutput["warnings"][number],
): void {
  if (!warnings.some(({ code }) => code === warning.code)) {
    warnings.push(warning);
  }
}

function metadataMap(database: Database): Record<string, string> {
  const rows = database
    .prepare("SELECT key, value FROM manifest")
    .all() as MetadataRow[];
  return Object.fromEntries(rows.map(({ key, value }) => [key, value]));
}

/** The usual constant for reciprocal rank fusion; it damps the gap between the first few ranks. */
export const RRF_K = 60;

/** Sum of 1/(RRF_K + rank) over the rankings that contain the chunk; ranks start at 0. */
export function reciprocalRankFusion(...ranks: Array<number | undefined>): number {
  let total = 0;
  for (const rank of ranks) if (rank !== undefined) total += 1 / (RRF_K + rank + 1);
  return total;
}

export class SearchService {
  readonly #drive: SearchDrive;
  readonly #scope: (() => readonly string[]) | null;
  readonly #embedder: Embedder | null;
  readonly #model: string;
  readonly #revision: string;
  readonly #dimensions: number;
  readonly #semantic: boolean;
  readonly #embedsQueries: boolean;
  readonly #fusion: "rrf" | "linear";
  readonly #batchSize: number;
  readonly #maxChars: number;
  readonly #database: Database;
  readonly #chunkTokens: number;
  readonly #chunkOverlap: number;
  readonly #embedCallTimeoutMs: number;
  readonly #redact: (text: string) => string;

  constructor(options: {
    drive: SearchDrive;
    embedder: Embedder | null;
    database: Database;
    /** Default true. False skips the embedder and reports keyword mode without a fallback warning. */
    semantic?: boolean;
    /**
     * Default true. False in a process that cannot embed a query (the MCP server; the daemon
     * owns the model): ranking is by keywords only, so the stored vectors are never loaded.
     * Each MCP server used to decode all of them (about 190 MB for 100 thousand chunks) on its
     * first search and keep them for the life of the agent session, without ever using them.
     */
    queryVectors?: boolean;
    /**
     * How the semantic and keyword rankings combine into the order. `rrf` (default) adds
     * 1/(60+rank) from each list; `linear` orders by the displayed score, as before 2026-12.
     */
    fusion?: "rrf" | "linear";
    /** Drive path prefixes this device indexes. Unset indexes the whole inbox. Read on every pass. */
    scope?: () => readonly string[];
    embedBatchSize?: number;
    embedMaxChars?: number;
    /** Upper bound for one backfill `embedPassages` call. Default 60s. */
    embedCallTimeoutMs?: number;
    chunkTokens?: number;
    chunkOverlap?: number;
    redact?: (text: string) => string;
    redaction?: RedactionOptions;
    /**
     * True when no other connection writes the search tables (the daemon), so counts can be
     * kept from this service's own commits. Another process reading the same index (the MCP
     * server) must leave it off and ask SQLite each time.
     */
    soleWriter?: boolean;
  }) {
    this.#soleWriter = options.soleWriter === true;
    this.#drive = options.drive;
    this.#scope = options.scope ?? null;
    this.#embedder = options.embedder;
    this.#model = options.embedder?.model ?? E5_SMALL.model;
    this.#revision = options.embedder?.revision ?? E5_SMALL.revision;
    this.#dimensions = options.embedder?.dimensions ?? E5_SMALL.dimensions;
    this.#semantic = options.semantic !== false;
    this.#embedsQueries = options.queryVectors !== false;
    this.#fusion = options.fusion ?? "rrf";
    this.#batchSize = options.embedBatchSize ?? EMBED_PASSAGE_BATCH;
    this.#maxChars = options.embedMaxChars ?? EMBED_MAX_CHARS;
    this.#database = options.database;
    this.#chunkTokens = options.chunkTokens ?? 448;
    this.#chunkOverlap = options.chunkOverlap ?? 64;
    this.#embedCallTimeoutMs = options.embedCallTimeoutMs ?? EMBED_CALL_TIMEOUT_MS;
    const redaction = options.redaction;
    this.#redact =
      options.redact ??
      (redaction
        ? (text) => redactText(text, redaction).text
        : (text) => redactText(text).text);
    ensureSearchSchema(this.#database);
  }

  #indexFingerprint(): string {
    const fingerprint: Record<string, string | number | boolean> = {
      model: this.#model,
      revision: this.#revision,
      dimensions: this.#dimensions,
      chunkTokens: this.#chunkTokens,
      chunkOverlap: this.#chunkOverlap,
    };
    if (!this.#semantic) fingerprint.semantic = false;
    // A new scope rebuilds the index so documents outside it are dropped.
    if (this.#scope) fingerprint.scope = [...this.#scope()].sort().join("|");
    return JSON.stringify(fingerprint);
  }

  #vectorCache: VectorCache | null = null;
  /**
   * Documents in the index, or null until first asked. Counting in SQLite probes the chunk
   * index once per file; whenever another connection has written, this connection's page
   * cache is gone and that read reached the disk, about 0.1 s on the daemon's thread on
   * every status poll. The daemon is the only writer, so commits keep the number exact.
   */
  #documents: number | null = null;
  readonly #soleWriter: boolean;
  /** Bumped by every index write, so a cache built across awaits can tell it went stale. */
  #writeEpoch = 0;
  /**
   * Chunks still without a vector, or null while unknown (after a start or a rebuild).
   * Finding them in SQLite is an anti-join over every chunk, 40 to 240 ms on the main
   * thread, and it ran several times a minute even with nothing to fill. Once a backfill
   * pass has seen the table without holes, commits record the holes they add here; the
   * daemon is the only writer, so the set stays exact without asking SQLite again.
   */
  #holes: Map<string, HoleKey> | null = null;

  /**
   * Decoded vectors stay resident between queries. Reading all of them per query was the
   * last multi-second cost of a hot search: the blob scan plus a per-chunk metadata seek
   * ran on every request while cosine itself takes a hundred milliseconds. All writes go
   * through #commit and #writeVectors, which clear this; a restart rebuilds it.
   *
   * Chunks of one file always share their metadata (they come from one frontmatter parse),
   * so the build is two queries — one sequential scan of search_vectors, one per-file
   * metadata pass — instead of joining the blob table row by row.
   */
  #vectorRows(): VectorCache | null {
    if (this.#vectorCache !== null) return this.#vectorCache;
    const vectors = this.#database
      .prepare("SELECT drive_file_id, chunk_id, vector FROM search_vectors")
      .all() as StoredVector[];
    const toRow = this.#vectorRowBuilder(this.#fileMeta(), new VectorPacker(vectors.length * this.#dimensions));
    const rows: VectorRow[] = [];
    for (const entry of vectors) {
      const row = toRow(entry);
      if (row !== null) rows.push(row);
    }
    return this.#keepCache(rows);
  }

  /**
   * Every chunk of a file carries the same metadata, so one row per file is enough:
   * GROUP BY walks the primary-key index and reads one row per file. DISTINCT read all
   * ninety thousand rows in index order, a random page read each: about nine seconds.
   */
  #fileMeta(): Map<string, ChunkMeta> {
    const files = this.#database
      .prepare(
        `
        SELECT drive_file_id, drive_path, source, conversation_id, started_at, updated_at
        FROM search_chunks
        GROUP BY drive_file_id
      `,
      )
      .all() as ChunkMeta[];
    return new Map(files.map((file) => [file.drive_file_id, file]));
  }

  /** `#fileMeta` a page of files at a time, handing the thread back between pages. */
  async #fileMetaPaged(): Promise<Map<string, ChunkMeta>> {
    const page = this.#database.prepare(
      `
      SELECT drive_file_id, drive_path, source, conversation_id, started_at, updated_at
      FROM search_chunks
      WHERE drive_file_id > ?
      GROUP BY drive_file_id
      ORDER BY drive_file_id
      LIMIT ?
    `,
    );
    const byFile = new Map<string, ChunkMeta>();
    let after = "";
    while (true) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      const files = page.all(after, WARM_PAGE_FILES) as ChunkMeta[];
      for (const file of files) byFile.set(file.drive_file_id, file);
      if (files.length < WARM_PAGE_FILES) return byFile;
      after = files[files.length - 1]!.drive_file_id;
    }
  }

  /** Turns stored vectors into cache rows, with metadata from `byFile` or, for a file it lacks, the chunk's own row. */
  #vectorRowBuilder(
    byFile: ReadonlyMap<string, ChunkMeta>,
    packer: VectorPacker,
  ): (entry: StoredVector) => VectorRow | null {
    const selectOne = this.#database.prepare(
      `
      SELECT drive_file_id, drive_path, source, conversation_id, started_at, updated_at
      FROM search_chunks
      WHERE drive_file_id = ? AND chunk_id = ?
    `,
    );
    return (entry) => {
      let meta = byFile.get(entry.drive_file_id);
      if (meta === undefined) {
        const fetched = selectOne.get(entry.drive_file_id, entry.chunk_id) as
          | ChunkMeta
          | undefined;
        if (fetched === undefined) return null;
        meta = fetched;
      }
      return {
        drive_file_id: entry.drive_file_id,
        drive_path: meta.drive_path,
        source: meta.source,
        conversation_id: meta.conversation_id,
        started_at: meta.started_at,
        updated_at: meta.updated_at,
        chunk_id: entry.chunk_id,
        vector: packer.addBytes(entry.vector),
      };
    };
  }

  #keepCache(rows: VectorRow[]): VectorCache {
    const cache: VectorCache = {
      rows,
      keys: new Set(rows.map((row) => chunkKey(row.drive_file_id, row.chunk_id))),
      patchBlocks: new Set(),
    };
    // An outgrown library must not pin unbounded memory; return the rows for this query
    // but leave the cache unset, so later queries rebuild (the pre-cache behavior).
    if (rows.length * this.#dimensions * 4 > VECTOR_CACHE_MAX_BYTES) return cache;
    this.#vectorCache = cache;
    return cache;
  }

  /**
   * The same cache as `#vectorRows`, read a page at a time with the thread handed back
   * between pages. Reading the whole vector table in one call held the daemon's thread
   * for three to four seconds after every start (130 thousand vectors, cold pages).
   * A write during the build makes the result stale; the build then starts over, and
   * after a few tries leaves the cache to the next query's synchronous build.
   */
  async #buildVectorCache(): Promise<void> {
    const page = this.#database.prepare(
      "SELECT rowid, drive_file_id, chunk_id, vector FROM search_vectors WHERE rowid > ? ORDER BY rowid LIMIT ?",
    );
    attempts: for (let attempt = 0; attempt < WARM_ATTEMPTS; attempt += 1) {
      if (this.#vectorCache !== null) return;
      const epoch = this.#writeEpoch;
      const byFile = await this.#fileMetaPaged();
      if (this.#writeEpoch !== epoch) continue;
      const toRow = this.#vectorRowBuilder(byFile, new VectorPacker());
      const rows: VectorRow[] = [];
      let after = 0;
      while (true) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        if (this.#vectorCache !== null) return;
        if (this.#writeEpoch !== epoch) continue attempts;
        const entries = page.all(after, WARM_PAGE_ROWS) as Array<StoredVector & { rowid: number }>;
        for (const entry of entries) {
          const row = toRow(entry);
          if (row !== null) rows.push(row);
        }
        if (entries.length < WARM_PAGE_ROWS) break;
        after = entries[entries.length - 1]!.rowid;
      }
      this.#keepCache(rows);
      return;
    }
  }

  /** True when semantic search is on and a stored chunk has no vector. */
  #missingVector(): boolean {
    if (!this.#semantic) return false;
    if (this.#holes !== null) return this.#holes.size > 0;
    const row = this.#database
      .prepare(
        `
        SELECT 1 AS missing
        FROM search_chunks c
        LEFT JOIN search_vectors v
          ON v.drive_file_id = c.drive_file_id AND v.chunk_id = c.chunk_id
        WHERE v.chunk_id IS NULL
        LIMIT 1
      `,
      )
      .get() as { missing: number } | null;
    return row !== null;
  }

  #cursor(): string | undefined {
    const metadata = metadataMap(this.#database);
    if (metadata.index_fingerprint !== this.#indexFingerprint()) return undefined;
    // Backfill fills holes in place. Eager mode still rebuilds once the retry window ends.
    if (metadata[VECTOR_MODE_KEY] !== "backfill") {
      const missingVector = this.#missingVector();
      const retryAfter = Number(metadata[VECTOR_RETRY_KEY] ?? "0");
      const waitingForModel = missingVector && Date.now() < retryAfter;
      if (missingVector && !waitingForModel) return undefined;
    }
    const row = this.#database
      .prepare("SELECT value FROM cursors WHERE key = ?")
      .get(SEARCH_DRIVE_CURSOR) as { value: string } | null;
    return row?.value;
  }

  /**
   * Brings the index up to date with Drive. Work is committed batch by batch and the rest
   * is remembered, so a pass can stop once `budgetMs` is spent and the next one carries on,
   * also after a restart. `done` is false while work remains. Without a budget the pass
   * runs to the end. `embed: false` stores text only and leaves vectors for `backfillVectors`.
   */
  async sync(options: { budgetMs?: number; embed?: boolean } = {}): Promise<{
    documents: number;
    warnings: SearchOutput["warnings"];
    done: boolean;
  }> {
    ensureSearchSchema(this.#database);
    const embed = options.embed !== false;
    const deadline = options.budgetMs === undefined ? Infinity : Date.now() + options.budgetMs;
    const work = this.#readPending() ?? (await this.#findWork());
    let offset = work.offset;
    const warnings: SearchOutput["warnings"] = [];
    let modelAvailable = true;
    do {
      const batch = work.entries.slice(offset, offset + SYNC_BATCH_ENTRIES);
      const indexed = await this.#indexEntries(batch, modelAvailable, embed);
      modelAvailable = indexed.modelAvailable;
      for (const warning of indexed.warnings) addWarning(warnings, warning);
      this.#commit({
        work,
        applyListing: offset === 0,
        batch,
        chunks: indexed.chunks,
        next: offset + batch.length,
        modelAvailable,
        embed,
      });
      offset += batch.length;
    } while (offset < work.entries.length && Date.now() < deadline);
    return { documents: this.#documentCount(), warnings, done: offset >= work.entries.length };
  }

  /** Lists what changed in Drive and remembers it as the work to do. */
  async #findWork(): Promise<PendingSync & { offset: number }> {
    const cursor = this.#cursor();
    const changes = await this.#drive.changes(
      cursor === undefined ? { prefix: "inbox/" } : { prefix: "inbox/", cursor },
    );
    const prefixes = this.#scope?.() ?? null;
    const entries = changes.entries.filter(
      (entry) =>
        (prefixes === null || inScope(entry.path, prefixes)) && isInboxSessionFile(entry),
    );
    const removedIds = new Set(changes.removedIds);
    for (const entry of changes.entries) {
      if (!entries.includes(entry)) removedIds.add(entry.id);
    }
    let work: PendingSync = {
      fingerprint: this.#indexFingerprint(),
      reset: changes.reset,
      removed: [...removedIds],
      cursor: changes.cursor,
      entries,
    };
    if (changes.reset && this.#reusable()) {
      // Same model and chunking, just a listing from scratch (an expired Drive cursor, or eager
      // mode refilling vector holes). Do not clear first, so search keeps working: drop files the
      // listing no longer has and replace the rest, reusing vectors of unchanged chunks. After a
      // 410 (there was a cursor) files whose md5 and path are unchanged are not even downloaded.
      work = this.#reconcile(work, cursor !== undefined);
    }
    if (work.entries.length > SYNC_BATCH_ENTRIES) {
      // Only a pass that may stop early needs to survive a restart.
      this.#database
        .prepare(
          `INSERT INTO manifest(key, value) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        )
        .run(PENDING_KEY, JSON.stringify(work));
      this.#setManifest(PENDING_DONE_KEY, "0");
      this.#setManifest(PENDING_TOTAL_KEY, String(work.entries.length));
    }
    return { ...work, offset: 0 };
  }

  /** Stored chunks and vectors are reusable only when the index matches the current model, dimensions, chunking and scope. */
  #reusable(): boolean {
    const metadata = metadataMap(this.#database);
    return (
      metadata.index_fingerprint === this.#indexFingerprint() &&
      metadata.dimensions === String(this.#dimensions)
    );
  }

  /**
   * Turns a listing from scratch into an incremental pass: files indexed but no longer listed are
   * removed. With `skipUnchanged`, files whose md5 and path match the last index are left alone.
   */
  #reconcile(work: PendingSync, skipUnchanged: boolean): PendingSync {
    const listed = new Set(work.entries.map((entry) => entry.id));
    const indexed = this.#database
      .prepare(
        "SELECT drive_file_id AS id FROM search_files UNION SELECT DISTINCT drive_file_id AS id FROM search_chunks",
      )
      .all() as Array<{ id: string }>;
    const removed = new Set(work.removed);
    for (const { id } of indexed) if (!listed.has(id)) removed.add(id);
    let entries = work.entries;
    if (skipUnchanged) {
      const known = new Map(
        (
          this.#database.prepare("SELECT drive_file_id, drive_path, md5 FROM search_files").all() as Array<{
            drive_file_id: string;
            drive_path: string;
            md5: string;
          }>
        ).map((row) => [row.drive_file_id, row]),
      );
      entries = entries.filter((entry) => {
        const previous = known.get(entry.id);
        const md5 = entry.md5Checksum ?? "";
        return !(previous && md5 !== "" && previous.md5 === md5 && previous.drive_path === entry.path);
      });
    }
    return { ...work, reset: false, removed: [...removed], entries };
  }

  /** This file's vectors from its previous index, keyed by chunk text. */
  #storedVectors(driveFileId: string): Map<string, Uint8Array> {
    const rows = this.#database
      .prepare(
        `SELECT c.text AS text, v.vector AS vector
         FROM search_chunks c
         JOIN search_vectors v ON v.drive_file_id = c.drive_file_id AND v.chunk_id = c.chunk_id
         WHERE c.drive_file_id = ? AND v.dimensions = ?`,
      )
      .all(driveFileId, this.#dimensions) as Array<{ text: string; vector: Uint8Array }>;
    return new Map(rows.map((row) => [row.text, row.vector]));
  }

  #readPending(): (PendingSync & { offset: number }) | null {
    const metadata = metadataMap(this.#database);
    const raw = metadata[PENDING_KEY];
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as PendingSync;
      if (parsed.fingerprint !== this.#indexFingerprint()) {
        this.#clearPending();
        return null;
      }
      return { ...parsed, offset: Number(metadata[PENDING_DONE_KEY] ?? "0") || 0 };
    } catch {
      this.#clearPending();
      return null;
    }
  }

  #setManifest(key: string, value: string): void {
    this.#database
      .prepare(
        `INSERT INTO manifest(key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(key, value);
  }

  #clearPending(): void {
    this.#database
      .prepare("DELETE FROM manifest WHERE key IN (?, ?, ?)")
      .run(PENDING_KEY, PENDING_DONE_KEY, PENDING_TOTAL_KEY);
  }

  async #indexEntries(
    entries: SearchDriveEntry[],
    modelAvailable: boolean,
    embed: boolean,
  ): Promise<{
    chunks: IndexedChunk[];
    warnings: SearchOutput["warnings"];
    modelAvailable: boolean;
  }> {
    const warnings: SearchOutput["warnings"] = [];
    // Reads run together. A failure rejects the whole batch so it is not committed
    // and the next pass retries the same files.
    const loaded = await Promise.all(
      entries.map(async (entry) => {
        const sourceObject = await this.#drive.read(entry.id);
        return {
          entry,
          markdown: new TextDecoder().decode(sourceObject.bytes),
        };
      }),
    );
    const chunks: IndexedChunk[] = [];
    let available = modelAvailable;
    const reusable = this.#semantic && this.#reusable();
    for (const { entry, markdown } of loaded) {
      const metadata = parseFrontmatter(markdown);
      // The header is metadata, already kept in columns; as text it only showed up in excerpts
      // and matched queries on ids and hashes. Chunks indexed before this keep it until the
      // file changes; #excerpt hides it from those.
      const textChunks = chunkText(this.#redact(stripImages(stripFrontmatter(markdown))), {
        maxTokens: this.#chunkTokens,
        overlapTokens: this.#chunkOverlap,
      });
      // Session files mostly grow at the end: earlier chunks keep their text and their vectors,
      // only new or changed chunks are embedded.
      const stored = reusable ? this.#storedVectors(entry.id) : new Map<string, Uint8Array>();
      const pending = textChunks.filter((chunk) => !stored.has(chunk.text));
      const vectors = new Map<string, number[]>();
      if (embed && this.#semantic && available && pending.length > 0) {
        try {
          const computed = await this.#embedBatched(pending.map((chunk) => chunk.text));
          pending.forEach((chunk, index) => {
            const vector = computed[index];
            if (vector) vectors.set(chunk.text, vector);
          });
        } catch {
          available = false;
          addWarning(warnings, keywordFallback);
        }
      }
      chunks.push(
        ...textChunks.map((chunk) => {
          const previous = stored.get(chunk.text);
          return {
            driveFileId: entry.id,
            drivePath: entry.path,
            ...metadata,
            chunkId: chunk.id,
            text: chunk.text,
            vector: vectors.get(chunk.text) ?? null,
            ...(previous ? { stored: previous } : {}),
          };
        }),
      );
    }
    return { chunks, warnings, modelAvailable: available };
  }

  /**
   * One batch, one transaction. The listing's reset and removals run only with the
   * first batch. The drive cursor is published only when the listing is finished.
   */
  #commit(input: SyncBatch): void {
    const database = this.#database;
    this.#writeEpoch += 1;
    let documents = this.#documents;
    const commit = database.transaction(() => {
      if (documents !== null) {
        if (input.applyListing && input.work.reset) {
          documents = 0;
        } else {
          // Files this batch rewrites or drops stop counting; the ones it gives chunks count again below.
          const touched = new Set(input.batch.map((entry) => entry.id));
          if (input.applyListing) for (const id of input.work.removed) touched.add(id);
          const indexed = database.prepare("SELECT 1 FROM search_chunks WHERE drive_file_id = ? LIMIT 1");
          for (const id of touched) if (indexed.get(id)) documents -= 1;
        }
      }
      const deleteVectors = database.prepare(
        "DELETE FROM search_vectors WHERE drive_file_id = ?",
      );
      const deleteChunks = database.prepare(
        "DELETE FROM search_chunks WHERE drive_file_id = ?",
      );
      const deleteFts = database.prepare(
        "DELETE FROM search_chunks_fts WHERE rowid IN (SELECT fts_rowid FROM search_fts_rows WHERE drive_file_id = ?)",
      );
      const deleteFtsRows = database.prepare("DELETE FROM search_fts_rows WHERE drive_file_id = ?");
      const deleteFile = database.prepare("DELETE FROM search_files WHERE drive_file_id = ?");
      const remove = (id: string): void => {
        deleteVectors.run(id);
        deleteChunks.run(id);
        deleteFts.run(id);
        deleteFtsRows.run(id);
        deleteFile.run(id);
      };
      if (input.applyListing) {
        if (input.work.reset) {
          database.exec("DELETE FROM search_vectors");
          database.exec("DELETE FROM search_chunks");
          database.exec("DELETE FROM search_chunks_fts");
          database.exec("DELETE FROM search_fts_rows");
          database.exec("DELETE FROM search_files");
        }
        for (const id of input.work.removed) remove(id);
      }
      for (const entry of input.batch) remove(entry.id);
      const recordFile = database.prepare(`
        INSERT INTO search_files(drive_file_id, drive_path, md5) VALUES (?, ?, ?)
        ON CONFLICT(drive_file_id) DO UPDATE SET drive_path = excluded.drive_path, md5 = excluded.md5
      `);
      for (const entry of input.batch) recordFile.run(entry.id, entry.path, entry.md5Checksum ?? "");
      const insertChunk = database.prepare(`
        INSERT INTO search_chunks(
          drive_file_id, drive_path, source, conversation_id,
          started_at, updated_at, content_sha256, chunk_id, text
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const insertVector = database.prepare(`
        INSERT INTO search_vectors(drive_file_id, chunk_id, dimensions, vector)
        VALUES (?, ?, ?, ?)
      `);
      const insertFts = database.prepare(`
        INSERT INTO search_chunks_fts(body, drive_file_id, chunk_id)
        VALUES (?, ?, ?)
      `);
      const insertFtsRow = database.prepare(
        "INSERT INTO search_fts_rows(fts_rowid, drive_file_id) VALUES (?, ?)",
      );
      for (const chunk of input.chunks) {
        insertChunk.run(
          chunk.driveFileId,
          chunk.drivePath,
          chunk.source,
          chunk.conversationId,
          chunk.startedAt,
          chunk.updatedAt,
          chunk.contentSha256,
          chunk.chunkId,
          chunk.text,
        );
        if (chunk.vector) {
          insertVector.run(
            chunk.driveFileId,
            chunk.chunkId,
            chunk.vector.length,
            encodeVector(chunk.vector),
          );
        } else if (chunk.stored) {
          insertVector.run(chunk.driveFileId, chunk.chunkId, this.#dimensions, chunk.stored);
        }
        const fts = insertFts.run(indexBody(chunk.text), chunk.driveFileId, chunk.chunkId);
        insertFtsRow.run(fts.lastInsertRowid, chunk.driveFileId);
      }
      if (documents !== null) documents += new Set(input.chunks.map((chunk) => chunk.driveFileId)).size;
      const finished = input.next >= input.work.entries.length;
      if (!finished) {
        if (input.work.entries.length > SYNC_BATCH_ENTRIES) {
          this.#setManifest(PENDING_DONE_KEY, String(input.next));
        }
        return;
      }
      const manifest = database.prepare(`
        INSERT INTO manifest(key, value) VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `);
      manifest.run("model", this.#model);
      manifest.run("revision", this.#revision);
      manifest.run("dimensions", String(this.#dimensions));
      manifest.run("index_fingerprint", this.#indexFingerprint());
      manifest.run("generated_at", new Date().toISOString());
      database
        .prepare(
          `
          INSERT INTO cursors(key, value, updated_at) VALUES (?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
        `,
        )
        .run(SEARCH_DRIVE_CURSOR, input.work.cursor, new Date().toISOString());
      if (!input.modelAvailable) {
        this.#setManifest(VECTOR_RETRY_KEY, String(Date.now() + VECTOR_RETRY_MS));
      } else if (!this.#missingVector()) {
        // An empty follow-up must not clear the retry window while holes remain.
        database.prepare("DELETE FROM manifest WHERE key = ?").run(VECTOR_RETRY_KEY);
      }
      if (!input.embed) {
        this.#setManifest(VECTOR_MODE_KEY, "backfill");
      } else if (!this.#missingVector()) {
        this.#setManifest(VECTOR_MODE_KEY, "eager");
      }
      this.#clearPending();
    });
    commit();
    this.#documents = documents;
    this.#trackHoles(input);
    if (input.applyListing && input.work.reset) {
      this.#vectorCache = null;
      return;
    }
    // Patch the resident cache instead of dropping it: rebuilding it read the whole
    // vector table again on the next query, after every batch the daemon committed.
    const touched = new Set(input.batch.map((entry) => entry.id));
    if (input.applyListing) for (const id of input.work.removed) touched.add(id);
    this.#patchCache(
      touched,
      input.chunks.flatMap((chunk) => {
        const raw = chunk.vector ?? chunk.stored ?? null;
        if (raw === null) return [];
        return [{
          drive_file_id: chunk.driveFileId,
          drive_path: chunk.drivePath,
          source: chunk.source,
          conversation_id: chunk.conversationId,
          started_at: chunk.startedAt,
          updated_at: chunk.updatedAt,
          chunk_id: chunk.chunkId,
          raw,
        }];
      }),
    );
  }

  /** Keeps the known holes in step with a committed batch. */
  #trackHoles(input: SyncBatch): void {
    const holes = this.#holes;
    if (holes === null) return;
    if (input.applyListing && input.work.reset) {
      this.#holes = null;
      return;
    }
    const touched = new Set(input.batch.map((entry) => entry.id));
    if (input.applyListing) for (const id of input.work.removed) touched.add(id);
    for (const [key, hole] of holes) if (touched.has(hole.drive_file_id)) holes.delete(key);
    for (const chunk of input.chunks) {
      if (chunk.vector || chunk.stored) continue;
      holes.set(chunkKey(chunk.driveFileId, chunk.chunkId), {
        drive_file_id: chunk.driveFileId,
        chunk_id: chunk.chunkId,
        updated_at: chunk.updatedAt,
      });
    }
  }

  /** The next known holes in the order the SQL lookup uses: newest first, then by key. */
  #nextHoles(holes: ReadonlyMap<string, HoleKey>, limit: number): HoleKey[] {
    return [...holes.values()]
      .sort((left, right) =>
        left.updated_at !== right.updated_at
          ? (left.updated_at < right.updated_at ? 1 : -1)
          : left.drive_file_id !== right.drive_file_id
            ? (left.drive_file_id < right.drive_file_id ? -1 : 1)
            : left.chunk_id < right.chunk_id ? -1 : left.chunk_id > right.chunk_id ? 1 : 0,
      )
      .slice(0, limit);
  }

  /** Drops the cached rows of `touched` files and adds `added`. A no-op while nothing is cached. */
  #patchCache(touched: ReadonlySet<string>, fresh: NewVectorRow[]): void {
    const cache = this.#vectorCache;
    if (cache === null) return;
    const rows =
      touched.size === 0 ? cache.rows : cache.rows.filter((row) => !touched.has(row.drive_file_id));
    const packer = new VectorPacker(fresh.reduce((sum, row) => sum + rawFloats(row.raw), 0));
    const added: VectorRow[] = fresh.map(({ raw, ...row }) => ({ ...row, vector: packer.addRaw(raw) }));
    rows.push(...added);
    if (rows.length * this.#dimensions * 4 > VECTOR_CACHE_MAX_BYTES) {
      this.#vectorCache = null;
      return;
    }
    let patchBlocks = new Set([...cache.patchBlocks, ...packer.blocks]);
    if (patchBlocks.size > VECTOR_PATCH_BLOCKS_MAX) {
      let floats = 0;
      for (const row of rows) if (patchBlocks.has(row.vector.data)) floats += row.vector.length;
      const merged = new VectorPacker(floats);
      for (let index = 0; index < rows.length; index += 1) {
        const row = rows[index]!;
        if (!patchBlocks.has(row.vector.data)) continue;
        const { data, at, length } = row.vector;
        rows[index] = { ...row, vector: merged.add(data.subarray(at, at + length)) };
      }
      patchBlocks = new Set(merged.blocks);
    }
    this.#vectorCache = {
      patchBlocks,
      rows,
      keys: touched.size === 0
        ? (() => {
            for (const row of added) cache.keys.add(chunkKey(row.drive_file_id, row.chunk_id));
            return cache.keys;
          })()
        : new Set(rows.map((row) => chunkKey(row.drive_file_id, row.chunk_id))),
    };
  }

  /**
   * Builds the resident vector cache and loads the query model ahead of the first search,
   * so the first query after a daemon start does not pay for both. Errors are swallowed:
   * a later query retries the same work.
   */
  async warm(): Promise<void> {
    if (!this.#semantic || !this.#embedsQueries) return;
    ensureSearchSchema(this.#database);
    // Straight to the embedder, not the query cache: a cached answer would not start a
    // worker the idle timer has stopped. It loads while the cache builds, and is called
    // before the first await, so a service replaced meanwhile does not start it late.
    // Errors are dropped: the query path falls back to keywords and reports it.
    const model = this.#embedder === null
      ? Promise.resolve()
      : this.#embedder.embedQuery("warm up").then(() => undefined, () => undefined);
    await this.#buildVectorCache();
    await model;
  }

  #documentCount(): number {
    if (this.#documents !== null) return this.#documents;
    const count = (this.#database.prepare(DOCUMENT_COUNT_SQL).get() as CountRow).count;
    if (this.#soleWriter) this.#documents = count;
    return count;
  }

  status(): SearchStatus {
    ensureSearchSchema(this.#database);
    const documents = this.#documentCount();
    const metadata = metadataMap(this.#database);
    const cursor = this.#database
      .prepare("SELECT value FROM cursors WHERE key = ?")
      .get(SEARCH_DRIVE_CURSOR) as { value: string } | null;
    const total = Number(metadata[PENDING_TOTAL_KEY] ?? "0");
    const progress =
      PENDING_KEY in metadata && total > 0
        ? { done: Math.min(total, Number(metadata[PENDING_DONE_KEY] ?? "0") || 0), total }
        : null;
    return {
      ready: Boolean(cursor?.value) && !(PENDING_KEY in metadata),
      documents,
      ...(progress ? { progress } : {}),
      ...(cursor?.value ? { cursor: cursor.value } : {}),
      ...(metadata.generated_at ? { generatedAt: metadata.generated_at } : {}),
    };
  }

  /**
   * Fills vector holes, newest document first, and stops when `budgetMs` is spent.
   * One embed call is capped by `embedCallTimeoutMs`. A timeout or model error
   * opens the retry window and later calls return without embedding.
   */
  async backfillVectors(options: { budgetMs?: number } = {}): Promise<{
    embedded: number;
    remaining: number;
    warnings: SearchOutput["warnings"];
  }> {
    if (!this.#semantic || this.#embedder === null) {
      return { embedded: 0, remaining: 0, warnings: [] };
    }
    ensureSearchSchema(this.#database);
    if (this.#holes?.size === 0) return { embedded: 0, remaining: 0, warnings: [] };
    this.#dropStaleRetryWindow();
    const retryAfter = Number(metadataMap(this.#database)[VECTOR_RETRY_KEY] ?? "0");
    if (Date.now() < retryAfter) {
      return { embedded: 0, remaining: this.#countMissingVectors(), warnings: [] };
    }
    const deadline = options.budgetMs === undefined ? Infinity : Date.now() + options.budgetMs;
    const warnings: SearchOutput["warnings"] = [];
    let embedded = 0;
    // Pick the holes by key only, then read text for one small batch at a time. Selecting
    // text in the ordered query sorted every missing chunk's text and blocked the daemon
    // for half a second per batch of eight, five seconds when cold.
    const missing = this.#database.prepare(
      `
      SELECT c.drive_file_id, c.chunk_id
      FROM search_chunks c
      LEFT JOIN search_vectors v
        ON v.drive_file_id = c.drive_file_id AND v.chunk_id = c.chunk_id
      WHERE v.chunk_id IS NULL
      ORDER BY c.updated_at DESC, c.drive_file_id ASC, c.chunk_id ASC
      LIMIT ?
    `,
    );
    const textOf = this.#database.prepare(
      "SELECT text FROM search_chunks WHERE drive_file_id = ? AND chunk_id = ?",
    );
    let queue: Array<{ drive_file_id: string; chunk_id: string }> = [];
    while (true) {
      if (queue.length === 0) {
        queue = this.#holes !== null
          ? this.#nextHoles(this.#holes, BACKFILL_KEY_BATCH)
          : missing.all(BACKFILL_KEY_BATCH) as Array<{ drive_file_id: string; chunk_id: string }>;
        if (queue.length === 0) {
          // Nothing left to fill: from now on commits report new holes, so no scan is needed.
          this.#holes ??= new Map();
          return { embedded, remaining: 0, warnings };
        }
      }
      const batch = queue.splice(0, BACKFILL_CHUNK_BATCH).flatMap((key) => {
        const row = textOf.get(key.drive_file_id, key.chunk_id) as { text: string } | null;
        if (!row) this.#holes?.delete(chunkKey(key.drive_file_id, key.chunk_id));
        return row ? [{ ...key, text: row.text }] : [];
      });
      if (batch.length === 0) break;
      let vectors: number[][];
      try {
        vectors = await this.#embedPassagesLimited(batch.map((row) => row.text));
        if (vectors.length !== batch.length) {
          throw new Error("Embedding model returned the wrong number of vectors");
        }
      } catch (error) {
        addWarning(warnings, keywordFallback);
        const wait = isModelDownloadError(error) ? MODEL_DOWNLOAD_RETRY_MS : VECTOR_RETRY_MS;
        this.#setManifest(VECTOR_RETRY_KEY, String(Date.now() + wait));
        return { embedded, remaining: this.#countMissingVectors(), warnings };
      }
      this.#writeVectors(batch, vectors);
      embedded += batch.length;
      if (Date.now() >= deadline) break;
    }
    return { embedded, remaining: this.#countMissingVectors(), warnings };
  }

  #dropStaleRetryWindow(): void {
    if (metadataMap(this.#database)[VECTOR_RETRY_EPOCH_KEY] === VECTOR_RETRY_EPOCH) return;
    this.#database.prepare("DELETE FROM manifest WHERE key = ?").run(VECTOR_RETRY_KEY);
    this.#setManifest(VECTOR_RETRY_EPOCH_KEY, VECTOR_RETRY_EPOCH);
  }

  #countMissingVectors(): number {
    if (this.#holes !== null) return this.#holes.size;
    const row = this.#database
      .prepare(
        `
        SELECT COUNT(*) AS count
        FROM search_chunks c
        LEFT JOIN search_vectors v
          ON v.drive_file_id = c.drive_file_id AND v.chunk_id = c.chunk_id
        WHERE v.chunk_id IS NULL
      `,
      )
      .get() as CountRow;
    return row.count;
  }

  #writeVectors(
    batch: Array<{ drive_file_id: string; chunk_id: string }>,
    vectors: number[][],
  ): void {
    const database = this.#database;
    this.#writeEpoch += 1;
    const write = database.transaction(() => {
      const insert = database.prepare(
        `
        INSERT INTO search_vectors(drive_file_id, chunk_id, dimensions, vector)
        VALUES (?, ?, ?, ?)
      `,
      );
      for (let index = 0; index < batch.length; index += 1) {
        const row = batch[index];
        const vector = vectors[index];
        if (!row || !vector) continue;
        insert.run(row.drive_file_id, row.chunk_id, vector.length, encodeVector(vector));
      }
    });
    write();
    if (this.#holes !== null) {
      for (let index = 0; index < batch.length; index += 1) {
        const row = batch[index];
        if (row && vectors[index]) this.#holes.delete(chunkKey(row.drive_file_id, row.chunk_id));
      }
    }
    if (this.#vectorCache === null) return;
    const meta = database.prepare(
      `SELECT drive_path, source, conversation_id, started_at, updated_at
       FROM search_chunks WHERE drive_file_id = ? AND chunk_id = ?`,
    );
    const added: NewVectorRow[] = [];
    batch.forEach((row, index) => {
      const vector = vectors[index];
      const found = vector
        ? (meta.get(row.drive_file_id, row.chunk_id) as Omit<ChunkMeta, "drive_file_id"> | null)
        : null;
      if (!vector || !found) return;
      added.push({ ...found, drive_file_id: row.drive_file_id, chunk_id: row.chunk_id, raw: vector });
    });
    this.#patchCache(new Set(), added);
  }

  /**
   * Rank the local index, then add hits from other devices' sessions through Drive
   * full-text search. It never syncs the index; the daemon refreshes that itself.
   * MCP search_sessions and the HTTP search route use this.
   */
  async query(input: {
    query: string;
    limit: number;
    sources?: string[];
    since?: string;
    until?: string;
    /** 只查本地索引，不同 Drive 要远端补充（自动补全这类要快的场景用）；缺省照旧问远端。 */
    remote?: boolean;
  }): Promise<SearchOutput> {
    const ready = this.status().ready;
    const warnings: SearchOutput["warnings"] = [];
    const local = await this.#rank(input, ready ? "fresh" : "stale", warnings);
    return input.remote === false ? local : this.#withRemote(input, local);
  }

  async search(input: {
    query: string;
    limit: number;
    sources?: string[];
    since?: string;
    until?: string;
  }): Promise<SearchOutput> {
    let indexStatus: SearchOutput["indexStatus"] = "fresh";
    const warnings: SearchOutput["warnings"] = [];
    // A ready index is maintained by the daemon's own tick. Syncing here only made the
    // user wait up to three seconds for work that was already done.
    if (this.status().ready) {
      // nothing to do
    } else {
      try {
        const synced = await this.sync({ budgetMs: 3000, embed: false });
        warnings.push(...synced.warnings);
        if (!synced.done) {
          indexStatus = "stale";
          addWarning(warnings, staleIndex);
        }
      } catch {
        indexStatus = "stale";
        addWarning(warnings, staleIndex);
      }
    }
    const local = await this.#rank(input, indexStatus, warnings);
    return this.#withRemote(input, local);
  }

  /** Other devices keep their sessions on Drive; ask Drive instead of indexing them here. */
  async #withRemote(
    input: {
      query: string;
      limit: number;
      sources?: string[];
      since?: string;
      until?: string;
    },
    local: SearchOutput,
  ): Promise<SearchOutput> {
    const drive = this.#drive;
    if (!this.#scope || !drive.searchText) return local;
    // The local index already fills the page. Asking Drive anyway cost five seconds per
    // query and could not change the answer: the remote hits only fill leftover slots.
    if (local.results.length >= input.limit) return local;
    const terms = queryTerms(input.query);
    if (terms.length === 0) return local;
    const rangeInput: { since?: string; until?: string } = {};
    if (input.since) rangeInput.since = input.since;
    if (input.until) rangeInput.until = input.until;
    const range = parseSearchRange(rangeInput);
    const own = this.#scope();
    const wanted = Math.min(REMOTE_HITS, input.limit - local.results.length);
    let found: Array<SearchOutput["results"][number] | null> = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const hits = await Promise.race([
        drive.searchText({
          text: input.query,
          prefix: "inbox/",
          limit: wanted * 2,
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Drive search timed out")), REMOTE_SEARCH_TIMEOUT_MS);
        }),
      ]);
      // Downloads run together: one at a time made the whole query wait on Drive once per
      // candidate, which is seconds each.
      found = (
        await Promise.all(
          hits
            .filter((hit) => !inScope(hit.path, own) && hit.path.endsWith(".md"))
            .slice(0, wanted)
            .map(async (hit) => {
              try {
                const markdown = Buffer.from((await drive.read(hit.id)).bytes).toString("utf8");
                const meta = parseFrontmatter(markdown);
                if (input.sources?.length && !input.sources.includes(meta.source)) return null;
                if (!updatedAtInRange(meta.updatedAt, range)) return null;
                return {
                  score: 0,
                  source: meta.source,
                  conversationId: meta.conversationId,
                  startedAt: meta.startedAt,
                  updatedAt: meta.updatedAt,
                  excerpt: excerptAround(markdown, terms),
                  device: deviceOfInboxPath(hit.path),
                  driveFileId: hit.id,
                };
              } catch {
                return null;
              }
            }),
        )
      ).filter((hit) => hit !== null);
    } catch {
      const warnings = [...local.warnings];
      addWarning(warnings, remoteUnavailable);
      return { ...local, warnings };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    const known = new Set(local.results.map((r) => `${r.source}:${r.conversationId}`));
    const remote = found.filter(
      (hit): hit is SearchOutput["results"][number] =>
        hit !== null && !known.has(`${hit.source}:${hit.conversationId}`),
    );
    if (remote.length === 0) return local;
    const slots = Math.min(
      remote.length,
      Math.max(Math.floor(input.limit / 2), input.limit - local.results.length),
    );
    return {
      ...local,
      results: [...local.results.slice(0, input.limit - slots), ...remote.slice(0, slots)],
    };
  }

  async #rank(
    input: {
      query: string;
      limit: number;
      sources?: string[];
      since?: string;
      until?: string;
    },
    indexStatus: SearchOutput["indexStatus"],
    warnings: SearchOutput["warnings"],
  ): Promise<SearchOutput> {
    const rangeInput: { since?: string; until?: string } = {};
    if (input.since !== undefined && input.since.length > 0) rangeInput.since = input.since;
    if (input.until !== undefined && input.until.length > 0) rangeInput.until = input.until;
    const range = parseSearchRange(rangeInput);
    ensureSearchSchema(this.#database);
    // Two candidate sets instead of one full table scan.
    //
    // Semantic ranking only has vectors to compare: they come from the resident cache
    // (#vectorRows), decoded once and reused until the next write. Keyword ranking brings
    // its own shortlist (`keywordScores` keeps the bm25 leaders), and only those rows need
    // metadata — they are the chunks this device has not embedded yet.
    //
    // Chunk text is never part of this: a full library carries far more text than the
    // page it returns, and stage 2 fetches it for the winners only.
    const cached = this.#semantic && this.#embedsQueries ? this.#vectorRows() : null;
    const withVector: RankRow[] = cached ? cached.rows : [];
    // One bm25 pass feeds both the scores and the shortlist of chunks still waiting for a
    // vector; running the same match twice cost about a second per query.
    const keywordRows = keywordHits(this.#database, input.query);
    const lexical = keywordScoresFrom(keywordRows);
    const rows: RankRow[] = [...withVector];
    if (keywordRows.length > 0) {
      const wanted = keywordRows.filter(
        (hit) => cached === null || !cached.keys.has(chunkKey(hit.drive_file_id, hit.chunk_id)),
      );
      if (wanted.length > 0) {
        const selectOne = this.#database.prepare(
          `
          SELECT drive_file_id, drive_path, source, conversation_id,
                 started_at, updated_at, chunk_id
          FROM search_chunks
          WHERE drive_file_id = ? AND chunk_id = ?
        `,
        );
        for (const hit of wanted) {
          const row = selectOne.get(hit.drive_file_id, hit.chunk_id) as RankRow | null;
          if (row) rows.push({ ...row, vector: null });
        }
      }
    }

    let queryVector: number[] | null = null;
    if (this.#semantic && !this.#embedsQueries) {
      addWarning(warnings, keywordFallback);
    } else if (this.#semantic && rows.some((row) => row.vector !== null)) {
      try {
        queryVector = await this.#embedQuery(input.query);
      } catch {
        addWarning(warnings, keywordFallback);
      }
    } else if (this.#semantic && rows.length > 0) {
      addWarning(warnings, keywordFallback);
    }
    const query = queryVector === null ? null : Float32Array.from(queryVector);
    const searchMode: SearchOutput["searchMode"] = queryVector
      ? "semantic"
      : "keyword";
    const keywordRank = new Map<string, number>();
    keywordRows.forEach((hit, index) => {
      const key = chunkKey(hit.drive_file_id, hit.chunk_id);
      if (!keywordRank.has(key)) keywordRank.set(key, index);
    });
    const candidates = rows
      .filter(
        (row) =>
          (!input.sources?.length || input.sources.includes(row.source)) &&
          updatedAtInRange(row.updated_at, range),
      )
      .map((row) => {
        const key = chunkKey(row.drive_file_id, row.chunk_id);
        const keyword = lexical.get(key) ?? 0;
        const semantic = query !== null && row.vector !== null ? dot(query, row.vector) : null;
        return { row, key, keyword, semantic };
      })
      .filter((item) => queryVector !== null || item.keyword > 0);
    const semanticRank = new Map<string, number>();
    candidates
      .filter((item) => item.semantic !== null)
      .sort((left, right) => (right.semantic as number) - (left.semantic as number))
      .forEach((item, index) => semanticRank.set(item.key, index));
    const scored = candidates.map(({ row, key, keyword, semantic }) => {
      // Shown to the user as relevance; ordering uses `fused` below.
      const score = query !== null ? (semantic ?? 0) * 0.85 + keyword * 0.15 : keyword;
      return {
        score: Number(score.toFixed(6)),
        fused: this.#fusion === "rrf" ? reciprocalRankFusion(semanticRank.get(key), keywordRank.get(key)) : score,
        source: row.source,
        conversationId: row.conversation_id,
        startedAt: row.started_at,
        updatedAt: row.updated_at,
        excerpt: "",
        fileId: row.drive_file_id,
        chunkId: row.chunk_id,
      };
    });
    const deduplicated = new Map<string, RankedHit & { fused: number }>();
    for (const result of scored) {
      const key = `${result.source}:${result.conversationId}`;
      const previous = deduplicated.get(key);
      if (!previous || result.fused > previous.fused) deduplicated.set(key, result);
    }
    const ranked = [...deduplicated.values()].sort(
      (left, right) =>
        right.fused - left.fused ||
        right.score - left.score ||
        right.updatedAt.localeCompare(left.updatedAt),
    );
    // Only the page actually returned needs text; fetching it for every candidate is the
    // cost this split exists to avoid.
    const page = ranked.slice(0, input.limit);
    const terms = queryTerms(input.query);
    for (const result of page) {
      if (result.fileId !== undefined && result.chunkId !== undefined) {
        result.excerpt = this.#excerpt(result.fileId, result.chunkId, terms);
      }
    }
    return {
      query: input.query,
      indexStatus,
      searchMode,
      results: page.map(({ fileId: _fileId, chunkId: _chunkId, fused: _fused, ...rest }) => rest),
      warnings,
    };
  }

  /** A one-line preview of the chunk around the first query term, without the file header. */
  #excerpt(fileId: string, chunkId: string, terms: readonly string[]): string {
    const row = this.#database
      .prepare(
        "SELECT text FROM search_chunks WHERE drive_file_id = ? AND chunk_id = ?",
      )
      .get(fileId, chunkId) as { text: string } | null;
    return excerptAround(row?.text ?? "", terms);
  }

  /**
   * Query embeddings, most recent last.
   *
   * Running the model again for the same words was the bulk of a repeat search: typing
   * a term, changing the source filter, then searching again all re-ran the same
   * inference. A small cache covers that without holding much memory.
   */
  #queryVectors = new Map<string, number[]>();

  async #embedQuery(text: string): Promise<number[]> {
    const embedder = this.#embedder;
    if (!embedder) throw new Error("Embedding model is unavailable");
    const key = clampEmbedText(text, this.#maxChars);
    const cached = this.#queryVectors.get(key);
    if (cached) {
      // Refresh recency so a term in active use is not evicted first.
      this.#queryVectors.delete(key);
      this.#queryVectors.set(key, cached);
      return cached;
    }
    const vector = await embedder.embedQuery(key);
    this.#queryVectors.set(key, vector);
    if (this.#queryVectors.size > QUERY_VECTOR_CACHE) {
      const oldest = this.#queryVectors.keys().next().value;
      if (oldest !== undefined) this.#queryVectors.delete(oldest);
    }
    return vector;
  }

  async #embedPassagesLimited(texts: string[]): Promise<number[][]> {
    const embedder = this.#embedder;
    if (!embedder) throw new Error("Embedding model is unavailable");
    const clamped = texts.map((text) => clampEmbedText(text, this.#maxChars));
    const pending = embedder.embedPassages(clamped);
    void pending.catch(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        pending,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            embedder.reset?.();
            reject(new Error("Embedding model timed out"));
          }, this.#embedCallTimeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async #embedBatched(texts: string[]): Promise<number[][]> {
    const embedder = this.#embedder;
    if (!embedder) throw new Error("Embedding model is unavailable");
    const clamped = texts.map((text) => clampEmbedText(text, this.#maxChars));
    const vectors: number[][] = [];
    for (const batch of splitEmbedBatches(clamped, this.#batchSize)) {
      vectors.push(...(await embedder.embedPassages(batch)));
    }
    return vectors;
  }
}
