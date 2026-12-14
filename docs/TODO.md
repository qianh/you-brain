# you-brain TODO

> 建立：2026-10-22 ｜ 来源：[进度.md](./进度.md)、界面重做与内存优化过程中记下的遗留项
> 执行方式：主控（Claude）定任务书与验收，grok（`grok-4.7-build-fast`）实现；**每项做完 → 主控检查（测试、tsc、构建、必要的真机/截图验证）→ 提交并推送 → 再开始下一项**。
> 状态：`[ ]` 未开始　`[~]` 进行中　`[x]` 已完成　`[!]` 需要用户决定或配合，不进入自动执行队列

## 进行中

- [x] **Q1 菜单栏面板显示修复**：卡片被压扁截断（flex 子项被压缩）、引导清单已完成步骤折叠、空状态紧凑化、话题长名省略、滚动与页脚固定
- [x] **Q2 应用图标改为「思考的大脑」**：app 图标、托盘模板图标、网页 BrandMark、favicon

## A. 体验与稳定性收尾（小、风险低，先做）

- [x] **A1 daemon 启动慢**：新包启动后约 30 秒 daemon 才就绪（上一版约 5 秒），期间界面显示「后台没有运行」。查明原因（怀疑启动即做首轮采集扫描阻塞健康检查），让 HTTP 先就绪、采集后台进行；验收：冷启动 5 秒内可用，界面不闪「未运行」
- [x] **A2 面板「退出」与深链**：「退出」目前只关窗口，加 Tauri `quit` 命令真正退出应用；`open_main_window` 支持带路径，使面板里的「设置 / 话题 / 今日」跳转到主窗口对应页
- [x] **A3 界面遗留小项**：①路由淡入偶发停在半透明的确认与修复（快速连续切换、窗口失焦、`prefers-reduced-motion`）；②话题列表项补「N 个会话」（接口缺会话数时在前端用已有数据或扩展接口）；③`ShowMore` 展开后键盘 ↑↓ 覆盖全部行；④搜索 `from/to` 改为时间比较；⑤mock `offline` 场景核实运行时行为
- [x] **A4 同步状态与超时显示**：面板「同步」圆点依赖的 sync 字段（目前只有 ok / muted 两态）补全 warn / bad 判定；`daemon.ts` 的 `llmTimeoutMs` 显示修正
- [x] **A5 打包稳健性**：`bundle.sh` 在 DMG 步骤失败（Finder AppleScript 超时）时自动回退为只产 `.app`，并清理 `rw.*.dmg` 残留；产物统一落 `dist/app.noindex/`
- [x] **A6 测试与类型检查加固**：①代理环境变量（`HTTP_PROXY` 等）下 `openai-compatible.test.ts`、`mcp/local.test.ts` 不再失败（测试内清理代理变量）；②`bun run typecheck` 覆盖 `apps/web`；③为 `apps/desktop`（Rust）补可运行的 `cargo test`/`cargo check` 脚本；④`llm/cli.test.ts` 偶发超时查因

## B. P1 功能（按依赖顺序）

- [x] **B1 提醒系统**（拆为五步，参考 技术方案 §12、产品说明 §6.6）
  - [x] B1a 后端：生成（停滞 / 历史 / 早报 / 周回顾）、事件折叠落库、`GET /api/reminders`、`POST /api/actions/reminder`、MCP、`REMINDERS.md`
  - [x] B1b daemon 活跃信号与投递判定（`POST /api/activity`、`delivery`）、今日页与面板的提醒操作
  - [x] B1c 桌面外壳：上报键鼠活动、按 `delivery.notify` 弹系统通知（通知正文用提醒文案、已通知的不重复）、角标
  - [x] B1d 同步层：设备记录的 `lastActiveAt` 写入真实活动时间（目前 Drive 上仍写成「现在」，会让其他设备误判这台正在使用）
  - [x] B1e 提醒相关的多设备端到端验证（两个 daemon 共用内存 Drive：只生成一次、只在一台设备 `notify`）
- [x] **B2 每日全局沉淀**（技术方案 §11）
  - [x] B2a 租约 `leases/consolidate.json`、调度与补跑、话题概要重写、合并建议、`POST /api/actions/consolidate`
  - [x] B2b 数字分身重新生成（先存快照再原地更新、异常变短拒绝覆盖、未应用纠正的输入预留）与状态页/设置页展示 `lastRun`
