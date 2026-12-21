/**
 * 邮件 HTML 是不可信内容。这里去掉脚本、表单、外链资源标签和事件属性；
 * 界面再把结果放进无脚本的沙箱 iframe，并用 CSP 挡住远程请求。两层都要有，不能只靠其中一层。
 */

const DROP = [
  "script", "noscript", "iframe", "frame", "frameset", "object", "embed", "applet", "portal",
  "meta", "link", "base", "title", "template", "svg", "math",
  "input", "button", "textarea", "select", "audio", "video", "source", "track",
].join(",");

const URL_ATTRIBUTES = new Set(["href", "src", "action", "formaction", "background", "poster", "xlink:href", "cite", "longdesc", "data"]);

export interface CleanedHtml {
  html: string;
  remoteImages: boolean;
}

/** 去掉浏览器解析 URL 时会忽略的空白和控制字符，防止 `java\nscript:` 这类写法。 */
function compact(url: string): string {
  // eslint-disable-next-line no-control-regex
  return url.replace(/[\u0000-\u0020\u007f-\u009f]/gu, "");
}

function safeLink(url: string): boolean {
  return /^(?:https?:|mailto:|tel:|#)/iu.test(compact(url));
}

function remoteUrl(url: string): boolean {
  return /^(?:https?:)?\/\//iu.test(compact(url));
}

/** `images`：正文内嵌图片，键是不带尖括号的 Content-ID，值是 data: 地址。 */
export function cleanMailHtml(source: string, images: ReadonlyMap<string, string> = new Map()): CleanedHtml {
  let remoteImages = false;
  const rewriter = new HTMLRewriter()
    .on(DROP, {
      element(element) {
        element.remove();
      },
    })
    .on("form", {
      element(element) {
        element.removeAndKeepContent();
      },
    })
    .on("*", {
      element(element) {
        if (element.removed) return;
        const tag = element.tagName.toLowerCase();
        for (const [name, value] of [...element.attributes]) {
          const key = name.toLowerCase();
          if (key.startsWith("on") || key === "srcdoc" || key === "srcset" || key === "ping" || key === "target") {
            element.removeAttribute(name);
            continue;
          }
          if (key === "style" && /url\s*\(/iu.test(value)) {
            remoteImages = true;
            continue;
          }
          if (!URL_ATTRIBUTES.has(key)) continue;
          if (key === "href" && (tag === "a" || tag === "area")) {
            if (!safeLink(value)) element.removeAttribute(name);
            continue;
          }
          const picture = (key === "src" && tag === "img") || key === "background";
          if (!picture) {
            element.removeAttribute(name);
            continue;
          }
          const cid = /^cid:(.+)$/iu.exec(compact(value))?.[1];
          if (cid !== undefined) {
            const inline = images.get(cid) ?? images.get(decodeCid(cid));
            if (inline) element.setAttribute(name, inline);
            else element.removeAttribute(name);
          } else if (remoteUrl(value)) {
            remoteImages = true;
          } else if (!/^data:image\//iu.test(compact(value))) {
            element.removeAttribute(name);
          }
        }
        // 邮件内部的锚点留在原处跳转，其余链接都交给系统浏览器。
        if ((tag === "a" || tag === "area") && !element.getAttribute("href")?.startsWith("#")) {
          element.setAttribute("target", "_blank");
          element.setAttribute("rel", "noopener noreferrer");
        }
      },
    })
    .onDocument({
      comments(comment) {
        comment.remove();
      },
    });
  const html = rewriter.transform(source);
  if (!remoteImages && /<style[^>]*>[^<]*url\s*\(/iu.test(html)) remoteImages = true;
  return { html, remoteImages };
}

function decodeCid(cid: string): string {
  try {
    return decodeURIComponent(cid);
  } catch {
    return cid;
  }
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** 只用来做摘要和搜索，不求还原排版。 */
export function htmlToText(html: string): string {
  return html
    // 不能写成带 u 标志的反向引用：Bun 1.3 在含中文的字符串上匹配不到（Node 正常）。
    .replace(/<(style|script|head|title)\b[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<!--[\s\S]*?-->/gu, " ")
    .replace(/<(?:br|\/p|\/div|\/tr|\/li|\/h[1-6])\b[^>]*>/giu, "\n")
    .replace(/<[^>]*>/gu, " ")
    .replace(/&(?:#(\d+)|#x([\da-f]+)|([a-z]+));/giu, (match, decimal, hex, name) => {
      if (name) return ENTITIES[String(name).toLowerCase()] ?? match;
      const code = decimal ? Number(decimal) : Number.parseInt(String(hex), 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : " ";
    })
    .replace(/[^\S\n]+/gu, " ")
    .replace(/\s*\n\s*/gu, "\n")
    .trim();
}

export function snippetOf(text: string): string {
  // 有的发件方把网页的条件注释也塞进了纯文本正文；没写完的（已被截断的旧摘要）一并去掉。
  return text.replace(/<!--[\s\S]*?(?:-->|$)/gu, " ").replace(/[\u200b-\u200f\u2060\ufeff\u034f\u00ad]/gu, "").replace(/\s+/gu, " ").trim().slice(0, 160);
}
