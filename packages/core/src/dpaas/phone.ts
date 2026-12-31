import type { DpaasService } from "./service.js";
import { DpaasAction, DpaasError, Environment, ProjectQuery } from "./types.js";

// The tunnel never forwards a URL, headers or a shell command to the local HTTP server.
export async function handlePhoneDpaas(
  service: Pick<DpaasService, "board" | "projects" | "project" | "login" | "action">,
  method: string, path: string, body: Uint8Array,
): Promise<Response> {
  const fail = (message: string, status = 400) => Response.json({ error: { message } }, { status });
  if (body.length > 16_384 || path.length > 512) return fail("请求过长", 413);
  try {
    if (method === "GET" && !body.length) {
      if (path === "/dpaas/board") return Response.json(await service.board());
      const projects = /^\/dpaas\/projects\/([a-z_]+)$/u.exec(path);
      if (projects) return Response.json(await service.projects(Environment.parse(projects[1])));
      const project = /^\/dpaas\/project\/([a-z_]+)\/([^/?#]+)$/u.exec(path);
      if (project) {
        const { env, app } = ProjectQuery.parse({ env: project[1], app: project[2] });
        return Response.json(await service.project(env, app));
      }
    }
    if (method === "POST") {
      if (path === "/dpaas/login" && !body.length) return Response.json(await service.login());
      if (path === "/dpaas/action") {
        const cmd = DpaasAction.parse(JSON.parse(new TextDecoder().decode(body)));
        return Response.json(await service.action(cmd));
      }
    }
    return fail("不支持此发布请求", 404);
  } catch (error) {
    if (error instanceof DpaasError) return fail(error.message, error.status);
    if (error instanceof SyntaxError || (error instanceof Error && error.name === "ZodError")) return fail("发布参数无效");
    return fail("执行端未返回发布结果，请回查原记录。", 500);
  }
}
