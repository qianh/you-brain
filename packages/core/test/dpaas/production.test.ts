import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DpaasService } from "../../src/dpaas/service.js";

// 指定本机 dpass-ops 根目录才执行。原版 shell 只接触临时 HOME 和隔离的 Git、curl。
const skill = process.env.DPASS_OPS_TEST_DIR;

async function fixture() {
  const homeDir = await mkdtemp(join(tmpdir(), "yb-dpaas-skill-"));
  const path = (file: string) => join(homeDir, file);
  await mkdir(path(".dpass"));
  await writeFile(path("git"), '#!/bin/sh\n[ "$*" = "ls-remote --heads -- https://git.invalid/demo.git" ] || exit 1\necho "' +
    "a".repeat(40) + ' refs/heads/feature/pay"\n', { mode: 0o700 });
  await writeFile(path("curl"), `#!/bin/bash
set -eu
body=""
route=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -d) shift; body=$1 ;;
    https://mock.invalid/*) route=$1 ;;
  esac
  shift
done
echo "$route" >> calls
case "$route" in
  */kube/user/mfacheck) echo '{"code":20000,"data":{"token":"fixture-session","username":"mock"}}' ;;
  */common/apps/list\\?env=*) echo '{"code":20000,"data":[{"app_name":"demo"}]}' ;;
  */common/apps/list\\?detail=yes) echo '{"code":20000,"data":[{"app_name":"demo","appgiturl":"https://git.invalid/demo.git","prod":"DPaaS_cce_sh","gray":"dpaas"}]}' ;;
  */tektonci/muti\\?*)
    echo "$body" | jq -e '.projects == [{"appname":"demo","ref":"feature/pay"}]' >/dev/null
    echo '{"code":20000,"data":[{"taskID":"build-1","appName":"demo"}]}' ;;
  */tektonci/detail\\?build=build-1\\&*)
    if [ -f conflict ]; then
      echo '{"code":20000,"data":{"status":"success","iname":"registry.invalid/demo:abc123","sha":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}}'
      exit
    fi
    echo '{"code":20000,"data":"{\\"status\\":\\"success\\",\\"iname\\":\\"registry.invalid/demo:abc123\\"}"}' ;;
  */harbor/image\\?*) echo '{"code":20000,"data":[{"iname":"registry.invalid/demo:abc123"}]}' ;;
  */appnamespace\\?*) echo '{"code":20000,"data":{"namespace":"demo","cluster":"dpaas_cce_sh"}}' ;;
  */user/auth/info) echo '{"code":20000,"data":{"user_name":"mock","display_name":"Mock"}}' ;;
  */cce/cd/publish/create)
    echo "$body" | jq -e '.env == "prod_advance" and .publishApps[0].appName == "demo" and .publishApps[0].image == "registry.invalid/demo:abc123"' >/dev/null
    echo "审批通过" > stage
    echo '{"code":20000,"data":101}' ;;
  */cd/publish/detail\\?pid=101)
    jq -n --arg stage "$(cat stage)" '{code:20000,data:{operation_env:"prod_advance",cluster:"dpaas_cce_sh",operation_status:$stage,operation_ApprovePublish:true,operation_ApplyPublish:($stage=="待发布"),operation_SuccessPublish:($stage=="上线成功"),operation_HasRollback:($stage=="发布已确认")}}' ;;
  */cce/cd/publish/precheck\\?pid=101) echo "待发布" > stage; echo '{"code":20000}' ;;
  */cce/cd/publish/action\\?pid=101) echo "上线成功" > stage; echo '{"code":20000}' ;;
  */prod/cd/kruise/submitpre\\?pid=101) echo '{"code":20000,"data":102}' ;;
  */prod/cd/publish/rollback\\?pid=101) echo "发布已确认" > stage; echo '{"code":20000}' ;;
  */prod/cd/kruise/check\\?pid=101) echo '{"code":20000}' ;;
  */cd/publish/detail\\?pid=102) echo '{"code":20000,"data":{"operation_env":"prod","operation_status":"发布初始化"}}' ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 });
  const service = new DpaasService({
    homeDir, dataDir: homeDir, signal: new AbortController().signal,
    env: { DPASS_OPS_DIR: skill, PATH: homeDir + ":/usr/bin:/bin", TMPDIR: homeDir,
      DPASS_AUTH_URL: "https://mock.invalid", DPASS_API_URL: "https://mock.invalid" },
  });
  const config = path(".dpass/config.json");
  const configure = () => writeFile(config, JSON.stringify({ user_name: "mock", user_password: "fixture-only" }), { mode: 0o600 });
  const latest = async () => { await service.settled(); return (await service.board()).releases[0]!; };
  return { homeDir, config, configure, service, latest, calls: () => readFile(path("calls"), "utf8") };
}

test.skipIf(!skill)("原版 dpass-ops 登录、分支打包、任务回查、CCE 预检、预发与转生产", async () => {
  const f = await fixture();
  try {
    const { service } = f;
    expect((await service.board()).connection).toBe("setup");
    await f.configure();
    await chmod(f.config, 0o644);
    expect((await service.board()).connection).toBe("permissions");
    await expect(service.login()).rejects.toThrow();
    await chmod(f.config, 0o600);
    expect((await service.board()).connection).toBe("login");
    const board = await service.login();
    expect(board.connection).toBe("ready");
    await chmod(f.config, 0o644);
    expect((await service.board()).connection).toBe("permissions");
    await chmod(f.config, 0o600);
    expect(JSON.stringify(board)).not.toContain("fixture-session");
    const { branches, ...project } = await service.project("prod_advance", "demo");
    await service.action({ ...project, ...branches[0]!, id: crypto.randomUUID(), name: "Demo v1", action: "build", mode: "publish" });
    const pre = await f.latest();
    expect(pre).toMatchObject({ phase: "online", error: null, pid: "101", verified: false, taskId: "build-1", image: "registry.invalid/demo:abc123" });
    await service.action({ action: "promote", id: pre.id, revision: pre.revision, pid: pre.pid });
    expect(await f.latest()).toMatchObject({ phase: "approval", env: "prod", prePid: "101", pid: "102", error: null });
    const calls = await f.calls();
    expect(calls.match(/tektonci\/detail/g)).toHaveLength(3);
    expect(calls.match(/\/precheck\?/g)).toHaveLength(1);
    expect(calls.match(/\/action\?/g)).toHaveLength(1);
    expect(calls).not.toContain("/confirm?");
    // production.sh 的 package 会过滤掉这个 SHA。分支保持不变也必须从原始任务详情发现冲突。
    await writeFile(join(f.homeDir, "conflict"), "");
    await service.action({ ...project, ...branches[0]!, id: crypto.randomUUID(), name: "Demo v2", action: "build", mode: "publish" });
    expect(await f.latest()).toMatchObject({ phase: "failed", pid: null, verified: false });
    expect((await f.calls()).match(/publish\/create/g)).toHaveLength(1);
  } finally {
    await f.service.settled();
    await rm(f.homeDir, { recursive: true, force: true });
  }
}, 30000);
