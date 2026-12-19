import { createHash, randomBytes } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { copyFile, mkdir, open, readdir, readFile, rm, stat } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";

import { writeFileAtomic } from "../domain/atomic.js";
import { FILE_MAX_BYTES } from "./remote-desktop/types.js";

/** 手机的设备 id 由安卓端生成，固定带这个前缀。 */
export const PHONE_ID_PREFIX = "android-";
/** 手机每次最多取这么多；手机按块写盘、断了从已写位置继续。 */
export const PHONE_FILE_CHUNK_BYTES = 1024 * 1024;
/** 发件箱保留时间：手机一直没来取就清掉。 */
export const PHONE_FILE_TTL_MS = 3 * 24 * 60 * 60_000;

/** 隔多久清一次过期文件。 */
const PRUNE_INTERVAL_MS = 60 * 60_000;

const OFFER_ID_RE = /^[a-f0-9]{32}$/u;

export type PhoneFileState = "waiting" | "receiving" | "received";

/** 一次发送的对外状态。 */
export interface PhoneFileView {
  id: string;
  deviceId: string;
  name: string;
  size: number;
  state: PhoneFileState;
  /** 手机已取走的字节数。 */
  sent: number;
}

interface Offer {
  id: string;
  deviceId: string;
  name: string;
  size: number;
  sha256: string;
  createdAt: number;
  received: boolean;
}

export interface PhoneFilesOptions {
  dir: string;
  now?: () => number;
  /** 发送前检查这台手机能不能连回本机取文件；不能时返回原因。 */
  blocked(deviceId: string): Promise<string | null>;
  /** 通知手机来取；通知没发出去要抛错。 */
  notify(offer: { id: string; deviceId: string; name: string; size: number }): Promise<void>;
}

/** 推送里的链接：只带编号、收件设备和大小，文件内容与校验值只走加密隧道。 */
export function phoneFileLink(offer: { id: string; deviceId: string; size: number }): string {
  return `ubrain://file/${offer.id}?to=${encodeURIComponent(offer.deviceId)}&size=${offer.size}`;
}

function cleanName(path: string): string {
  const name = basename(path).replace(/[\x00-\x1f\x7f/\\:]/gu, "_").trim();
  return [...(name || "file")].slice(0, 180).join("");
}