- [x] **B3 Drive 话题总览与详情文件**：把话题册写成 Drive 上 `topics/TOPICS-latest.md` 及各话题详情文件（路径见 `packages/protocol/src/paths.ts`），随沉淀与话题变更更新，设备 B 可读
- [x] **B4 数字分身纠正**：`portrait.correction` / `portrait.correction_applied` 事件的折叠与应用（`topics/fold.ts` 目前忽略）；界面纠正入口（替换「纠正会在后续版本开放」）；MCP 暴露
- [x] **B5 网页会话处理设备**：`webProcessor` 角色真正生效——被指定设备负责处理网页版 AI 会话的提炼；角色切换的行为与状态展示
- [x] **B6 服务器模式**：生成并安装 launchd / systemd 单元（`you-brain service install|uninstall|status`），与 `maintenance.ts` 的卸载清理对齐，使无界面机器可担任主设备
- [x] **B7 虚拟设备协议**：`docs/protocol/` 协议文档，注册虚拟设备（`kind: virtual`）与对外发布所需的 API / 校验
- [x] **B8 Linux 桌面打包**：`bundle-linux.sh`（运行时生成按 triple 的配置）、`web-dir`/`resolver` 的 `../lib/you-brain` 兜底（`native/layout.ts`）、托盘无 rect 时面板右上角降级、`xprintidle` 空闲读取、`workflow_dispatch` 工作流 `desktop-linux.yml`。**已在真实 Linux 出包（2026-10-28，run 40650751042，x86_64 与 aarch64 全绿）**，deb 内含 vendor（539 文件）/web/daemon，CUDA 插件已不在包内。链路上修了四件事：① linuxdeploy 是 AppImage，runner 无 FUSE，加 `APPIMAGE_EXTRACT_AND_RUN=1` 并补装 libfuse2/libfuse2t64；② bun `--compile` 的单文件 sidecar 让 ldd 以 1 退出、gtk 插件当致命错误，CI 放 ldd 包装器把 exit 1 视为无依赖；③ vendor 里 onnxruntime 的 CUDA/TensorRT provider 声明依赖 libcublas，`LINUXDEPLOY_EXCLUDE_LIBS` 只免复制不免扫描，最终在 `build-daemon.ts` 的 pruneVendor 从源头删除（Mac 本来就没有）；④ `bundle-linux.sh` 透传额外参数。遗留：deb/AppImage 尚未装到真实 Linux 机器运行（归 D4 的服务器/真机验收）
- [x] **B9 设备移除传播**：拉取（首次，或任一页 `removedIds` 非空）后用 `devices/` 列表对账，删本地已不存在的虚拟设备行（物理设备/本机不动），list 失败则 pull 失败游标不推进；有删除时 daemon 发 `devices` SSE。已知：GoogleDrive 遇文件夹变更返回 reset 且 removedIds 为空时，当次不对账，下次带 removedIds 的拉取补上

## C. P2

- [x] **C1 Webhook 推送**：`packages/core/src/webhook/`；本机 `<dataDir>/webhook.json`（0600，不进 Drive）；仅主设备推 `reminder.issued`/`topic.created`/`topic.status_changed`/`topic.merged`；HMAC-SHA256 签名（`X-YouBrain-Signature: v1=…`）、退避 1m/5m/30m/2h/6h 共 6 次后放弃；`GET/PUT /api/webhook`、`POST /api/actions/webhook-test`；设置页「接入」下 Webhook 分区。未对真实 webhook 端点联调

## D. 验收与文档

