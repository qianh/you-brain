import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, open, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, join } from "node:path";
import { pipeline } from "node:stream/promises";

import { YOU_BRAIN_KEYCHAIN_SERVICE } from "../auth/platform-secrets.js";
import { createNamedSecretStore, type SecretBackend } from "../auth/secret-store-factory.js";
import type { SecretStore } from "../auth/secret-store.js";
import { systemProxy } from "../auth/system-proxy.js";
import { MailError, toMailError } from "./errors.js";
import { cleanMailHtml, htmlToText, snippetOf } from "./html.js";
import { connectImap, type ImapConnector, type ImapSession, type OpenFolder, type RemoteEnvelope, type RemotePart } from "./imap.js";
import { detectMailProvider, mailHost, mailProvider } from "./providers.js";
import { MailStore, type MailAccountRow, type MailBodyRow, type MailFolderRow, type MailMessageRow } from "./store.js";
import type {
  MailAccountInput,
  MailAccountPatch,
  MailAccountState,
  MailAccountView,
  MailAttachmentView,
  MailDetail,
  MailFlagInput,
  MailFolderTarget,
  MailListQuery,
  MailListView,
  MailNotice,
  MailNotices,
  MailOverview,
  MailSaveResult,
  MailSearchView,
  MailSummary,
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
const RETRY_MIN_MS = 60_000;
const RETRY_MAX_MS = 15 * 60_000;
const NOTICES_KEPT = 50;
/** 一次到了很多封时只合并提醒一条。 */
const NOTICES_PER_BATCH = 3;

export interface MailServiceOptions {
  dataDir: string;
  platform: NodeJS.Platform;
  backend?: SecretBackend;
  /** 邮箱列表、邮件或状态有变化。 */
  onChange?: () => void;
  connect?: ImapConnector;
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
  readonly #options: MailServiceOptions;
  readonly #connect: ImapConnector;
  readonly #now: () => number;
  readonly #runtimes = new Map<string, Runtime>();
  readonly #bodies = new Map<number, Promise<MailBodyRow>>();
  readonly #background = new Set<Promise<void>>();
  /** 正在下载附件的连接，停止服务时一并断开。 */
  readonly #downloads = new Set<ImapSession>();
  readonly #epoch = randomUUID();
  #notices: MailNotice[] = [];
  #noticeSeq = 0;
  #opened: MailStore | null = null;
  #closed = false;

  constructor(options: MailServiceOptions) {
    this.#options = options;
    this.#file = join(options.dataDir, "mail.sqlite");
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
    return this.#accountView(this.#account(old.id));
  }

  /** 只删本机的索引和密码，服务器上的邮件不动。 */
  async removeAccount(id: string): Promise<void> {
    this.#account(id);
    await this.#secret(id).delete();
    this.#runtimes.get(id)?.session?.close();
    this.#runtimes.delete(id);
    this.#store.removeAccount(id);
    this.#notices = this.#notices.filter((item) => item.accountId !== id);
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
      if (known.role === "inbox") this.#announce(row, result.fresh);
      return result.changed || recovered;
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
    for (const text of texts) {
      this.#noticeSeq += 1;
      this.#notices.push({ seq: this.#noticeSeq, kind: "mail", accountId: row.id, status: "open", ...text, at: new Date(this.#now()).toISOString() });
    }
    this.#notices = this.#notices.slice(-NOTICES_KEPT);
  }

  notices(): MailNotices {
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
    const session = await this.#login(account, await this.#password(account));
    this.#downloads.add(session);
    try {
      return await deadline(
        session.withFolder(row.folder, async (folder) => {
          if (folder.uidValidity !== this.#store.folder(account.id, row.folder)?.uidValidity) {
            throw new MailError("NOT_FOUND", "文件夹已在服务器上重建，请刷新后重试");
          }
          const content = await folder.stream(row.uid, part);
          if (!content) throw new MailError("NOT_FOUND", "这封邮件已不在服务器上");
          return await saveDownload(this.#options.downloadsDir ?? join(homedir(), "Downloads"), attachment.filename, content, this.#options.platform);
        }),
        DOWNLOAD_MS,
        () => session.close(),
      );
    } catch (error) {
      throw toMailError(error, account.provider, account.host);
    } finally {
      this.#downloads.delete(session);
      session.close();
    }
  }

  /** 先改本地让界面立刻反应，服务器没接受就改回来。 */
  async setFlags(input: MailFlagInput): Promise<void> {
    const rows = input.ids.map((id) => this.#message(id));
    for (const flag of ["seen", "flagged"] as const) {
      const on = input[flag];
      if (on === undefined) continue;
      const groups = new Map<string, MailMessageRow[]>();
      for (const row of rows) {
        if (row[flag] === on) continue;
        const key = `${row.accountId}\n${row.folder}`;
        groups.set(key, [...(groups.get(key) ?? []), row]);
      }
      await Promise.all(
        [...groups.values()].map(async (group) => {
          const first = group[0]!;
          const ids = group.map((row) => row.id);
          this.#store.setFlag(ids, flag, on);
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
          }
        }),
      );
    }
    this.#changed();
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
    for (const session of this.#downloads) session.close();
    // 断开后剩下的任务会很快失败；最多等 2 秒，不拖住退出。
    await Promise.race([this.settled(), new Promise((resolve) => setTimeout(resolve, 2_000))]);
    this.#opened = null;
    store?.close();
  }
}

/** Gmail 显示应用专用密码时每四位有个空格，粘贴过来要去掉。 */
function normalizePassword(password: string): string {
  const trimmed = password.trim();
  if (trimmed === "") throw new MailError("INVALID_INPUT", "请填写授权码或密码");
  return /^[a-z]{4}(?:\s[a-z]{4}){3}$/u.test(trimmed) ? trimmed.replace(/\s/gu, "") : trimmed;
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
