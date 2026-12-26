import { createInterface } from "node:readline";
export function reply(m: any) {
  const result = m.method === "initialize"
    ? {
      protocolVersion: m.params.protocolVersion,
      capabilities: { tools: {}, resources: {} },
      serverInfo: { name: "demo", version: "1" },
    }
    : m.method === "tools/list"
    ? {
      tools: [{
        name: m.params?.cursor ? "echo" : "first",
        description: "synthetic",
        inputSchema: {
          type: "object",
          required: ["q"],
          properties: { q: { type: "string" } },
          additionalProperties: false,
        },
      }],
      ...(m.params?.cursor ? {} : { nextCursor: "two" }),
    }
    : m.method === "resources/list"
    ? { resources: [{ name: "fixture", uri: "mem://fixture" }] }
    : m.method === "resources/templates/list"
    ? { resourceTemplates: [{ name: "words", uriTemplate: "mem://words/{key}" }] }
    : m.method === "resources/read"
    ? { contents: [{ uri: m.params.uri, text: "read " + m.params.uri }] }
    : m.method === "tools/call"
    ? { content: [{ type: "text", text: m.params.arguments.q }] }
    : {};
  return { jsonrpc: "2.0", id: m.id, result };
}
if (import.meta.main) {
  for await (const line of createInterface({ input: process.stdin })) {
    const m = JSON.parse(line);
    if (m.id === undefined) continue;
    if (m.method === "tools/call") {
      if (m.params.arguments.q === "env") {
        m.params.arguments.q = JSON.stringify({
          cwd: process.cwd() === process.env.HOME,
          didNotInherit: process.env.SPIKE_SENTINEL === undefined,
          userBlank: !process.env.USER,
        });
      }
      if (m.params.arguments.q === "wait") await Bun.sleep(10000);
    }
    console.log(JSON.stringify(reply(m)));
  }
}
