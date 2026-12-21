/**
 * 粘贴进来的内容、别处写的草稿都不可信，而编辑区就在本应用的页面里，没有沙箱。
 * 所以不做「删掉危险的」，而是在惰性文档里解析后，只照白名单重新建一份节点。
 */

const TAGS = new Set([
  "a", "b", "strong", "i", "em", "u", "s", "strike", "del", "sub", "sup", "code", "pre", "span", "font",
  "p", "div", "br", "hr", "blockquote", "h1", "h2", "h3", "h4", "ul", "ol", "li", "img",
  "table", "thead", "tbody", "tfoot", "tr", "td", "th",
]);
/** 连内容一起丢掉；其余不认识的标签只去掉外壳。 */
const DROP = new Set(["script", "style", "title", "template", "noscript", "iframe", "object", "embed", "svg", "math", "select", "textarea", "audio", "video"]);
const STYLES = ["font-weight", "font-style", "text-decoration-line", "text-align", "vertical-align", "white-space", "border", "border-collapse", "padding"];
const COLORS = ["color", "background-color", "font-size", "font-family"];
const MAX_DEPTH = 200;

export function safeHref(url: string): string | null {
  // eslint-disable-next-line no-control-regex
  const compact = url.replace(/[\u0000-\u0020\u007f-\u009f]/gu, "");
  return /^(?:https?:\/\/|mailto:)/iu.test(compact) ? compact : null;
}

/** `colors`：继续写草稿时保留颜色字号；粘贴时去掉，否则深色网页上复制来的白字会看不见。 */
export function cleanFragment(html: string, options: { colors: boolean }): DocumentFragment {
  const source = new DOMParser().parseFromString(html, "text/html");
  const result = document.createDocumentFragment();
  copy(source.body, result, options.colors ? [...STYLES, ...COLORS] : STYLES, 0);
  return result;
}

export function cleanPasted(html: string): string {
  const box = document.createElement("div");
  box.append(cleanFragment(html, { colors: false }));
  return box.innerHTML;
}

function copy(from: Node, to: Node, styles: readonly string[], depth: number): void {
  if (depth > MAX_DEPTH) return;
  for (const child of from.childNodes) {
    if (child.nodeType === Node.TEXT_NODE) {
      to.appendChild(document.createTextNode(child.nodeValue ?? ""));
      continue;
    }
    if (child.nodeType !== Node.ELEMENT_NODE) continue;
    const element = child as HTMLElement;
    const tag = element.tagName.toLowerCase();
    if (DROP.has(tag)) continue;
    if (!TAGS.has(tag)) {
      copy(element, to, styles, depth + 1);
      continue;
    }
    const href = tag === "a" ? safeHref(element.getAttribute("href") ?? "") : null;
    if (tag === "a" && href === null) {
      copy(element, to, styles, depth + 1);
      continue;
    }
    const node = document.createElement(tag);
    if (tag === "img") {
      const image = element.getAttribute("src") ?? "";
      if (!/^data:image\/(?:png|jpeg|gif|webp);base64,/iu.test(image)) continue;
      node.setAttribute("src", image);
      node.style.maxWidth = "100%";
    }
    if (href !== null) node.setAttribute("href", href);
    if (tag === "td" || tag === "th") {
      for (const name of ["colspan", "rowspan"]) {
        const value = element.getAttribute(name);
        if (value && /^\d{1,3}$/u.test(value)) node.setAttribute(name, value);
      }
    }
    for (const name of styles) {
      const value = element.style?.getPropertyValue(name);
      if (value && !/url\s*\(/iu.test(value)) node.style.setProperty(name, value);
    }
    copy(element, node, styles, depth + 1);
    to.appendChild(node);
  }
}
