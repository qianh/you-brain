import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, open, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, join } from "node:path";
import { pipeline } from "node:stream/promises";

import { YOU_BRAIN_KEYCHAIN_SERVICE } from "../auth/platform-secrets.js";
import { createNamedSecretStore, type SecretBackend } from "../auth/secret-store-factory.js";
import type { SecretStore } from "../auth/secret-store.js";
import { systemProxy } from "../auth/system-proxy.js";
import { writeFileAtomic } from "../domain/atomic.js";
import { buildMessage, quoteHtml, type OutgoingFile } from "./compose.js";
import { MailError, toMailError, toSendError } from "./errors.js";
import { cleanMailHtml, htmlToText, snippetOf } from "./html.js";
import { connectImap, type ImapConnector, type ImapSession, type OpenFolder, type RemoteEnvelope, type RemotePart } from "./imap.js";
import { defaultSmtpHost, detectMailProvider, emailDomain, mailHost, mailProvider, SMTP_PORT } from "./providers.js";
import { connectSmtp, type SmtpConnector, type SmtpSession } from "./smtp.js";
import type { ArrivedMail, MailPush } from "./triage.js";
import { MailStore, type MailAccountRow, type MailBodyRow, type MailFolderRow, type MailMessageRow } from "./store.js";
import { MAIL_SEND_MAX_BYTES } from "./types.js";
import type {
  MailAccountInput,
  MailAccountPatch,
  MailAccountState,
  MailAccountView,
  MailAddress,
  MailAttachmentView,
  MailComposeInput,
  MailDetail,
  MailDraftSaved,
  MailDraftView,
  MailFileRef,
  MailFlagInput,
  MailFolderTarget,
  MailListQuery,
  MailListView,
  MailNotice,
  MailNotices,
  MailOverview,
  MailSaveResult,
  MailSearchView,
  MailSendResult,
  MailSummary,
  MailUpload,
} from "./types.js";

/** 第一次打开文件夹取多少封，往前翻一次取多少封。 */
const PAGE = 100;
const LIST_LIMIT = 50;
/** 每次轮询只对最近这么多封核对已读、星标和删除；手动刷新时全部核对。 */
const RECONCILE_RECENT = 500;
const FOLDERS_MS = 5 * 60_000;
/** 收件箱最近这么多封预先取好正文，点开不用等，也能搜到正文。 */
const PREFETCH_RECENT = 60;
const PREFETCH_PER_PASS = 20;
const MAX_TEXT = 2 * 1024 * 1024;
const MAX_INLINE = 8 * 1024 * 1024;
const SEARCH_LIMIT = 100;
const SEARCH_REMOTE = 50;
const OPERATION_MS = 45_000;
const DOWNLOAD_MS = 15 * 60_000;
/** 一条标记命令带多少个 UID；太长有的服务器会拒绝。 */
const FLAG_BATCH = 500;
/** 发完先等服务器自己把信存进「已发送」，都没等到才补存，免得出现两份。 */
/** 记住最近发完的这么多封，重复提交时直接返回结果。 */
const SENT_KEPT = 50;
const SENT_WAITS_MS = [2_000, 6_000];
const CONTACTS_LIMIT = 8;
const RETRY_MIN_MS = 60_000;
const RETRY_MAX_MS = 15 * 60_000;
const NOTICES_KEPT = 50;
/** 超过 3 天仍未处理的重要邮件提醒自动过期，与 MailTriage 保持一致。 */
const NOTICE_EXPIRE_MS = 3 * 24 * 60 * 60_000;
/** 一次到了很多封时只合并提醒一条。 */
const NOTICES_PER_BATCH = 3;

/** 跨设备共享用的邮箱配置：和本机记录一样，只是不带同步时间。 */
export type MailAccountConfig = Omit<MailAccountRow, "lastSyncAt">;

/** 跨设备共享的配置项（不含 id 和邮箱地址，它们不会改）。 */
export const MAIL_SHARED_FIELDS = ["label", "provider", "host", "port", "user", "smtpHost", "smtpPort", "senderName"] as const;
export type MailSharedField = (typeof MAIL_SHARED_FIELDS)[number];

export type MailLocalChange =
  /** `fields`：这次改了哪些配置项，发布时只覆盖这些，别的沿用云盘上的。 */
  | { kind: "saved"; id: string; passwordChanged: boolean; fields: MailSharedField[]; added?: boolean }
  /** 带上移除前的配置：云盘暂时不可达时也能记下移除标记。 */
  | { kind: "removed"; id: string; config: MailAccountConfig };

export interface MailServiceOptions {
  dataDir: string;
  platform: NodeJS.Platform;
  backend?: SecretBackend;
  /** 邮箱列表、邮件或状态有变化。 */
  onChange?: () => void;
  /** 用户在本机添加、修改或移除了邮箱（从别的设备同步过来的不算），跨设备共享据此发布。 */
  onLocalChange?: (change: MailLocalChange) => void;
  /** 收件箱新到了未读邮件（不含第一次同步时拉到的旧邮件）。 */
  onArrive?: (items: ArrivedMail[]) => unknown;
  connect?: ImapConnector;
  connectSmtp?: SmtpConnector;
  sentWaitsMs?: readonly number[];
  secrets?: (accountId: string) => SecretStore;
  proxy?: () => Promise<string | undefined>;
  downloadsDir?: string;
  nowMs?: () => number;
}

interface Runtime {
  state: MailAccountState;
  error: string | null;
  failures: number;
  retryAt: number;
  foldersAt: number;
  session: ImapSession | null;
  connecting: Promise<ImapSession> | null;
  /** 正在进行的同步，键是文件夹路径；同一个文件夹不重复同步。 */
  syncing: Map<string, Promise<void>>;
}

async function defaultProxy(): Promise<string | undefined> {
  const env = process.env;
  return env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || (await systemProxy());
}

export class MailService {
  readonly #file: string;
  readonly #noticesFile: string;
  readonly #options: MailServiceOptions;
  readonly #connect: ImapConnector;
  readonly #now: () => number;
  readonly #runtimes = new Map<string, Runtime>();
  readonly #bodies = new Map<number, Promise<MailBodyRow>>();
  readonly #background = new Set<Promise<void>>();
  /** 单独开的连接（传大附件、发信），停止服务时一并断开。 */
  readonly #extra = new Set<{ close(): void }>();
  /** 正在发和刚发完的信，键是 sendId：重复提交不会发两次。 */
  readonly #sends = new Map<string, Promise<MailSendResult>>();
  /** 已经发完的 `sendId`，先发的在前。 */
  readonly #sent: string[] = [];
  /** 正在向服务器提交 seen 标记中的邮件 ID：确认前不误关对应提醒。 */
  readonly #pendingSeen = new Set<number>();
  readonly #epoch = randomUUID();
  #notices: MailNotice[] = [];
  #noticeSeq = 0;
  #noticesLoaded = false;
  #noticesDirty = false;
  #noticeSaving: Promise<void> = Promise.resolve();
  #opened: MailStore | null = null;
  #closed = false;

  constructor(options: MailServiceOptions) {
    this.#options = options;
    this.#file = join(options.dataDir, "mail.sqlite");
    this.#noticesFile = join(options.dataDir, "mail-notices.json");
    this.#connect = options.connect ?? connectImap;
    this.#now = options.nowMs ?? Date.now;
  }

  get #store(): MailStore {
    if (this.#closed) throw new MailError("MAIL_UNREACHABLE", "邮箱服务已停止");
    this.#opened ??= new MailStore(this.#file);
    return this.#opened;
  }

  /** 没添加过邮箱时不建库文件。 */
  #accounts(): MailAccountRow[] {
    if (this.#closed || (this.#opened === null && !existsSync(this.#file))) return [];
    return this.#store.accounts();
  }

