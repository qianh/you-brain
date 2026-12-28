import { stat } from "node:fs/promises";
import { dirname, join } from "node:path";

import { applyCaptureRedaction } from "../capture/redact.js";
import type { NormalizedSession, SessionSource } from "../domain/session.js";
import { allowCapturePath } from "./filter.js";
import { almaAdapter, parseAlmaSession } from "./alma.js";
import { parseClaudeSession } from "./claude.js";
import { parseCodexSession } from "./codex.js";
import { parseCursorSession } from "./cursor.js";
import { parseGeminiSession } from "./gemini.js";
import { globFiles } from "./glob.js";
import { parseGrokSession } from "./grok.js";
import { dshAdapter, dshSessionsRoot, parseDshSession } from "./dsh.js";
import { parseGrokBotBlob, grokBotAdapter } from "./grok-bot.js";
import { parsePiSession } from "./pi.js";
import { getAdapter } from "./registry.js";
import { parseT3Session } from "./t3.js";
import { parseZcodeSession } from "./zcode.js";
import type {
  AdapterOptions,
  AdapterResult,
  DiscoveryOptions,
  DiscoveryResult,
  DiscoveryStatus,
} from "./types.js";

export { almaAdapter, parseAlmaSession };
export { parseAlmaPath } from "./alma.js";
export { almaCaptureRoots, almaSessionsRoot, standaloneAlmaRoots } from "../harness/alma-data.js";
export { parseClaudeSession, claudeAdapter } from "./claude.js";
export { parseCodexSession, codexAdapter } from "./codex.js";
export { parseCursorSession, cursorAdapter } from "./cursor.js";
export { parseGeminiSession, geminiAdapter } from "./gemini.js";
export { parseGrokSession, grokAdapter } from "./grok.js";
export {
  parseGrokBotBlob,
  grokBotAdapter,
  grokBotPersistenceRoot,
  grokBotTurns,
  readGrokBotTranscripts,
  type GrokBotTurn,
} from "./grok-bot.js";
export { parsePiSession, piAdapter } from "./pi.js";
export { parseT3Session, t3Adapter, isImportedThread, parseT3Path } from "./t3.js";
export { parseZcodeSession, zcodeAdapter, parseZcodePath } from "./zcode.js";
export { dshAdapter, dshSessionsRoot, parseDshSession };
export {
  clearContinuationIndex,
  continuationByPrefix,
  messagePrefixHash,
  rememberContinuation,
  resolveContinuation,
  DEFAULT_CONTINUATION_PREFIX_TURNS,
} from "./continuation.js";
export {
  continuationOf,
  getAdapter,
  listAdapters,
  registerAdapter,
  unregisterAdapter,
} from "./registry.js";
export { isConversation, isInjectedPrompt } from "./conversation.js";
export { allowCapturePath, captureSourceFilters, globToRegExp } from "./filter.js";
export type { CapturePathFilter } from "./filter.js";
export {
  adapterOptions,
  resolveCaptureOptions,
  DEFAULT_TOOL_CALL_MAX_CHARS,
} from "./types.js";
export type {
  AdapterOptions,
  AdapterResult,
  CaptureOptions,
  DiscoveryOptions,
  DiscoveryResult,
  DiscoveryStatus,
  ResolvedCaptureOptions,
  SourceAdapter,
  SourceFile,
} from "./types.js";

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

const emptyStatus = (): DiscoveryStatus => ({
  discovered: 0,
  captured: 0,
  skippedSubagents: 0,
  skippedNoise: 0,
  malformed: 0,
  errors: 0,
});
async function incrementalFiles(
  paths: string[] | Promise<string[]>,
  modifiedAfter: string | undefined,
  includePaths: Set<string>,
  sourcePath: (path: string) => string = (path) => path,
): Promise<string[]> {
  const listed = await paths;
  if (!modifiedAfter) return listed;
  const candidates = await Promise.all(
    listed.map(async (path) => {
      if (includePaths.has(path) || includePaths.has(sourcePath(path)))
        return path;
      try {
        // A row-backed path (`<database>#<row>`) is stamped by its database file.
        const at = path.indexOf("#");
        return (await stat(at > 0 ? path.slice(0, at) : path)).mtime.toISOString() > modifiedAfter
          ? path
          : null;
      } catch {
        return path;
      }
    }),
  );
  return candidates.filter((path): path is string => path !== null);
}

/**
 * One path per live row for a database-backed source. T3 and ZCode keep every
 * transcript in one SQLite database, so the unit of work is a row, not a file:
 * `<database>#<rowId>`. The adapter owns the listing; this only collects it.
 */
async function rowPaths(source: SessionSource, roots: string[]): Promise<string[]> {
  const adapter = getAdapter(source);
  if (!adapter) return [];
  const paths: string[] = [];
  for await (const file of adapter.discover(roots)) paths.push(file.path);
  return paths;
}