- [x] **D1 M0 六项验证记录**：`scripts/m0/*`（`bun scripts/m0/<项>.ts`）；1/2/6 本机已跑（onnxruntime/sharp 在 vendor 与编译产物中可加载；.app 为 ad-hoc 签名且 `codesign --verify` 失败），3/5 需真实 Drive、4 需真实 CLI 额度，脚本已备未跑，结论写入 进度.md
- [x] **D3 .app 整包 ad-hoc 签名**：`tauri.bundle.conf.json` 设 macOS `signingIdentity: "-"`，Tauri 先签 `.app` 再打 DMG，`codesign --verify --deep --strict` 通过，DMG 内的包 CDHash 与外面一致；`bundle.sh` 留有复查失败时整包重签并重建 DMG 的兜底。未公证，`spctl` 拒绝是预期；未启动应用验证 sidecar 加载 vendor
- [x] **D2 进度文档更新**：`进度.md`、`产品说明.md`、`技术方案.md` 的状态按现状更新（2026-10-23）；此后每完成一项仍同步更新对应行
- [x] **D4 服务器端真机验收**：在真实 Linux 服务器上跑通 `install.sh` → `setup --server --oauth custom`（SSH 隧道完成一次真实 Google 授权）→ `service install` + `loginctl enable-linger` → 设为主设备 → 完成一次每日沉淀。同时在 GitHub Actions 手动触发 `server-linux.yml` 确认 tar.gz 可用。2026-11-22 核对：VPS（Ubuntu 24.04 x86_64）上每日沉淀已在 03:00 自动执行（`you-brain status` 显示 03:00:26 完成），但辅助步骤 portrait_eval 因 grok 300 秒无响应未写完，需在 VPS 上 `grok login` 后观察下一次；aarch64 与非 root 用户放行 `bwrap` 仍未验证

