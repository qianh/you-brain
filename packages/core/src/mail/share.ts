import { randomUUID } from "node:crypto";
import { readFile, rename } from "node:fs/promises";
import { join } from "node:path";

import type { MailAccountFile } from "@you-brain/protocol";

import { writeFileAtomic } from "../domain/atomic.js";
import { MAIL_PROVIDERS } from "./providers.js";
import type { MailAccountConfig, MailLocalChange, MailService, MailSharedField } from "./service.js";
import type { MailProviderId } from "./types.js";

/**
 * 邮箱跨设备共享：在任一台电脑或服务器上添加的邮箱，同账号的其他电脑和服务器自动接入。
 *
 * - 邮箱配置（地址、服务器、名称）登记在云盘，一邮箱一个文件；移除时写 `removedAt`，不删文件，移除优先于任何修改。
 *   发布时基于云盘最新内容，只覆盖本机改过的配置项。
 * - 授权码不落云盘：缺授权码的设备经端到端加密隧道向已有它的设备要。对方连同自己实际在用的服务器一起给，
 *   和云盘登记的对得上才用，所以单改云盘里的服务器地址骗不走授权码。
 * - 云盘文件带授权码版本 `secretRev`：改了授权码就换版本，其他设备看到不同就重新来取。
 *   本机只在确知自己的授权码是哪个版本时才给别的设备。
 * - 本机改动先落盘再发布，云盘暂时不可达时下一轮补上。对账期间用户又改了的邮箱，这一轮不碰。
 * - 同一个邮箱地址有多份登记（共享上线前在两台设备上各加过）时，留最早添加的那份；
 *   本机那份先接到保留的那份上，再撤掉自己的登记，中途出错下一轮接着做。
 * - 只在同一个 Google 账号里共享：换账号后，之前的邮箱留在本机但不登记、不给出；切回原账号恢复共享。
 */

export interface MailShareDrive {
  list(): Promise<MailAccountFile[]>;
  /** 基于云盘最新内容改写；返回 null 表示不写。 */
  update(id: string, mutate: (latest: MailAccountFile | null) => MailAccountFile | null): Promise<void>;
}

export interface MailServer {
  host: string;
  port: number;
  user: string;
  smtpHost: string | null;
  smtpPort: number | null;
}

export interface MailSecretOffer extends MailServer {
  secretRev: string;
  password: string;
}

type ShareMail = Pick<
  MailService,
  "accountConfigs" | "addedAtOf" | "secretOf" | "importAccount" | "adoptAccount" | "applyShared" | "forgetAccount"
>;

export interface MailShareOptions {
  dataDir: string;
  mail: () => ShareMail | null;
  /** 云盘没登录或暂时不可用时为 null。 */
  drive: () => MailShareDrive | null;
  /** 当前登录的 Google 账号；未登录为 null。 */
  owner: () => string | null;
  /** 可以去要授权码的设备（在线、同账号、电脑或服务器），不含本机。 */
  peers: () => Promise<string[]>;
  /** 经加密隧道向那台设备要授权码；它没有时返回 null。 */
  fetchSecret: (peer: string, accountId: string) => Promise<MailSecretOffer | null>;
  nowMs?: () => number;
}

interface PendingSave {
  id: string;
  /** 这次改了授权码（版本已换好，存在 revs 里）。 */
  secret: boolean;
  fields: MailSharedField[];
}

/** 本机这份 `from` 并到了 `to`；`from` 在云盘有登记的话要写移除标记。 */
interface PendingMerge {
  from: string;
  to: string;
  registered: boolean;
}

interface ShareState {
  version: 1;
  /** 这些记录属于哪个 Google 账号。 */
  owner: string | null;
  /** 共享上线前加的邮箱登记过没有（只在第一次对账时做）。 */
  registered: boolean;
  /** 本机存的授权码是哪个版本；不知道的不给别的设备。 */
  revs: Record<string, string>;
  pendingSaves: PendingSave[];
  pendingRemovals: MailAccountFile[];
  pendingMerges: PendingMerge[];
  /** 别的 Google 账号下加的邮箱 → 那个账号：不登记、不给出、不合并。 */
  foreign: Record<string, string>;
}

