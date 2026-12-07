import { Database } from "bun:sqlite";
import { heapStats } from "bun:jsc";
import { describe, expect, it } from "bun:test";

import type { Embedder } from "../../src/search/embedder.js";
import { SearchService } from "../../src/search/search-service.js";
import { MemoryDrive } from "./memory-drive.js";

/** Texts mentioning "kiwi" point one way, everything else another, so semantic hits are checkable. */
const embedder: Embedder = {
  model: "fast",
  revision: "v1",
  dimensions: 2,
  embedQuery: (text) => Promise.resolve(text.includes("kiwi") ? [1, 0] : [0, 1]),
  embedPassages: (texts) => Promise.resolve(texts.map((text) => (text.includes("kiwi") ? [1, 0] : [0, 1]))),
};

function markdown(id: string, body: string): Uint8Array {
  return new TextEncoder().encode(`---
source: codex
conversation_id: ${id}
started_at: 2026-07-18T01:00:00.000Z
updated_at: 2026-07-18T02:00:00.000Z
content_sha256: ${"a".repeat(64)}
---
## User
${body}
`);
}

/** Counts full reads of the vector table: the cost a resident cache exists to avoid. */
function countingDatabase(): { database: Database; fullReads: () => number } {
  const database = new Database(":memory:");
  let reads = 0;
  const prepare = database.prepare.bind(database);
  database.prepare = ((sql: string) => {
    // A one-shot read, or the first statement of a paged warm-up build.
    if (/SELECT (rowid, )?drive_file_id, chunk_id, vector FROM search_vectors(\s*$| WHERE rowid > \?)/u.test(sql.trim())) reads += 1;
    return prepare(sql);
  }) as typeof database.prepare;
  return { database, fullReads: () => reads };
}

async function put(drive: MemoryDrive, name: string, body: string): Promise<void> {
  await drive.upsert({ path: `inbox/mac/${name}.md`, bytes: markdown(name, body), mimeType: "text/markdown" });
}

/** Live ArrayBuffers after a full collection. */
function arrayBuffers(): number {
  Bun.gc(true);
  return heapStats().objectTypeCounts.ArrayBuffer ?? 0;
}