## F. 真实数据下暴露的问题（2026-10-25 ~ 26）
- [x] **F1 Codex 启动噪音**：Codex 每次启动写一份只含 `AGENTS.md` 注入的 JSONL，6735 个文件里只有 189 个真对话。统一 `isConversation` 判定并接入全部适配器；`scripts/cleanup-noise-sessions.ts` 清理历史（本机删 158 会话 / 34 空话题 / 327 事件）
- [x] **F2 话题活跃时间被提醒污染**：`reminder.action` 的 `touchUser` 让「忽略提醒」算成话题活跃，一次批量清理把 40 个话题刷成今天。拆出 `lastContentAt`（迁移 3），`countReminderActions` 显式选择口径
- [x] **F3 重启全量重扫**：采集指纹只在内存，重启重解析 9,596 个文件（7 分钟）。`capture.files` 持久化指纹 + 会话元数据，启动恢复；未变化的扫描结果要保留旧元数据否则下次恢复不出来
- [x] **F4 上传等模型**：`#uploadOne` 在 idle 时顺带提炼，一次上传 6 秒变 64 秒。上传与提炼解耦，上传移到独立循环
- [x] **F5 慢会话饿死其他**：批处理每次从第一个开始，慢会话占满预算。遍历起点轮转
- [x] **F6 提炼永久停摆**：两次静默超时把提炼永久停用，只能重启。改为暂停 + 指数退避
- [x] **F7 上传挤停变更流**：`lastSync` 停更十几分钟。tick 的 Drive 步骤期间 `#syncBusy`，上传让路
- [x] **F8 新增 Pi 与 T3 Code 采集**：Pi 读 `~/.pi/agent/sessions`，T3 读 `~/.t3/userdata/state.sqlite`（行式数据源，`import:` 会话跳过）
- [x] **F12 插件的半成品被当成会话**：浏览器插件先写 `.tmp` 再改名，中途的临时文件带 `text/markdown` 类型，被按类型判定当成会话，导致同一 `conversation_id` 出现两个文件。`drive/inbox-file.ts` 统一判定（跳过 `.` 开头与 `.tmp`），索引入口与收件箱队列都改用它；已清理索引里混入的 6 个片段
- [x] **F13 统计卡片点不了**：今日页四个数字块是纯 `div`，没有点击能力，看不出明细在哪。`StatBlock` 加 `onSelect`：今日会话滚到本页列表、涉及话题与待办跳话题册、同步跳状态页；状态页的索引文档跳搜索、沉淀跳设置；没有详情页的（待上传、提炼待处理）加 `title` 说明含义
- [x] **F14 部署脚本把目录装成嵌套的**：手写的 `cp -R src dest` 在目标已存在时会把 src 放进 dest，装几次后出现 `Resources/web/web/`、`Resources/vendor/vendor/`。新增 `scripts/install-app.ts`（先删再复制、重新签名、校验），`bun run install:app`
- [x] **F15 提醒占满今日页**：历史话题每周提醒对每个有未完成待办的话题各发一条，回灌后话题从 199 涨到 400+，一周产生 85 条，把今日会话挤到首屏之外。今日页提醒区默认只显示 2 条（可展开，展开后限高滚动）；`HISTORY_REMINDERS_PER_WEEK = 5`，按未完成待办数与最后活跃取前 5，其余由周回顾那一条承载
- [x] **F16 逐话题的历史提醒是噪音**：每个有未完成待办的历史话题每周各发一条，回灌后一周产生 86 条，其中 61 个是一年前的话题；用户明确不要这个机制。删掉逐条生成，改为周回顾里点名最多 3 个「90 天内活跃过且有待办」的话题，更早的只报数量；已发出的 `history` 提醒在读取时过滤，不改写事件日志
- [x] **F17 网页会话提炼排队不当**：`pendingWebSessions` 按最旧优先，2025-06 的网页会话排在前面，用户刚聊完的排到队尾；加上本机回灌 360 个占满唯一的 CLI 槽，网页提炼几乎不动。改成最新优先，并让回灌在网页队列非空时直接让路（回灌只是晚一点，网页会话是用户刚产生的）
- [x] **F18 回灌队列里大半是工具会话**：428 个待提炼里 307 个是 2026-09-27 的批量出图/审核会话（4-6 条消息、毫秒级间隔、已提炼的标题是「仙侠头肩近景3:4图编辑」这类）。按用户决定把提炼窗口从 30 天收到 7 天：只提炼最近 7 天，原文仍全量上传并可搜索
- [x] **F19 话题册里单会话老话题太多**：601 个话题里 503 个只有 1 个会话且 7 天未活跃（多是「XX-front 贡献指南与代码审查」这类一次性审查）。新增 `scripts/archive-stale-topics.ts`（默认只报告，`--apply` 执行）：通过 `topic.status_changed {by: "auto"}` 事件标记为已完成，待办不动。执行后进行中 600 → 97，已完成 504
- [x] **F20 搜索慢（11-12 秒）**：三个原因——①搜索时无条件 `sync({budgetMs:3000})`，索引已就绪也在跑；②本地结果已满仍去 Drive 全文搜索并逐个下载原文（约 5 秒）；③`#rank` 全表 `SELECT` 143,965 行且把 `text` 一起读出来（约 187MB），FTS 一次命中 27,476 行也全量处理。改为：索引就绪时不同步、本地结果够就跳过 Drive、评分阶段不取 text（只取前 N 条）、FTS 按 bm25 取前 500。热态 11-12 秒 → 3.3 秒
- [x] **F21 搜索仍有 3 秒**：剩余开销是 `#rank` 的 `LEFT JOIN` 全表（143,965 行，其中 124,185 行没有向量）加查询嵌入推理。可拆成「有向量的 INNER JOIN（19,780 行）算语义 + FTS 前 500 补关键词」两组候选。两组候选 `38cdb99` 已落地；残留的 3 秒在每次查询重读全部向量行，改为解码结果常驻内存（约 29MB，写入即失效，超 128MB 预算退回逐查读取）：实测真实库上缓存构建一次性 0.9 秒，热查询只剩 bm25（9ms）加点积（约 0.1 秒）
- [x] **F22 话题详情滚到底时内容贴边**：`.topics-read` 在列向 flex 的滚动容器里被 `flex-shrink: 1` 压到容器高度（737px），内容一旦超出就盖住 32px 的底部内边距，最后一块（别名）紧贴卡片底边。改成 `flex: 0 0 auto` + `min-height: 100%`，实测盒高 737 → 810，末项距底 32px
- [x] **F23 两个搜索入口重复**：导航的「搜索」tab 与顶栏「搜索会话…⌘K」指向同一件事。按用户决定只留 ⌘K：移除导航 tab（导航变 5 项，⌘1–⌘5 对应不变），命令面板在有输入时第一行固定为「在搜索页查看「X」的全部结果」，回车即进入带筛选的搜索页；顶栏搜索按钮在搜索页时显示 `aria-current` 与强调色，替代原 tab 的选中态
- [x] **F24 话题碎片化**（2026-11-04）：967 个话题里 803 个只有 1 个会话，话题基本等于会话标题。原因：①候选只给 10 个活跃 + 最近 20 个历史，正确的老话题模型根本看不到；②71% 的话题没有概要，候选只剩名字；③增量提炼不知道会话已在哪个话题，24 个会话被改过话题（「Grill With Docs」→「今日A股行情」）；④探针和测试会话也建话题（「简单应答确认」63 个会话）；⑤合并只有建议没有执行，事件日志里 `topic.merged` 是 0 条。改法：候选按相关度召回并附最近会话标题；提示词写明话题粒度和命名；会话不换话题；新增 `none` 不建话题；已完成话题有新会话时回到进行中；新增「整理话题」（模型通读全部话题 → 预览 → 逐组应用）。`by: "auto"` 的合并和改名不算活跃，避免重蹈 F2
- [x] **F25 整理话题弹窗一直转圈**（2026-11-04）：用户傍晚点击后几个小时没有结果，而实际一次模型调用只要 5 分半。弹窗只靠一个挂着的 POST 等结果，这个请求一旦丢失就没有任何东西能叫醒它，重新打开也不会再问 daemon。daemon 的 stderr 进了 `/dev/null`，模型的临时目录每次调用后删除，所以那几个小时里具体发生了什么已查不到。改法：任务状态由 daemon 持有（`ReorganizeJob`：排队中、生成中、已完成、失败），POST 立即返回，页面用 `GET /api/actions/topics-reorganize/status` 轮询；显示已等待时长并区分排队和生成；进行中不叠第二次调用；45 分钟未结束就报失败并保留原因。方案仍只在内存里，daemon 重启后要重新生成
- [x] **F9 历史回灌的进度可见性**：`upload.pending` 与 `capture.parsed` 已在 `/api/status`，界面还没有展示；欠账大时用户看不出在跑。今日页统计卡下加「回灌进行中」状态行（`role=status`），只在上传或扫描有欠账时出现，中英文案齐全
- [x] **F10 pull 在大量上传后变慢**：一次 pull 约 2-3 分钟，因为要消化自己刚上传的数百个变更；与上传分时后能跑，但 `lastSync` 周期仍是 2 分钟而非 1 分钟。事件文件写入时记录 md5 与行数（`sync.self.<fileId>`），pull 见到 md5 仍等于自己上次上传的文件直接跳过下载、行游标推到该行数；日文件只含本机事件（写入前已在本地应用过），跳过不丢任何内容。他人追加后 md5 不符，从该游标正常读增量
- [x] **F11 网页会话队列消化慢**：`web.pending` 长期在 200 上下，每个会话一次模型调用。提炼批次 3 → 6，且 API 后端两路并发（worker 池，停机/门槛检查逐项生效）；订阅 CLI 共享同一个工作目录，保持串行。事件 id 用 ULID 随机熵、seq 分配同步，并发安全有测试锁定（`web-session-throughput.test.ts`）
- [x] **F24 重启后搜索索引全量重建**（2026-11-17）：daemon 重启后 `documents` 从 0 涨回 3,906（2026-10-27 两次实测，每次 25-70 分钟，嵌入也在重算）。机制：`changes.list` 的 pageToken 过期（HTTP 410）后客户端从 `startPageToken` 全量重推，`reset: true` 清空 `search_chunks` 重建（`google-drive.ts` 的 410 分支）。可考虑 reset 时按 md5 对账现库做增量，或至少把这次成本写进状态页让用户可预期。改法：`search_files` 记下每个已索引文件的 md5；410 后从头列出时，md5 和路径都没变的文件不再下载，Drive 上没有的删掉，其余逐个替换，不先清空（搜索与文档数不受影响）；文本没变的 chunk 沿用旧向量，平时追加写入的会话也只算新增部分；跨多轮的工作在状态页显示「正在更新索引 n/总数」。换模型或切块规则时仍整体重建

