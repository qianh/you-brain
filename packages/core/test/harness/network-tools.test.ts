import { expect, test } from "bun:test";
import { publicPage, readPublicPage, searchPublicWeb } from "../../src/harness/network-tools.js";

test("公开链接仅读取 HTTPS 正文，忽略脚本、表单和无效链接，重定向另行确认", async () => {
  for (const raw of ["http://demo.invalid", "https://127.0.0.1/", "https://user@demo.invalid/",
    "https://other.home/", "https://demo.invalid/?access_token=sample", "https://demo.invalid:3128/"]) {
    expect(() => publicPage(raw)).toThrow("公开");
  }
  const signal = AbortSignal.timeout(5000);
  const calls: string[] = [];
  const read = async (path: string) => readPublicPage("https://demo.invalid/" + path, signal, async (url, method) => {
    calls.push(method + " " + url.href);
    return url.pathname === "/go" ? { code: 302, location: "/next", type: "text/html", body: Buffer.alloc(0) }
      : { code: 200, type: "text/html; charset=utf-8", body: Buffer.from('<p>公开资料</p><script>hidden</script><form>hidden</form><a href="/docs">资料</a><a href="http://localhost/">no</a>') };
  });
  const page = await read("#title");
  expect(page.ok).toBe(true);
  expect(page.output).toContain("公开资料");
  expect(page.output).toContain("https://demo.invalid/docs");
  expect(page.output).not.toContain("hidden");
  expect(page.output).not.toContain("localhost");
  expect(await read("go")).toMatchObject({ ok: false, output: expect.stringContaining("https://demo.invalid/next") });
  expect(calls).toEqual(["GET https://demo.invalid/", "GET https://demo.invalid/go"]);
});

test("Exa 与 Tavily 保留公开来源，去重并拦截服务回显和跨站重定向", async () => {
  for (const provider of ["exa", "tavily"] as const) {
    const secret = crypto.randomUUID();
    const r = await searchPublicWeb(provider, "合成搜索", secret, AbortSignal.timeout(2000), async (url, init) => {
      const headers = new Headers(init.headers);
      expect(new URL(url).hostname).toBe("api." + (provider === "exa" ? "exa.ai" : "tavily.com"));
      expect(headers.get(provider === "exa" ? "x-api-key" : "authorization")?.endsWith(secret)).toBe(true);
      expect(init.redirect).toBe("error");
      expect(init.credentials).toBe("omit");
      expect(JSON.parse(String(init.body)).query).toBe("合成搜索");
      return Response.json({ results: [
        { title: "示例", url: "https://demo.invalid/", ...(provider === "exa" ? { highlights: ["摘要"] } : { content: "摘要" }) },
        { title: "重复", url: "https://demo.invalid/" }, { title: "忽略", url: "http://localhost/" },
        { title: secret, url: "https://other.invalid/" },
      ] });
    });
    expect(r).toEqual({ ok: true, output: "示例\nhttps://demo.invalid/\n摘要" });
  }
});
