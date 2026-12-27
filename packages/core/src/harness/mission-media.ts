import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { promisify } from "node:util";
import type { LlmImage } from "../llm/types.js";
import { loadPackage } from "../native/resolver.js";
import { attachmentPath } from "./attachments.js";
import { MissionError, type MissionAttachment, type MissionRecord } from "./types.js";
import { containsSecrets } from "./workspace.js";

const exec = promisify(execFile);
const maxText = 8 * 1024 * 1024;
const maxImages = 6;
type Material = { text: string; image?: LlmImage };

// Only invoke fixed decoders. File names from the sender never become arguments.
async function decode(bin: string, args: string[], signal: AbortSignal, maxBuffer = maxText) {
  const { stdout } = await exec(bin, args, {
    signal, encoding: "buffer", timeout: 20000, maxBuffer, windowsHide: true,
    env: { PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin", LANG: "en_US.UTF-8" },
  });
  return stdout;
}
function plain(xml: string) {
  return xml.replace(/<\/(?:w:p|a:p|row|si)>/g, "\n").replace(/<w:tab\b[^>]*\/>/g, "\t")
    .replace(/<[^>]+>/g, "").replace(/&(?:lt|gt|amp|quot|apos);/g, ref =>
      ({ "&lt;": "<", "&gt;": ">", "&amp;": "&", "&quot;": '"', "&apos;": "'" })[ref]!);
}

// Read individual XML streams without unpacking any files, macros or external links.
async function office(path: string, ext: string, signal: AbortSignal) {
  const xml = async (name: string) => (await decode("unzip", ["-p", path, name], signal)).toString();
  if (ext === ".docx") return plain(await xml("word/document.xml"));
  const entries = (await decode("unzip", ["-Z1", path], signal, 512 * 1024)).toString().split(/\r?\n/);
  const slides = ext === ".pptx";
  const names = entries.filter(e => slides ? /^ppt\/slides\/slide\d+\.xml$/.test(e) : /^xl\/worksheets\/sheet\d+\.xml$/.test(e))
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  if (names.length > 200) throw new MissionError("文档页数过多，请先拆分文件");
  const shared = !slides && entries.includes("xl/sharedStrings.xml")
    ? [...(await xml("xl/sharedStrings.xml")).matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)].map(m => plain(m[1]!)) : [];
  let result = "", budget = maxText;
  for (const name of names) {
    const source = await xml(name);
    budget -= source.length;
    if (budget < 0) throw new MissionError("文档太大，请分批提交");
    result += "\n[" + name + "]\n";
    if (slides) result += plain(source);
    else for (const m of source.matchAll(/<c\b([^>]*?)(?<!\/)>([\s\S]*?)<\/c>/g)) {
      const pos = /\br="([A-Z]+\d+)"/.exec(m[1]!)?.[1] ?? "";
      const value = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(m[2]!)?.[1];
      const content = /\bt="s"/.test(m[1]!) ? shared[Number(value)] : plain(value ?? m[2]!);
      if (content) result += pos + "\t" + content + "\n";
      if (result.length > maxText) throw new MissionError("表格太大，请分批提交");
    }
  }
  return result;
}
export async function picture(input: Buffer, size = 2048): Promise<LlmImage> {
  type Factory = typeof import("sharp");
  const mod = await loadPackage<Factory | { default: Factory }>("sharp", () => import("sharp"));
  const sharp = typeof mod === "function" ? mod : mod.default;
  const bytes = await sharp(input, { limitInputPixels: 64_000_000, failOn: "error" }).rotate()
    .resize(size, size, { fit: "inside", withoutEnlargement: true })
    .flatten({ background: "#ffffff" }).jpeg({ quality: 90 }).toBuffer();
  return { mime: "image/jpeg", bytes };
}
async function material(path: string, file: MissionAttachment, signal: AbortSignal): Promise<Material> {
  const ext = extname(file.name).toLowerCase();
  const mime = file.mime.toLowerCase();
  try {
    let text: string;
    if (/^video\//.test(mime) || /^\.(mp4|mov|mkv|webm|avi|m4v|3gp)$/.test(ext)) {
      const format = ext === ".avi" ? "avi" : [".mkv", ".webm"].includes(ext) ? "matroska" : "mov";
      const flags = ["-v", "error", "-protocol_whitelist", "file", "-f", format];
      const duration = Number((await decode("ffprobe", [...flags, "-show_entries", "format=duration",
        "-of", "default=noprint_wrappers=1:nokey=1", path], signal)).toString());
      const frames = Number.isFinite(duration) && duration > 0.3 ? 4 : 1;
      const fps = frames === 1 ? "" : "fps=" + (frames / duration) + ":round=up,";
      const data = await decode("ffmpeg", ["-nostdin", ...flags, "-threads", "2", "-max_pixels", "64000000",
        "-i", path, "-an", "-vf", fps + "scale=960:540:force_original_aspect_ratio=decrease,pad=960:540:(ow-iw)/2:(oh-ih)/2,tile=" + (frames === 1 ? "1x1" : "2x2"),
        "-frames:v", "1", "-f", "image2pipe", "-c:v", "mjpeg", "-"], signal);
      if (!data.length) throw Error();
      return { image: await picture(data), text: "视频，仅按时间顺序采样 " + frames + " 帧，无音轨，不能据此确认全部细节。" };
    }
    if (/^image\/(png|jpeg|webp|gif|avif|heic|heif|tiff)$/.test(mime) || /^\.(jpe?g|webp|gif|png|avif|heic|heif|tiff?)$/.test(ext)) {
      const bytes = await readFile(path, { signal });
      // Do not treat markup or arbitrary documents as raster input.
      const signature = bytes.subarray(0, 16).toString("hex");
      if (!/^(89504e470d0a1a0a|ffd8ff|47494638|52494646.{8}57454250|49492a00|4d4d002a|.{8}66747970)/.test(signature)) throw Error();
      return { image: await picture(bytes), text: "图片（动态图取首帧）" };
    }
    if (ext === ".pdf" || mime === "application/pdf") {
      text = process.platform === "darwin"
        ? (await decode("/usr/bin/osascript", ["-l", "JavaScript", "-e",
          'ObjC.import("PDFKit"); function run(argv) { const d = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(argv[0])); return ObjC.unwrap(d.string) || ""; }', path], signal)).toString()
        : (await decode("pdftotext", ["-enc", "UTF-8", path, "-"], signal)).toString();
      if (!text.trim()) throw new MissionError("无法从 PDF 读取文字，请发送页面图片或可搜索的 PDF");
    } else if ([".docx", ".xlsx", ".pptx"].includes(ext)) {
      text = await office(path, ext, signal);
    } else {
      if (file.size > maxText) throw new MissionError("文本超过读取上限，请拆分为不超过 8 MiB 的文件");
      const bytes = await readFile(path, { signal });
      const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : "utf-8";
      text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
      if (text.includes("\0")) throw Error();
    }
    if (!text.trim()) throw new MissionError("未提取到可读内容，请改发文字或图片");
    for (let i = 0; i < text.length; i += 16000) {
      if (containsSecrets(text.slice(Math.max(0, i - 1024), i + 16000))) throw new MissionError("附件含敏感内容，请脱敏后再发送");
    }
    return { text };
  } catch (error) {
    signal.throwIfAborted();
    const reason = error instanceof MissionError ? error.message :
      mime.startsWith("video/") ? "无法抽取视频帧，请检查执行端的 FFmpeg 或改发关键截图" :
      "执行端无法读取该格式或文件已损坏，请改发文字、图片或可读文档";
    throw new MissionError(file.name + " · " + reason);
  }
}