## G. 数字分身三层提炼（规格见 [数字分身提炼.md](./数字分身提炼.md)，取代外部例程「数字分身 inbox 提炼」）

- [x] **G0 迁移准备**：不再手工上传草稿，改由 `you-brain portrait-rebuild` 从 Drive 现有分身重建三层（v2.0.0，旧文件先备份到 `consolidate-backup/`）；Drive 上 `shared.json` 的 `portrait.variants` 已去掉 `brief`、加上 `projects`。外部例程「数字分身·日增量 / 周对比 / 月对比」已于 2026-10-27 21:14 由 bot 侧全部暂停（导出包 `~/Downloads/twin-pipeline-export.tar.gz` 的 routines.md 有原文与 cron），两边不会再同时改同一份 latest。遗留参考：外部 claims（10/20–10/27，`{claim,section,confidence,evidence_grade,source_files,notes}` 格式）与新管线 `{layer,project,confidence,text,day}` 不兼容，直接放进 Drive `claims/` 会被解析丢弃；要复用需先做一次语义转换（section → layer/project、confidence 0–1 → high/low），属于可选迁移
- [x] **G1 变体与 skill**：`DEFAULT_PORTRAIT_VARIANTS` 去掉 `brief`、加上 `projects`，同步 `packages/cli/src/maintenance.ts`、`packages/cli/src/setup.ts`；`skills/you-brain-portrait/SKILL.md` 改为 `full` / `coding` / `projects`
- [x] **G2 主张抽取**：输入改为当天会话里用户本人的发言加未应用纠正；抽出的主张带 `layer` 与 `confidence`，写 `digital-twin/claims/YYYY-MM-DD.jsonl`，拿不准的写 `claims/pending.jsonl`（规格第 3 节）
- [x] **G3 三层合并**：`portrait` 步骤一次处理三个变体；`PORTRAIT_SYSTEM_PROMPT` 换成规格第 4 节的规则；纠正可以指向任一层
- [x] **G4 写入前检查**：预算、记账措辞、敏感信息扫描、一轮修正、忽略版本行的变化判定、三层共用版本号、`changelog-latest.md`（规格第 5 节）
- [x] **G5 变化通知**：`full` 或 `coding` 有实质变化时经现有提醒渠道发一句话加 Drive 链接（规格第 6 节）
- [x] **G6 保真评测与周月对比**：每周用 `digital-twin/eval/probes.jsonl` 只读 `full` + `coding` 作答并判分，得分进 changelog 与周回顾（规格第 7、8 节）；周评测已实现，月度对比未做。月度对比已实现：`portrait_monthly` 沉淀步骤（依赖 `portrait_eval`，间隔 30 天）取一个月前最近的 full 快照对比，摘要变化条目 + 评测得分变化写进 changelog 并经提醒渠道发出；无足够老的快照时先记基线
- [x] **G7 评测留出与对照**：题目改从近 7 天会话里用户本人的发言出，带出题日；同一批题由当前分身、出题前的分身（从 `consolidate-backup/` 还原）、不读分身、一句通用人设四组作答，changelog 写分身比对照多答对几道；新增 `you-brain portrait-eval` 立即跑一次（规格第 7 节）

