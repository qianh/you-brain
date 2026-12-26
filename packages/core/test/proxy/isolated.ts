import { afterEach } from "bun:test";
import { join } from "node:path";
import { createDefaultState, saveState } from "../../src/proxy/config.js";
import { ProxyService, type ProxyServiceOptions } from "../../src/proxy/service.js";

const servers: Array<{ stop: (force: boolean) => unknown }> = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

// A temporary data directory alone does not isolate the system helper or Clash API.
export async function isolatedProxy(options: ProxyServiceOptions) {
  const controller = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(null, { status: 503 }),
  });
  servers.push(controller);
  const service = new ProxyService({
    ...options,
    helperSocket: join(options.dataDir, "test.sock"),
  });
  await saveState(service.paths, { ...createDefaultState(), clashPort: controller.port! });
  return service;
}
