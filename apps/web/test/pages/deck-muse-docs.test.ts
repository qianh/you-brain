import { describe, expect, it } from "bun:test";

import {
  buildMuseDisplayItems,
  buildSandboxedHtmlPreview,
  extractFoldableDocument,
  sanitizeDownloadFilename,
  utf8ByteLength,
  type MuseMessageItem,
} from "../../src/pages/deck-muse-docs.js";

function msg(overrides: Partial<MuseMessageItem>): MuseMessageItem {
  return {
    id: "msg:1",
    role: "assistant",
    text: "",
    createdAt: "2026-12-25T02:13:31.000Z",
    done: true,
    ...overrides,
  };
}

describe("deck-muse-docs", () => {
  it("keeps short and streaming assistant messages inline", () => {
    expect(extractFoldableDocument(msg({ text: "简短回复，无需折叠。" }))).toBeNull();
    expect(
      extractFoldableDocument(msg({ text: "很长的流式内容".repeat(300), done: false })),
    ).toBeNull();
    expect(
      extractFoldableDocument(msg({ role: "user", text: "用户长消息".repeat(300), done: true })),
    ).toBeNull();
  });

  it("folds long Markdown replies with extracted heading title and bounded preview", () => {
    const body = `# 给 Qian 的一封信\n\n${"这是一段很长的年度复盘正文内容。".repeat(80)}`;
    const doc = extractFoldableDocument(msg({ id: "msg:long-md", text: body }));
    expect(doc).not.toBeNull();
    expect(doc?.format).toBe("md");
    expect(doc?.badge).toBe("MD");
    expect(doc?.title).toBe("给 Qian 的一封信");
    expect(doc?.content).toBe(body);
    expect(doc?.previewText.length).toBeLessThan(body.length);
  });

  it("folds fenced HTML blocks and raw HTML documents with title and concise lead text", () => {
    const fenced = [
      "这是为你生成的年度概览页面：",
      "```html",
      "<!DOCTYPE html><html><head><title>2026 年度概览</title></head><body><h1>概览</h1><p>正文</p></body></html>",
      "```",
    ].join("\n");
    const doc = extractFoldableDocument(msg({ id: "msg:html-1", text: fenced }));
    expect(doc?.format).toBe("html");
    expect(doc?.badge).toBe("HTML");
    expect(doc?.title).toBe("2026 年度概览");
    expect(doc?.leadText).toBe("这是为你生成的年度概览页面：");
    expect(doc?.content.startsWith("<!DOCTYPE html>")).toBe(true);
  });

  it("preserves long commentary around HTML code blocks instead of discarding it", () => {
    const mediumProse = "这是一段超过五百字符的详细说明。".repeat(45); // 675 chars -> stays inline, nothing lost
    const mediumBody = `${mediumProse}\n\n\`\`\`html\n<!DOCTYPE html><html><body><p>Demo</p></body></html>\n\`\`\``;
    expect(extractFoldableDocument(msg({ id: "msg:html-med", text: mediumBody }))).toBeNull();

    const longProse = "这是一段超过五百字符的详细说明。".repeat(80); // 1200 chars -> folds intact as Markdown
    const longBody = `${longProse}\n\n\`\`\`html\n<!DOCTYPE html><html><body><p>Demo</p></body></html>\n\`\`\``;
    const doc = extractFoldableDocument(msg({ id: "msg:html-prose", text: longBody }));
    expect(doc?.format).toBe("md");
    expect(doc?.content).toBe(longBody);
  });

  it("injects strict CSP into sandboxed HTML previews to block external fetches", () => {
    const wrapped = buildSandboxedHtmlPreview(
      '<!DOCTYPE html><html><head><title>T</title></head><body><img src="https://evil.example/p.png"></body></html>',
    );
    expect(wrapped).toContain('http-equiv="Content-Security-Policy"');
    expect(wrapped).toContain("default-src 'none'");
    expect(wrapped).toContain('name="referrer" content="no-referrer"');
    const bare = buildSandboxedHtmlPreview("<div>Hello</div>");
    expect(bare.startsWith("<!doctype html><head>")).toBe(true);
    expect(bare).toContain("default-src 'none'");
  });

  it("pairs a long assistant reply with an immediately following matching Markdown file card and deduplicates citations", () => {
    const body = "正文第一段\n\n" + "内容".repeat(400);
    const bytes = utf8ByteLength(body);
    const display = buildMuseDisplayItems([
      msg({
        id: "msg:letter",
        text: body,
        createdAt: "2026-12-25T02:13:31.000Z",
        citations: [{ label: "A", uri: "https://a.example/1", domain: "a.example" }],
      }),
      msg({
        id: "pres:widget-1",
        text: "",
        createdAt: "2026-12-25T02:13:37.000Z",
        citations: [
          { label: "A dup", uri: "https://a.example/1", domain: "a.example" },
          { label: "B", uri: "https://b.example/2", domain: "b.example" },
        ],
        presentations: [
          {
            kind: "file",
            id: "widget-1",
            label: "给Qian的2026年终信",
            mime: "text/markdown",
            byteLen: bytes - 20,
            path: "sandbox://workspace/your_files/给Qian的2026年终信.md",
          },
        ],
      }),
    ]);

    expect(display).toHaveLength(1);
    expect(display[0]?.foldedDoc?.title).toBe("给Qian的2026年终信");
    expect(display[0]?.foldedDoc?.badge).toBe("MD");
    expect(display[0]?.foldedDoc?.path).toBe("sandbox://workspace/your_files/给Qian的2026年终信.md");
    expect(display[0]?.foldedDoc?.content).toBe(body);
    expect(display[0]?.citations?.map((c) => c.uri)).toEqual([
      "https://a.example/1",
      "https://b.example/2",
    ]);
  });

  it("does not absorb CSV, PDF, short replies, or mismatched HTML file cards", () => {
    const text = "一".repeat(300); // 900 UTF-8 bytes
    const bytes = utf8ByteLength(text);
    for (const badCard of [
      { kind: "file" as const, id: "csv-1", label: "data.csv", mime: "text/csv", byteLen: bytes, path: "sandbox://workspace/data.csv" },
      { kind: "file" as const, id: "pdf-1", label: "doc.pdf", byteLen: bytes, path: "sandbox://workspace/doc.pdf" },
      { kind: "file" as const, id: "html-1", label: "page.html", mime: "text/html", byteLen: bytes, path: "sandbox://workspace/page.html" },
    ]) {
      const display = buildMuseDisplayItems([
        msg({ id: `m-${badCard.id}`, text, createdAt: "2026-12-25T02:13:31.000Z" }),
        msg({ id: `p-${badCard.id}`, text: "", createdAt: "2026-12-25T02:13:35.000Z", presentations: [badCard] }),
      ]);
      expect(display).toHaveLength(2);
    }

    const shortText = "简短说明".repeat(20); // 240 UTF-8 bytes (< 500 minimum)
    const shortDisplay = buildMuseDisplayItems([
      msg({ id: "m-short", text: shortText, createdAt: "2026-12-25T02:13:31.000Z" }),
      msg({
        id: "p-short",
        text: "",
        createdAt: "2026-12-25T02:13:35.000Z",
        presentations: [{ kind: "file", id: "md-s", label: "s.md", mime: "text/markdown", byteLen: utf8ByteLength(shortText) }],
      }),
    ]);
    expect(shortDisplay).toHaveLength(2);
  });

  it("sanitizes downloaded document filenames including Unicode bidi overrides", () => {
    expect(sanitizeDownloadFilename("给Qian的2026年终信", "md")).toBe("给Qian的2026年终信.md");
    expect(sanitizeDownloadFilename("report/2026:v1.md", "md")).toBe("report 2026 v1.md");
    expect(sanitizeDownloadFilename("safe\u202Egpj.html", "html")).toBe("safegpj.html");
  });
});
