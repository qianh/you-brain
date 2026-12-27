// Alma uses Herdr Core for its native agents and terminals. Keep it private to
// this install so that the official installer needn't change ~/.local/bin.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { here } from "../apps/android/alma/source.mjs";

const target = process.arch === "arm64" ? "macos-aarch64" : "macos-x86_64";
const sha = {
  "macos-aarch64":"42627cb9328d181b80aaa82f64e4f404fd7df12f9f8c723269d7208d5ea76d09",
  "macos-x86_64":"e0fb56a1ed6209bfff082ad78344e2b5847fbe3122db55df355d5bbb4c2a8e33",
}[target];
const cache = resolve(here, "../../../dist/alma");
const path = join(cache, "herdr-core");
const exec = (name, args) => execFileSync(name,args,{stdio:"inherit"});
mkdirSync(cache,{recursive:true});
const archive = join(cache, sha + ".tgz");
const valid = file => existsSync(file) && createHash("sha256").update(readFileSync(file)).digest("hex") === sha;
const stage = mkdtempSync(join(cache,"hc-"));
try {
  if (!valid(archive)) {
    const tmp = join(stage,"download");
    exec("curl",["--fail","--silent","--show-error","--location","--retry","3","--max-time","180",
      "https://releases.herdr.dev/core/0.1.23/herdr-core-" + target + ".tar.gz", "-o",tmp]);
    if (!valid(tmp)) throw Error("Herdr Core checksum mismatch");
    renameSync(tmp,archive);
  }
  exec("tar",["-xzf",archive,"-C",stage,"herdr-core","LICENSE","THIRD-PARTY-NOTICES"]);
  mkdirSync(path,{recursive:true});
  for (const file of ["herdr-core","LICENSE","THIRD-PARTY-NOTICES"]) renameSync(join(stage,file),join(path,file));
  if (process.argv[2]) exec("ditto",[path,join(resolve(process.argv[2]),"herdr-core")]);
} finally { rmSync(stage,{recursive:true,force:true}); }