export async function discoverSessions(
  options: DiscoveryOptions,
): Promise<DiscoveryResult> {
  const status = {
    claude: emptyStatus(),
    codex: emptyStatus(),
    grok: emptyStatus(),
    cursor: emptyStatus(),
    gemini: emptyStatus(),
    pi: emptyStatus(),
    t3: emptyStatus(),
    zcode: emptyStatus(),
    grokBot: emptyStatus(),
    dsh: emptyStatus(),
    alma: emptyStatus(),
    deck: emptyStatus(),
  };
  const output: DiscoveryResult = {
    sessions: [],
    skippedSubagents: 0,
    skippedNoise: 0,
    malformed: 0,
    warnings: [],
    status,
  };
  const parserOptions = {
    device: options.device,
    includeSubagents: options.includeSubagents,
    ...(options.keepToolCalls !== undefined ? { keepToolCalls: options.keepToolCalls } : {}),
    ...(options.toolCallMaxChars !== undefined
      ? { toolCallMaxChars: options.toolCallMaxChars }
      : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  };
  const stopped = (): boolean => options.signal?.aborted === true;
  const includePaths = new Set(options.includePaths ?? []);
  const visible = (source: SessionSource, paths: string[]): string[] => {
    const filter = options.sourceFilters?.[source];
    if (!filter) return paths;
    return paths.filter((path) => allowCapturePath(path, filter.include, filter.exclude));
  };
  const work: Array<{
    name: keyof typeof status;
    stamp?: string;
    path: string;
    parse: () => Promise<AdapterResult>;
  }> = [];

  if (!stopped() && options.sources.includes("claude-code")) {
    const paths = visible(
      "claude-code",
      await incrementalFiles(
        await globFiles(
          options.paths.claude.map((root) => join(root, "**", "*.jsonl")),
          options.signal,
        ),
        options.modifiedAfter?.["claude-code"],
        includePaths,
      ),
    );
    status.claude.discovered = paths.length;
    work.push(
      ...paths.map((path) => ({
        name: "claude" as const,
        path,
        parse: () => parseClaudeSession(path, parserOptions),
      })),
    );
  }
  if (!stopped() && options.sources.includes("codex")) {
    const paths = visible(
      "codex",
      await incrementalFiles(
        await globFiles(
          options.paths.codex.map((root) => join(root, "**", "rollout-*.jsonl")),
          options.signal,
        ),
        options.modifiedAfter?.codex,
        includePaths,
      ),
    );
    status.codex.discovered = paths.length;
    work.push(
      ...paths.map((path) => ({
        name: "codex" as const,
        path,
        parse: () => parseCodexSession(path, parserOptions),
      })),
    );
  }
  if (!stopped() && options.sources.includes("grok-build")) {
    const histories = visible(
      "grok-build",
      await incrementalFiles(
        await globFiles(
          options.paths.grok.map((root) =>
            join(root, "**", "chat_history.jsonl"),
          ),
          options.signal,
        ),
        options.modifiedAfter?.["grok-build"],
        includePaths,
        dirname,
      ),
    );
    status.grok.discovered = histories.length;
    work.push(
      ...histories.map((path) => ({
        name: "grok" as const,
        path: dirname(path),
        parse: () => parseGrokSession(dirname(path), parserOptions),
      })),
    );
  }
  if (!stopped() && options.sources.includes("cursor")) {
    const paths = visible(
      "cursor",
      await incrementalFiles(
        await globFiles(
          options.paths.cursor.map((root) =>
            join(root, "**", "agent-transcripts", "*", "*.jsonl"),
          ),
          options.signal,
        ),
        options.modifiedAfter?.cursor,
        includePaths,
      ),
    );
    status.cursor.discovered = paths.length;
    work.push(
      ...paths.map((path) => ({
        name: "cursor" as const,
        path,
        parse: () => parseCursorSession(path, parserOptions),
      })),
    );
  }
  if (!stopped() && options.sources.includes("gemini-cli")) {
    const paths = visible(
      "gemini-cli",
      await incrementalFiles(
        await globFiles(
          (options.paths.gemini ?? []).map((root) =>
            join(root, "**", "chats", "session-*.json"),
          ),
          options.signal,
        ),
        options.modifiedAfter?.["gemini-cli"],
        includePaths,
      ),
    );
    status.gemini.discovered = paths.length;
    work.push(
      ...paths.map((path) => ({
        name: "gemini" as const,
        path,
        parse: () => parseGeminiSession(path, parserOptions),
      })),
    );
  }
  if (!stopped() && options.sources.includes("pi")) {
    const paths = visible(
      "pi",
      await incrementalFiles(
        await globFiles(
          (options.paths.pi ?? []).map((root) => join(root, "**", "*.jsonl")),
          options.signal,
        ),
        options.modifiedAfter?.pi,
        includePaths,
      ),
    );
    status.pi.discovered = paths.length;
    work.push(
      ...paths.map((path) => ({
        name: "pi" as const,
        path,
        parse: () => parsePiSession(path, parserOptions),
      })),
    );
  }
  if (!stopped() && options.sources.includes("t3-code")) {
    // T3 lists its own threads: one row per session, not one file per directory.
    const paths = visible(
      "t3-code",
      await incrementalFiles(
        await rowPaths("t3-code", options.paths.t3 ?? []),
        options.modifiedAfter?.["t3-code"],
        includePaths,
      ),
    );
    status.t3.discovered = paths.length;
    work.push(
      ...paths.map((path) => ({
        name: "t3" as const,
        path,
        parse: () => parseT3Session(path, parserOptions),
      })),
    );
  }

  if (!stopped() && options.sources.includes("zcode")) {
    // ZCode also lists its own sessions: one row per session, not one file per directory.
    const paths = visible(
      "zcode",
      await incrementalFiles(
        await rowPaths("zcode", options.paths.zcode ?? []),
        options.modifiedAfter?.zcode,
        includePaths,
      ),
    );
    status.zcode.discovered = paths.length;
    work.push(
      ...paths.map((path) => ({
        name: "zcode" as const,
        path,
        parse: () => parseZcodeSession(path, parserOptions),
      })),
    );
  }

  if (!stopped() && options.sources.includes("grok-bot")) {
    // Grok Bot 的转录是每个 blob 一份线程：适配器自己列文件，不走 glob。
    const paths = visible(
      "grok-bot",
      await incrementalFiles(
        await rowPaths("grok-bot", options.paths.grokBot ?? []),
        options.modifiedAfter?.["grok-bot"],
        includePaths,
      ),
    );
    status.grokBot.discovered = paths.length;
    work.push(
      ...paths.map((path) => ({
        name: "grokBot" as const,
        path,
        parse: () => parseGrokBotBlob(path, parserOptions),
      })),
    );
  }

  if (!stopped() && options.sources.includes("dsh")) {
    // DSH 的会话是 <home>/sessions/<工作区>/session-<id>/ 下的 zstd JSONL：适配器自己列文件。
    const paths = visible(
      "dsh",
      await incrementalFiles(
        await rowPaths("dsh", options.paths.dsh ?? []),
        options.modifiedAfter?.dsh,
        includePaths,
      ),
    );
    status.dsh.discovered = paths.length;
    work.push(
      ...paths.map((path) => ({
        name: "dsh" as const,
        path,
        parse: () => parseDshSession(path, parserOptions),
      })),
    );
  }

  if (!stopped() && options.sources.includes("alma")) {
    const filter = options.sourceFilters?.alma;
    for await (const file of almaAdapter.discover(options.paths.alma ?? [])) {
      if (stopped()) break;
      if (filter && !allowCapturePath(file.path, filter.include, filter.exclude)) continue;
      status.alma.discovered++;
      work.push({ ...file, name: "alma", parse: () => parseAlmaSession(file.path, parserOptions) });
    }
  }

  const retainSessions = options.retainSessions !== false;
  for (const item of work) {
    if (stopped()) break;
    try {
      if (options.skipFile && (await options.skipFile(item.path, item.stamp))) continue;
      let result = await item.parse();
      if (result.session && options.redact !== undefined) {
        const redacted = applyCaptureRedaction(result.session, {
          redact: options.redact,
          redaction: options.redaction ?? {},
        });
        result = { ...result, session: redacted.session };
      }
      status[item.name].malformed += result.malformedLines;
      output.malformed += result.malformedLines;
      if (result.skippedSubagent) {
        status[item.name].skippedSubagents += 1;
        output.skippedSubagents += 1;
      }
      if (result.skippedNoise) {
        status[item.name].skippedNoise += 1;
        output.skippedNoise += 1;
      }
      if (result.session) status[item.name].captured += 1;
      if (options.onParsed) await options.onParsed(item.path, result.session, item.stamp);
      if (result.session && retainSessions) output.sessions.push(result.session);
    } catch (error) {
      if (stopped() || isAbortError(error)) break;
      status[item.name].errors += 1;
      output.warnings.push({
        code: "SOURCE_PARSE_FAILED",
        message: `${item.name} session could not be parsed: ${item.path}`,
      });
    }
  }
  output.sessions.sort((left, right) =>
    left.updatedAt.localeCompare(right.updatedAt),
  );
  return output;
}

export async function parseSourceFile(
  source: SessionSource,
  path: string,
  options: AdapterOptions,
): Promise<AdapterResult> {
  switch (source) {
    case "claude-code":
      return parseClaudeSession(path, options);
    case "codex":
      return parseCodexSession(path, options);
    case "grok-build":
      return parseGrokSession(path, options);
    case "cursor":
      return parseCursorSession(path, options);
    case "gemini-cli":
      return parseGeminiSession(path, options);
    case "pi":
      return parsePiSession(path, options);
    case "t3-code":
      return parseT3Session(path, options);
    case "zcode":
      return parseZcodeSession(path, options);
    case "grok-bot":
      return parseGrokBotBlob(path, options);
    case "dsh":
      return parseDshSession(path, options);
    case "alma":
      return parseAlmaSession(path, options);
    case "deck":
      // 指挥台会话是程序内直产的，没有可扫描的文件。
      return { session: null, skippedSubagent: false, malformedLines: 0 };
  }
}
