import { execFile } from "node:child_process";

/**
 * 访问 Google 时跟随 macOS 的系统代理，和浏览器走同一条路。Bun 的 fetch 不读系统代理，
 * 直连时可能被别的 VPN 路由截走（表现为证书域名对不上），而浏览器授权却是正常的。
 */

const CACHE_MS = 10_000;
const ENV_PROXY_KEYS = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"];

export function parseSystemProxy(output: string): string | undefined {
  const field = (name: string): string | undefined =>
    new RegExp(`^\\s*${name} : (\\S+)\\s*$`, "m").exec(output)?.[1];
  if (field("HTTPSEnable") !== "1") return undefined;
  const host = field("HTTPSProxy");
  const port = field("HTTPSPort");
  return host && port ? `http://${host}:${port}` : undefined;
}

export interface SystemProxyOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  read?: () => Promise<string>;
  now?: () => number;
}

function readScutil(): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("/usr/sbin/scutil", ["--proxy"], { timeout: 2_000 }, (error, stdout) =>
      error ? reject(error) : resolve(stdout),
    );
  });
}

/** 返回 undefined 表示不干预：环境变量已指定代理、不是 macOS、没开系统代理或读取失败。 */
export function createSystemProxy(options: SystemProxyOptions = {}): () => Promise<string | undefined> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const read = options.read ?? readScutil;
  const now = options.now ?? Date.now;
  let cached: { at: number; value: Promise<string | undefined> } | null = null;
  return () => {
    if (platform !== "darwin" || ENV_PROXY_KEYS.some((key) => env[key])) {
      return Promise.resolve(undefined);
    }
    if (!cached || now() - cached.at >= CACHE_MS) {
      cached = { at: now(), value: read().then(parseSystemProxy, () => undefined) };
    }
    return cached.value;
  };
}

export const systemProxy = createSystemProxy();

/** 给发往境外服务（Google、Anthropic 用量接口）的请求用。 */
export async function fetchViaSystemProxy(
  url: string,
  init: RequestInit,
  proxy: () => Promise<string | undefined> = systemProxy,
): Promise<Response> {
  const address = await proxy();
  return fetch(url, address ? ({ ...init, proxy: address } as RequestInit) : init);
}
