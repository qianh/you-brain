/**
 * 远程桌面文件传输（控制端）：经 `file` DataChannel 上传到远端「下载」文件夹，
 * 或下载远端剪贴板里复制的文件。上传按 16KB 分片并做发送缓冲背压。
 */
export const FILE_CHUNK_BYTES = 16 * 1024;
const READ_SLICE_BYTES = 1024 * 1024;
const SEND_HIGH_WATER = 4 * 1024 * 1024;
const SEND_LOW_WATER = 1024 * 1024;
/** 下载时每攒够这么多字节交给落盘函数一次。 */
const SINK_FLUSH_BYTES = 4 * 1024 * 1024;

export interface FileChannelLike {
  readonly readyState: string;
  readonly bufferedAmount: number;
  bufferedAmountLowThreshold: number;
  binaryType: string;
  send(data: string | ArrayBuffer | ArrayBufferView): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(type: "bufferedamountlow" | "close", listener: () => void): void;
  removeEventListener(type: "bufferedamountlow" | "close", listener: () => void): void;
}

export type TransferStatus = "queued" | "active" | "paused" | "done" | "error" | "cancelled";

export interface RemoteFileEntry {
  name: string;
  path: string;
  size: number;
  directory: boolean;
}

export interface TransferItem {
  id: string;
  direction: "up" | "down";
  name: string;
  size: number;
  transferred: number;
  status: TransferStatus;
  error?: string;
  /** 上传：远端保存路径；下载：本机保存位置描述。 */
  savedAt?: string;
  /** 剪贴板图片等内部传输，不在传输面板里显示。 */
  hidden?: boolean;
}

/** 下载落盘：分片依次交付，`final` 为最后一片。返回保存位置描述。 */
export type DownloadSink = ((args: {
  token: string;
  name: string;
  offset: number;
  chunk: Blob;
  final: boolean;
}) => Promise<string | undefined>) & { abort?: (token: string) => Promise<void> };

type ServerFrame =
  | { t: "entries"; id: string; entries: RemoteFileEntry[]; done: boolean; more?: boolean }
  | { t: "ready"; id: string; offset: number }
  | { t: "ack"; id: string; received: number }
  | { t: "saved"; id: string; path: string; name: string }
  | { t: "meta"; id: string; name: string; size: number; offset?: number; version?: string }
  | { t: "done"; id: string }
  | { t: "error"; id: string; message: string };

interface UploadJob {
  item: TransferItem;
  file: Blob;
  directory?: string;
  begin?: (offset: number | null) => void;
  dest?: "clipboard";
  onDone?: ((error: string | null) => void) | undefined;
  settle?: (result: { ok: true; path: string } | { ok: false; message: string }) => void;
}

interface DownloadJob {
  item: TransferItem;
  path: string;
  relative?: string;
  version?: string;
  wireId?: string;
  finalizing?: boolean;
  /** 收到 meta 后才接收二进制分片，丢弃上一个已取消下载的残留分片。 */
  started: boolean;
  buffered: Blob[];
  bufferedBytes: number;
  flushedBytes: number;
  sinkChain: Promise<string | undefined>;
  sinkToken?: string;
  /** 覆盖默认落盘方式（剪贴板图片收在内存里）。 */
  sink?: DownloadSink;
  onDone?: ((error: string | null) => void) | undefined;
  settle?: () => void;
}

function transferId(): string {
  const raw =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().replace(/-/g, "")
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
  return `f${raw.slice(0, 20)}`;
}

