// Build the pinned desktop client, Go + Node backend and WebAssembly UI together.
// Upstream packaging includes native helpers, fonts and the third party notices.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { checkout, here, revision } from "../apps/android/alma/source.mjs";

if (process.platform !== "darwin") throw Error("Alma 桌面打包需要 macOS");
const cache = resolve(here, "../../../dist/alma");
const dest = join(cache, "Alma.app");
const key = revision + ":" + process.arch + ":" + createHash("sha256").update(readFileSync(new URL(import.meta.url))).digest("hex");
const stamp = join(cache, "version");
const ready = existsSync(join(dest, "Contents/Resources/alma-server/resources/web/index.html")) &&
  existsSync(join(dest, "Contents/MacOS/Alma")) && existsSync(stamp) && readFileSync(stamp, "utf8") === key;
mkdirSync(cache, { recursive: true });
if (!ready) {
  const source = checkout();
  const stage = mkdtempSync(join(cache, "pack-"));
  const root = join(stage, "src");
  const desktop = join(root, "desktop-native");
  const env = { ...process.env, PATH: stage + ":" + process.env.PATH, HUSKY:"0", ELECTRON_SKIP_BINARY_DOWNLOAD:"1",
    ALMA_NATIVE_IDENTIFIER:"ai.youbrain.missions", COREPACK_ENABLE_DOWNLOAD_PROMPT:"0" };
  const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, env, stdio:"inherit" });
  try {
    writeFileSync(join(stage, "pnpm"), '#!/bin/sh\nexec corepack pnpm "$@"\n', { mode:0o755 });
    run("git", ["clone","-q","--local","--no-checkout",source,root], stage);
    run("git", ["checkout","-q","--detach",revision], root);
    // Leave every screen to Alma. The host already owns the backend, application
    // updates and CLI, so a nested app must not claim a daemon or migrate a
    // standalone user's data. Keep upstream standalone/self-test paths intact.
    const entry = join(desktop, "main.go");
    let text = readFileSync(entry, "utf8");
    const edit = (a,b) => {
      if (!text.includes(a)) throw Error("Alma startup changed: " + a);
      text = text.replace(a,b);
    };
    edit("app.Z1MigrateElectron()", 'if os.Getenv("UBRAIN_ALMA_ORIGIN") == "" { app.Z1MigrateElectron() }');
    edit("app.Z1AfterReady()", 'if os.Getenv("UBRAIN_ALMA_ORIGIN") == "" { app.Z1AfterReady() }');
    edit("go sidecar.Fa6InstallCLI()", 'if os.Getenv("UBRAIN_ALMA_ORIGIN") == "" { go sidecar.Fa6InstallCLI() }');
    edit("a.BackendDeadline()", `a.BackendDeadline()
        if origin := os.Getenv("UBRAIN_ALMA_ORIGIN"); origin != "" {
            go func() {
                a.Connect(origin)
                a.Gd1Launch()
            }()
            return
        }`);
    writeFileSync(entry, text);
    // Only the shell's navigation to the UI may be framed. The origin guard
    // on API requests, WebSockets and unrelated sites is unchanged.
    function patch(file, before, after) {
      const target = join(root, file);
      const original = readFileSync(target, "utf8");
      if (original.split(before).length !== 2) throw Error("Alma source changed: " + file);
      writeFileSync(target,original.replace(before,after));
    }
    patch("server-go/internal/originguard/originguard.go", 'case "document":', `case "iframe":
        origin := os.Getenv("UBRAIN_PARENT_ORIGIN")
        return origin != "" && r.URL.Path == "/" && r.Referer() == origin + "/" &&
            r.Method == http.MethodGet && r.Header.Get("Sec-Fetch-Mode") == "navigate"
    case "document":`);
    patch("server-go/internal/originguard/originguard.go", "ok, cors := check(r, allowedOnce())", `if origin := os.Getenv("UBRAIN_PARENT_ORIGIN"); origin != "" && r.URL.Path == "/" {
        w.Header().Set("Content-Security-Policy", "frame-ancestors " + origin)
    }
    ok, cors := check(r, allowedOnce())`);
    patch("electron/origin-guard.ts", "const site = one(req.headers['sec-fetch-site']);", `const parent = process.env.UBRAIN_PARENT_ORIGIN;
    if (parent && req.method === "GET" && req.path === "/" && req.headers.referer === parent + "/" &&
        one(req.headers["sec-fetch-dest"]) === "iframe" && one(req.headers["sec-fetch-mode"]) === "navigate") {
        return {ok:true};
    }
    const site = one(req.headers['sec-fetch-site']);`);
    // Never attach a newly paired phone to a different user's default session.
    for (const [name,key] of [["client","HERDR_SOCKET_PATH"],["core-client","HC_SOCKET"]]) {
      patch("electron/herdr/" + name + ".ts", "const out: string[] = [];",
        `if (process.env.UBRAIN_ALMA_SESSION && process.env.${key}) return [process.env.${key}];\n    const out: string[] = [];`);
    }
    run("pnpm", ["install", "--frozen-lockfile"], root);
    run("pnpm", ["build:server"], root);
    run("go", ["run", "./cmd/almapack", "-skip-feed"], desktop);
    const app = join(desktop, "build/package/app", "darwin-" + (process.arch === "arm64" ? "arm64" : "amd64"), "Alma.app");
    cpSync(join(root,"LICENSE"), join(app,"Contents/Resources/LICENSE.alma"));
    run("codesign", ["--force","--sign","-",app], stage);
    rmSync(dest, {recursive:true,force:true});
    renameSync(app, dest);
    writeFileSync(stamp, key);
  } finally { rmSync(stage, {recursive:true,force:true}); }
}
if (process.argv[2]) execFileSync("ditto", [dest,join(resolve(process.argv[2]),"Alma.app")], {stdio:"inherit"});
console.log("Alma", revision, dest);
