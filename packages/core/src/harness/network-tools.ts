// Stateless, individually approved requests. No browser cookies, inline scripts,
// redirects, local network access or model-selected search service endpoints.
import { z } from "zod";
import type { SearchProvider } from "../auth/search-secrets.js";
import { MissionError } from "./types.js";
import { checkedWebUrl, loadWeb } from "./web-session.js";
import { containsSecrets } from "./workspace.js";

export function publicPage(raw: string) {
  try {
    if (/[\x00-\x20\x7f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/u.test(raw)) throw Error();
    const url = checkedWebUrl(raw);
    url.hash = "";
    if (url.port || containsSecrets(decodeURIComponent(url.href)) ||
        [...url.searchParams.keys()].some(s => /(?:pass|secret|token|key|auth|session|signat|credential|jwt|cookie)/i.test(s))) throw Error();
    return url;
  } catch { throw new MissionError("仅可读取不含凭据的公开 HTTPS 链接"); }
}

async function plainText(html: string, url: URL) {
  const links = new Set<string>();
  const clean = new HTMLRewriter().on("script,style,template,noscript,iframe,svg,form,[hidden]", {
    element(e) { e.remove(); },
  }).on("a[href]", {
    element(e) {
      if (links.size >= 12) return;
      try {
        const destination = publicPage(new URL(e.getAttribute("href")!, url).href);
        if (destination.href !== url.href) links.add(destination.href);
      } catch { /* Ignore non-public links. */ }
    },
  }).transform(html);
  let text = "";
  new HTMLRewriter().onDocument({ text(chunk) { if (text.length < 32000) text += chunk.text + (chunk.lastInTextNode ? " " : ""); } }).transform(clean);
  return text.replace(/\s+/g, " ").trim().slice(0, 8500) + "\n" + [...links].join("\n").slice(0, 2000);
}

export async function readPublicPage(raw: string, signal: AbortSignal, load = loadWeb) {
  const url = publicPage(raw);
  const reply = await load(url, "GET", AbortSignal.any([signal, AbortSignal.timeout(20000)]));
  signal.throwIfAborted();
  if (reply.code >= 300 && reply.code < 400 && reply.location) {
    const next = publicPage(new URL(reply.location, url).href);
    return { ok: false, output: "网页重定向，未继续请求。请单独确认目标 " + next.href };
  }
  if (reply.code < 200 || reply.code >= 300) return { ok: false, output: "HTTP " + reply.code };
  if (!/^(?:text\/(?:html|plain|markdown|csv)|application\/(?:json|xhtml\+xml))(?:;|$)/i.test(reply.type)) {
    return { ok: false, output: "仅支持公开网页、Markdown、纯文本、CSV 和 JSON" };
  }
  const text = reply.body.toString("utf8");
  const result = /html/i.test(reply.type) ? await plainText(text, url) : text.slice(0, 10500);
  if (!result.trim() || containsSecrets(result)) return { ok: false, output: "未取得可安全使用的网页正文" };
  return { ok: true, output: "来源 " + url.href + "\n" + result.trim() };
}

const responseSchema = z.object({ results: z.array(z.object({
  url: z.string(), title: z.string().nullish(), content: z.string().nullish(), text: z.string().nullish(),
  highlights: z.array(z.string()).nullish(), publishedDate: z.string().nullish(), published_date: z.string().nullish(),
})).max(100) });

// The wire format follows U-Brain's DSH search plugin. Use the daemon's
// currently selected provider and its secret store without importing DSH.
export async function searchPublicWeb(provider: SearchProvider, query: string, key: string, signal: AbortSignal,
  send: (url: string, init: RequestInit) => Promise<Response> = fetch) {
  if (!key || containsSecrets(query)) throw new MissionError("请检查搜索服务设置或移除搜索词中的敏感信息");
  const exa = provider === "exa";
  try {
    const res = await send(exa ? "https://api.exa.ai/search" : "https://api.tavily.com/search", {
      method: "POST", signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]), credentials: "omit", redirect: "error",
      headers: { "Content-Type": "application/json", ...(exa ? { "x-api-key": key } : { authorization: "Bearer " + key }) },
      body: JSON.stringify(exa ? { query, type: "auto", numResults: 8, contents: { highlights: { maxCharacters: 900 } } }
        : { query, max_results: 8, search_depth: "basic" }),
    });
    if (!res.ok || !res.body) { await res.body?.cancel(); throw Error(); }
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if ((bytes += value.byteLength) > 2 * 1024 * 1024) { await reader.cancel(); throw Error(); }
      chunks.push(value);
    }
    const { results } = responseSchema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    const seen = new Set<string>();
    const sources: string[] = [];
    for (const r of results) {
      let url: URL;
      try { url = publicPage(r.url); } catch { continue; }
      if (seen.has(url.href)) continue;
      const source = [r.title?.slice(0, 240), url.href, r.publishedDate ?? r.published_date,
        (r.highlights?.join(" … ") || r.content || r.text || "").slice(0, 900)].filter(Boolean).join("\n");
      if (source.includes(key) || containsSecrets(source)) continue;
      seen.add(url.href);
      sources.push(source);
      if (sources.length >= 8) break;
    }
    signal.throwIfAborted();
    return { ok: true, output: sources.join("\n\n").slice(0, 11500) || "没有可用的公开搜索结果" };
  } catch {
    signal.throwIfAborted();
    throw new MissionError("未取得搜索结果，请检查搜索服务配置或网络");
  }
}