## E. 后续功能（不在第一期，第一期以当前功能为主）

- [x] **E1 知识库（Notion）**：作为会话之外的第二类数字资产接入，术语见 `CONTEXT.md`。2026-10-29 从 Obsidian vault 改为 Notion 接入（方向变更：数据留在 Notion 云端，不走 Drive 复制，接力天然满足）
  - 已实现：只读接入。daemon 内置 Notion 同步引擎（集成令牌走系统钥匙串，`/api/secrets/notion`），增量拉取页面/块/数据库到本地 `notion-index.sqlite`（trigram FTS，中文可搜）；每 5 分钟后台增量同步，SSE `notion` 事件。Web「知识库」页复刻 Notion 阅读体验：页面树、块渲染（标题/列表/待办/callout/代码/表格/分栏/图片附件经同源代理，仅放行 Notion 自有域名）、⌘P 快速切换、侧栏全文搜索、数据库表格视图。MCP 暴露 `search_notion` / `get_notion_page`。设置 → 集成里有令牌配置、连接测试与手动同步。**可直接编辑**(2026-10-29):块文字/turn-into/增删/移动(复制+删除模拟,仅无子块)/to_do 勾选/标题,走 Notion 公开写 API,写入即重拉;REA 结论:Notion 桌面版是薄壳,编辑器在云端,复刻上限=公开 API(`docs/rea/notion-editor.md`)
  - 已定（不变）：只读，编辑回 Notion；可搜索、可供 MCP 查询，后续接数字分身蒸馏（纳入范围按页面圈定，蒸馏管线接入时实现）；手机暂不接入
  - 未定/后续：①蒸馏输入的纳入范围（哪些页面喂分身）②对外部图片的直连加载（现在 Notion 域名走代理、外域直接由浏览器加载）③database 视图的筛选/排序 ④wiki 数据库（data source 新版 API）兼容
  - 遗留自 Obsidian 方案的 Drive 复制讨论（If-Match 并发、三方合并等）随方案废弃，不再相关

