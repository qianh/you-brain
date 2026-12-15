# acpgw：让各家 AI CLI 互相调用、交接和分派的全局命令

## Context

本机装了 Claude、Codex、Grok、Gemini、Kimi、OpenCode、Pi、Cursor、Copilot、Antigravity、Qoder、Kiro 等 AI CLI，各有所长，但彼此不能直接派活。目标是做一个全局命令 `acpgw <agent> "任务"`，在任何目录、终端和 AI CLI 里都能用；另配一个很薄的 skill，告诉各家 AI 什么时候用、怎么用。它与 you-brain 无关，不改这个仓库的代码。

已定的选择：

- **协议层**：封装开源的 `acpx`（MIT），固定版本 `0.23.0`。它已有 30 个 agent 的启动方式，以及会话、权限、JSON 输出和退出码。
- **分发**：独立仓库 `~/John/ai/acpgw`，用 Git 安装，不发布到 npm。
- **权限**：默认只读，加 `--write` 才允许改文件和执行命令。

`acpgw` 只补 `acpx` 没有的部分：交接、并行分派、后台任务、递归保护和本机诊断。

## 命令

```bash
acpgw codex "检查这个模块的并发问题"           # 一次性调用，只读，stdout 只有最终回答
acpgw grok --write "修复失败的测试"            # 允许修改
acpgw kimi -s api "继续刚才的分析"             # 命名会话，可多轮；没有就自动创建
git diff | acpgw claude "审查这段改动"         # 支持 stdin 和 -f 文件

acpgw handoff codex -f brief.md [--write]      # 交接：任务说明 + 自动附上的 Git 现场
acpgw fan codex,grok,gemini "这个方案有何漏洞"  # 并行问多家，按 agent 分段汇总

acpgw codex --bg --write "..."                 # 后台运行，立即返回任务 id
acpgw jobs | result <id> | wait <id> | cancel <id>

acpgw agents                                   # 可用 agent、别名、擅长什么
acpgw doctor [--live]                          # 检查环境；--live 会真实发一条短消息
acpgw skill install                            # 把 skill 装到各家 AI CLI
```

通用参数：`--cwd`、`--model`、`--timeout`、`--json`。退出码沿用 `acpx`（0 成功、1 运行错误、2 用法错误、3 超时、5 权限全被拒）。

## 实现

纯 JavaScript（ESM），要求 Node ≥ 22.13，不需要构建，这样从 Git 装完就能运行。唯一的直接依赖是 `acpx`。

| 文件 | 职责 |
|---|---|
| `bin/acpgw.mjs` | 入口，解析参数 |
| `src/agents.mjs` | 别名和擅长项。`grok` → `grok-build`；`agy` → `--agent "agy acp"`（acpx 内置的 Antigravity 要另外下载运行时，不用它）；其余名称原样交给 acpx |
| `src/run.mjs` | 拼 acpx 参数并启动它；处理权限、环境变量、递归保护和只读核对 |
| `src/handoff.mjs` | 生成交接内容 |
| `src/jobs.mjs` | 后台任务，存 `~/.acpgw/jobs/<id>/`，仅本人可读 |
| `src/doctor.mjs` | 诊断 |
| `skill/SKILL.md` | 给各家 AI 看的说明 |
| `test/` | `node:test` 测试和一个假的 ACP agent |
| `README.md` | 安装与用法 |

可选配置 `~/.acpgw/config.json`：覆盖别名、擅长项、默认超时和 npm 镜像。不改用户的 `~/.acpx/config.json`。

### 关键行为

1. **只读**：传 `--approve-reads` 和 `--non-interactive-permissions deny`；agent 若公开了只读模式，也一并设置。
   - acpx 的权限只管 agent 主动发来的请求，**不是沙箱**：agent 按自身配置自动放行的操作拦不住。
   - 所以只读调用前后会比对 Git 工作区，发现变化就在 stderr 警告，不自动还原。非 Git 目录会说明没有核对。