// A per-execution cache only. Neither images nor document text are part of
// persisted messages. An attachment read is always scoped to the current run.
export class MissionMedia {
  private cache = new Map<string, Material>();
  private extra: { id: string; offset: number } | undefined;
  constructor(private readonly run: MissionRecord, private readonly dir: string, private readonly signal: AbortSignal) {}
  private files() {
    return [...this.run.request.attachments ?? [], ...[...this.run.history ?? []].reverse().flatMap(turn => turn.attachments ?? [])];
  }
  private async load(file: MissionAttachment) {
    let item = this.cache.get(file.id);
    if (!item) {
      item = await material(attachmentPath(this.dir, this.run.owner, file), file, this.signal);
      if (this.cache.size >= 8) this.cache.delete(this.cache.keys().next().value!);
      this.cache.set(file.id, item);
    }
    return item;
  }
  async read(index: number, offset: number) {
    const file = this.files()[index - 1];
    if (!file) throw new MissionError("没有该附件");
    const item = await this.load(file);
    if (offset > item.text.length) throw new MissionError("超出附件文本长度");
    this.extra = { id: file.id, offset };
    return JSON.stringify({ index, length: item.text.length, offset });
  }
  async context() {
    const files = this.files();
    if (!files.length) return;
    const current = this.run.request.attachments?.length ?? 0;
    const images: LlmImage[] = [];
    const inputs: { index: number; name: string; source: string; text?: string; offset?: number; length?: number; image?: number }[] = [];
    const limit = Math.min(24000, Math.floor((this.run.request.contextChars ?? 180000) / 5));
    const preview = Math.floor(limit / Math.min(files.length, 6));
    const start = Math.max(0, current - 6);
    for (let i = 0; i < files.length; i++) {
      const file = files[i]!;
      const entry: typeof inputs[number] = { index: i + 1, name: file.name, source: i < current ? "当前" : "历史" };
      inputs.push(entry);
      const requested = this.extra?.id === file.id ? this.extra : undefined;
      if (!requested && !(i >= start && i < (current || Math.min(files.length, 6)))) continue;
      let item: Material;
      try { item = await this.load(file); }
      catch (error) {
        if (i < current || requested || this.signal.aborted) throw error;
        entry.text = "历史附件暂不可用";
        continue;
      }
      entry.length = item.text.length;
      if (requested) entry.offset = requested.offset;
      entry.text = requested ? item.text.slice(requested.offset, requested.offset + 12000) : item.text.slice(0, preview);
      if (item.image && images.length < maxImages + 1) entry.image = images.push(item.image);
    }
    this.extra = undefined;
    return { inputs, images };
  }
}