## H. 指挥台（2026-10-31 拷问会定案并实现 v1，见 `CONTEXT.md`「指挥台」与 `docs/adr/0001、0002`）

> 2026-11-16 核对代码：指挥台已在 2026-11-03 整页改用 DeepSeek Harness 运行时（`eb84b76`，ADR-0003）。H1、H2、H4 描述的主控、四类执行者、周期任务代码（`deck/cli-agent.ts`、`deck/tasks.ts`、`deck/skill-text.ts`）已不在 `packages/core/src/deck/`，下面几条是 v1 的历史记录。

- [x] **H1 主控与决策**：`packages/core/src/deck/`；主控用本机 CLI 的受限补全出决策 JSON（answer / dispatch / schedule），调度 skill 是系统提示词（`deck/skill-text.ts`）；上下文包注入今日/活跃话题/已登记任务；决策解析失败整段按回答兜底
- [x] **H2 执行者四类**：capability（搜索/话题/分身/知识库，daemon 内直调）、model（共享 llm 配置）、cli-agent（grok/claude/codex/gemini/opencode 的 agent 模式，`deck/cli-agent.ts`，专属 workdir、grok 隔离、禁私设调度）、gui-app（通用桥，见 H3）
- [x] **H3 GUI App 通用桥**（ADR-0002）：辅助功能权限探测（带超时）、剪贴板投递 + 激活 + 粘贴 + 回车；grok-bot 经本地转录回收（20s/60s/180s 三次轮询）；Muse 只投递不回收（落盘格式未逆）
- [x] **H4 周期任务**：注册表 `<dataDir>/deck/tasks.json`（0600）；daily（本地时区，错过补最近一次）/ interval（分钟）；daemon 每分钟 tick，执行后台化、单任务在跑守卫；任务结果写进 `task-<id>` 会话
- [x] **H5 会话入管线**：指挥台对话直接落会话原文（来源 `deck`），一个对话一个 Drive 文件原地更新，15 秒提炼回填自动处理；HTTP `/api/deck/*` 八个端点 + SSE `deck` 变更；web 主窗口新增「指挥台」页（首 Tab，`/deck` 为默认落地页）
- [x] **H6 Grok Bot 采集适配器**：来源 `grok-bot`（协议枚举 + 配置键 + 扫描分支），解析 `sand-client-persistence/*.blob` 转录（UI 状态 blob 自动跳过）；真实数据验证 17 条转录
- [~] **H7 主控可配置 UI**：已完成主控选择——指挥台侧栏「主控」区块（CLI 下拉 + 模型覆盖，`GET/PUT /api/deck/config`）；剩余：执行者开关
- [ ] **H8 GUI 桥健壮性**：Grok Bot 改版后的选择器兜底；输入框定位不止「激活即焦点」；投递失败的用户引导（辅助功能授权流程图）
- [ ] **H9 能力侧 remote MCP（独立立项）**：daemon MCP 从 stdio 升级为远程端点 + OAuth，让 Muse / Grok Bot 的 Connectors 连上 you-brain；承载点用服务器模式（D4）

## I. 超级入口下期事项（2026-11-15 与本人谈定放下期；本期范围见 `docs/superpowers/specs/2026-11-15-指挥台终端与偏好持久化-design.md`）

- [ ] **I1 T3 完成提醒**：T3 里的任务完成或需要介入时弹系统通知。先查 T3 能否提供任务状态，再定做法
- [~] **I2 全应用界面与交互**：已统一 13B 标志和 20 个主题选项（含跟随系统、经典黑白）。2026-12-14 通过 Web 中英文宽窄屏回归、原生路由检查、真实 T3 换色和 tty7 双向输入输出。Android 1.0.6 正式包在专用模拟器上通过新装、保留配对覆盖 1.0.5、连接本机测试中转和终端验收。待解锁 Mac 后逐页复核原生视觉与交互，接入安卓真机验证日常设备网络下的 T3、推送回复和远程桌面。
- [ ] **I3 各入口检索记忆**：在 T3、终端、DSH 及其他入口工作时，需要时都能检索到以前的会话和话题，了解本人上下文。先核对现有 `you-brain mcp` 与 skill 在各入口的实际覆盖，再补缺口
- [ ] **I4 周、月回顾提醒**：每周、每月提醒一次哪些话题或事情还没处理完。周回顾已有（B1a），先核对现状，再补月度
- [ ] **I5 时间节点提醒**：会话里出现的时间节点，到点前提醒
- [ ] **I6 跨项目参考建议**：做新项目时，结合做过的项目给参考和建议

