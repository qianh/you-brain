import { createHash } from "node:crypto";

import { antigravityAccount, parseAntigravityQuota } from "./antigravity.js";
import { ClaudeUsageError, readClaudeAccessToken, readClaudeUsage, type ClaudeUsageWindows } from "./claude-usage.js";
import { grokAccount, parseGrokQuotaResult, type ParsedGrokQuota } from "./grok.js";
import { parseMagpieAccounts } from "./parse.js";
import type { QuotaAccount, QuotaTokens, QuotaTokenUsage, QuotaView } from "./types.js";
import { parseUsageLog, tokenWindowCutoffs } from "./usage-log.js";

/** An account whose allowance magpie could not read keeps its last numbers this long. */
export const QUOTA_KEEP_MS = 60 * 60_000;

/**
 * An account whose numbers magpie itself has not refreshed for this long shows as stale:
 * magpie caches, and Claude Code's numbers come from its local file, so a fresh command
 * run does not mean fresh numbers.
 */
export const QUOTA_STALE_MS = 30 * 60_000;

/**
 * The live Claude probe hits Anthropic's own usage endpoint — the one /usage reads on
 * demand. Polling it every refresh got the token rate-limited (429) within a day, so the
 * probe runs at most once in this window, no matter how often magpie itself refreshes.
 */
export const CLAUDE_LIVE_MIN_INTERVAL_MS = 10 * 60_000;

/** First backoff after a failed probe, doubling per consecutive failure… */
export const CLAUDE_LIVE_BACKOFF_MS = 10 * 60_000;

/** …but never waiting longer than this. */
export const CLAUDE_LIVE_BACKOFF_MAX_MS = 60 * 60_000;

/**
 * magpie request-log agent field → the agent's card the token totals are shown under.
 * T3 Code drives the local Codex CLI with `Originator: T3 Code`, so magpie logs those
 * Codex turns under `t3code` while Claude Code inside T3 stays `claude`.
 */
export const TOKEN_AGENTS: ReadonlyArray<{ name: string; agent: string }> = [
  { name: "codex", agent: "codex" },
  { name: "t3code", agent: "codex" },
];

/** `agy /quota` is a process start plus a network call, so it runs at most this often; failures wait the same. */
export const ANTIGRAVITY_MIN_INTERVAL_MS = 5 * 60_000;

/** `grok usage --json` is a process start plus a daemon round-trip; kept under the 5-minute freshness cap. */
export const GROK_MIN_INTERVAL_MS = 3 * 60_000;

export interface QuotaPorts {
  /** Runs `magpie accounts --json` and returns its stdout. Rejects on any failure. */
  read(): Promise<string>;
  /** Reads magpie's request log for the token spans; may reject — tokens are optional. */
  readTokens(): Promise<string>;
  /** Probes Anthropic's live usage endpoint for the Claude subscription; may reject. */
  readClaudeLive(): Promise<ClaudeUsageWindows>;
  /** Runs Antigravity's `/quota` and returns its stdout; rejects when `agy` is missing or fails. Optional. */
  readAntigravity?(): Promise<string>;
  /** Runs `grok usage --json` when magpie has no fresh Grok numbers; rejects when `grok` is missing or fails. Optional. */
  readGrok?(): Promise<string>;
  nowMs(): number;
}

/**
 * Holds the last good quota read. A read takes about ten seconds, so callers only ever
 * get the cache; `refresh` fills it in the background, one read at a time.
 */
export class QuotaService {
  readonly #ports: QuotaPorts;
  #view: QuotaView = { accounts: [], tokens: {}, readAt: null, stale: false };
  #readAtMs: number | null = null;
  #attemptAtMs: number | null = null;
  #running: Promise<void> | null = null;
  /** The last live probe that succeeded, and when it happened. */
  #claudeLive: { windows: ClaudeUsageWindows; atMs: number } | null = null;
  /** Earliest clock time the next probe may run; null while none has failed. */
  #claudeRetryAtMs: number | null = null;
  #claudeFailures = 0;
  /** Last Antigravity windows and when the last attempt (good or bad) ran. */
  #antigravity: { windows: ReturnType<typeof parseAntigravityQuota>; atMs: number } | null = null;
  #antigravityAttemptMs: number | null = null;
  /** Last local `grok usage --json` read and when the last attempt (good or bad) ran. */
  #grok: { parsed: ParsedGrokQuota; atMs: number } | null = null;
  #grokAttemptMs: number | null = null;
  /** True after the latest local `grok usage --json` explicitly reported a non-subscription session (e.g. apiKey). */
  #grokCleared = false;

  constructor(ports: QuotaPorts) {
    this.#ports = ports;
  }

