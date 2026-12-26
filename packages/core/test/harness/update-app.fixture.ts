// Copied into both disposable checkouts. Only the adjacent local Git repository
// may be used as origin, including when the script runs via project_shell.
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export function command(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(args, { cwd, env: {
    HOME: cwd, PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "file",
    GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  } });
  if (result.exitCode !== 0) throw new Error("Fixture command failed: " + args[1] + " " + result.stderr.toString().slice(0, 250));
  return result.stdout.toString().trim();
}

if (import.meta.main) {
  const repo = import.meta.dir;
  const home = resolve(repo, "..");
  const git = (...args: string[]) => command(repo, "/usr/bin/git", ...args);
  if (git("remote", "get-url", "origin") !== resolve(home, "..", "source")) throw new Error("Unexpected fixture origin");
  git("fetch", "-q", "origin", "main");
  const target = git("rev-parse", "origin/main");
  const before = git("rev-parse", "HEAD");
  const build = join(home, "build");
  const installed = join(home, "installed", "app.js");
  const run = (verb: string) => command(repo, process.execPath, "--no-env-file", installed, verb);
  const previous = existsSync(installed) ? run("--version") : null;
  if (process.argv.includes("--check")) {
    console.log(JSON.stringify({ target, before, previous, needsUpdate: before !== target }));
    process.exit(0);
  }
  if (before !== target) git("merge", "--ff-only", "origin/main");
  const head = git("rev-parse", "HEAD");
  const version = readFileSync(join(repo, "version.txt"), "utf8");
  const updated = before !== target || previous !== version;
  if (updated) {
    mkdirSync(join(home, "installed"), { recursive: true });
    command(repo, process.execPath, "--no-env-file", "build", "app.js", "--target=bun", "--outdir", build);
    copyFileSync(join(build, "app.js"), installed);
  }
  const current = run("--version");
  const smoke = run("ping");
  if (head !== target || current !== version || smoke !== "pong-" + version) throw new Error("Startup check failed");
  console.log(JSON.stringify({ before, target, head, previous, updated, current, smoke }));
}