2. **模型**：默认用各 CLI 自己的当前模型；只有传了 `--model` 才指定，失败就报错，不自动换模型或换 agent。
3. **交接内容**：固定包含目标、已完成、未完成、约束、验收方式；自动附上目录、分支、HEAD、`git status --short` 和 `git diff --stat`。不附 diff 正文，避免把敏感内容发给另一家厂商。
4. **分派**：`fan` 只允许只读；带 `--write` 直接报错，防止多个 agent 同时改一个目录。单个失败不影响其他结果，有失败时整体退出码非 0。
5. **递归保护**：用 `ACPGW_DEPTH` 计数，最多两层，超过就拒绝。有的 CLI 会过滤环境变量，所以任务开头也会写明调用方和“不要再转派”。
6. **嵌套调用**：启动前去掉调用方的会话标记（如 `CLAUDECODE`），保留登录和代理变量。
7. **后台任务**：独立进程运行，调用方退出后继续。用于避开 AI CLI 自身的命令超时。

### 安装

```bash
npm install -g --prefix ~/.local <Git 地址或本地 npm pack 产物>
```

装到 `~/.local/bin`，它已在 PATH 里，也不会因 fnm 切换 Node 版本而消失。

Claude 和 Codex 的适配器首次使用时由 acpx 通过 `npx` 下载。本机从 npmjs 下载大包很慢，所以配置成走 npmmirror，并由 `doctor` 提前下载。

### Skill

正本放 `~/.agents/skills/acpgw`，按本机现有做法软链到 Claude、Grok、Pi 和 Copilot。Codex、Gemini、Cursor、OpenCode、Kimi 先确认能否直接读到正本，读不到再补链接。同名目录已存在且不是自己装的，就停下报告，不覆盖。

内容只写：何时该调用别家、如何选 agent、交接说明怎么写、长任务用 `--bg`、收到结果后要自己核实、不要传密钥。用户没点名时，只在任务明显受益时才调用，因为会消耗对应账号的额度。

## 步骤

1. 建本地仓库，固定 acpx 版本；逐个核实本机 CLI 的 ACP 启动命令，**目前只有文档依据，尚未实测**。
2. 写假 ACP agent 和测试，完成单次调用、会话、权限和只读核对。
3. 完成 `handoff`、`fan`、后台任务、递归保护。
4. 完成 `agents`、`doctor`、skill 和 README。
5. 用 `npm pack` 产物装到本机，按下节验证。
6. 交付结果。提交、建远端仓库和推送会另外征得同意；本机 `gh` 未登录，远端仓库需要你来建或先登录。

## 验证

- **自动测试**（假 agent，不花额度）：别名和参数、stdin 与文件输入、退出码、只读拒绝写入、`--write` 放行、工作区变化告警、`fan` 部分失败、后台任务的完成与取消、超过层数时拒绝。
- **安装**：在仓库外的目录、新开的登录 shell 和精简 PATH 下运行 `acpgw --version`、`acpgw doctor`。
- **真实调用**：`acpgw doctor --live` 给每个已安装的 agent 发一条只读短消息，会少量消耗各账号额度。逐个记录通过、未登录或不支持，不把失败算作支持。
- **端到端**：在临时 Git 仓库里：
  1. Claude 交接给 Codex 修一个失败的测试，确认文件确实改了且测试通过。
  2. 从 Codex 或 Grok 里反过来调用 Claude。
  3. 用 `fan` 让两家并行审查。
- **Skill**：在 Claude 和另外至少一家 CLI 里确认能发现并正确调用。

## 不做

- 不做自动选模型或“规划、执行、审查”流水线。你已有的 `john:orchestrate` 覆盖这类需求，本方案不改它；它在当前会话被规则禁用，所以我没有读取其内容。
- 首版不做跨机器派发（已有 `you-brain-dispatch`）、多 agent 并行写入，也不保证 Windows 可用。