  snapshot(): QuotaView {
    return {
      ...this.#view,
      tokens: { ...this.#view.tokens },
      accounts: this.#view.accounts.map((account) => ({ ...account, windows: [...account.windows] })),
    };
  }

  /** Starts a read unless the last attempt is newer than `maxAgeMs`. Never waits for it. */
  refreshIfOlder(maxAgeMs: number): void {
    const last = this.#attemptAtMs;
    if (last !== null && this.#ports.nowMs() - last < maxAgeMs) return;
    void this.refresh();
  }

  refresh(): Promise<void> {
    this.#running ??= this.#read().finally(() => {
      this.#running = null;
    });
    return this.#running;
  }

  async #read(): Promise<void> {
    this.#attemptAtMs = this.#ports.nowMs();
    try {
      // magpie covers the subscriptions it knows; agents read straight from this machine
      // (Claude, Antigravity) must not depend on it, so a failing magpie only drops its share.
      const magpie = await (async () => {
        try {
          return parseMagpieAccounts(await this.#ports.read());
        } catch {
          return null;
        }
      })();
      // The live probe replaces Claude's numbers outright: it is what Claude Code's own
      // /usage panel shows, and magpie's copy can be days behind when no request runs
      // through Anthropic. Anything failing here only skips that account, never the read.
      const claudeProbe = await this.#probeClaudeLive();
      // Token spans are an optional extra: a failing read leaves the last copy.
      // Promise.resolve() keeps a synchronous throw in the port inside the same catch.
      const tokens = await Promise.resolve()
        .then(() => this.#ports.readTokens())
        .then((text) => parseUsageLog(text, TOKEN_AGENTS.map(({ name }) => name), tokenWindowCutoffs(this.#ports.nowMs())))
        .catch(() => null);
      const antigravity = await this.#probeAntigravity();
      const parsed = magpie ?? [];
      const now = this.#ports.nowMs();
      const readAt = new Date(now).toISOString();
      let fresh: QuotaAccount[] = parsed
        .filter((account) => account.windows.length > 0)
        .map((account) => {
          // When magpie last read these itself matters more than when we asked: magpie
          // caches, so numbers can be true hours ago while the command just ran.
          const readMs = account.asOf === null ? now : Date.parse(account.asOf);
          const { asOf: _asOf, ...rest } = account;
          return {
            ...rest,
            readAt: new Date(Math.min(readMs, now)).toISOString(),
            stale: readMs < now - QUOTA_STALE_MS,
          };
        });
      // Magpie wins when it already has a fresh active Grok allowance; otherwise fall back
      // to local `grok usage --json` so Grok Build v2.x stays live without manual sync.
      const magpieGrok = fresh.find((account) => account.agent === "grok" && account.active);
      let grokProbe: { parsed: ParsedGrokQuota; atMs: number } | null = null;
      let grokExplicitlyEmpty = false;
      if (magpieGrok !== undefined && !magpieGrok.stale) {
        // Magpie is fresher: drop any older local cache so a later fallback probes afresh
        // instead of replaying stale numbers from before magpie recovered.
        if (this.#grok !== null && Date.parse(magpieGrok.readAt) >= this.#grok.atMs) {
          this.#grok = null;
          this.#grokAttemptMs = null;
          this.#grokCleared = false;
        }
      } else {
        const result = await this.#probeGrok();
        grokProbe = result.cached;
        grokExplicitlyEmpty = result.cleared;
      }
      if (magpie === null && antigravity === null && claudeProbe === null && grokProbe === null && !grokExplicitlyEmpty) {
        throw new Error("magpie 与本机 agent 都没有可用的额度");
      }
      if (grokProbe !== null) {
        const localGrok = grokAccount(grokProbe.parsed, grokProbe.atMs, now, QUOTA_STALE_MS);
        if (magpieGrok === undefined) {
          fresh.push(localGrok);
        } else if (grokProbe.atMs > Date.parse(magpieGrok.readAt)) {
          fresh = fresh.map((account) => (account === magpieGrok ? localGrok : account));
        }
      }
      if (claudeProbe !== null) {
        fresh = fresh.map((account) => (account.agent === "claude" ? claudeAccount(account, claudeProbe.windows, claudeProbe.atMs, now) : account));
      }
      // magpie may not list Claude at all, or list it without windows (filtered out above). The live
      // probe is the same data Claude Code's /usage shows, so it can stand in for the account.
      if (claudeProbe !== null && !fresh.some((account) => account.agent === "claude")) {
        const known = parsed.find((account) => account.agent === "claude");
        const base: QuotaAccount = {
          id: known?.id ?? createHash("sha256").update("claude").digest("hex").slice(0, 12),
          agent: "claude",
          plan: known?.plan ?? null,
          active: true,
          windows: [],
          readAt,
          stale: false,
        };
        const account = claudeAccount(base, claudeProbe.windows, claudeProbe.atMs, now);
        if (account.windows.length > 0) fresh.push(account);
      }
      if (antigravity !== null && antigravity.windows !== null && !fresh.some((account) => account.agent === "antigravity")) {
        fresh.push(antigravityAccount(antigravity.windows, antigravity.atMs, now));
      }
      // If Magpie returned real quota windows for an agent (e.g. Claude / Codex) but marked
      // none of its accounts active (or its active account had 0 windows), promote the freshest
      // window-bearing account so it isn't silently dropped from quota display & topbar.
      const agentsWithActive = new Set(fresh.filter((a) => a.active && a.windows.length > 0).map((a) => a.agent));
      const fallbackByAgent = new Map<string, QuotaAccount>();
      for (const account of fresh) {
        if (agentsWithActive.has(account.agent) || account.windows.length === 0) continue;
        const prev = fallbackByAgent.get(account.agent);
        if (!prev || Date.parse(account.readAt) >= Date.parse(prev.readAt)) {
          fallbackByAgent.set(account.agent, account);
        }
      }
      if (fallbackByAgent.size > 0) {
        const promotedIds = new Set([...fallbackByAgent.values()].map((a) => a.id));
        fresh = fresh.map((a) => (promotedIds.has(a.id) ? { ...a, active: true } : a));
      }
      // One subscription failing to answer must not wipe its numbers: keep the last good ones a while.
      const kept = this.#view.accounts
        .filter((old) => !fresh.some((account) => account.id === old.id))
        // A stand-in Claude or Grok account has no magpie id; do not keep an older copy beside it.
        .filter((old) => !(old.agent === "claude" && fresh.some((account) => account.agent === "claude")))
        .filter((old) => !(old.agent === "grok" && (grokExplicitlyEmpty || fresh.some((account) => account.agent === "grok"))))
        .filter((old) => now - Date.parse(old.readAt) < QUOTA_KEEP_MS)
        .map((old) => ({ ...old, stale: true }));
      this.#view = {
        accounts: [...fresh, ...kept],
        tokens: this.#viewTokens(tokens),
        readAt,
        stale: false,
      };
      this.#readAtMs = now;
    } catch {
      const now = this.#ports.nowMs();
      const accounts = this.#view.accounts
        .filter((account) => now - Date.parse(account.readAt) < QUOTA_KEEP_MS)
        .map((account) => ({
          ...account,
          stale: account.stale || Date.parse(account.readAt) < now - QUOTA_STALE_MS,
        }));
      this.#view = { ...this.#view, accounts, stale: this.#readAtMs !== null };
    }
  }

  /**
   * Antigravity's own `/quota`, asked at most every few minutes. A failure keeps the
   * previous windows (honestly aging) and only delays the next ask.
   */
  async #probeAntigravity(): Promise<{ windows: ReturnType<typeof parseAntigravityQuota>; atMs: number } | null> {
    const read = this.#ports.readAntigravity;
    if (read === undefined) return null;
    const now = this.#ports.nowMs();
    if (this.#antigravityAttemptMs !== null && now - this.#antigravityAttemptMs < ANTIGRAVITY_MIN_INTERVAL_MS) return this.#antigravity;
    this.#antigravityAttemptMs = now;
    try {
      const windows = parseAntigravityQuota(await read());
      if (windows !== null) this.#antigravity = { windows, atMs: this.#ports.nowMs() };
    } catch {
      // Not installed or not signed in: no card numbers, never an error for the rest.
    }
    // Numbers older than the keep window are dropped rather than shown as current.
    if (this.#antigravity !== null && this.#ports.nowMs() - this.#antigravity.atMs >= QUOTA_KEEP_MS) this.#antigravity = null;
    return this.#antigravity;
  }

  /**
   * Local `grok usage --json`, asked at most every few minutes when magpie has no fresh Grok
   * numbers. A transient failure keeps the previous reading (honestly aging) until `QUOTA_KEEP_MS`,
   * while an explicit non-subscription status (`apiKey`) clears cached subscription numbers at once.
   */
  async #probeGrok(): Promise<{ cached: { parsed: ParsedGrokQuota; atMs: number } | null; cleared: boolean }> {
    const read = this.#ports.readGrok;
    if (read === undefined) return { cached: null, cleared: false };
    const now = this.#ports.nowMs();
    if (this.#grokAttemptMs !== null && now - this.#grokAttemptMs < GROK_MIN_INTERVAL_MS) {
      if (this.#grok !== null && now - this.#grok.atMs >= QUOTA_KEEP_MS) this.#grok = null;
      return { cached: this.#grok, cleared: this.#grokCleared };
    }
    this.#grokAttemptMs = now;
    try {
      const result = parseGrokQuotaResult(await read());
      if (result.kind === "ok") {
        this.#grok = { parsed: result.quota, atMs: this.#ports.nowMs() };
        this.#grokCleared = false;
      } else if (result.kind === "none") {
        this.#grok = null;
        this.#grokCleared = true;
      }
    } catch {
      // Not installed or transient failure: keep cached numbers until QUOTA_KEEP_MS.
    }
    if (this.#grok !== null && this.#ports.nowMs() - this.#grok.atMs >= QUOTA_KEEP_MS) this.#grok = null;
    return { cached: this.#grok, cleared: this.#grokCleared };
  }

  /**
   * The last live Claude probe, probed afresh only when the interval and any backoff
   * allow. A failure never wipes the previous probe; it only delays the next one.
   */
  async #probeClaudeLive(): Promise<{ windows: ClaudeUsageWindows; atMs: number } | null> {
    const now = this.#ports.nowMs();
    const cached = this.#claudeLive;
    if (this.#claudeRetryAtMs !== null && now < this.#claudeRetryAtMs) return cached;
    if (cached !== null && now - cached.atMs < CLAUDE_LIVE_MIN_INTERVAL_MS) return cached;
    try {
      const windows = await this.#ports.readClaudeLive();
      this.#claudeLive = { windows, atMs: this.#ports.nowMs() };
      this.#claudeFailures = 0;
      this.#claudeRetryAtMs = null;
    } catch (error) {
      this.#claudeFailures += 1;
      // The server's Retry-After wins; otherwise double the wait per failure, up to an hour.
      const wait = error instanceof ClaudeUsageError && error.retryAfterMs !== undefined
        ? error.retryAfterMs
        : CLAUDE_LIVE_BACKOFF_MS * 2 ** Math.min(this.#claudeFailures - 1, 4);
      this.#claudeRetryAtMs = this.#ports.nowMs() + Math.min(wait, CLAUDE_LIVE_BACKOFF_MAX_MS);
    }
    return this.#claudeLive;
  }

  /** Maps the log's agents onto their card, summing multiple entries that share one card. */
  #viewTokens(parsed: Record<string, QuotaTokenUsage> | null): Record<string, QuotaTokenUsage> {
    if (parsed === null) return this.#view.tokens;
    const out: Record<string, QuotaTokenUsage> = {};
    for (const { name, agent } of TOKEN_AGENTS) {
      const tokens = parsed[name];
      if (!tokens) continue;
      const existing = out[agent];
      out[agent] = existing ? mergeTokenUsage(existing, tokens) : tokens;
    }
    return out;
  }
}

function sumTokens(left: QuotaTokens, right: QuotaTokens): QuotaTokens {
  return {
    calls: left.calls + right.calls,
    input: left.input + right.input,
    output: left.output + right.output,
    cacheRead: left.cacheRead + right.cacheRead,
    total: left.total + right.total,
  };
}

function mergeTokenUsage(left: QuotaTokenUsage, right: QuotaTokenUsage): QuotaTokenUsage {
  return {
    today: sumTokens(left.today, right.today),
    threeDays: sumTokens(left.threeDays, right.threeDays),
    sevenDays: sumTokens(left.sevenDays, right.sevenDays),
  };
}

/** magpie's cached copy of a Claude account, replaced by the live probe when it answers. */
function claudeAccount(account: QuotaAccount, live: ClaudeUsageWindows, probeAtMs: number, nowMs: number): QuotaAccount {
  const windows: QuotaAccount["windows"] = [];
  if (live.fiveHour !== null) windows.push({ name: "5 hours", used: live.fiveHour, resetsAt: null });
  const weekly = account.windows.find((window) => window.name === "7 days");
  if (live.sevenDay !== null) {
    windows.push({ name: "7 days", used: live.sevenDay, resetsAt: weekly?.resetsAt ?? null });
  }
  for (const [name, used] of Object.entries(live.models)) {
    if (name === "seven_day_oauth_apps") continue;
    windows.push({ name: windowName(name), used, resetsAt: weekly?.resetsAt ?? null });
  }
  if (windows.length === 0) return account;
  // The numbers are as fresh as the probe was, not as this read: while the probe is in
  // rate-limit backoff the panel keeps showing it, honestly marked by its own age.
  const readMs = Math.min(probeAtMs, nowMs);
  return { ...account, active: true, windows, readAt: new Date(readMs).toISOString(), stale: readMs < nowMs - QUOTA_STALE_MS };
}

/** "seven_day_opus" → "7 days · Opus"; unknown suffixes keep their raw name. */
function windowName(key: string): string {
  const model = /^seven_day_([a-z_]+)$/u.exec(key)?.[1];
  if (model === undefined) return key;
  const label = model
    .split("_")
    .map((word) => (word === "" ? word : `${word[0]?.toUpperCase()}${word.slice(1)}`))
    .join("");
  return `7 days · ${label}`;
}