## J. 主动提醒（2026-11-16 与本人谈定三类，按顺序一件一件做；设计稿在 `docs/superpowers/specs/`，均待本人审阅）

- [!] **J0 一次性清理**：脚本已备（`scripts/close-old-todos.ts`），等本人停掉应用后对真实库执行 `--apply`。超过 7 天的开放待办关成作废。设计见 `2026-11-16-聊到时提醒-design.md`
- [~] **J1 聊到时提醒**：代码与自动化测试完成（分支 `feat/recall-reminders`），待完整打包安装后由本人真机验收。采集到新的用户发言时匹配话题，由模型判断有没有一件值得提的旧事，有就弹一句。设计见 `2026-11-16-聊到时提醒-design.md`
- [ ] **J2 到点提醒**：聊过的内容里的时间节点，提前提醒。即 I5，设计未写
- [ ] **J3 每日待办提醒**：每晚对照原文核对待办、挑最多 3 件早上推送，取代统计式早报。设计见 `2026-11-16-待办核对与跟进推送-design.md`（暂缓）
- [!] **J4 查证**：需要查资料的事项先查再推。谁来查、值不值得做，J3 跑一到两周后由本人定

## K. 跨设备派活（2026-11-21 调研，见 [跨设备派活.md](./跨设备派活.md)）

- [x] **K0 前置**：D4 已核对（2026-11-22），VPS 上服务器端已真实跑通
- [x] **K1 写规格**：已出 [实施计划](./跨设备派活-实施计划.md)、[协议](./跨设备派活-协议.md) 和 [ADR-0007](./adr/0007-中转迁自有VPS并承载设备间派活.md)（2026-11-22）
- [~] **K2 实现**：代码、自动化测试、VPS 中转部署（经 cloudflared 隧道以自有域名对外）、VPS 与 Mac 的 daemon 升级入网均已完成；2026-11-22 已验证 Mac 向 VPS 的 T3 派真任务并取回结果，M6.0 对 VPS 的 T3 真机验证通过（经转发层登录，Cookie 带端点前缀、无 Domain 属性，带前缀 Cookie 为已登录，不带或无前缀旧 Cookie 为未登录；T3 回环下的会话 Cookie 名是 `t3_session_<端口>_<哈希>`，没有 `__Host-` 前缀）；Telegram webhook 已切到 VPS 中转并重新绑定。待办：手机回复回到 Mac 的端到端确认、另一台 MacBook Air 升级入网、Cloudflare Worker 下线与目录改名（M7，切换后观察一周）、在 @BotFather 换新 Token

## 需要你决定或配合（不进自动队列）

- [!] **P0 真实环境验收**：已在真实 Drive 与真实模型上跑通采集 → 上传 → 提炼 → 话题册（见进度.md「真实环境实跑记录」）。仍未逐条走：会话继续后链接不变且内容更新、新会话读到编码版数字分身、MCP 搜索历史会话
- [!] **LICENSE**：选 MIT 还是 Apache-2.0
- [~] **README 与 GitHub About**：`README.md` 已补（2026-10-27，含部署形态、服务器部署、授权方式）；新增 `docs/部署.md`。GitHub About 与截图仍需你补
- [!] **官方 OAuth 受限范围审核**：属于向 Google 申请的流程，不是代码。当前分发策略是**每人自带 Google Cloud 项目**，不受测试用户数限制；只有要走「内置官方凭据、任何人装上就能用」时才需要审核，并需决定 scope 是否换 `auth/drive.file`（影响 E1 知识库的读取方式）
- [!] **旧 `.orchestration` 提交历史是否改写**：公开仓库历史里留有编排文件，是否清理
- [!] **手机端**：产品说明第 10 节明确排除手机端采集，保持不做，除非你改变范围