export interface MailShareReport {
  imported: string[];
  updated: string[];
  removed: string[];
  published: string[];
  /** 缺授权码、暂时没有设备能给的邮箱。 */
  waiting: string[];
}

const PROVIDER_IDS = new Set<string>(MAIL_PROVIDERS.map((item) => item.id));

function emailKey(email: string): string {
  return email.trim().toLowerCase();
}

function configOf(file: MailAccountFile): MailAccountConfig {
  return {
    id: file.id,
    email: file.email,
    label: file.label,
    provider: (PROVIDER_IDS.has(file.provider) ? file.provider : "custom") as MailProviderId,
    host: file.host,
    port: file.port,
    user: file.user,
    smtpHost: file.smtpHost,
    smtpPort: file.smtpPort,
    senderName: file.senderName,
  };
}

/** 授权码会交给哪些服务器：这几项一样才算同一个去处。 */
export function sameServer(left: MailServer, right: MailServer): boolean {
  return (
    left.host.trim().toLowerCase() === right.host.trim().toLowerCase() &&
    left.port === right.port &&
    left.user === right.user &&
    (left.smtpHost ?? "").trim().toLowerCase() === (right.smtpHost ?? "").trim().toLowerCase() &&
    left.smtpPort === right.smtpPort
  );
}

function sameConfig(left: MailAccountConfig, right: MailAccountConfig): boolean {
  return sameServer(left, right) && left.label === right.label && left.senderName === right.senderName && left.provider === right.provider;
}

/** 同一个邮箱有多份时留哪份：最早添加的，再按 id。 */
function earlier<T extends { id: string; addedAt: string }>(left: T, right: T): T {
  if (left.addedAt !== right.addedAt) return left.addedAt < right.addedAt ? left : right;
  return left.id < right.id ? left : right;
}

