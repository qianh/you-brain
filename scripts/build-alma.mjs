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
const glassBridge = readFileSync(new URL("./alma-glass.go.tmpl", import.meta.url));
const herdrBridge = readFileSync(new URL("./alma-herdr.go.tmpl", import.meta.url));
const folderBridge = readFileSync(new URL("./alma-folder.go.tmpl", import.meta.url));
const key = revision + ":" + process.arch + ":" + createHash("sha256").update(readFileSync(new URL(import.meta.url))).update(glassBridge).update(folderBridge).update(herdrBridge).digest("hex");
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
            if os.Getenv("UBRAIN_PARENT_ORIGIN") != "" { app.UseUBrainHerdrNotices() }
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
        `if (process.env.UBRAIN_ALMA_SESSION) return process.env.${key} ? [process.env.${key}] : [];\n    const out: string[] = [];`);
    }
    // The Go backend probes sockets independently, both at startup and on
    // reconnect. Keep its candidates as narrow as the Node clients above.
    for (const [name, method, key] of [
      ["herdrSocketCandidates", "OldSockets", "HERDR_SOCKET_PATH"],
      ["coreSocketCandidates", "CoreSockets", "HC_SOCKET"],
    ]) {
      const guard = (env) => `
    if ${env}("UBRAIN_ALMA_SESSION") != "" {
        if s := ${env}("${key}"); s != "" { return []string{s} }
        return nil
    }`;
      const initial = `func ${name}(env func(string) string, home, goos string) []string {`;
      patch("server-go/internal/herdr/available.go", initial, initial + guard("env"));
      const reconnect = `func (p *Probe) ${method}() []string {`;
      patch("server-go/internal/herdr/online.go", reconnect, reconnect + guard("p.Env"));
    }
    // The embedded shell can connect to Core, but must never install a
    // second copy, launch one in the login shell or restart a user's server.
    const nodeSetup = "electron/herdr/core-setup.ts";
    const goSetup = "server-go/internal/herdr/coresetup.go";
    const binary = "if (env.HC_INSTALL_DIR) out.push(path.join(env.HC_INSTALL_DIR, exe));";
    patch(nodeSetup, binary, binary + "\n    if (env.UBRAIN_ALMA_SESSION) return out;");
    const goBinary = "func coreBinaryCandidates(env func(string) string, home, goos string) []string {";
    patch("server-go/internal/herdr/available.go", goBinary, goBinary + `
    if env("UBRAIN_ALMA_SESSION") != "" {
        if dir := env("HC_INSTALL_DIR"); dir != "" { return []string{join(goos, dir, "herdr-core")} }
        return nil
    }`);
    for (const method of ["install", "start", "repairLostSession"]) {
      const node = `${method}(): Promise<boolean> {`;
      patch(nodeSetup, node, node + "\n        if (this.env.UBRAIN_ALMA_SESSION) return Promise.resolve(false);");
      const go = `func (s *CoreSetup) ${method[0].toUpperCase() + method.slice(1)}() bool {`;
      patch(goSetup, go, go + '\n    if s.getenv("UBRAIN_ALMA_SESSION") != "" { return false }');
    }
    // Only directory-only dialogs in the browser build need a host path.
    // File uploads and the standalone Alma window keep their own pickers.
    const web = "desktop-native/third_party/mygo/internal/web";
    writeFileSync(join(root, web, "ubrain_folder_js.go"), folderBridge);
    // 透明画布不会遮住启动页。等 MyGo 提交首帧后，只移除启动页的转圈。
    writeFileSync(join(root, web, "ubrain_startup_js.go"), `package web

import (
    "syscall/js"
    "github.com/egoist/mygo/internal/platform"
)

var _ platform.FirstFrameSurface = (*surface)(nil)

func (s *surface) FirstFrame() {
    spinner := js.Global().Get("document").Call("querySelector", "body > svg.spinner[role=progressbar]")
    if !spinner.IsNull() {
        spinner.Call("remove")
    }
}
`);
    const dirsOnly = "if o != nil && o.OpenDirectories && !o.OpenFiles {";
    patch(web + "/dialogs.go", dirsOnly, dirsOnly + "\n\t\tif !o.Multiple { uBrainPickFolder(cb); return }");
    // Board dialogs reuse the same form storage. Reject late replies after a
    // form reset, a newer request or an intervening workspace selection.
    const board = "desktop-native/internal/app/bd_page.go";
    patch("desktop-native/internal/app/bd_api.go", "type bdForm struct {", "type bdForm struct {\n\tubFolderPick *bool");
    patch(board, "a.bdPickFolder(&f.place)", "a.bdPickFolder(f)");
    patch(board, "func (a *App) bdPickFolder(v *string) {", `func (a *App) bdPickFolder(f *bdForm) {
        v, previous, pick := &f.place, f.place, new(bool)
        f.ubFolderPick = pick`);
    patch(board, "a.update(func() { *v = path })",
      "a.update(func() { if f.ubFolderPick == pick && f.place == previous { f.place = path } })");
    // Alma renders text, controls and backgrounds in a single WebGL canvas.
    // Reuse its Mica path to clear just the root and tint the two large panes.
    writeFileSync(join(desktop, "internal/app/ubrain_glass_js.go"), glassBridge);
    writeFileSync(join(desktop, "internal/app/ubrain_herdr_js.go"), herdrBridge);
    patch("desktop-native/main_js.go", "a.Attach(win)", "a.Attach(win)\n\t\tapp.BindUBrainGlass(win)\n\t\ta.BindUBrainHerdr()");
    // Preserve upstream mute, focus and deduplication checks before handing off.
    patch("desktop-native/internal/app/hds_state.go", "path := al.Path", `if ubHerdrAlert != nil && ubHerdrAlert(al) { return }
    a.ubShowHerdrAlert(al)
}

var ubHerdrAlert func(herdr.Alert) bool

// The second window opened by the host shares the embedded client's agents.
func UseUBrainHerdrNotices() { ubHerdrAlert = func(herdr.Alert) bool { return true } }

func (a *App) ubShowHerdrAlert(al herdr.Alert) {
    path := al.Path`);
    const view = "desktop-native/internal/app/view.go";
    patch(view, "func (a *App) palette(c *ui.Context) *theme.Palette {", `var ubGlass float32
var ubDark, ubHosted bool

func (a *App) palette(c *ui.Context) *theme.Palette {`);
    patch(view, "themeSetDarkBase(a.themeSetting == themeSoftDark)", `if ubHosted { dark = ubDark }
    themeSetDarkBase(a.themeSetting == themeSoftDark)`);
    patch(view, "vbMica = c.Vibrancy() && !w3On()", `vbMica = (c.Vibrancy() || ubGlass > 0) && !w3On()
    if ubGlass > 0 && vbMica { c.Root().Background(ui.Transparent) }`);
    patch("desktop-native/internal/app/mainpane.go", "pane.Background(p.Background)", `if ubGlass > 0 && vbMica {
            pane.Background(p.Background.Alpha(ubGlass))
        } else { pane.Background(p.Background) }`);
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
