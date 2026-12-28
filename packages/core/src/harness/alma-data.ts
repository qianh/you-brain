import { createHash } from "node:crypto";
import { lstatSync, realpathSync, unwatchFile, watch, watchFile, type FSWatcher, type Stats } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";

import type { LocalConfig } from "../domain/config.js";

export const ALMA_DATABASE = "chat_threads.db";

export function almaOwner(account: LocalConfig["account"]): string {
  return account.permissionId || account.email || "local";
}

export function almaOwnerId(owner: string): string {
  return createHash("sha256").update(owner).digest("hex");
}

export function almaDataDir(dataDir: string, ownerId: string): string {
  return join(dataDir, "missions", "alma", ownerId);
}

// Only the profile the runtime opens belongs to this account. Never glob siblings.
export function almaSessionsRoot(dataDir: string, account: LocalConfig["account"]): string {
  return almaDataDir(dataDir, almaOwnerId(almaOwner(account)));
}

// Standalone Alma Desktop and its headless server share a profile on macOS.
// Linux uses XDG_CONFIG_HOME for Desktop, XDG_DATA_HOME for the headless build.
export function standaloneAlmaRoots(
  homeDir = homedir(),
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (env.ALMA_DATA_DIR && isAbsolute(env.ALMA_DATA_DIR)) return [env.ALMA_DATA_DIR];
  if (platform === "darwin") return [join(homeDir, "Library", "Application Support", "alma")];
  if (platform === "linux") return [
    join(env.XDG_CONFIG_HOME || join(homeDir, ".config"), "alma"),
    join(env.XDG_DATA_HOME || join(homeDir, ".local", "share"), "alma"),
  ];
  return [];
}

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    // A not-yet-installed application may appear on a later scan.
    return resolve(path);
  }
}

export function almaCaptureRoots(
  dataDir: string,
  account: LocalConfig["account"],
  standalone: string[],
): string[] {
  const embedded = almaSessionsRoot(dataDir, account);
  const managed = canonical(join(dataDir, "missions", "alma"));
  // Shared configuration must never open a different embedded account, even
  // through a symlink. Keep the embedded path stable across profile creation.
  const roots: string[] = [];
  try {
    // A redirected account directory must not expose a sibling's chats.
    if (!lstatSync(embedded, { throwIfNoEntry: false })?.isSymbolicLink()) roots.push(embedded);
  } catch {
    // An inaccessible embedded profile does not block the standalone one.
  }
  const seen = new Set([canonical(embedded)]);
  for (const path of standalone) {
    if (!isAbsolute(path)) continue;
    const dir = canonical(path);
    if (dir === managed || dir.startsWith(managed + sep) || seen.has(dir)) continue;
    seen.add(dir);
    roots.push(dir);
  }
  return roots;
}

// Either Alma can first create its profile after the daemon has started.
// Wait for just that directory, without creating it or watching its siblings.
export function watchAlmaProfile(dir: string, changed: () => void): { close(): void } {
  let watcher: FSWatcher | undefined;
  let closed = false;
  function attach() {
    watcher = watch(dir, (_event, file) => {
      if (!file || file === ALMA_DATABASE || file === ALMA_DATABASE + "-wal") changed();
    });
    watcher.on("error", () => watcher?.close());
  }
  function onCreate(stat: Stats) {
    if (closed || !stat.isDirectory()) return;
    try {
      attach();
      unwatchFile(dir, onCreate);
      changed();
    } catch {
      // The directory can move between stat and watch.
    }
  }
  try {
    attach();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    watchFile(dir, { persistent: false, interval: 2500 }, onCreate);
  }
  return {
    close() {
      closed = true;
      if (watcher) watcher.close();
      else unwatchFile(dir, onCreate);
    },
  };
}
