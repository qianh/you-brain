/** Mermaid 源码 → 可以直接放进 <img> 的 SVG。库很大,第一次遇到图表时才加载。 */

export interface DiagramImage {
  src: string;
  width: number;
  height: number;
}

type MermaidApi = (typeof import("mermaid"))["default"];

let loading: Promise<MermaidApi> | null = null;

function load(): Promise<MermaidApi> {
  loading ??= import("mermaid").then(
    (module) => module.default,
    (error: unknown) => {
      // 加载失败(断网、刚升级完)不记住,下次再试。
      loading = null;
      throw error;
    },
  );
  return loading;
}

/** 主题变量可能是 color-mix、带透明度;mermaid 只认普通颜色,叠到底色上取实际像素。 */
function palette(): (name: string) => string {
  const style = getComputedStyle(document.documentElement);
  const canvas = document.createElement("canvas");
  canvas.width = 1;
  canvas.height = 1;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  return (name) => {
    const value = style.getPropertyValue(name).trim();
    if (!context) return value;
    for (const layer of [style.getPropertyValue("--surface").trim(), value]) {
      context.fillStyle = layer;
      context.fillRect(0, 0, 1, 1);
    }
    const [r = 0, g = 0, b = 0] = context.getImageData(0, 0, 1, 1).data;
    return `#${[r, g, b].map((part) => part.toString(16).padStart(2, "0")).join("")}`;
  };
}

function themeVariables(dark: boolean): Record<string, string | boolean> {
  const color = palette();
  const text = color("--text");
  const line = color("--text-3");
  const pie = Object.fromEntries(["blue", "orange", "green", "purple", "yellow", "pink", "red", "brown"].map((name, index) => [`pie${index + 1}`, color(`--nb-c-${name}`)]));
  return {
    darkMode: dark,
    background: color("--surface"),
    primaryColor: color("--accent-soft"),
    primaryTextColor: text,
    primaryBorderColor: color("--accent"),
    secondaryColor: color("--nb-bg-green"),
    secondaryTextColor: text,
    secondaryBorderColor: color("--nb-c-green"),
    tertiaryColor: color("--surface-2"),
    tertiaryTextColor: text,
    tertiaryBorderColor: color("--border-strong"),
    lineColor: line,
    textColor: text,
    edgeLabelBackground: color("--surface"),
    clusterBkg: color("--surface-2"),
    clusterBorder: color("--border-strong"),
    noteBkgColor: color("--nb-bg-yellow"),
    noteTextColor: text,
    noteBorderColor: color("--nb-c-yellow"),
    useGradient: false,
    dropShadow: "none",
    ...pie,
    pieOpacity: "0.75",
    pieStrokeColor: color("--surface"),
    pieOuterStrokeColor: color("--border-strong"),
  };
}

/** 图表按自身大小显示:mermaid 输出的宽高是 100%,放进图片里要换成具体数值。 */
export function svgToImage(svg: string): DiagramImage {
  const root = new DOMParser().parseFromString(svg, "text/html").querySelector("svg");
  const box = (root?.getAttribute("viewBox") ?? "").split(/[\s,]+/u).map(Number);
  const width = Math.ceil(box[2] ?? 0);
  const height = Math.ceil(box[3] ?? 0);
  if (!root || !(width > 0) || !(height > 0)) throw new Error("empty diagram");
  root.setAttribute("width", String(width));
  root.setAttribute("height", String(height));
  root.style.removeProperty("max-width");
  return { src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(root))}`, width, height };
}

const CACHE_LIMIT = 100;
const cache = new Map<string, DiagramImage>();
let serial = 0;
/** mermaid 的配置是全局的:换配置和渲染必须连在一起,一张一张来。 */
let queue: Promise<unknown> = Promise.resolve();

export function cachedDiagram(source: string, theme: string): DiagramImage | null {
  return cache.get(`${theme}\n${source}`) ?? null;
}

/** 语法有误时抛出 mermaid 的报错。 */
export function renderDiagram(source: string, theme: string): Promise<DiagramImage> {
  const task = queue.then(async () => {
    const known = cachedDiagram(source, theme);
    if (known) return known;
    const mermaid = await load();
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      suppressErrorRendering: true,
      // 图片里的文字用纯 SVG 画,不依赖内嵌 HTML。
      htmlLabels: false,
      theme: "base",
      fontFamily: getComputedStyle(document.body).fontFamily,
      // 默认按窗口宽度画,缩进正文后字太小。
      gantt: { useWidth: 720 },
      themeVariables: themeVariables(document.documentElement.style.colorScheme === "dark"),
    });
    serial += 1;
    const image = svgToImage((await mermaid.render(`nb-mermaid-${serial}`, source)).svg);
    if (cache.size >= CACHE_LIMIT) cache.clear();
    cache.set(`${theme}\n${source}`, image);
    return image;
  });
  queue = task.catch(() => undefined);
  return task;
}