  #account(id: string): MailAccountRow {
    const row = this.#accounts().find((item) => item.id === id);
    if (!row) throw new MailError("NOT_FOUND", "邮箱不存在或已移除");
    return row;
  }

  #runtime(id: string): Runtime {
    return this.#runtimes.get(id) ?? this.#resetRuntime(id);
  }

  /** 断开旧连接，换一份新的运行状态；还在跑的旧任务据此知道自己已经作废（见 `#isCurrent`）。 */
  #resetRuntime(id: string): Runtime {
    this.#runtimes.get(id)?.session?.close();
    const runtime: Runtime = { state: "new", error: null, failures: 0, retryAt: 0, foldersAt: 0, session: null, connecting: null, syncing: new Map() };
    this.#runtimes.set(id, runtime);
    return runtime;
  }

  #isCurrent(id: string, runtime: Runtime): boolean {
    return !this.#closed && this.#runtimes.get(id) === runtime;
  }

  #secret(id: string): SecretStore {
    if (this.#options.secrets) return this.#options.secrets(id);
    return createNamedSecretStore({
      platform: this.#options.platform,
      service: `${YOU_BRAIN_KEYCHAIN_SERVICE}/mail`,
      account: id,
      label: "you-brain mail account",
      ...(this.#options.backend ? { backend: this.#options.backend } : {}),
    });
  }

  #changed(): void {
    if (!this.#closed) this.#options.onChange?.();
  }

  // --- 邮箱管理 ---

  overview(): MailOverview {
    return { accounts: this.#accounts().map((row) => this.#accountView(row)) };
  }

  #accountView(row: MailAccountRow): MailAccountView {
    const runtime = this.#runtime(row.id);
    const folders = this.#store.folders(row.id);
    const { lastSyncAt, ...account } = row;
    return {
      ...account,
      ...smtpOf(row),
      lastSyncAt,
      state: runtime.syncing.size > 0 ? "syncing" : runtime.state === "new" && lastSyncAt !== null ? "ok" : runtime.state,
      error: runtime.error,
      unread: folders.find((item) => item.role === "inbox")?.unread ?? 0,
      folders: folders.map(({ uidValidity: _validity, windowMin: _window, ...folder }) => folder),
    };
  }

  async addAccount(input: MailAccountInput): Promise<MailAccountView> {
    const email = input.email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email)) throw new MailError("INVALID_INPUT", "邮箱地址不正确");
    this.#refuseDuplicate(email);
    const provider = input.provider ?? detectMailProvider(email) ?? "custom";
    const host = (input.host?.trim() || mailHost(provider, email)).toLowerCase();
    if (host === "") throw new MailError("INVALID_INPUT", "请填写收信服务器（IMAP）地址");
    const row = {
      id: randomUUID(),
      email,
      label: input.label?.trim() || email,
      provider,
      host,
      port: input.port ?? mailProvider(provider).port,
      user: input.user?.trim() || email,
      smtpHost: input.smtpHost?.trim().toLowerCase() || null,
      smtpPort: input.smtpPort ?? null,
      senderName: input.senderName?.trim() ?? "",
    };
    const password = normalizePassword(input.password);
    // 先确认能登录、能列出文件夹，再保存。
    const session = await this.#login(row, password);
    try {
      const folders = await deadline(session.folders(), OPERATION_MS, () => session.close());
      await this.#secret(row.id).set(password);
      // 登录要几秒，期间可能又提交了一次同一个地址。
      this.#refuseDuplicate(email);
      this.#store.saveAccount(row, this.#now());
      this.#store.replaceFolders(row.id, folders);
    } catch (error) {
      session.close();
      await this.#secret(row.id).delete().catch(() => undefined);
      throw toMailError(error, provider, host);
    }
    const runtime = this.#runtime(row.id);
    runtime.session = session;
    runtime.foldersAt = this.#now();
    this.#later(this.#syncAccount(row.id, false));
    this.#changed();
    this.#options.onLocalChange?.({ kind: "saved", id: row.id, passwordChanged: true, fields: [...MAIL_SHARED_FIELDS], added: true });
    return this.#accountView(this.#account(row.id));
  }

  #refuseDuplicate(email: string): void {
    if (this.#accounts().some((item) => item.email.toLowerCase() === email.toLowerCase())) {
      throw new MailError("INVALID_INPUT", "这个邮箱已经添加过了");
    }
  }

  async updateAccount(patch: MailAccountPatch): Promise<MailAccountView> {
    const old = this.#account(patch.id);
    const next = {
      ...old,
      label: patch.label?.trim() || old.label,
      host: (patch.host?.trim() || old.host).toLowerCase(),
      port: patch.port ?? old.port,
      user: patch.user?.trim() || old.user,
      // 清空就是改回按收信服务器推算。
      smtpHost: patch.smtpHost === undefined ? old.smtpHost : patch.smtpHost.trim().toLowerCase() || null,
      smtpPort: patch.smtpPort === undefined ? old.smtpPort : patch.smtpPort,
      senderName: patch.senderName?.trim() ?? old.senderName,
    };
    const password = patch.password?.trim() ? normalizePassword(patch.password) : null;
    const moved = next.host !== old.host || next.user !== old.user;
    if (password !== null || moved || next.port !== old.port) {
      const session = await this.#login(next, password ?? (await this.#password(old)));
      try {
        // 登录期间邮箱可能已被移除，不能把它和密码写回来。
        this.#account(old.id);
        if (password !== null) await this.#secret(old.id).set(password);
      } catch (error) {
        session.close();
        throw error;
      }
      Object.assign(this.#resetRuntime(old.id), { session, state: "ok" });
      // 换了服务器或登录名就是另一个信箱，旧索引不能混用。
      if (moved) for (const folder of this.#store.folders(old.id)) this.#store.clearFolder(old.id, folder.path);
    }
    this.#store.saveAccount(next, this.#now());
    this.#later(this.#syncAccount(old.id, false));
    this.#changed();
    const fields = MAIL_SHARED_FIELDS.filter((field) => next[field] !== old[field]);
    if (password !== null || fields.length > 0) this.#options.onLocalChange?.({ kind: "saved", id: old.id, passwordChanged: password !== null, fields });
    return this.#accountView(this.#account(old.id));
  }

  /** 用户移除邮箱：删本机的索引和密码（服务器上的邮件不动），并通知其他设备一起移除。 */
  async removeAccount(id: string): Promise<void> {
    const { lastSyncAt: _synced, ...config } = this.#account(id);
    await this.forgetAccount(id);
    this.#options.onLocalChange?.({ kind: "removed", id, config });
  }

  // --- 跨设备共享 ---

  /** 本机的邮箱配置。 */
  accountConfigs(): MailAccountConfig[] {
    return this.#accounts().map(({ lastSyncAt: _synced, ...config }) => config);
  }

  /** 邮箱加到本机的时间（毫秒）。 */
  addedAtOf(id: string): number | null {
    return this.#store.accountCreatedMs(id);
  }

  /** 本机存的授权码；读不到返回 null。 */
  async secretOf(id: string): Promise<string | null> {
    this.#account(id);
    return (await this.#secret(id).get().catch(() => null)) || null;
  }

  /**
   * 接入别的设备上添加的邮箱。授权码在那台设备上验证过，这里不再先登录：
   * 登不上会显示在这个邮箱的状态里，不会丢掉配置。
   */
  async importAccount(config: MailAccountConfig, password: string, addedAtMs?: number): Promise<void> {
    if (this.#accounts().some((item) => item.id === config.id)) throw new MailError("INVALID_INPUT", "这个邮箱已经在本机了");
    this.#refuseDuplicate(config.email);
    await this.#secret(config.id).set(normalizePassword(password));
    this.#store.saveAccount(config, Number.isFinite(addedAtMs) ? addedAtMs! : this.#now());
    this.#resetRuntime(config.id);
    this.#later(this.#syncAccount(config.id, false));
    this.#changed();
  }

  /**
   * 同一个邮箱在别的设备上登记得更早：本机这份改用那份的 id 和配置，授权码沿用本机的。
   * 先建好新的再删旧的，中途出错两份都还在，下次再并。
   */
  async adoptAccount(fromId: string, config: MailAccountConfig, addedAtMs?: number): Promise<void> {
    this.#account(fromId);
    if (this.#accounts().some((item) => item.id === config.id)) {
      await this.forgetAccount(fromId);
      return;
    }
    const password = await this.#secret(fromId).get();
    if (!password) throw new MailError("MAIL_AUTH", "本机这份邮箱没有授权码");
    await this.#secret(config.id).set(password);
    this.#store.saveAccount(config, Number.isFinite(addedAtMs) ? addedAtMs! : this.#now());
    this.#resetRuntime(config.id);
    await this.forgetAccount(fromId);
    this.#later(this.#syncAccount(config.id, false));
  }

  /**
   * 按别的设备改过的配置（和授权码）更新本机。先写授权码再存配置，最后才重新登录：
   * 不会出现拿旧授权码去登录新服务器；写授权码失败时配置也不动。换了服务器或登录名就清掉旧索引。
   */
  async applyShared(config: MailAccountConfig, password: string | null): Promise<void> {
    const old = this.#account(config.id);
    if (password !== null) await this.#secret(config.id).set(normalizePassword(password));
    const moved = config.host !== old.host || config.user !== old.user || config.port !== old.port;
    this.#store.saveAccount({ ...config, email: old.email }, this.#now());
    if (moved || password !== null) {
      this.#resetRuntime(config.id);
      if (moved) for (const folder of this.#store.folders(config.id)) this.#store.clearFolder(config.id, folder.path);
      this.#later(this.#syncAccount(config.id, false));
    }
    this.#changed();
  }

  /** 只删本机的索引和密码，不通知其他设备（其他设备移除了、或合并重复邮箱时用）。 */
  async forgetAccount(id: string): Promise<void> {
    this.#account(id);
    await this.#secret(id).delete();
    this.#runtimes.get(id)?.session?.close();
    this.#runtimes.delete(id);
    this.#store.removeAccount(id);
    this.#ensureNoticesLoaded();
    const before = this.#notices.length;
    this.#notices = this.#notices.filter((item) => item.accountId !== id);
    if (this.#notices.length !== before) this.#persistNotices();
    this.#changed();
  }

  // --- 连接 ---

  async #password(account: MailAccountRow): Promise<string> {
    const password = await this.#secret(account.id).get();
    if (!password) throw new MailError("MAIL_REJECTED", "读不到这个邮箱的密码。请解锁系统钥匙串后重试，或在邮箱设置里重新填写。");
    return password;
  }

  async #login(account: Pick<MailAccountRow, "id" | "provider" | "host" | "port" | "user">, password: string): Promise<ImapSession> {
    const target = { host: account.host, port: account.port, user: account.user, password };
    const arrive = (): void => {
      if (!this.#closed && this.#runtimes.get(account.id)?.session) this.#later(this.#syncAccount(account.id, false));
    };
    const connect = async (proxy?: string): Promise<ImapSession> => {
      const session = await this.#connect({ ...target, ...(proxy ? { proxy } : {}) }, arrive);
      if (!this.#closed) return session;
      session.close();
      throw new MailError("MAIL_UNREACHABLE", "邮箱服务已停止");
    };
    const proxy = mailProvider(account.provider).abroad ? await (this.#options.proxy ?? defaultProxy)() : undefined;
    if (proxy) {
      try {
        return await connect(proxy);
      } catch (error) {
        // 密码错了换条路也没用；代理不通才直连再试。
        const known = toMailError(error, account.provider, account.host);
        if (known.code === "MAIL_AUTH") throw known;
      }
    }
    try {
      return await connect();
    } catch (error) {
      throw toMailError(error, account.provider, account.host);
    }
  }

  async #session(account: MailAccountRow): Promise<ImapSession> {
    const runtime = this.#runtime(account.id);
    if (runtime.session?.usable) return runtime.session;
    runtime.session = null;
    runtime.connecting ??= this.#password(account)
      .then((password) => this.#login(account, password))
      .then((session) => {
        // 连接期间邮箱被移除或服务停止：不能留下没人管的连接。
        if (!this.#isCurrent(account.id, runtime)) {
          session.close();
          throw new MailError("MAIL_UNREACHABLE", "邮箱设置已更改，请重试");
        }
        runtime.session = session;
        return session;
      })
      .finally(() => {
        runtime.connecting = null;
      });
    return runtime.connecting;
  }

  /** 复用连接执行一次操作；复用的连接已经断掉时换新连接再试一次。 */
  async #use<T>(account: MailAccountRow, run: (session: ImapSession) => Promise<T>): Promise<T> {
    const runtime = this.#runtime(account.id);
    const reused = runtime.session?.usable === true;
    for (let attempt = 0; ; attempt += 1) {
      const session = await this.#session(account);
      try {
        const result = await deadline(run(session), OPERATION_MS, () => session.close());
        if (!this.#isCurrent(account.id, runtime)) throw new MailError("MAIL_UNREACHABLE", "邮箱设置已更改，请重试");
        return result;
      } catch (error) {
        // 换过服务器或登录名后，旧任务手里的 UID 属于另一个信箱，不能拿到新连接上重试。
        if (reused && attempt === 0 && !session.usable && this.#isCurrent(account.id, runtime)) continue;
        throw toMailError(error, account.provider, account.host);
      }
    }
  }

  // --- 同步 ---

  /** daemon 定时调用。登录失败的邮箱不自动重试，免得连续输错被服务商锁定。 */
  async poll(): Promise<void> {
    const now = this.#now();
    await Promise.all(
      this.#accounts()
        .filter((row) => {
          const runtime = this.#runtime(row.id);
          return runtime.state !== "auth" && now >= runtime.retryAt;
        })
        .map((row) => this.#syncAccount(row.id, false).catch(() => undefined)),
    );
  }

  /** 用户手动刷新：不管退避，失败要报出来。 */
  async sync(target: MailFolderTarget = {}): Promise<MailOverview> {
    const rows = target.accountId === undefined ? this.#accounts() : [this.#account(target.accountId)];
    const results = await Promise.allSettled(
      rows.map((row) =>
        target.accountId !== undefined && target.folder !== undefined
          ? this.#syncFolder(row, target.folder, true)
          : this.#syncAccount(row.id, true),
      ),
    );
    const failed = results.find((item): item is PromiseRejectedResult => item.status === "rejected");
    if (failed && target.accountId !== undefined) throw failed.reason;
    return this.overview();
  }

  async #syncAccount(id: string, full: boolean): Promise<void> {
    const row = this.#accounts().find((item) => item.id === id);
    if (!row) return;
    const runtime = this.#runtime(id);
    if (full || runtime.foldersAt === 0 || this.#now() - runtime.foldersAt >= FOLDERS_MS) {
      try {
        const folders = await this.#use(row, (session) => session.folders());
        this.#store.replaceFolders(id, folders);
        runtime.foldersAt = this.#now();
      } catch (error) {
        this.#fail(row, runtime, error);
        throw error;
      }
    }
    if (!this.#isCurrent(id, runtime)) return;
    const inbox = this.#inbox(id);
    if (!inbox) return;
    await this.#syncFolder(row, inbox.path, full);
    this.#later(this.#prefetch(row, inbox.path));
  }

  #inbox(id: string): MailFolderRow | undefined {
    return this.#store.folders(id).find((item) => item.role === "inbox");
  }

  #fail(row: MailAccountRow, runtime: Runtime, error: unknown): void {
    if (!this.#isCurrent(row.id, runtime)) return;
    const known = toMailError(error, row.provider, row.host);
    runtime.state = known.code === "MAIL_AUTH" ? "auth" : "error";
    runtime.error = known.message;
    runtime.failures += 1;
    runtime.retryAt = this.#now() + Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** (runtime.failures - 1));
    this.#changed();
  }

  #syncFolder(row: MailAccountRow, path: string, full: boolean): Promise<void> {
    const runtime = this.#runtime(row.id);
    const running = runtime.syncing.get(path);
    if (running) return running;
    const job = (async () => {
      const known = this.#store.folder(row.id, path);
      if (!known || !known.selectable) throw new MailError("NOT_FOUND", "文件夹不存在");
      const result = await this.#use(row, (session) => session.withFolder(path, (folder) => this.#pull(row, path, folder, full)));
      const recovered = runtime.state !== "ok";
      Object.assign(runtime, { state: "ok", error: null, failures: 0, retryAt: 0 });
      this.#store.markSynced(row.id, new Date(this.#now()).toISOString());
      // 已接入筛选器（onArrive）时，新邮件由筛选器判断后再推送，不再无差别全量提醒。
      if (known.role === "inbox" && !this.#options.onArrive) this.#announce(row, result.fresh);
      const closedNotice = this.#reconcileNotices();
      return result.changed || recovered || closedNotice;
    })();
    const tracked = job
      .then(
        (changed) => changed,
        (error: unknown) => {
          runtime.syncing.delete(path);
          if (!(error instanceof MailError && error.code === "NOT_FOUND")) this.#fail(row, runtime, error);
          throw error;
        },
      )
      .then((changed) => {
        // 先摘掉"同步中"再通知，界面重取时才不会停在同步中。
        runtime.syncing.delete(path);
        if (changed || full) this.#changed();
      });
    runtime.syncing.set(path, tracked);
    return tracked;
  }

  /** 服务器重建过文件夹（UIDVALIDITY 变了）时，本地 UID 全部作废。 */
  #checkValidity(row: MailAccountRow, path: string, folder: OpenFolder): MailFolderRow | null {
    const local = this.#store.folder(row.id, path);
    if (local && local.uidValidity !== null && local.uidValidity !== folder.uidValidity) this.#store.clearFolder(row.id, path);
    this.#store.setUidValidity(row.id, path, folder.uidValidity);
    return this.#store.folder(row.id, path);
  }

  async #pull(row: MailAccountRow, path: string, folder: OpenFolder, full: boolean): Promise<{ changed: boolean; fresh: RemoteEnvelope[] }> {
    const local = this.#checkValidity(row, path, folder);
    if (!local) return { changed: false, fresh: [] };
    let changed = false;
    let fresh: RemoteEnvelope[] = [];
    if (local.windowMin === null) {
      const uids = await folder.uids();
      await this.#extend(row, path, folder, uids);
      changed = true;
    } else {
      const known = Math.max(this.#store.maxUid(row.id, path), local.windowMin - 1);
      fresh = await folder.since(known);
      this.#store.saveEnvelopes(row.id, path, fresh);
      // 入库后马上交出去：后面核对标记失败时，这批邮件下次不会再算新邮件。
      if (local.role === "inbox") await this.#arrive(row, path, fresh);
      const floor = full ? local.windowMin : Math.max(local.windowMin, this.#store.recentFloor(row.id, path, RECONCILE_RECENT));
      const from = Math.max(1, floor);
      changed = this.#store.reconcile(row.id, path, from, await folder.flags(from)) || fresh.length > 0;
    }
    const unread = (await folder.unseen()).length;
    const total = folder.total;
    if (total !== local.total || unread !== local.unread) {
      this.#store.setFolderCounts(row.id, path, total, unread);
      changed = true;
    }
    return { changed, fresh };
  }

  /** 取 `uids` 里最新的一页，并把窗口下沿移到那里。 */
  async #extend(row: MailAccountRow, path: string, folder: OpenFolder, uids: readonly number[]): Promise<void> {
    const picked = uids.slice(-PAGE);
    this.#store.saveEnvelopes(row.id, path, await folder.envelopes(picked));
    this.#store.setWindow(row.id, path, uids.length > picked.length ? (picked[0] ?? 0) : 0);
  }

  /** 往前再取一页；合并视图里每个收件箱各取一页。 */
  async older(target: MailFolderTarget): Promise<void> {
    const jobs = this.#targets(target)
      .filter((item) => item.windowMin > 0)
      .map(({ account, folder, windowMin }) =>
        this.#use(account, (session) =>
          session.withFolder(folder, async (opened) => {
            const local = this.#checkValidity(account, folder, opened);
            if (local?.windowMin !== windowMin) return;
            await this.#extend(account, folder, opened, await opened.uids(windowMin));
          }),
        ),
      );
    const results = await Promise.allSettled(jobs);
    const failed = results.find((item): item is PromiseRejectedResult => item.status === "rejected");
    if (failed) throw failed.reason;
  }

  // --- 新邮件提醒 ---

  #announce(row: MailAccountRow, fresh: readonly RemoteEnvelope[]): void {
    const unseen = fresh.filter((item) => !item.seen);
    if (unseen.length === 0) return;
    const texts =
      unseen.length > NOTICES_PER_BATCH
        ? [{ title: `${row.label} 收到 ${unseen.length} 封新邮件`, body: unseen.slice(-3).map((item) => senderName(item)).join("、") }]
        : unseen.map((item) => ({ title: `${senderName(item)} 发来邮件`, body: item.subject.trim() || "（无主题）" }));
    for (const text of texts) this.#notify(row.id, text.title, text.body);
  }

  async #arrive(row: MailAccountRow, path: string, fresh: readonly RemoteEnvelope[]): Promise<void> {
    const onArrive = this.#options.onArrive;
    if (!onArrive) return;
    const arrived = fresh.flatMap((item) => {
      const message = item.seen ? null : this.#store.messageByUid(row.id, path, item.uid);
      return message ? [{ id: message.id, accountLabel: row.label }] : [];
    });
    if (arrived.length === 0) return;
    try {
      await onArrive(arrived);
    } catch (error) {
      console.warn(`[mail] 重要邮件入队失败，回退为普通提醒：${error instanceof Error ? error.message : String(error)}`);
      this.#announce(row, fresh);
    }
  }

  #ensureNoticesLoaded(): void {
    if (this.#noticesLoaded) return;
    this.#noticesLoaded = true;
    if (!existsSync(this.#noticesFile)) return;
    try {
      const raw = JSON.parse(readFileSync(this.#noticesFile, "utf8")) as {
        version?: unknown;
        latest?: unknown;
        notices?: unknown;
      };
      if (raw && raw.version === 1) {
        const loaded = Array.isArray(raw.notices) ? raw.notices.filter(isPersistedMailNotice) : [];
        const maxSeq = loaded.reduce((max, item) => Math.max(max, item.seq), 0);
        this.#noticeSeq = typeof raw.latest === "number" && Number.isSafeInteger(raw.latest) && raw.latest >= maxSeq ? raw.latest : maxSeq;
        this.#notices = loaded;
        this.#noticesDirty = true;
      }
    } catch {
      // 损坏时不阻塞收信，从空队列开始。
    }
  }

  #trimNotices(): void {
    const openTriaged = this.#notices.filter((item) => item.status === "open" && item.mailId !== undefined);
    const others = this.#notices.filter((item) => !(item.status === "open" && item.mailId !== undefined)).slice(-NOTICES_KEPT);
    this.#notices = [...others, ...openTriaged].sort((a, b) => a.seq - b.seq);
  }

  #persistNotices(): void {
    this.#noticesDirty = true;
    const snapshot = {
      version: 1,
      latest: this.#noticeSeq,
      notices: this.#notices.filter((item) => item.mailId !== undefined),
    };
    const write = this.#noticeSaving.then(async () => {
      await writeFileAtomic(this.#noticesFile, `${JSON.stringify(snapshot, null, 2)}\n`);
    });
    this.#noticeSaving = write.catch((error: unknown) => {
      console.warn(`[mail] 桌面邮件提醒写盘失败：${error instanceof Error ? error.message : String(error)}`);
    });
  }

  #notify(accountId: string, title: string, body: string): void {
    this.#ensureNoticesLoaded();
    this.#noticeSeq += 1;
    this.#notices.push({ seq: this.#noticeSeq, kind: "mail", accountId, status: "open", title, body, at: new Date(this.#now()).toISOString() });
    this.#trimNotices();
  }

  /** 把筛选器判定为重要的邮件推入桌面提醒队列（同时供系统通知与置顶弹框消费），并持久化防重启丢失。 */
  pushNotice(item: MailPush): MailNotice {
    this.#ensureNoticesLoaded();
    const existing = this.#notices.find((entry) => entry.status === "open" && entry.mailId === item.id);
    if (existing) return existing;
    this.#noticeSeq += 1;
    const notice: MailNotice = {
      seq: this.#noticeSeq,
      kind: "mail",
      accountId: item.accountId,
      status: "open",
      title: item.title,
      body: item.body,
      at: new Date(this.#now()).toISOString(),
      mailId: item.id,
      accountLabel: item.accountLabel,
      sender: item.sender,
      subject: item.subject,
      category: item.category,
      summary: item.summary,
      ...(item.unjudged ? { unjudged: true } : {}),
    };
    this.#notices.push(notice);
    this.#trimNotices();
    this.#persistNotices();
    this.#changed();
    return notice;
  }

  /** 关闭一条桌面邮件提醒（用户点查看、转 TODO、已读或忽略）。传 mailId 时额外校验匹配，防止误关。 */
  dismissNotice(seq: number, mailId?: number): boolean {
    this.#ensureNoticesLoaded();
    const target = this.#notices.find(
      (entry) => entry.seq === seq && entry.status === "open" && (mailId === undefined || entry.mailId === mailId),
    );
    if (!target) return false;
    target.status = "closed";
    this.#trimNotices();
    if (target.mailId !== undefined || this.#noticesDirty) this.#persistNotices();
    this.#changed();
    return true;
  }

  /** 邮件已在别处标为已读、删除或超时过期时，自动关闭对应待处理提醒，避免弹框脱离状态一直挂着。 */
  #reconcileNotices(): boolean {
    if (this.#closed) return false;
    this.#ensureNoticesLoaded();
    if (this.#notices.length === 0) return false;
    const hasStore = this.#opened !== null || existsSync(this.#file);
    const now = this.#now();
    let changed = false;
    for (const notice of this.#notices) {
      if (notice.status !== "open" || notice.mailId === undefined) continue;
      if (this.#pendingSeen.has(notice.mailId)) continue;
      const issuedMs = Date.parse(notice.at);
      if (Number.isFinite(issuedMs) && now - issuedMs > NOTICE_EXPIRE_MS) {
        notice.status = "closed";
        changed = true;
        continue;
      }
      if (!hasStore) continue;
      const row = this.#store.message(notice.mailId);
      if (!row || row.seen) {
        notice.status = "closed";
        changed = true;
      }
    }
    if (changed) {
      this.#trimNotices();
      this.#persistNotices();
    }
    return changed;
  }

  notices(): MailNotices {
    this.#reconcileNotices();
    return { epoch: this.#epoch, latest: this.#noticeSeq, notices: this.#notices };
  }

  // --- 读信 ---

  #targets(target: MailFolderTarget): Array<{ account: MailAccountRow; folder: string; windowMin: number }> {
    const rows = target.accountId === undefined ? this.#accounts() : [this.#account(target.accountId)];
    return rows.flatMap((account) => {
      const folder =
        target.accountId !== undefined && target.folder !== undefined
          ? this.#store.folder(account.id, target.folder)
          : this.#inbox(account.id);
      return folder && folder.windowMin !== null ? [{ account, folder: folder.path, windowMin: folder.windowMin }] : [];
    });
  }

  /** 只读本地索引，不碰网络。 */
  messages(query: MailListQuery): MailListView {
    const targets = this.#targets(query);
    const limit = query.limit ?? LIST_LIMIT;
    const cursor = query.cursor === undefined ? undefined : parseCursor(query.cursor);
    if (targets.length === 0) return { messages: [], cursor: null, olderOnServer: false };
    const rows = this.#store.list(
      targets.map((item) => ({ accountId: item.account.id, folder: item.folder, windowMin: item.windowMin })),
      { filter: query.filter, before: cursor, limit: limit + 1 },
    );
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      messages: page.map(summaryOf),
      cursor: rows.length > limit && last ? `${last.dateMs}_${last.id}` : null,
      olderOnServer: targets.some((item) => item.windowMin > 0),
    };
  }

  #message(id: number): MailMessageRow {
    const row = this.#accounts().length > 0 ? this.#store.message(id) : null;
    if (!row) throw new MailError("NOT_FOUND", "邮件不存在，可能已被删除或移走");
    return row;
  }

  async message(id: number): Promise<MailDetail> {
    const body = await this.#body(this.#message(id));
    const row = this.#message(id);
    return { ...summaryOf(row), cc: row.cc, replyTo: row.replyTo, ...body };
  }

  /**
   * 后台任务取邮件：邮箱登录失败或正在退避时不连服务器（免得反复用错的授权码登录被锁），
   * 正文已在本地时照常返回。
   */
  async backgroundMessage(id: number): Promise<MailDetail> {
    const row = this.#message(id);
    const runtime = this.#runtime(row.accountId);
    const blocked = runtime.state === "auth" || this.#now() < runtime.retryAt;
    if (blocked && !this.#store.body(row.id, this.#now())) throw new MailError("MAIL_UNREACHABLE", "邮箱暂时连不上");
    return this.message(id);
  }

  #body(row: MailMessageRow): Promise<MailBodyRow> {
    const cached = this.#store.body(row.id, this.#now());
    if (cached) return Promise.resolve(cached);
    const running = this.#bodies.get(row.id);
    if (running) return running;
    const job = this.#use(this.#account(row.accountId), (session) =>
      session.withFolder(row.folder, async (folder) => {
        this.#checkValidity(this.#account(row.accountId), row.folder, folder);
        const body = this.#store.message(row.id) ? await readBody(folder, row.uid) : null;
        if (!body) throw new MailError("NOT_FOUND", "这封邮件已不在服务器上，可能被删除或移走了");
        this.#store.saveBody(row.id, body, snippetOf(body.text), this.#now());
        return body;
      }),
    ).finally(() => this.#bodies.delete(row.id));
    this.#bodies.set(row.id, job);
    return job;
  }

  /** 逐封取、逐封放开文件夹，用户这时点开别的邮件最多等一封。 */
  async #prefetch(account: MailAccountRow, folder: string): Promise<void> {
    let loaded = 0;
    for (const row of this.#store.withoutBody(account.id, folder, PREFETCH_RECENT, PREFETCH_PER_PASS)) {
      if (this.#closed || !this.#runtimes.has(account.id)) return;
      try {
        await this.#body(row);
        loaded += 1;
      } catch (error) {
        if (!(error instanceof MailError && error.code === "NOT_FOUND")) break;
      }
    }
    if (loaded > 0) this.#changed();
  }

  /** 存到「下载」文件夹。单独开一个连接，大附件不会卡住收信。 */
  async saveAttachment(id: number, part: string): Promise<MailSaveResult> {
    const row = this.#message(id);
    const { attachments } = await this.#body(row);
    const attachment = attachments.find((item) => item.part === part);
    if (!attachment) throw new MailError("NOT_FOUND", "附件不存在");
    const account = this.#account(row.accountId);
    return this.#alone(account, (session) =>
      session.withFolder(row.folder, async (folder) => {
        this.#sameFolder(row, folder);
        const content = await folder.stream(row.uid, part);
        if (!content) throw new MailError("NOT_FOUND", "这封邮件已不在服务器上");
        return await saveDownload(this.#options.downloadsDir ?? join(homedir(), "Downloads"), attachment.filename, content, this.#options.platform);
      }),
    );
  }

  /** 单独开一个连接做大块传输，不占用收信的连接；不自动重试。 */
  async #alone<T>(account: MailAccountRow, run: (session: ImapSession) => Promise<T>): Promise<T> {
    const session = await this.#login(account, await this.#password(account));
    this.#extra.add(session);
    try {
      return await deadline(run(session), DOWNLOAD_MS, () => session.close());
    } catch (error) {
      throw toMailError(error, account.provider, account.host);
    } finally {
      this.#extra.delete(session);
      session.close();
    }
  }

  #sameFolder(row: MailMessageRow, folder: OpenFolder): void {
    if (folder.uidValidity !== this.#store.folder(row.accountId, row.folder)?.uidValidity) {
      throw new MailError("NOT_FOUND", "文件夹已在服务器上重建，请刷新后重试");
    }
    // 排队等文件夹时可能已经重建并重新收过，编号会对上另一封信。
    this.#message(row.id);
  }

  /** 先改本地让界面立刻反应，服务器没接受就改回来。 */
  async setFlags(input: MailFlagInput): Promise<void> {
    const rows = input.ids.map((id) => this.#message(id));
    try {
      await this.#setFlags(rows, input);
    } finally {
      // 改回的也要通知，界面才跟着改回。
      this.#changed();
    }
  }

  async #setFlags(rows: readonly MailMessageRow[], input: MailFlagInput): Promise<void> {
    for (const flag of ["seen", "flagged"] as const) {
      const on = input[flag];
      if (on === undefined) continue;
      const groups = new Map<string, MailMessageRow[]>();
      for (const row of rows) {
        if (row[flag] === on) continue;
        const key = `${row.accountId}\n${row.folder}`;
        groups.set(key, [...(groups.get(key) ?? []), row]);
      }
      if (groups.size === 0) continue;
      if (flag === "seen") {
        for (const group of groups.values()) for (const row of group) this.#pendingSeen.add(row.id);
      }
      for (const group of groups.values()) this.#store.setFlag(group.map((row) => row.id), flag, on);
      // 连接可能正被收信、取正文占着，等服务器回话再通知，左侧未读数会迟迟不变。
      this.#changed();
      await Promise.all(
        [...groups.values()].map(async (group) => {
          const first = group[0]!;
          const ids = group.map((row) => row.id);
          try {
            await this.#use(this.#account(first.accountId), (session) =>
              session.withFolder(first.folder, async (folder) => {
                if (folder.uidValidity !== this.#store.folder(first.accountId, first.folder)?.uidValidity) {
                  throw new MailError("NOT_FOUND", "文件夹已在服务器上重建，请刷新后重试");
                }
                await folder.store(group.map((row) => row.uid), flag, on);
                // 同步可能刚好在改动前读走了旧标记又写回来，以服务器接受的为准。
                // 要在放开文件夹之前写：排在后面的操作（例如全部已读）才不会被这里盖掉。
                if (!this.#closed) this.#store.setFlag(ids, flag, on);
              }),
            );
          } catch (error) {
            if (!this.#closed) this.#store.setFlag(ids, flag, !on);
            throw error;
          } finally {
            if (flag === "seen") for (const id of ids) this.#pendingSeen.delete(id);
          }
        }),
      );
      if (flag === "seen" && !this.#closed) this.#reconcileNotices();
    }
  }

  /**
   * 把文件夹（合并视图是各收件箱）里的未读全部标成已读，包括还没翻到的旧邮件；返回标了多少封。
   * 比本地最新一封还新的不动：用户还没在列表里见过它们。
   */
  async markAllRead(target: MailFolderTarget): Promise<number> {
    const results = await Promise.allSettled(
      this.#targets(target).map(({ account, folder }) => {
        const runtime = this.#runtime(account.id);
        // 中途改了设置或移除了邮箱就停下：不再动旧邮箱，也不把结果写进新邮箱的索引。
        const check = (): void => {
          if (!this.#isCurrent(account.id, runtime)) throw new MailError("MAIL_UNREACHABLE", "邮箱设置已更改，请重试");
        };
        return this.#use(account, (session) =>
          session.withFolder(folder, async (opened) => {
            check();
            if (this.#checkValidity(account, folder, opened)?.windowMin == null) return 0;
            const upTo = this.#store.maxUid(account.id, folder);
            const unseen = await opened.unseen();
            check();
            const uids = unseen.filter((uid) => uid <= upTo);
            // 每批成功就记到本地，后面的批次失败时两边也对得上。
            for (let at = 0; at < uids.length; at += FLAG_BATCH) {
              const batch = uids.slice(at, at + FLAG_BATCH);
              await opened.store(batch, "seen", true);
              check();
              this.#store.markSeen(account.id, folder, batch[batch.length - 1]!, unseen.length - at - batch.length);
            }
            this.#store.markSeen(account.id, folder, upTo, unseen.length - uids.length);
            return uids.length;
          }),
        );
      }),
    );
    this.#changed();
    const failed = results.find((item): item is PromiseRejectedResult => item.status === "rejected");
    if (failed) throw failed.reason;
    return results.reduce((sum, item) => sum + (item.status === "fulfilled" ? item.value : 0), 0);
  }

  /** 默认只搜本地；`remote` 时再到服务器上搜，结果并入本地。 */
  async search(query: string, options: { accountId?: string | undefined; folder?: string | undefined; remote?: boolean | undefined } = {}): Promise<MailSearchView> {
    const accounts = options.accountId === undefined ? this.#accounts() : [this.#account(options.accountId)];
    if (accounts.length === 0) return { messages: [], failed: [] };
    const failed: MailSearchView["failed"] = [];
    const found = new Map<number, MailMessageRow>();
    for (const row of this.#store.search(query, options.accountId, SEARCH_LIMIT)) found.set(row.id, row);
    if (options.remote) {
      await Promise.all(
        accounts.map(async (account) => {
          try {
            for (const row of await this.#searchRemote(account, query, options.folder)) found.set(row.id, row);
          } catch (error) {
            failed.push({ accountId: account.id, message: toMailError(error, account.provider, account.host).message });
          }
        }),
      );
    }
    const rows = [...found.values()].sort((left, right) => right.dateMs - left.dateMs || right.id - left.id);
    const seen = new Set<string>();
    const unique = rows.filter((row) => {
      if (row.rfcId === "") return true;
      const key = `${row.accountId}\n${row.rfcId}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return { messages: unique.map(summaryOf), failed };
  }

  async #searchRemote(account: MailAccountRow, query: string, folder: string | undefined): Promise<MailMessageRow[]> {
    const folders = this.#store.folders(account.id);
    // Gmail 的「所有邮件」一次能搜全；别家没有，搜收件箱。
    const path = folder ?? (folders.find((item) => item.role === "all") ?? folders.find((item) => item.role === "inbox"))?.path;
    if (path === undefined) return [];
    return this.#use(account, (session) =>
      session.withFolder(path, async (opened) => {
        if (!this.#checkValidity(account, path, opened)) return [];
        // 比本地最新一封还新的留给同步去取：先存进来会让同步以为它之前的都取过了，中间的新邮件就丢了。
        const newest = this.#store.folder(account.id, path)?.windowMin == null ? Number.POSITIVE_INFINITY : this.#store.maxUid(account.id, path);
        const uids = (await opened.search(query)).filter((uid) => uid <= newest).slice(-SEARCH_REMOTE);
        const missing = uids.filter((uid) => this.#store.messageByUid(account.id, path, uid) === null);
        this.#store.saveEnvelopes(account.id, path, await opened.envelopes(missing));
        return uids.flatMap((uid) => this.#store.messageByUid(account.id, path, uid) ?? []);
      }),
    );
  }

  // --- 写信 ---

  /** 同一个 `sendId` 只发一次：按钮连点、请求重试都拿到同一个结果。失败了才允许再发。 */
  send(input: MailComposeInput, uploads: readonly MailUpload[] = []): Promise<MailSendResult> {
    const known = this.#sends.get(input.sendId);
    if (known) return known;
    const job = this.#send(input, uploads);
    this.#sends.set(input.sendId, job);
    job.then(
      () => {
        this.#sent.push(input.sendId);
        // 只忘掉早就发完的，还在发的不能忘。
        if (this.#sent.length > SENT_KEPT) this.#sends.delete(this.#sent.shift()!);
      },
      () => this.#sends.delete(input.sendId),
    );
    return job;
  }

  async #send(input: MailComposeInput, uploads: readonly MailUpload[]): Promise<MailSendResult> {
    const account = this.#account(input.accountId);
    const to = [...new Map([...input.to, ...input.cc, ...input.bcc].map((item) => [item.address.toLowerCase(), item.address])).values()];
    if (to.length === 0) throw new MailError("INVALID_INPUT", "请填写收件人");
    // 编号由 sendId 定：没把握有没有发出去时重发，对方的邮箱还能认出是同一封。
    const messageId = `<${input.sendId}@${emailDomain(account.email)}>`;
    const draft = await this.#outgoing(account, input, uploads, messageId);
    const raw = await buildMessage(draft, { keepBcc: false });
    const copy = input.bcc.length > 0 ? await buildMessage(draft, { keepBcc: true }) : raw;
    const { smtpHost } = smtpOf(account);
    const smtp = await this.#smtp(account);
    let result: MailSendResult;
    try {
      result = await smtp.send({ from: account.email, to }, raw);
    } catch (error) {
      throw toSendError(error, account.provider, smtpHost, smtp.handed);
    } finally {
      this.#extra.delete(smtp);
      smtp.close();
    }
    // 信已经发出去了，下面这些都不能再让它显示成失败。
    this.#later(this.#afterSend(account, input, messageId, copy));
    return result;
  }

  async #smtp(account: MailAccountRow): Promise<SmtpSession> {
    const { smtpHost: host, smtpPort: port } = smtpOf(account);
    const target = { host, port, user: account.user, password: await this.#password(account) };
    const connect = async (proxy?: string): Promise<SmtpSession> => {
      const session = await (this.#options.connectSmtp ?? connectSmtp)({ ...target, ...(proxy ? { proxy } : {}) });
      if (!this.#closed) {
        this.#extra.add(session);
        return session;
      }
      session.close();
      throw new MailError("MAIL_UNREACHABLE", "邮箱服务已停止，邮件没有发出");
    };
    const proxy = mailProvider(account.provider).abroad ? await (this.#options.proxy ?? defaultProxy)() : undefined;
    if (proxy) {
      try {
        return await connect(proxy);
      } catch (error) {
        const known = toSendError(error, account.provider, host, false);
        if (known.code === "MAIL_AUTH") throw known;
      }
    }
    try {
      return await connect();
    } catch (error) {
      throw toSendError(error, account.provider, host, false);
    }
  }

  async #outgoing(account: MailAccountRow, input: MailComposeInput, uploads: readonly MailUpload[], messageId: string) {
    const files: OutgoingFile[] = uploads.map((item) => ({
      filename: safeFilename(item.filename) || "附件",
      contentType: item.contentType || "application/octet-stream",
      content: Buffer.from(item.bytes),
    }));
    files.unshift(...(await this.#keptFiles(input.keep)));
    const source = input.source && this.#store.message(input.source.id);
    let quote = "";
    if (input.quote && input.source) {
      if (!source) throw new MailError("NOT_FOUND", "原邮件已经不在了。去掉「附上原邮件」后可以继续发送。");
      quote = quoteHtml(source, await this.#body(source), input.source.kind);
    }
    const size = files.reduce((sum, item) => sum + item.content.length, htmlBytes(input.html) + htmlBytes(quote));
    if (size > MAIL_SEND_MAX_BYTES) throw tooLarge();
    return {
      from: { name: account.senderName, address: account.email },
      to: input.to,
      cc: input.cc,
      bcc: input.bcc,
      subject: input.subject,
      html: input.html,
      quote,
      messageId,
      files,
      date: new Date(this.#now()),
      ...(source && source.rfcId !== "" && input.source?.kind === "reply"
        ? { inReplyTo: { messageId: source.rfcId, references: await this.#references(source) } }
        : {}),
    };
  }

  /** 只影响对方那边怎么归到同一个会话，取不到就算了。 */
  async #references(row: MailMessageRow): Promise<string[]> {
    try {
      return (await this.#extras(row))?.references ?? [];
    } catch {
      return [];
    }
  }

  #extras(row: MailMessageRow): Promise<{ references: string[]; bcc: MailAddress[] } | null> {
    return this.#use(this.#account(row.accountId), (session) =>
      session.withFolder(row.folder, (folder) => {
        this.#sameFolder(row, folder);
        return folder.extras(row.uid);
      }),
    );
  }

  /** 把转发的原附件、草稿里的附件取回来。 */
  async #keptFiles(refs: readonly MailFileRef[]): Promise<OutgoingFile[]> {
    const files: OutgoingFile[] = [];
    let left = MAIL_SEND_MAX_BYTES;
    for (const id of new Set(refs.map((item) => item.id))) {
      const row = this.#message(id);
      const { attachments } = await this.#body(row);
      const wanted = refs.filter((item) => item.id === id).map((item) => {
        const found = attachments.find((attachment) => attachment.part === item.part);
        if (!found) throw new MailError("NOT_FOUND", "有一个附件已经不在原邮件里了，请移除后重试");
        return found;
      });
      await this.#alone(this.#account(row.accountId), (session) =>
        session.withFolder(row.folder, async (folder) => {
          this.#sameFolder(row, folder);
          for (const item of wanted) {
            const read = await folder.read(row.uid, item.part, left);
            if (!read) throw new MailError("NOT_FOUND", `附件「${item.filename}」已不在服务器上，请移除后重试`);
            if (read.truncated) throw tooLarge();
            left -= read.bytes.length;
            files.push({ filename: item.filename, contentType: item.contentType, content: read.bytes });
          }
        }),
      );
    }
    return files;
  }

  async #afterSend(account: MailAccountRow, input: MailComposeInput, messageId: string, raw: Buffer): Promise<void> {
    if (input.draftId !== null) await this.#removeDraft(input.draftId).catch(() => undefined);
    if (input.source?.kind === "reply") await this.#markAnswered(input.source.id).catch(() => undefined);
    this.#changed();
    try {
      await this.#keepSentCopy(account, messageId, raw);
    } catch (error) {
      if (this.#closed) return;
      this.#notify(account.id, "邮件已发出，但没能存进「已发送」", `${input.subject || "（无主题）"}：${toMailError(error, account.provider, account.host).message}`);
    }
    this.#changed();
  }

  async #markAnswered(id: number): Promise<void> {
    const row = this.#message(id);
    await this.#use(this.#account(row.accountId), (session) =>
      session.withFolder(row.folder, async (folder) => {
        this.#sameFolder(row, folder);
        await folder.store([row.uid], "answered", true);
        this.#store.setFlag([id], "answered", true);
      }),
    );
  }

  async #keepSentCopy(account: MailAccountRow, messageId: string, raw: Buffer): Promise<void> {
    const sent = this.#folderOf(account.id, "sent");
    if (!sent) throw new MailError("NOT_FOUND", "这个邮箱没有「已发送」文件夹");
    for (const wait of this.#options.sentWaitsMs ?? SENT_WAITS_MS) {
      await new Promise((resolve) => setTimeout(resolve, wait));
      if (this.#closed) return;
      const stored = await this.#use(account, (session) =>
        session.withFolder(sent.path, async (folder) => {
          const uids = await folder.uids();
          return (await folder.since(uids[uids.length - 20] ?? 0)).some((item) => item.messageId === messageId);
        }),
      );
      if (stored) return this.#syncFolder(account, sent.path, false);
    }
    await this.#alone(account, (session) => session.append(sent.path, raw, ["\\Seen"]));
    await this.#syncFolder(account, sent.path, false);
  }

  #folderOf(accountId: string, role: MailFolderRow["role"]): MailFolderRow | undefined {
    return this.#store.folders(accountId).find((item) => item.role === role && item.selectable);
  }

  /** 存进服务器上的草稿箱，别的设备也能接着写；旧的那份存好后才删。 */
  async saveDraft(input: MailComposeInput, uploads: readonly MailUpload[] = []): Promise<MailDraftSaved> {
    const account = this.#account(input.accountId);
    const drafts = this.#folderOf(account.id, "drafts");
    if (!drafts) throw new MailError("NOT_FOUND", "这个邮箱没有草稿箱");
    const messageId = `<draft.${randomUUID()}@${emailDomain(account.email)}>`;
    const raw = await buildMessage(await this.#outgoing(account, input, uploads, messageId), { keepBcc: true });
    await this.#alone(account, (session) => session.append(drafts.path, raw, ["\\Draft", "\\Seen"]));
    if (input.draftId !== null) await this.#removeDraft(input.draftId).catch(() => undefined);
    // 可能赶上一次更早开始的同步，那次看不到新草稿，再来一次。
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await this.#syncFolder(account, drafts.path, false).catch(() => undefined);
      const saved = this.#store.messageByRfcId(account.id, drafts.path, messageId);
      if (saved) {
        this.#store.saveDraftMeta(account.id, messageId, { html: input.html, source: input.source, quote: input.quote, uid: saved.uid });
        return { draftId: saved.id };
      }
    }
    return { draftId: null };
  }

  #draftRow(id: number): MailMessageRow {
    const row = this.#message(id);
    if (this.#store.folder(row.accountId, row.folder)?.role !== "drafts") throw new MailError("INVALID_INPUT", "这封邮件不是草稿");
    return row;
  }

  /** 只删草稿箱里的。 */
  async #removeDraft(id: number): Promise<void> {
    const row = this.#draftRow(id);
    const account = this.#account(row.accountId);
    await this.#use(account, (session) =>
      session.withFolder(row.folder, async (folder) => {
        this.#sameFolder(row, folder);
        await folder.remove([row.uid]);
      }),
    );
    this.#store.removeDraftMeta(row.accountId, row.rfcId);
    await this.#syncFolder(account, row.folder, false);
  }

  /** 打开草稿继续写。 */
  async draft(id: number): Promise<MailDraftView> {
    const row = this.#draftRow(id);
    const body = await this.#body(row);
    const extras = await this.#extras(row);
    // 本机还有缓存，但服务器上已经没了；继续写会丢掉密送人，也可能不是最新的内容。
    if (!extras) throw new MailError("NOT_FOUND", "这份草稿已经不在服务器上了，请刷新草稿箱");
    const stored = this.#store.draftMeta(row.accountId, row.rfcId);
    const meta = stored?.uid === row.uid ? stored : null;
    // 原邮件不在了就没法重新拼引用，改用草稿里存好的整篇内容。
    const own = meta && (meta.source === null || !meta.quote || this.#store.message(meta.source.id) !== null) ? meta : null;
    // 只读到前一部分就接着写，存回去会把后面的内容弄丢。
    if (!own && body.truncated) throw new MailError("INVALID_INPUT", "这份草稿太长，这里只能读到一部分。请用原来的邮件客户端继续写");
    return {
      draftId: id,
      accountId: row.accountId,
      to: row.to.filter((item) => item.address !== ""),
      cc: row.cc.filter((item) => item.address !== ""),
      bcc: extras.bcc.filter((item) => item.address !== ""),
      subject: row.subject,
      html: own?.html ?? body.html ?? textToHtml(body.text),
      source: own?.source ?? null,
      quote: own?.quote ?? false,
      attachments: body.attachments.map((item) => ({ ...item, id })),
    };
  }

  contacts(query: string): MailAddress[] {
    return this.#accounts().length === 0 ? [] : this.#store.contacts(query, CONTACTS_LIMIT);
  }

  /** 网页写到一半的内容；格式由网页自己定。 */
  unsent(): string | null {
    return this.#accounts().length === 0 ? null : this.#store.unsent();
  }

  setUnsent(data: string | null): void {
    if (this.#accounts().length > 0) this.#store.setUnsent(data);
  }

  // --- 收尾 ---

  #later(job: Promise<void>): void {
    const guarded: Promise<void> = job.catch(() => undefined).finally(() => this.#background.delete(guarded));
    this.#background.add(guarded);
  }

  /** 等后台同步和预取结束；测试和退出时用。 */
  async settled(): Promise<void> {
    while (this.#background.size > 0) await Promise.all(this.#background);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    const store = this.#opened;
    this.#closed = true;
    for (const runtime of this.#runtimes.values()) runtime.session?.close();
    for (const session of this.#extra) session.close();
    // 断开后剩下的任务会很快失败；最多等 2 秒，不拖住退出。
    await Promise.race([this.settled(), new Promise((resolve) => setTimeout(resolve, 2_000))]);
    await this.#noticeSaving;
    this.#opened = null;
    store?.close();
  }
}

function isPersistedMailNotice(value: unknown): value is MailNotice {
  if (typeof value !== "object" || value === null) return false;
  const item = value as Partial<MailNotice>;
  return (
    typeof item.seq === "number" &&
    Number.isSafeInteger(item.seq) &&
    item.seq > 0 &&
    item.kind === "mail" &&
    typeof item.accountId === "string" &&
    (item.status === "open" || item.status === "closed") &&
    typeof item.title === "string" &&
    typeof item.body === "string" &&
    typeof item.at === "string" &&
    (item.mailId === undefined || (typeof item.mailId === "number" && Number.isSafeInteger(item.mailId) && item.mailId > 0))
  );
}

/** Gmail 显示应用专用密码时每四位有个空格，粘贴过来要去掉。 */
function normalizePassword(password: string): string {
  const trimmed = password.trim();
  if (trimmed === "") throw new MailError("INVALID_INPUT", "请填写授权码或密码");
  return /^[a-z]{4}(?:\s[a-z]{4}){3}$/u.test(trimmed) ? trimmed.replace(/\s/gu, "") : trimmed;
}

function smtpOf(row: MailAccountRow): { smtpHost: string; smtpPort: number } {
  return { smtpHost: row.smtpHost ?? defaultSmtpHost(row.host), smtpPort: row.smtpPort ?? SMTP_PORT };
}

function tooLarge(): MailError {
  return new MailError("INVALID_INPUT", `邮件太大：正文和附件加起来不能超过 ${MAIL_SEND_MAX_BYTES / 1024 / 1024} MB`);
}

/** 正文占多大；图片是 base64，按原大小算。 */
function htmlBytes(html: string): number {
  let encoded = 0;
  for (const match of html.matchAll(/;base64,([\w+/=]*)/gu)) encoded += match[1]!.length;
  return Buffer.byteLength(html) - Math.floor(encoded / 4);
}

function textToHtml(text: string): string {
  const escaped = text.replace(/[&<>]/gu, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[char]!);
  return escaped.split("\n").map((line) => `<div>${line === "" ? "<br>" : line}</div>`).join("");
}

function deadline<T>(job: Promise<T>, ms: number, onTimeout: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      onTimeout();
      reject(new MailError("MAIL_UNREACHABLE", "邮箱服务器太久没有回应，请稍后重试"));
    }, ms);
    job.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

function parseCursor(cursor: string): { dateMs: number; id: number } {
  const match = /^(-?\d+)_(\d+)$/u.exec(cursor);
  if (!match) throw new MailError("INVALID_INPUT", "翻页位置不正确");
  return { dateMs: Number(match[1]), id: Number(match[2]) };
}

function summaryOf(row: MailMessageRow): MailSummary {
  const { uid: _uid, rfcId: _rfc, dateMs: _date, cc: _cc, replyTo: _reply, ...summary } = row;
  return summary;
}

function senderName(item: RemoteEnvelope): string {
  return item.from?.name || item.from?.address || "未知发件人";
}

async function readParts(folder: OpenFolder, uid: number, parts: readonly RemotePart[]): Promise<{ text: string; truncated: boolean }> {
  const texts: string[] = [];
  let left = MAX_TEXT;
  let truncated = false;
  for (const part of parts) {
    if (left <= 0) {
      truncated = true;
      break;
    }
    const read = await folder.read(uid, part.part, left);
    if (!read) continue;
    left -= read.bytes.length;
    truncated ||= read.truncated;
    texts.push(read.bytes.toString("utf8"));
  }
  return { text: texts.join("\n"), truncated };
}

/** 取正文和正文里引用的内嵌图片；附件只列出来，不下载。邮件已不在时返回 null。 */
async function readBody(folder: OpenFolder, uid: number): Promise<MailBodyRow | null> {
  const structure = await folder.structure(uid);
  if (!structure) return null;
  const html = await readParts(folder, uid, structure.html);
  const plain = await readParts(folder, uid, structure.text);
  const images = new Map<string, string>();
  const extra: RemotePart[] = [];
  let left = MAX_INLINE;
  for (const part of structure.inline) {
    const used = html.text.includes(`cid:${part.cid}`) || html.text.includes(`cid:${encodeURIComponent(part.cid)}`);
    if (!used || part.size > left || !/^image\/[\w.+-]+$/u.test(part.type)) {
      extra.push(part);
      continue;
    }
    const read = await folder.read(uid, part.part, left);
    if (!read || read.truncated) {
      extra.push(part);
      continue;
    }
    left -= read.bytes.length;
    images.set(part.cid, `data:${part.type};base64,${read.bytes.toString("base64")}`);
  }
  const cleaned = html.text.trim() === "" ? null : cleanMailHtml(html.text, images);
  return {
    html: cleaned?.html ?? null,
    text: plain.text.trim() !== "" ? plain.text : htmlToText(html.text),
    remoteImages: cleaned?.remoteImages ?? false,
    truncated: html.truncated || plain.truncated,
    attachments: [...structure.attachments, ...extra].map(attachmentOf),
  };
}

const EXTENSIONS: Record<string, string> = {
  "message/rfc822": ".eml",
  "text/calendar": ".ics",
  "text/html": ".html",
  "text/plain": ".txt",
  "application/pdf": ".pdf",
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/gif": ".gif",
};

function attachmentOf(part: RemotePart): MailAttachmentView {
  return {
    part: part.part,
    filename: safeFilename(part.filename) || `附件-${part.part}${EXTENSIONS[part.type] ?? ""}`,
    contentType: part.type,
    size: part.size,
  };
}

/** 附件名由发件人决定：去掉路径、控制字符和能伪装扩展名的反向书写符。 */
export function safeFilename(name: string): string {
  const cleaned = name
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, "")
    .replace(/[/\\:]/gu, "_")
    .replace(/^[.\s]+|[.\s]+$/gu, "");
  const extension = extname(cleaned).slice(0, 20);
  const stem = extension ? cleaned.slice(0, -extension.length) : cleaned;
  // 文件系统按字节限长，中文一个字占 3 字节。
  let short = stem;
  while (Buffer.byteLength(short + extension) > 200) short = [...short].slice(0, -1).join("");
  return short + extension;
}

async function saveDownload(dir: string, filename: string, content: NodeJS.ReadableStream, platform: NodeJS.Platform): Promise<MailSaveResult> {
  await mkdir(dir, { recursive: true });
  const extension = extname(filename);
  const stem = extension ? filename.slice(0, -extension.length) : filename;
  for (let index = 0; index < 1_000; index += 1) {
    const name = index === 0 ? filename : `${stem} (${index})${extension}`;
    const path = join(dir, name);
    let handle;
    try {
      // wx：同名文件不覆盖，也不会顺着别人放好的符号链接写出去。
      handle = await open(path, "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw new MailError("MAIL_REJECTED", `不能写入下载文件夹：${error instanceof Error ? error.message : "未知错误"}`);
    }
    try {
      await pipeline(content, handle.createWriteStream());
    } catch (error) {
      await rm(path, { force: true });
      throw error;
    }
    if (platform === "darwin") await quarantine(path);
    return { path, filename: name };
  }
  throw new MailError("MAIL_REJECTED", "下载文件夹里同名文件太多");
}

/** 像浏览器下载一样打上隔离标记，打开可执行附件时系统会先检查和提示。 */
function quarantine(path: string): Promise<void> {
  const value = `0081;${Math.floor(Date.now() / 1000).toString(16)};U-Brain;`;
  return new Promise((resolve) => {
    execFile("/usr/bin/xattr", ["-w", "com.apple.quarantine", value, path], () => resolve());
  });
}
