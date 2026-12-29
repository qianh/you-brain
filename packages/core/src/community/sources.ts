import { z } from "zod";

export type Source = "V2EX" | "Hacker News" | "Hugging Face" | "AIHOT";
export interface Story {
  id: string;
  source: Source;
  url: string;
  title: string;
  excerpt: string;
  at: number;
  score: number;
  heat: string;
}

const hn = "https://hacker-news.firebaseio.com/v0/";
const hf = "https://huggingface.co/";
const text = (s: string) =>
  s.replace(/<[^>]*>/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/\s+/g, " ").trim().slice(0, 360);

export function parseAIHot(xml: string): Story[] {
  return Array.from(xml.matchAll(/<item>([\s\S]*?)<\/item>/g), ([, item]) => {
    const field = (key: string) =>
      text(
        (item!.match(new RegExp("<" + key + ">([\\s\\S]*?)</" + key + ">"))?.[1] ?? "")
          .trim().replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, "$1"),
      );
    const url = field("link");
    return {
      id: "aihot:" + url.split("/").pop(),
      source: "AIHOT" as const,
      url,
      title: field("title"),
      excerpt: field("description"),
      at: Date.parse(field("pubDate")),
      score: 65,
      heat: "卡兹克精选",
    };
  }).filter((x) => /^https:\/\/aihot\.news\/items\/[\w-]+$/.test(x.url) && !!x.title && Number.isFinite(x.at));
}

const v2 = z.array(
  z.object({ id: z.number(), title: z.string(), content: z.string(), created: z.number(), replies: z.number() }),
);
const repos = z.array(
  z.object({
    id: z.string(),
    createdAt: z.string(),
    likes: z.number(),
    trendingScore: z.number().optional(),
    pipeline_tag: z.string().optional(),
  }),
);
const papers = z.array(
  z.object({
    title: z.string(),
    summary: z.string(),
    publishedAt: z.string(),
    paper: z.object({ id: z.string(), upvotes: z.number().optional() }),
  }),
);
const story = z.object({
  id: z.number(),
  time: z.number(),
  title: z.string(),
  score: z.number(),
  descendants: z.number().optional(),
  text: z.string().optional(),
});
export class Backoff extends Error {
  constructor(readonly ms: number) {
    super("请求限流");
  }
}
export function feeds(signal: AbortSignal, get: typeof fetch = fetch) {
  async function load(url: string) {
    const r = await get(url, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
      headers: { "Accept-Encoding": "gzip, br" },
      redirect: "error",
    });
    if (r.status === 429 || r.status === 503) {
      const retry = r.headers.get("retry-after") ?? "";
      throw new Backoff(Math.max(180000, Number(retry) * 1000 || Date.parse(retry) - Date.now() || 600000));
    }
    if (!r.ok) throw new Error("HTTP " + r.status);
    return r;
  }
  const json = async (url: string): Promise<unknown> => (await load(url)).json();
  const v = async (hot: boolean): Promise<Story[]> =>
    v2.parse(await json("https://www.v2ex.com/api/topics/" + (hot ? "hot" : "latest") + ".json"))
      .map((x) => ({
        id: "v:" + x.id,
        source: "V2EX",
        url: "https://www.v2ex.com/t/" + x.id,
        title: text(x.title),
        excerpt: text(x.content),
        at: x.created * 1000,
        score: (hot ? 55 : 10) + Math.min(x.replies, 45),
        heat: x.replies + " 回复",
      }));
  const repo = async (spaces: boolean): Promise<Story[]> =>
    repos.parse(await json(hf + "api/" + (spaces ? "spaces" : "models") + "?sort=trendingScore&limit=15"))
      .map((x, i) => ({
        id: (spaces ? "s:" : "m:") + x.id,
        source: "Hugging Face",
        url: hf + (spaces ? "spaces/" : "") + x.id.split("/").map(encodeURIComponent).join("/"),
        title: (spaces ? "Space · " : "模型 · ") + x.id,
        excerpt: x.pipeline_tag ?? "",
        at: Date.parse(x.createdAt),
        score: Math.max(35, 80 - i * 3),
        heat: x.likes + " 赞 · 趋势 " + (x.trendingScore ?? 0),
      }));
  return {
    "V2EX 热门": () => v(true),
    "V2EX 最新": () => v(false),
    "AIHOT": async () => parseAIHot(await (await load("https://aihot.news/feed.xml")).text()),
    "Hugging Face 模型": () => repo(false),
    "Hugging Face Spaces": () => repo(true),
    "Hugging Face 论文": async (): Promise<Story[]> =>
      papers.parse(await json(hf + "api/daily_papers?limit=15"))
        .map((x) => ({
          id: "p:" + x.paper.id,
          source: "Hugging Face",
          url: hf + "papers/" + encodeURIComponent(x.paper.id),
          title: text(x.title),
          excerpt: text(x.summary),
          at: Date.parse(x.publishedAt),
          score: 35 + Math.min(60, x.paper.upvotes ?? 0),
          heat: "论文 · " + (x.paper.upvotes ?? 0) + " 票",
        })),
    "Hacker News": async () => {
      const ids = z.array(z.number()).parse(await json(hn + "topstories.json")).slice(0, 15);
      const output: Story[] = [];
      await Promise.all(Array.from({ length: 3 }, async () => {
        while (ids.length && !signal.aborted) {
          const id = ids.shift()!;
          const item = story.safeParse(
            await json(hn + "item/" + id + ".json").catch((error) => {
              if (error instanceof Backoff || signal.aborted) {
                ids.length = 0;
                throw error;
              }
              return null;
            }),
          );
          if (!item.success) continue;
          const x = item.data;
          output.push({
            id: "hn:" + id,
            source: "Hacker News",
            url: "https://news.ycombinator.com/item?id=" + id,
            title: text(x.title),
            excerpt: text(x.text ?? ""),
            at: x.time * 1000,
            score: 35 + Math.min(65, Math.round(Math.sqrt(x.score) * 3)),
            heat: x.score + " 分 · " + (x.descendants ?? 0) + " 评论",
          });
        }
      }));
      return output;
    },
  };
}
