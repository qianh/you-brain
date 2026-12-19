import { resolve } from "node:path";

import type { Command } from "commander";

import { CliError, connectDaemon, fail } from "./env.js";

/** 与 core 的 PHONE_ID_PREFIX 一致：手机的设备 id 固定带这个前缀。 */
const PHONE_ID_PREFIX = "android-";
const POLL_MS = 700;

interface Phone {
  id: string;
  name: string;
  online: boolean;
}

/** 选收件手机：按 id 或名称精确匹配；不写时只有一台手机才自动选。 */
export function pickPhone(phones: readonly Phone[], wanted: string | undefined): Phone {
  if (phones.length === 0) throw new CliError("还没有已入网的手机");
  const names = phones.map((phone) => phone.name).join("、");
  if (wanted === undefined) {
    if (phones.length > 1) throw new CliError(`有多台手机，请用 --to 指定：${names}`);
    return phones[0]!;
  }
  const matched = phones.filter((phone) => phone.id === wanted || phone.name === wanted.trim());
  if (matched.length === 0) throw new CliError(`找不到手机「${wanted}」，可选：${names}`);
  if (matched.length > 1) throw new CliError(`有多台手机叫「${wanted}」，请用设备 id 指定`);
  return matched[0]!;
}

export function registerSendCommand(program: Command): void {
  program
    .command("send <file>")
    .description("把本机的一个文件发到手机（存到手机的 下载/U-Brain）")
    .option("--to <phone>", "手机名称或设备 id；只有一台手机时可省略")
    .option("--wait <seconds>", "等手机收完的秒数，0 表示不等", "120")
    .action(async (file: string, opts: { to?: string; wait: string }) => {
      try {
        const wait = Number(opts.wait);
        if (!Number.isFinite(wait) || wait < 0) throw new CliError("--wait 必须是不小于 0 的秒数");
        const client = await connectDaemon();
        const { devices } = await client.dispatchDevices!();
        const phone = pickPhone(devices.filter((device) => device.id.startsWith(PHONE_ID_PREFIX)), opts.to);
        let sent = await client.deckSendPhoneFile!(phone.id, resolve(file));
        console.log(`已通知「${phone.name}」接收 ${sent.name}${phone.online ? "" : "（手机现在离线，上线后会自动接收，3 天内有效）"}`);
        const deadline = Date.now() + wait * 1000;
        while (phone.online && sent.state !== "received" && Date.now() < deadline) {
          await new Promise((done) => setTimeout(done, POLL_MS));
          sent = await client.deckPhoneFile!(sent.id);
        }
        if (sent.state === "received") console.log("手机已收到，并通过完整性校验。");
        else if (phone.online && wait > 0) {
          console.log(sent.state === "receiving"
            ? `手机还在接收（${Math.floor((sent.sent / Math.max(1, sent.size)) * 100)}%）。`
            : "手机还没开始接收：请确认手机上的 U-Brain 是 1.0.12 或更新版本，大文件需要在手机上点「接收」。");
        }
      } catch (error) {
        fail(error);
      }
    });
}
