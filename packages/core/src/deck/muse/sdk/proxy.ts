import { systemProxy } from "../../../auth/system-proxy.js";
import { MuseError } from "./errors.js";

export async function museProxy(
  url: URL,
  env: NodeJS.ProcessEnv = process.env,
  readSystemProxy = systemProxy,
): Promise<string | undefined> {
  const host = url.hostname.toLowerCase();
  const port = url.port || "443";
  const exclusions = env.no_proxy || env.NO_PROXY || "";
  for (const item of exclusions.toLowerCase().split(/[,\s]+/u)) {
    if (!item) continue;
    if (item === "*") return undefined;
    const match = /:(\d+)$/u.exec(item);
    if (match && match[1] !== port) continue;
    const domain = (match ? item.slice(0, match.index) : item).replace(/^\*?\./u, "");
    if (host === domain || host.endsWith(`.${domain}`)) return undefined;
  }

  const address = env.https_proxy || env.HTTPS_PROXY || env.http_proxy || env.HTTP_PROXY ||
    env.all_proxy || env.ALL_PROXY || await readSystemProxy();
  if (!address) return undefined;
  const proxy = URL.parse(address.includes("://") ? address : `http://${address}`);
  if (!proxy || !["http:", "https:"].includes(proxy.protocol)) {
    throw new MuseError("Muse 需要有效的 HTTP 或 HTTPS 代理地址");
  }
  return proxy.href;
}