async function sha256Of(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

function refuse(status: number, message: string): Response {
  return new Response(message, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
}

/**
 * 发到手机的文件：先在本机留一份快照，再推一条通知；手机收到后经设备间加密隧道分块来取，
 * 校验通过后回报收到，快照随即删除。每个文件只有指定的那台手机能取。
 */
export class PhoneFiles {
  readonly #options: PhoneFilesOptions;
  readonly #now: () => number;
  readonly #progress = new Map<string, number>();
  #pruneTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: PhoneFilesOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  /** 启动时和之后每小时清一次过期文件，不等下次发送。 */
  start(): void {
    if (this.#pruneTimer) return;
    const prune = () => void this.prune().catch(() => undefined);
    prune();
    this.#pruneTimer = setInterval(prune, PRUNE_INTERVAL_MS);
    this.#pruneTimer.unref?.();
  }

  stop(): void {
    if (this.#pruneTimer) clearInterval(this.#pruneTimer);
    this.#pruneTimer = null;
  }

  async send(deviceId: string, path: string): Promise<PhoneFileView> {
    if (!deviceId.startsWith(PHONE_ID_PREFIX)) throw new Error("只能发送到手机；发到电脑请用「文件传输」");
    if (!isAbsolute(path)) throw new Error("文件路径必须是绝对路径");
    const info = await stat(path).catch(() => null);
    if (!info) throw new Error("找不到这个文件");
    if (!info.isFile()) throw new Error("只能发送普通文件，文件夹请先压缩");
    if (info.size > FILE_MAX_BYTES) throw new Error("只能发送 4 GB 以内的文件");
    const blocked = await this.#options.blocked(deviceId);
    if (blocked) throw new Error(blocked);

    await this.prune();
    await mkdir(this.#options.dir, { recursive: true, mode: 0o700 });
    const id = randomBytes(16).toString("hex");
    try {
      // 同一磁盘上是写时复制，大文件也不会真的多占一份。
      await copyFile(path, this.#content(id), constants.COPYFILE_FICLONE);
      // 大小以快照为准：复制期间原文件可能还在变。
      const size = (await stat(this.#content(id))).size;
      const offer: Offer = {
        id, deviceId, size, name: cleanName(path), sha256: await sha256Of(this.#content(id)), createdAt: this.#now(), received: false,
      };
      await this.#save(offer);
      await this.#options.notify({ id, deviceId, name: offer.name, size });
      return this.#view(offer);
    } catch (error) {
      await this.#remove(id);
      throw error;
    }
  }

  async get(id: string): Promise<PhoneFileView | null> {
    const offer = await this.#load(id);
    return offer ? this.#view(offer) : null;
  }

  /** 处理手机经隧道发来的 `GET /files/<id>?offset=N` 或 `?done=1`。 */
  async serve(deviceId: string, target: string): Promise<Response> {
    const url = new URL(target, "http://device.tunnel");
    const offer = await this.#load(url.pathname.slice("/files/".length));
    // 别的设备来取，与文件不存在给同样的回答。
    if (!offer || offer.deviceId !== deviceId) return refuse(404, "文件已过期，请在电脑上重新发送");
    if (url.searchParams.get("done") === "1") {
      if (!offer.received) await this.#save({ ...offer, received: true });
      this.#progress.delete(offer.id);
      await rm(this.#content(offer.id), { force: true });
      return new Response(null, { status: 204 });
    }
    if (offer.received) return refuse(410, "这个文件已经接收过，请到「下载/U-Brain」查看");
    const offset = Number(url.searchParams.get("offset") ?? "0");
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > offer.size) return refuse(416, "下载位置无效");
    const file = await open(this.#content(offer.id), "r").catch(() => null);
    if (!file) return refuse(404, "文件已过期，请在电脑上重新发送");
    try {
      const wanted = Math.min(PHONE_FILE_CHUNK_BYTES, offer.size - offset);
      const bytes = Buffer.alloc(wanted);
      let filled = 0;
      while (filled < wanted) {
        const { bytesRead } = await file.read(bytes, filled, wanted - filled, offset + filled);
        if (bytesRead === 0) return refuse(500, "电脑上的文件副本不完整，请重新发送");
        filled += bytesRead;
      }
      this.#progress.set(offer.id, offset + wanted);
      return new Response(bytes, {
        headers: {
          "content-type": "application/octet-stream",
          "x-file-name": encodeURIComponent(offer.name),
          "x-file-size": String(offer.size),
          "x-file-sha256": offer.sha256,
        },
      });
    } finally {
      await file.close();
    }
  }

  #view(offer: Offer): PhoneFileView {
    const sent = offer.received ? offer.size : (this.#progress.get(offer.id) ?? 0);
    const state = offer.received ? "received" : this.#progress.has(offer.id) ? "receiving" : "waiting";
    return { id: offer.id, deviceId: offer.deviceId, name: offer.name, size: offer.size, state, sent };
  }

  #content(id: string): string {
    return join(this.#options.dir, `${id}.bin`);
  }

  #meta(id: string): string {
    return join(this.#options.dir, `${id}.json`);
  }

  async #save(offer: Offer): Promise<void> {
    await writeFileAtomic(this.#meta(offer.id), JSON.stringify(offer));
  }

  async #load(id: string): Promise<Offer | null> {
    if (!OFFER_ID_RE.test(id)) return null;
    try {
      const offer = JSON.parse(await readFile(this.#meta(id), "utf8")) as Offer;
      return this.#now() - offer.createdAt > PHONE_FILE_TTL_MS ? null : offer;
    } catch {
      return null;
    }
  }

  async #remove(id: string): Promise<void> {
    this.#progress.delete(id);
    await Promise.all([rm(this.#content(id), { force: true }), rm(this.#meta(id), { force: true })]);
  }

  /** 清掉过期的，以及写到一半就中断、没有记录的快照。 */
  async prune(): Promise<void> {
    const names = await readdir(this.#options.dir).catch(() => [] as string[]);
    const ids = new Set(names.map((name) => name.split(".")[0] ?? "").filter((id) => OFFER_ID_RE.test(id)));
    for (const id of ids) {
      if (await this.#load(id)) continue;
      const info = await stat(this.#content(id)).catch(() => null);
      // 没有记录但刚写过的，可能是另一次发送还在进行。
      if (!names.includes(`${id}.json`) && info && this.#now() - info.ctimeMs < 60 * 60_000) continue;
      await this.#remove(id);
    }
  }
}