describe("resident vector cache", () => {
  // Every GC sweeps each ArrayBuffer once; one buffer per vector (100 thousand on a real
  // library) made garbage collection most of the daemon's idle CPU.
  it("packs vectors into a few shared buffers instead of one per vector", async () => {
    const drive = new MemoryDrive();
    for (let index = 0; index < 1500; index += 1) await put(drive, `doc${index}`, index % 2 ? "kiwi orchard" : "plain notes");
    const search = new SearchService({ drive, embedder, database: new Database(":memory:") });
    await search.sync();
    const before = arrayBuffers();
    await search.warm();
    expect(arrayBuffers() - before).toBeLessThan(20);

    for (let index = 0; index < 100; index += 1) {
      await put(drive, `late${index}`, "kiwi late");
      await search.sync();
    }
    expect(arrayBuffers() - before).toBeLessThan(20);
    const found = await search.query({ query: "kiwi", limit: 3, remote: false });
    expect(found.searchMode).toBe("semantic");
    expect(found.results.length).toBe(3);
  });

  it("is patched, not reread, when the daemon commits new documents", async () => {
    const drive = new MemoryDrive();
    await put(drive, "a", "plain notes");
    const { database, fullReads } = countingDatabase();
    const search = new SearchService({ drive, embedder, database });
    await search.sync();
    await search.warm();
    expect(fullReads()).toBe(1);

    await put(drive, "b", "kiwi orchard");
    await search.sync();
    const found = await search.query({ query: "kiwi", limit: 1, remote: false });
    expect(found.results[0]?.conversationId).toBe("b");
    expect(fullReads()).toBe(1);
  });

  it("is patched when backfill fills vectors left out of a text-only sync", async () => {
    const drive = new MemoryDrive();
    await put(drive, "a", "plain notes");
    const { database, fullReads } = countingDatabase();
    const search = new SearchService({ drive, embedder, database });
    await search.sync();
    await search.warm();

    await put(drive, "b", "kiwi orchard");
    await search.sync({ embed: false });
    const filled = await search.backfillVectors();
    expect(filled.embedded).toBeGreaterThan(0);
    const found = await search.query({ query: "kiwi", limit: 1, remote: false });
    expect(found.searchMode).toBe("semantic");
    expect(found.results[0]?.conversationId).toBe("b");
    expect(fullReads()).toBe(1);
  });

  it("drops a warm-up build that a commit made stale", async () => {
    const drive = new MemoryDrive();
    await put(drive, "a", "plain notes");
    const { database } = countingDatabase();
    const search = new SearchService({ drive, embedder, database });
    await search.sync();
    const warming = search.warm();
    await put(drive, "b", "kiwi orchard");
    await search.sync();
    await warming;
    const found = await search.query({ query: "kiwi", limit: 1, remote: false });
    expect(found.searchMode).toBe("semantic");
    expect(found.results[0]?.conversationId).toBe("b");
  });

  it("stops scanning for holes once backfill has filled them, until a text-only sync adds one", async () => {
    const drive = new MemoryDrive();
    await put(drive, "a", "plain notes");
    const database = new Database(":memory:");
    let holeScans = 0;
    const prepare = database.prepare.bind(database);
    database.prepare = ((sql: string) => {
      const statement = prepare(sql);
      if (!/LEFT JOIN search_vectors/u.test(sql)) return statement;
      // Count runs, not preparations: a prepared statement that never runs costs nothing.
      for (const method of ["all", "get"] as const) {
        const run = statement[method].bind(statement) as (...args: unknown[]) => unknown;
        (statement as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => {
          holeScans += 1;
          return run(...args);
        };
      }
      return statement;
    }) as typeof database.prepare;
    const search = new SearchService({ drive, embedder, database });
    await search.sync({ embed: false });
    expect((await search.backfillVectors()).embedded).toBeGreaterThan(0);
    await search.backfillVectors();
    const scansWhenFull = holeScans;
    expect(await search.backfillVectors()).toEqual({ embedded: 0, remaining: 0, warnings: [] });
    await search.sync({ embed: false });
    expect(holeScans).toBe(scansWhenFull);

    await put(drive, "b", "kiwi orchard");
    await search.sync({ embed: false });
    expect((await search.backfillVectors()).embedded).toBeGreaterThan(0);
    const found = await search.query({ query: "kiwi", limit: 1, remote: false });
    expect(found.searchMode).toBe("semantic");
    expect(found.results[0]?.conversationId).toBe("b");
  });

  it("counts documents of an index built before search_files, and files without chunks not at all", async () => {
    const drive = new MemoryDrive();
    await put(drive, "a", "plain notes");
    await put(drive, "b", "kiwi orchard");
    const database = new Database(":memory:");
    const first = new SearchService({ drive, embedder, database });
    expect((await first.sync()).documents).toBe(2);
    // An older index: chunks without search_files rows, plus a file row with no chunks.
    database.exec("DELETE FROM search_files");
    database.exec("DELETE FROM manifest WHERE key = 'search_files_v1'");
    database.exec("INSERT INTO search_files(drive_file_id, drive_path, md5) VALUES ('empty', 'inbox/mac/empty.md', 'x')");
    const reopened = new SearchService({ drive, embedder, database });
    expect(reopened.status().documents).toBe(2);
    const rows = database.prepare("SELECT drive_path, md5 FROM search_files ORDER BY drive_path").all();
    expect(rows).toEqual([
      { drive_path: "inbox/mac/a.md", md5: "" },
      { drive_path: "inbox/mac/b.md", md5: "" },
      { drive_path: "inbox/mac/empty.md", md5: "x" },
    ]);
  });

  it("keeps the document count from commits, counting in SQLite only once", async () => {
    const drive = new MemoryDrive();
    await put(drive, "a", "plain notes");
    await put(drive, "b", "kiwi orchard");
    const database = new Database(":memory:");
    let counts = 0;
    const prepare = database.prepare.bind(database);
    database.prepare = ((sql: string) => {
      if (/FROM search_files f/u.test(sql)) counts += 1;
      return prepare(sql);
    }) as typeof database.prepare;
    const truth = () =>
      (prepare("SELECT COUNT(DISTINCT drive_file_id) AS count FROM search_chunks").get() as { count: number }).count;
    const search = new SearchService({ drive, embedder, database, soleWriter: true });
    expect(search.status().documents).toBe(0);
    expect((await search.sync()).documents).toBe(2);

    await put(drive, "a", "plain notes, rewritten");
    await put(drive, "c", "third");
    await search.sync();
    expect(search.status().documents).toBe(3);
    const id = drive.list({ prefix: "inbox/" }).find((entry) => entry.path.endsWith("b.md"))!.id;
    drive.trash(id);
    expect((await search.sync()).documents).toBe(2);
    expect(search.status().documents).toBe(truth());
    expect(counts).toBe(1);
  });

  it("asks SQLite each time when another connection may write the index", async () => {
    const drive = new MemoryDrive();
    await put(drive, "a", "plain notes");
    const database = new Database(":memory:");
    const writer = new SearchService({ drive, embedder, database, soleWriter: true });
    const reader = new SearchService({ drive, embedder, database });
    expect(reader.status().documents).toBe(0);
    await writer.sync();
    expect(reader.status().documents).toBe(1);
  });

  it("drops a removed document from the cache", async () => {
    const drive = new MemoryDrive();
    await put(drive, "a", "plain notes");
    await put(drive, "b", "kiwi orchard");
    const { database } = countingDatabase();
    const search = new SearchService({ drive, embedder, database });
    await search.sync();
    await search.warm();
    const id = drive.list({ prefix: "inbox/" }).find((entry) => entry.path.endsWith("b.md"))!.id;
    drive.trash(id);
    await search.sync();
    const found = await search.query({ query: "kiwi", limit: 5, remote: false });
    expect(found.results.map((hit) => hit.conversationId)).not.toContain("b");
  });

  it("is never loaded by a reader that cannot embed a query (the MCP server)", async () => {
    const drive = new MemoryDrive();
    await put(drive, "a", "plain notes");
    await put(drive, "b", "kiwi orchard");
    const { database, fullReads } = countingDatabase();
    // The daemon writes text and vectors into the shared index.
    await new SearchService({ drive, embedder, database }).sync();
    const before = fullReads();

    let queries = 0;
    const reader = new SearchService({
      drive,
      embedder: {
        ...embedder,
        embedQuery: () => {
          queries += 1;
          return Promise.reject(new Error("the daemon owns the model"));
        },
      },
      database,
      queryVectors: false,
    });
    await reader.warm();
    const found = await reader.query({ query: "kiwi", limit: 5, remote: false });
    expect(found.searchMode).toBe("keyword");
    expect(found.results.map((hit) => hit.conversationId)).toEqual(["b"]);
    expect(found.warnings.length).toBeGreaterThan(0);
    expect(fullReads()).toBe(before);
    expect(queries).toBe(0);
  });
});