function emptyState(): ShareState {
  return { version: 1, owner: null, registered: false, revs: {}, pendingSaves: [], pendingRemovals: [], pendingMerges: [], foreign: {} };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class MailShare {
  readonly #options: MailShareOptions;
  readonly #file: string;
  readonly #now: () => number;
  #state: ShareState | null = null;
  #loading: Promise<ShareState> | null = null;
  /** 对账和发布排队执行。 */
  #chain: Promise<unknown> = Promise.resolve();
  /** 落盘排队，免得旧内容后写覆盖新内容。 */
  #saving: Promise<void> = Promise.resolve();
  /** 还没处理完的本机改动（退出前要等）。 */
  readonly #inflight = new Set<Promise<void>>();
  /** 用户每改一次邮箱加一；对账前后不一样就说明这期间用户改过，这一轮不碰它。 */
  readonly #touched = new Map<string, number>();

  constructor(options: MailShareOptions) {
    this.#options = options;
    this.#file = join(options.dataDir, "mail-share.json");
    this.#now = options.nowMs ?? Date.now;
  }

  /** 启动时调用：认下当前 Google 账号；换过账号的话，把之前的邮箱划出共享。要在用户能加邮箱之前做。 */
  async bind(): Promise<void> {
    await this.#ready();
  }

  /** 用户在本机改了邮箱：立刻落盘，再排队发布；发布失败的下一轮补。 */
  localChanged(change: MailLocalChange): Promise<void> {
    this.#touched.set(change.id, (this.#touched.get(change.id) ?? 0) + 1);
    const job = this.#record(change);
    this.#inflight.add(job);
    void job.finally(() => this.#inflight.delete(job)).catch(() => undefined);
    return job;
  }

  async #record(change: MailLocalChange): Promise<void> {
    const state = await this.#ready(change.kind === "saved" && change.added ? change.id : null);
    if (state.foreign[change.id] !== undefined) {
      if (change.kind === "removed") delete state.foreign[change.id];
      await this.#save();
      return;
    }
    if (change.kind === "saved") {
      if (change.passwordChanged) state.revs[change.id] = randomUUID();
      const old = state.pendingSaves.find((item) => item.id === change.id);
      state.pendingSaves = [
        ...state.pendingSaves.filter((item) => item !== old),
        {
          id: change.id,
          secret: change.passwordChanged || (old?.secret ?? false),
          fields: [...new Set([...(old?.fields ?? []), ...change.fields])],
        },
      ];
    } else {
      const now = this.#iso();
      state.pendingSaves = state.pendingSaves.filter((item) => item.id !== change.id);
      state.pendingRemovals = [
        ...state.pendingRemovals.filter((item) => item.id !== change.id),
        { ...change.config, secretRev: state.revs[change.id] ?? randomUUID(), addedAt: now, updatedAt: now, removedAt: now },
      ];
      delete state.revs[change.id];
    }
    await this.#save();
    await this.#serial(() => this.#flush(state)).catch((error: unknown) => {
      console.warn(`[mail] 邮箱改动暂时没登记到云盘，稍后补上：${errorText(error)}`);
    });
  }

  /** 对端来要授权码：本机有这个邮箱、属于当前账号、而且确知版本才给，连同本机实际用的服务器。 */
  async offer(accountId: string): Promise<MailSecretOffer | null> {
    const mail = this.#options.mail();
    const owner = this.#options.owner();
    if (!mail || !owner) return null;
    const state = await this.#ready();
    const secretRev = state.revs[accountId];
    if (state.owner !== owner || !secretRev || state.foreign[accountId] !== undefined) return null;
    const config = mail.accountConfigs().find((item) => item.id === accountId);
    if (!config) return null;
    const password = await mail.secretOf(accountId).catch(() => null);
    if (!password) return null;
    return { secretRev, password, host: config.host, port: config.port, user: config.user, smtpHost: config.smtpHost, smtpPort: config.smtpPort };
  }

  /** 和云盘对一遍：补发本机改动，接入新邮箱、更新改过的、删掉别处移除的。 */
  reconcile(): Promise<MailShareReport> {
    return this.#serial(() => this.#reconcile());
  }

  /** 等手上的本机改动、对账和落盘做完（退出前用）。 */
  async close(): Promise<void> {
    await Promise.allSettled([...this.#inflight]);
    await this.#chain.catch(() => undefined);
    await this.#saving;
  }

  async #reconcile(): Promise<MailShareReport> {
    const report: MailShareReport = { imported: [], updated: [], removed: [], published: [], waiting: [] };
    const mail = this.#options.mail();
    const drive = this.#options.drive();
    const owner = this.#options.owner();
    if (!mail || !drive || !owner) return report;
    const state = await this.#ready();
    const touched = new Map(this.#touched);
    const fresh = (id: string): boolean => (this.#touched.get(id) ?? 0) === (touched.get(id) ?? 0);
    const shared = (): MailAccountConfig[] => mail.accountConfigs().filter((item) => state.foreign[item.id] === undefined);
    const local = (id: string): boolean => mail.accountConfigs().some((item) => item.id === id);

    report.published.push(...(await this.#flush(state)));
    // 列表读失败就整轮跳过：不能把“没读到”当成“别处删掉了”。
    const remote = await drive.list();
    const byId = new Map(remote.map((item) => [item.id, item]));
    const canonical = new Map<string, MailAccountFile>();
    for (const file of remote) {
      if (file.removedAt !== null) continue;
      const key = emailKey(file.email);
      const kept = canonical.get(key);
      canonical.set(key, kept ? earlier(kept, file) : file);
    }

    // 本机这边：并掉重复的，第一次对账时把之前加的登记上去。
    const firstRun = !state.registered;
    for (const config of shared()) {
      if (!fresh(config.id) || state.pendingSaves.some((item) => item.id === config.id)) continue;
      const file = byId.get(config.id);
      if (file?.removedAt) continue;
      let winner = canonical.get(emailKey(config.email));
      if (winner && winner.id !== config.id && !file && firstRun) {
        // 本机这份还没登记：比它加得早的话先登记它，让它成为保留的那份。
        const added = new Date(mail.addedAtOf(config.id) ?? this.#now()).toISOString();
        if (earlier(winner, { ...winner, id: config.id, addedAt: added }).id === config.id) winner = undefined;
      }
      if (winner && winner.id !== config.id) {
        // 服务器不一样就不并：不能拿本机的授权码去登录别处登记的服务器。
        if (!sameServer(config, winner)) continue;
        // 先记下要并，再动本机：中途退出，下一轮看到旧的还在就接着并，并完才写移除标记。
        if (!state.pendingMerges.some((item) => item.from === config.id)) {
          state.pendingMerges.push({ from: config.id, to: winner.id, registered: file !== undefined });
          await this.#save();
        }
        if (!fresh(config.id)) continue;
        if (local(winner.id)) await mail.forgetAccount(config.id);
        else await mail.adoptAccount(config.id, configOf(winner), Date.parse(winner.addedAt));
        // 本机用的是自己的授权码，版本未知：拿到保留那份的授权码之前不给别人。
        delete state.revs[config.id];
        report.imported.push(winner.id);
        await this.#save();
        continue;
      }
      if (!file && firstRun) {
        if (state.revs[config.id] === undefined) state.revs[config.id] = randomUUID();
        state.pendingSaves.push({ id: config.id, secret: false, fields: [] });
        await this.#save();
      }
    }
    if (firstRun) {
      state.registered = true;
      await this.#save();
    }
    report.published.push(...(await this.#flush(state)));

    // 云盘这边：接入、更新、移除。
    for (const file of remote) {
      if (!fresh(file.id) || state.foreign[file.id] !== undefined) continue;
      const mine = shared().find((item) => item.id === file.id);
      if (file.removedAt !== null) {
        state.pendingSaves = state.pendingSaves.filter((item) => item.id !== file.id);
        if (mine) {
          await mail.forgetAccount(file.id);
          delete state.revs[file.id];
          report.removed.push(file.id);
        }
        await this.#save();
        continue;
      }
      if (state.pendingRemovals.some((item) => item.id === file.id)) continue;
      if (state.pendingSaves.some((item) => item.id === file.id)) continue;
      if (canonical.get(emailKey(file.email))?.id !== file.id) continue;
      const config = configOf(file);
      if (mine) {
        if (sameServer(mine, config) && state.revs[file.id] === file.secretRev) {
          if (!sameConfig(mine, config)) {
            await mail.applyShared(config, null);
            report.updated.push(file.id);
          }
          continue;
        }
        // 换了服务器或授权码：要从持有它的设备拿到对得上的授权码和服务器，才跟着改。
        const offer = await this.#fetch(file);
        if (!offer || !fresh(file.id)) {
          report.waiting.push(file.id);
          continue;
        }
        await mail.applyShared(config, offer.password);
        state.revs[file.id] = file.secretRev;
        report.updated.push(file.id);
        await this.#save();
        continue;
      }
      if (mail.accountConfigs().some((item) => emailKey(item.email) === emailKey(file.email))) continue;
      const offer = await this.#fetch(file);
      if (!offer || !fresh(file.id)) {
        report.waiting.push(file.id);
        continue;
      }
      await mail.importAccount(config, offer.password, Date.parse(file.addedAt));
      state.revs[file.id] = file.secretRev;
      report.imported.push(file.id);
      await this.#save();
    }
    return report;
  }

  /** 发布本机没发出去的改动，一项失败不挡别的；返回发布了哪些。 */
  async #flush(state: ShareState): Promise<string[]> {
    const drive = this.#options.drive();
    const mail = this.#options.mail();
    const owner = this.#options.owner();
    // 只发布给记录所属的账号。
    if (!drive || !mail || !owner || state.owner !== owner) return [];
    const done: string[] = [];
    const failed: string[] = [];
    const tombstone = (id: string): Promise<void> => {
      const at = this.#iso();
      // 没登记过的不用写：别的设备不会有它。
      return drive.update(id, (latest) => (latest ? { ...latest, removedAt: latest.removedAt ?? at, updatedAt: at } : null));
    };
    const local = (id: string): boolean => mail.accountConfigs().some((item) => item.id === id);
    const attempt = async (id: string, run: () => Promise<void>): Promise<void> => {
      try {
        await run();
        done.push(id);
      } catch (error) {
        failed.push(`${id}：${errorText(error)}`);
      }
    };

    for (const merge of [...state.pendingMerges]) {
      // 本机那份还在：并到一半，等对账接着并完。
      if (local(merge.from)) continue;
      await attempt(merge.from, async () => {
        if (merge.registered) await tombstone(merge.from);
        state.pendingMerges = state.pendingMerges.filter((item) => item !== merge);
        await this.#save();
      });
    }
    for (const removal of [...state.pendingRemovals]) {
      await attempt(removal.id, async () => {
        await tombstone(removal.id);
        state.pendingRemovals = state.pendingRemovals.filter((item) => item !== removal);
        await this.#save();
      });
    }
    for (const entry of [...state.pendingSaves]) {
      const config = mail.accountConfigs().find((item) => item.id === entry.id);
      if (!config) {
        state.pendingSaves = state.pendingSaves.filter((item) => item !== entry);
        await this.#save();
        continue;
      }
      await attempt(entry.id, async () => {
        let created: string | null = null;
        await drive.update(entry.id, (latest) => {
          // 别处已经移除了：移除优先，不把它写回来。
          if (latest?.removedAt) return null;
          const at = this.#iso();
          if (!latest) {
            const secretRev = state.revs[entry.id] ?? (created = randomUUID());
            const added = mail.addedAtOf(entry.id);
            return { ...config, secretRev, addedAt: new Date(added ?? this.#now()).toISOString(), updatedAt: at, removedAt: null };
          }
          // 只覆盖本机改过的项，别的沿用云盘上的（别处刚改的服务器、刚换的授权码版本都不回滚）。
          const next: MailAccountFile = { ...latest, updatedAt: at };
          for (const field of entry.fields) (next as unknown as Record<string, unknown>)[field] = config[field];
          if (entry.secret && state.revs[entry.id]) next.secretRev = state.revs[entry.id]!;
          return next;
        });
        // 版本只在 localChanged 里定；这里只补上第一次登记时新起的，不回写，免得盖掉刚换的新版本。
        if (created !== null && state.revs[entry.id] === undefined) state.revs[entry.id] = created;
        state.pendingSaves = state.pendingSaves.filter((item) => item !== entry);
        await this.#save();
      });
    }
    if (failed.length > 0) console.warn(`[mail] 有邮箱没登记到云盘，下一轮再试：${failed.join("；")}`);
    return done;
  }

  /** 依次问在线的设备，拿到版本和服务器都对得上的授权码为止。 */
  async #fetch(file: MailAccountFile): Promise<MailSecretOffer | null> {
    const peers = await this.#options.peers().catch(() => [] as string[]);
    for (const peer of peers) {
      const offer = await this.#options.fetchSecret(peer, file.id).catch(() => null);
      if (offer && offer.secretRev === file.secretRev && offer.password !== "" && sameServer(offer, file)) return offer;
    }
    return null;
  }

  /**
   * 读出状态并认下当前账号。第一次见到账号就记下；换了账号，本机现有的邮箱（`exclude` 是这次刚加的，除外）
   * 记为属于原账号，原账号没发出去的改动作废；切回某个账号时，属于它的邮箱恢复共享。
   */
  async #ready(exclude: string | null = null): Promise<ShareState> {
    const state = await this.#load();
    const owner = this.#options.owner();
    const mail = this.#options.mail();
    if (!owner || state.owner === owner) return state;
    // 换了账号但邮箱还没打开：认不出哪些是原账号的，先不换，等打开后再认。
    if (state.owner !== null && !mail) return state;
    if (state.owner !== null && mail) {
      for (const item of mail.accountConfigs()) {
        if (item.id !== exclude && state.foreign[item.id] === undefined) state.foreign[item.id] = state.owner;
      }
      state.pendingSaves = [];
      state.pendingRemovals = [];
      state.pendingMerges = [];
      // 换到的账号之前已经登记过它自己的邮箱，不再把本机的当成“共享上线前加的”。
      state.registered = true;
    }
    for (const [id, previous] of Object.entries(state.foreign)) {
      if (previous === owner) delete state.foreign[id];
    }
    state.owner = owner;
    await this.#save();
    return state;
  }

  #iso(): string {
    return new Date(this.#now()).toISOString();
  }

  #serial<T>(run: () => Promise<T>): Promise<T> {
    const next = this.#chain.then(run, run);
    this.#chain = next.catch(() => undefined);
    return next;
  }

  #load(): Promise<ShareState> {
    if (this.#state) return Promise.resolve(this.#state);
    this.#loading ??= this.#read().then(
      (state) => {
        this.#state = state;
        return state;
      },
      (error: unknown) => {
        this.#loading = null;
        throw error;
      },
    );
    return this.#loading;
  }

  async #read(): Promise<ShareState> {
    let text: string;
    try {
      text = await readFile(this.#file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyState();
      throw error;
    }
    let raw: Partial<ShareState> | null = null;
    try {
      raw = JSON.parse(text) as Partial<ShareState>;
    } catch {
      raw = null;
    }
    if (!raw || raw.version !== 1) {
      // 读不懂：留底后从头来，但不再把本机现有的邮箱当成“共享上线前加的”去登记，免得登记到别的账号。
      await rename(this.#file, `${this.#file}.bad`).catch(() => undefined);
      return { ...emptyState(), registered: true };
    }
    const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);
    return {
      version: 1,
      owner: typeof raw.owner === "string" ? raw.owner : null,
      registered: raw.registered === true,
      revs: raw.revs && typeof raw.revs === "object" ? { ...raw.revs } : {},
      pendingSaves: Array.isArray(raw.pendingSaves)
        ? raw.pendingSaves
            .filter((item): item is PendingSave => typeof item?.id === "string")
            .map((item) => ({ id: item.id, secret: item.secret === true, fields: strings(item.fields) as MailSharedField[] }))
        : [],
      pendingRemovals: Array.isArray(raw.pendingRemovals) ? raw.pendingRemovals.filter((item) => typeof item?.id === "string") : [],
      pendingMerges: Array.isArray(raw.pendingMerges)
        ? raw.pendingMerges
            .filter((item): item is PendingMerge => typeof item?.from === "string" && typeof item?.to === "string")
            .map((item) => ({ from: item.from, to: item.to, registered: item.registered === true }))
        : [],
      foreign: raw.foreign && typeof raw.foreign === "object" && !Array.isArray(raw.foreign) ? { ...raw.foreign } : {},
    };
  }

  #save(): Promise<void> {
    const next = this.#saving.then(async () => {
      if (!this.#state) return;
      await writeFileAtomic(this.#file, `${JSON.stringify(this.#state, null, 2)}\n`);
    });
    this.#saving = next.catch(() => undefined);
    return next;
  }
}