export class RemoteFileClient {
  #dc: FileChannelLike;
  readonly #shared: boolean;
  #detached = false;
  readonly #requests = new Map<string, {
    path: string;
    entries: RemoteFileEntry[];
    finish: (reason?: string, more?: boolean) => void;
  }>();
  readonly #onUpdate: (items: TransferItem[]) => void;
  readonly #sink: DownloadSink;
  readonly #items: TransferItem[] = [];
  readonly #uploads: UploadJob[] = [];
  readonly #downloads: DownloadJob[] = [];
  #uploading: UploadJob | null = null;
  #downloading: DownloadJob | null = null;
  #disposed = false;

  constructor(dc: FileChannelLike, options: { onUpdate: (items: TransferItem[]) => void; sink: DownloadSink; shared?: boolean }) {
    this.#dc = dc;
    this.#shared = options.shared === true;
    this.#onUpdate = options.onUpdate;
    this.#sink = options.sink;
    this.attach(dc);
  }

  attach(dc: FileChannelLike): void {
    if (this.#disposed) return;
    if (this.#dc !== dc && !this.#detached) this.detach();
    this.#dc = dc;
    this.#detached = false;
    dc.binaryType = "arraybuffer";
    dc.bufferedAmountLowThreshold = SEND_LOW_WATER;
    dc.addEventListener("message", (event) => {
      if (dc === this.#dc && !this.#detached) this.#onMessage(event.data);
    });
    dc.addEventListener("close", () => {
      if (dc === this.#dc) this.detach();
    });
    const start = () => {
      if (this.#dc !== dc || this.#detached || this.#disposed) return;
      void this.#pumpUploads();
      this.#pumpDownloads();
      this.#emit();
    };
    if (this.#isOpen()) start();
    else (dc as unknown as RTCDataChannel).addEventListener("open", start, { once: true });
  }

  get ready(): boolean {
    return this.#isOpen();
  }

  async list(path: string): Promise<RemoteFileEntry[]> {
    const { entries, more } = await this.listPage(path, 0);
    if (more) throw new Error("单次最多下载 2000 项");
    return entries;
  }

  listPage(path: string, page: number): Promise<{ entries: RemoteFileEntry[]; more: boolean }> {
    if (!this.#shared || !this.#isOpen()) return Promise.reject(new Error("文件通道未就绪"));
    const id = transferId();
    return new Promise((resolve, reject) => {
      const entries: RemoteFileEntry[] = [];
      const timer = setTimeout(() => finish("读取目录超时"), 15_000);
      const finish = (reason?: string, more = false) => {
        clearTimeout(timer);
        this.#requests.delete(id);
        if (reason) reject(new Error(reason));
        else resolve({ entries, more });
      };
      this.#requests.set(id, { path, entries, finish });
      try {
        this.#sendJson({ t: "list", id, path, page });
      } catch {
        finish("读取目录失败");
      }
    });
  }

  async downloadDirectory(entry: RemoteFileEntry): Promise<number> {
    const directories = [entry.path];
    const files: RemoteFileEntry[] = [];
    for (const directory of directories) {
      for (const child of await this.list(directory)) {
        if (child.directory) directories.push(child.path);
        else files.push(child);
        if (directories.length - 1 + files.length > 2000) throw new Error("单次最多下载 2000 项");
      }
    }
    for (const file of files) this.download(file, file.path.slice(entry.path.length - entry.name.length));
    return files.length;
  }

  get items(): readonly TransferItem[] {
    return this.#items;
  }

  upload(files: Iterable<File>, directory = ""): void {
    for (const file of files) {
      const folders = this.#shared ? (file.webkitRelativePath || "").split("/").slice(0, -1) : [];
      const item: TransferItem = {
        id: transferId(),
        direction: "up",
        name: file.name || "file",
        size: file.size,
        transferred: 0,
        status: "queued",
      };
      this.#items.push(item);
      this.#uploads.push({ item, file, directory: [directory, ...folders].filter(Boolean).join("/") });
    }
    this.#emit();
    void this.#pumpUploads();
  }

  /** 把图片写进远端剪贴板，完成（远端已写入）后 resolve。 */
  uploadClipboardImage(blob: Blob, name = "clipboard.png"): Promise<void> {
    return new Promise((resolve, reject) => {
      const item: TransferItem = {
        id: transferId(),
        direction: "up",
        name,
        size: blob.size,
        transferred: 0,
        status: "queued",
        hidden: true,
      };
      this.#items.push(item);
      this.#uploads.push({
        item,
        file: blob,
        dest: "clipboard",
        onDone: (error) => (error === null ? resolve() : reject(new Error(error))),
      });
      void this.#pumpUploads();
    });
  }

  /** 取回远端剪贴板里的图片（PNG）。 */
  fetchClipboardImage(path: string): Promise<Blob> {
    return new Promise((resolve, reject) => {
      const parts: Blob[] = [];
      const item: TransferItem = {
        id: transferId(),
        direction: "down",
        name: "clipboard.png",
        size: 0,
        transferred: 0,
        status: "queued",
        hidden: true,
      };
      this.#items.push(item);
      this.#downloads.push({
        item,
        path,
        started: false,
        buffered: [],
        bufferedBytes: 0,
        flushedBytes: 0,
        sinkChain: Promise.resolve(undefined),
        sink: async ({ chunk }) => {
          parts.push(chunk);
          return undefined;
        },
        onDone: (error) => (error === null ? resolve(new Blob(parts, { type: "image/png" })) : reject(new Error(error))),
      });
      this.#pumpDownloads();
    });
  }

  download(file: { path: string; name: string; size: number }, relative?: string): void {
    const item: TransferItem = {
      id: (relative ? "folder-" : "") + transferId(),
      direction: "down",
      name: file.name,
      size: file.size,
      transferred: 0,
      status: "queued",
    };
    this.#items.push(item);
    this.#downloads.push({
      item,
      path: file.path,
      ...(relative ? { relative } : {}),
      started: false,
      buffered: [],
      bufferedBytes: 0,
      flushedBytes: 0,
      sinkChain: Promise.resolve(undefined),
    });
    this.#emit();
    this.#pumpDownloads();
  }

  cancel(id: string): void {
    this.#stop(id, "cancelled");
  }

  pause(id: string): void {
    if (this.#shared) this.#stop(id, "paused");
  }

  resume(id: string): void {
    const item = this.#items.find((entry) => entry.id === id);
    if (!this.#shared || !item || (item.status !== "paused" && item.status !== "error")) return;
    item.status = "queued";
    delete item.error;
    this.#emit();
    void this.#pumpUploads();
    this.#pumpDownloads();
  }

  #stop(id: string, next: "cancelled" | "paused" | "queued"): void {
    const item = this.#items.find((entry) => entry.id === id);
    if (!item || !["queued", "active", "paused"].includes(item.status)) return;
    if (this.#downloading?.item === item && this.#downloading.finalizing) return;
    const download = this.#downloads.find((job) => job.item === item);
    item.status = next;
    if (this.#isOpen()) {
      this.#sendJson({ t: next === "cancelled" ? "cancel" : "pause", id: download?.wireId ?? id });
    }
    if (this.#uploading?.item === item) {
      this.#uploading.begin?.(null);
      this.#uploading.settle?.({ ok: false, message: "已取消" });
    }
    if (this.#downloading?.item === item) {
      this.#downloading.started = false;
      this.#downloading.settle?.();
    }
    if (next === "cancelled") {
      if (download) this.#discardSink(download);
      this.#forget(item);
    }
    this.#emit();
  }

  #forget(item: TransferItem): void {
    for (const jobs of [this.#uploads, this.#downloads]) {
      const index = jobs.findIndex((job) => job.item === item);
      if (index >= 0) jobs.splice(index, 1);
    }
  }

  /** 清掉已结束的条目。 */
  clearFinished(): void {
    for (let i = this.#items.length - 1; i >= 0; i -= 1) {
      const status = this.#items[i]?.status;
      if (status === "done" || status === "error" || status === "cancelled") {
        this.#forget(this.#items[i]!);
        this.#items.splice(i, 1);
      }
    }
    this.#emit();
  }

  detach(reason = "文件通道已断开"): void {
    if (this.#detached) return;
    this.#detached = true;
    for (const request of this.#requests.values()) request.finish(reason);
    for (const item of this.#items) {
      if (this.#downloading?.item === item && this.#downloading.finalizing) continue;
      if (this.#shared && !this.#disposed && !item.hidden) {
        if (item.status === "active") this.#stop(item.id, "queued");
      } else if (item.status === "queued" || item.status === "active" || item.status === "paused") {
        item.status = "error";
        item.error = reason;
      }
    }
    if (this.#shared && !this.#disposed) {
      this.#emit();
      return;
    }
    this.#uploading?.begin?.(null);
    this.#uploading?.settle?.({ ok: false, message: reason });
    this.#downloading?.settle?.();
    for (const job of this.#uploads) if (job !== this.#uploading) job.onDone?.(reason);
    for (const job of this.#downloads) {
      if (!job.finalizing) this.#discardSink(job);
      job.onDone?.(reason);
    }
    if (this.#downloading) this.#downloading.onDone?.(reason);
    this.#uploads.length = 0;
    this.#downloads.length = 0;
    this.#emit();
  }

  dispose(reason = "传输已中止"): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#detached = false;
    this.detach(reason);
  }

  #emit(): void {
    // 内部传输结束后直接移除，不占用列表。
    for (let i = this.#items.length - 1; i >= 0; i -= 1) {
      const item = this.#items[i]!;
      if (item.hidden && item.status !== "queued" && item.status !== "active") this.#items.splice(i, 1);
    }
    this.#onUpdate(this.#items.filter((item) => !item.hidden).map((item) => ({ ...item })));
  }

  #isOpen(): boolean {
    return !this.#detached && !this.#disposed && this.#dc.readyState === "open";
  }

  #sendJson(frame: unknown): void {
    this.#dc.send(JSON.stringify(frame));
  }

  async #waitDrain(): Promise<void> {
    const dc = this.#dc;
    if (dc.bufferedAmount <= SEND_HIGH_WATER) return;
    await new Promise<void>((resolve) => {
      const done = () => {
        dc.removeEventListener("bufferedamountlow", done);
        dc.removeEventListener("close", done);
        resolve();
      };
      dc.addEventListener("bufferedamountlow", done);
      dc.addEventListener("close", done);
    });
  }

  async #pumpUploads(): Promise<void> {
    if (this.#uploading || !this.#isOpen()) return;
    const job = this.#uploads.find((candidate) => candidate.item.status === "queued");
    if (!job) return;
    this.#uploading = job;
    const { item, file } = job;
    item.status = "active";
    this.#emit();
    const result = new Promise<{ ok: true; path: string } | { ok: false; message: string }>((resolve) => {
      job.settle = resolve;
    });
    try {
      const ready = this.#shared ? new Promise<number | null>((resolve) => { job.begin = resolve; }) : null;
      this.#sendJson({
        t: "put", id: item.id, name: item.name, size: item.size,
        ...(this.#shared ? { directory: job.directory } : {}), ...(job.dest ? { dest: job.dest } : {}),
      });
      const start = ready ? await ready : 0;
      let offset = start ?? file.size;
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > file.size) throw new Error("远端续传位置无效");
      item.transferred = offset;
      let lastEmit = 0;
      while (offset < file.size) {
        if (item.status !== "active" || this.#disposed) break;
        const slice = new Uint8Array(await file.slice(offset, offset + READ_SLICE_BYTES).arrayBuffer());
        for (let pos = 0; pos < slice.byteLength; pos += FILE_CHUNK_BYTES) {
          if (item.status !== "active" || !this.#isOpen()) break;
          this.#dc.send(slice.subarray(pos, Math.min(slice.byteLength, pos + FILE_CHUNK_BYTES)));
          if (this.#dc.bufferedAmount > SEND_HIGH_WATER) await this.#waitDrain();
        }
        offset += slice.byteLength;
        item.transferred = Math.max(item.transferred, offset - this.#dc.bufferedAmount);
        const now = Date.now();
        if (now - lastEmit > 200) {
          lastEmit = now;
          this.#emit();
        }
      }
      if (item.status === "active" && this.#isOpen()) {
        if (start !== null) this.#sendJson({ t: "end", id: item.id });
        const outcome = await result;
        if (item.status === "active") {
          if (outcome.ok) {
            item.status = "done";
            item.transferred = item.size;
            item.savedAt = outcome.path;
          } else {
            item.status = "error";
            item.error = outcome.message;
          }
        }
      }
    } catch (error) {
      if (item.status === "active") {
        item.status = "error";
        item.error = error instanceof Error ? error.message : String(error);
      }
    } finally {
      this.#uploading = null;
      if (item.status === "done" || !this.#shared) this.#forget(item);
      if (job.onDone) {
        const status = item.status as TransferItem["status"];
        job.onDone(status === "done" ? null : (item.error ?? (status === "cancelled" ? "已取消" : "上传失败")));
        job.onDone = undefined;
      }
      this.#emit();
      void this.#pumpUploads();
    }
  }

  #pumpDownloads(): void {
    if (this.#downloading || !this.#isOpen()) return;
    const job = this.#downloads.find((candidate) => candidate.item.status === "queued");
    if (!job) return;
    this.#downloading = job;
    job.wireId = transferId();
    job.item.status = "active";
    job.settle = () => {
      if (this.#downloading === job) {
        this.#downloading = null;
        if (job.item.status === "done" || !this.#shared) this.#forget(job.item);
        if (job.onDone) {
          const st = job.item.status;
          job.onDone(st === "done" ? null : (job.item.error ?? (st === "cancelled" ? "已取消" : "下载失败")));
          job.onDone = undefined;
        }
        this.#emit();
        this.#pumpDownloads();
      }
    };
    this.#emit();
    this.#sendJson({ t: "get", id: job.wireId, path: job.path, offset: job.item.transferred, version: job.version });
  }

  #flushDownload(job: DownloadJob, final: boolean): void {
    if (job.bufferedBytes === 0 && !final) return;
    const chunk = new Blob(job.buffered);
    const offset = job.flushedBytes;
    job.flushedBytes += job.bufferedBytes;
    job.buffered = [];
    job.bufferedBytes = 0;
    const sink = job.sink ?? this.#sink;
    const token = job.sinkToken ??= (job.relative ? "folder-" : "") + transferId();
    job.sinkChain = job.sinkChain.then(() => sink({ token, name: job.relative ?? job.item.name, offset, chunk, final }));
    if (!final) void job.sinkChain.catch((error: unknown) => {
      if (job.sinkToken === token && !job.finalizing) this.#downloadError(job, error instanceof Error ? error.message : "保存失败");
    });
  }

  #discardSink(job: DownloadJob): void {
    const token = job.sinkToken;
    if (!token) return;
    delete job.sinkToken;
    const sink = job.sink ?? this.#sink;
    void job.sinkChain.catch(() => undefined).then(() => sink.abort?.(token)).catch(() => undefined);
    job.sinkChain = Promise.resolve(undefined);
  }

  #downloadError(job: DownloadJob, message: string): void {
    if (this.#isOpen()) this.#sendJson({ t: "cancel", id: job.wireId });
    job.item.status = "error";
    job.item.error = message;
    job.item.transferred = 0;
    job.buffered = [];
    job.bufferedBytes = job.flushedBytes = 0;
    this.#discardSink(job);
    job.started = job.finalizing = false;
    delete job.version;
    job.settle?.();
    this.#emit();
  }

  #onMessage(data: unknown): void {
    if (this.#disposed) return;
    if (typeof data !== "string") {
      const job = this.#downloading;
      if (!job || job.item.status !== "active" || !job.started) return;
      const buffer = data instanceof ArrayBuffer ? data : null;
      if (!buffer) return;
      if (job.item.transferred + buffer.byteLength > job.item.size) return this.#downloadError(job, "收到的数据超过声明大小");
      job.buffered.push(new Blob([buffer]));
      job.bufferedBytes += buffer.byteLength;
      job.item.transferred += buffer.byteLength;
      if (job.bufferedBytes >= SINK_FLUSH_BYTES) {
        this.#flushDownload(job, false);
        this.#emit();
      }
      return;
    }
    let frame: ServerFrame;
    try {
      frame = JSON.parse(data) as ServerFrame;
    } catch {
      return;
    }
    if (!frame || typeof frame.id !== "string") return;

    const request = this.#requests.get(frame.id);
    if (request) {
      if (frame.t === "error") request.finish(frame.message);
      else if (frame.t === "entries") {
        if (!Array.isArray(frame.entries) || request.entries.length + frame.entries.length > 2000) return request.finish("文件列表无效");
        for (const entry of frame.entries) {
          if (!entry || typeof entry.name !== "string" || !entry.name || entry.name.startsWith(".") || /[\\/]/u.test(entry.name)) {
            return request.finish("文件名无效");
          }
          request.entries.push({ ...entry, path: [request.path, entry.name].filter(Boolean).join("/") });
        }
        if (frame.done) request.finish(undefined, frame.more === true);
      }
      return;
    }

    const upload = this.#uploading;
    if (upload && upload.item.id === frame.id) {
      if (frame.t === "ready") {
        upload.begin?.(frame.offset);
      } else if (frame.t === "ack") {
        upload.item.transferred = Math.max(upload.item.transferred, frame.received);
        this.#emit();
      } else if (frame.t === "saved") {
        upload.begin?.(null);
        upload.settle?.({ ok: true, path: frame.path });
      } else if (frame.t === "error") {
        upload.begin?.(null);
        if (upload.item.status === "active") {
          upload.item.status = "error";
          upload.item.error = frame.message;
        }
        upload.settle?.({ ok: false, message: frame.message });
      }
      return;
    }

    const job = this.#downloading;
    if (!job || job.wireId !== frame.id || job.finalizing) return;
    if (frame.t === "meta") {
      if (job.started || !Number.isSafeInteger(frame.size) || frame.size < 0 || frame.size > 4 * 1024 ** 3 ||
        (frame.offset ?? 0) !== job.item.transferred || (job.version && job.version !== frame.version)) {
        return this.#downloadError(job, "文件信息已变化");
      }
      if (frame.version) job.version = frame.version;
      job.started = true;
      job.item.size = frame.size;
      job.item.name = frame.name || job.item.name;
      this.#emit();
    } else if (frame.t === "done") {
      if (!job.started || job.item.transferred !== job.item.size) return this.#downloadError(job, "下载不完整");
      job.finalizing = true;
      job.started = false;
      this.#flushDownload(job, true);
      const item = job.item;
      void job.sinkChain.then(
        (savedAt) => {
          item.status = "done";
          if (savedAt) item.savedAt = savedAt;
          job.settle?.();
        },
        (error: unknown) => {
          this.#downloadError(job, error instanceof Error ? error.message : String(error));
        },
      );
    } else if (frame.t === "error") {
      this.#downloadError(job, frame.message);
    }
  }
}

/** 普通浏览器：攒齐分片后触发浏览器下载。 */
export function createBrowserDownloadSink(): DownloadSink {
  const parts = new Map<string, Blob[]>();
  const sink: DownloadSink = async ({ token, name, chunk, final }) => {
    const list = parts.get(token) ?? [];
    list.push(chunk);
    parts.set(token, list);
    if (!final) return undefined;
    parts.delete(token);
    const blob = new Blob(list);
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = name;
    anchor.rel = "noopener";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    return undefined;
  };
  sink.abort = async (token) => { parts.delete(token); };
  return sink;
}
