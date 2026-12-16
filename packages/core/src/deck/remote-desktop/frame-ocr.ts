import { join } from "node:path";
import { buildMacOsRemoteHostHelper } from "./host-macos.js";

const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
let recognizing = false;

export async function recognizeFrame(request: Request): Promise<string> {
  if (process.platform !== "darwin") throw new Error("文字识别需要 macOS 控制端");
  if (recognizing) throw new Error("正在识别其他画面");
  if (request.headers.get("content-type") !== "image/png" || !request.body) throw new Error("需要 PNG 图片");
  recognizing = true;
  try {
    const reader = request.body.getReader();
    const parts: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.length;
      if (size > MAX_IMAGE_BYTES) {
        await reader.cancel();
        throw new Error("截图超过 16 MB，请缩小选区");
      }
      parts.push(chunk.value);
    }
    const bytes = Buffer.concat(parts);
    if (bytes.length < 24 || bytes.readUInt32BE(0) !== 0x89504e47 || bytes.readUInt32BE(16) * bytes.readUInt32BE(20) > 16_000_000) {
      throw new Error("截图无效或超过 1600 万像素");
    }
    const app = await buildMacOsRemoteHostHelper();
    const processOcr = Bun.spawn([join(app, "Contents", "MacOS", "UBrainRemoteHost"), "--ocr"], {
      stdin: new Blob([bytes]), stdout: "pipe", stderr: "ignore", timeout: 20_000,
    });
    const [text, exit] = await Promise.all([new Response(processOcr.stdout).text(), processOcr.exited]);
    if (exit !== 0) throw new Error("识别失败，请重试");
    return text.trim();
  } finally {
    recognizing = false;
  }
}
