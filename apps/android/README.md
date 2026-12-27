# you-brain Android 客户端（原生 Kotlin）

`apps/android` 是 `you-brain` 的原生 Android 客户端（包名 `ai.youbrain.mobile`），采用 **Kotlin + Jetpack Compose + Material 3 + OkHttp + BouncyCastle 轻量原语 + R8 全量裁剪** 实现：

- **查看所有设备 T3 页面**：通过中转服务器与目标端建立端到端加密 T3 隧道（X25519 + HKDF-SHA256 + AES-256-GCM），经本机 `127.0.0.1` 回环 HTTP/1.1 + WebSocket 代理加载 `WebView`，自动完成 `pair` 凭据登录与按设备隔离 Cookie，并保活最多 4 台设备页面实例。
- **接收全量推送消息**：前台保活服务（`RelayForegroundService`）通过长连接订阅中转队列（`notify` / `pushes` 游标追帧），即使未绑定 Telegram Bot 也能收全 `tty7`、`t3`、`dispatch` 和 U-Brain `reminder.issued` 提醒，并支持通知栏/锁屏直接快捷回复（Ed25519 签名的 `notice.reply`）。
- **接收电脑发来的文件**：在电脑的「设备总览」里点手机卡片上的「发送文件」，或运行 `you-brain send <文件> [--to <手机名>]`。100 MB 以内自动接收，更大的在收件箱里点「接收」；文件经端到端加密隧道传输，校验后存到 `下载/U-Brain`。手机离线时 3 天内上线会自动补收。前提与查看 T3 相同：电脑开启「允许远程查看我的 T3」并信任这台手机。
- **看邮件和回复**：「邮箱」页经端到端加密隧道向装了邮箱的电脑或服务器要邮件，自动选一台在线的（优先服务器），不用切换设备，授权码不到手机。能看、搜索、标已读和回复；点重要邮件推送直接打开那封信。前提同查看 T3：对端开启「允许远程查看我的 T3」并信任这台手机。
- **主控 Agent 会话与派活调度**：选择已配对的 VPS 主控设备后，可直接创建或切换持久化的主控 T3 会话（支持多轮上下文、运行中队列排队、看板追踪 `dispatch.list` / `dispatch.followup` / `dispatch.refresh` 与快捷派发任务）。

> 注意：根目录 `package.json` 配置了 `"workspaces": ["packages/*", "apps/*"]`，因此 **切勿在 `apps/android/` 下创建 `package.json`**，以免被 Bun workspace 误识别。

---

## 首次配对与授权步骤

1. **生成入网邀请**
   在已连接中转网络的桌面端或 VPS Web UI 中打开 **设置 → Telegram 推送**，点击 **「添加手机 / 新设备」→「生成手机 / 设备入网链接」**（调用 `POST /api/deck/telegram/enroll-invite`）。
2. **手机端配对**
   安装并打开 Android 应用（`ai.youbrain.mobile`），将邀请链接完整粘贴到引导页输入框中，点击配对。手机端无需登录 Google / OAuth，会自动生成本机 Ed25519 密钥对并通过邀请一次性换取中转令牌。
3. **在目标设备上信任手机**
   - 在 **VPS 主控端**（以及需要派活或快捷回复的电脑端）打开 Web UI **设置 → 跨设备派活**：
     - 可直接在该手机设备旁点击 **「信任此设备」**（同时更新 `allowedSenders` 并写入云盘成员信任列表），或开启派活权限与 **「信任已入网的自己人设备」**。
   - 如需在手机端打开某台设备的 **T3 页面**，还需在该目标设备上开启 **「允许远程查看我的 T3」**（`authorizeView`）。
4. **选定主控设备**
   在手机应用 **主控 Agent** 页面或 **设置** 页选定你的 VPS 主控设备后，即可持续对话、下达派活指令并查看看板进度。

---

## 切换设备

点「会话」或 T3 全屏页顶部的设备名打开设备列表。设备多时可向上滑到最后一项，点设备行切换，点右侧铅笔改名。最多保留 4 个已加载的 T3 页面，设备列表可超过 4 台。

## 手机自主任务

Android 9 及以上的「自主任务」可打开官方 Alma 客户端。电脑上的 U-Brain 提供后台和 Herdr Core。返回键回到 U-Brain，原任务和审批记录仍从原列表查看。Android 8 保留原有任务界面。

使用现有设备时，先按下列步骤完成手机授权，再在电脑的「自主任务 → 手机授权」单独选择「允许这台手机使用完整 Alma」。这会开放 Alma 的全部工作区、文件、模型和终端，终端命令使用电脑用户身份执行。每台电脑独立授权。再点手机的「打开 Alma」即可切换已授权的电脑。单独使用原版配对功能时可从 Alma 配对页扫码。

1. 完成入网，在电脑的「设置 → 跨设备派活」信任手机并开启「允许远程查看我的 T3」。要操作项目，还需在这台电脑上开放对应项目。
2. 打开手机底部「自主任务」，点顶部设备名选择执行设备，点「申请授权」。
3. 在电脑「指挥台 → 自主任务 → 手机授权」点「刷新手机申请」。在 5 分钟内核对两端显示的 8 位识别码，确认一致后授权。需要操作真实项目或其他设备时，另开「允许手机批准本机真实命令和跨设备派活」。记忆权限可单独开关。
4. 开启完整 Alma 后，点「打开 Alma」，用输入框旁的「+」选择图片或文件。要使用终端，打开会话列表并选择 Herdr，选择工作区或新建一个。模型不支持图片时，相册和相机按钮会停用。

### U-Brain 原有任务

1. 点右上角「+」，选择工作区或「独立任务」。在底部输入框选择模型并输入目标，按向上箭头发送。点输入框左下角「+」选择照片、视频、拍照或文件。可以只发附件，也可以在运行中补充、回答问题或完成后追问。等待上传完成再发送。
2. 默认直接执行。点输入框下方「…」可打开工具。选择「分阶段验收」、填写验收条件或设置持续目标后进入计划流程，可选择先确认计划。旧版执行端会沿用原有流程。
3. 在详情查看当前操作、命令输出、设备进展、截图和各轮文件。真实命令可以联网并修改项目外文件。检查执行设备、项目、完整命令和待写入文件后再批准。批准只对当前操作有效，系统通知只能打开任务。手机新建任务的隔离 Shell、网页、搜索、MCP 和自动化检查也需要逐次确认。
4. 看到「任务受阻」时，可在当前任务中补充说明、选择执行项目，或明确指定本次要处理的设备。派活未返回时先刷新结果。遇到对端待确认时打开对应会话处理。暂停主任务不会自动暂停远端操作，终止后请核对每台设备是否已确认停止。

选定项目后，点右上角「… → 文件」查看已开放的项目。可搜索文件名、长按添加路径、打开文本并选择段落引用，也可直接在输入栏键入 `@` 查找。输入追问后，点输入框的「… → 定时发送」可预约，在对话底部点消息改期或改字。取消待发的追问会返回仍有权限访问的上一轮。

要在手机直接操作终端、Git、工作树和隔离浏览器，在执行电脑的「手机授权」中单独开启「终端与 Git 操作」。开启后终端以电脑用户身份直接运行输入的命令，可访问项目外文件和网络。仅需逐条批准命令时可保持关闭。

自主任务列表右上角「… → 看板」可按项目安排任务。手机上点列标签切换，宽屏并排显示四列。从卡片进入会话审批或查看结果。多人协作时，输入栏上方点进度可查看各成员状态、发全组消息或回放关系图。

电脑任务可在详情「手机管理」中单独开放或收回。涉及真实执行或记忆的任务只对具有相应权限的手机可见。使用专用登录浏览器、磁盘技能或本机 OAuth 的任务留在电脑上。更多操作见[自主任务使用与验收](../../docs/自主任务能力验收.md)。

在电脑「手机授权」中可关闭记忆权限或撤销整台手机的授权。收回权限会阻止后续读取和操作，正在执行的任务会继续运行。要终止任务请在任务详情中操作。

---

## 后台保活与通知权限建议

- 启动后请授予应用 **通知权限**（Android 13+）。
- 应用通过系统通知栏常驻 `dataSync` 前台服务保持与中转的 WebSocket 连接，切换 Wi-Fi / 5G 时会自动重连并按 `seq` 游标补齐断线期间的推送；24 小时内错过的推送会补弹通知（一次最多 5 条最新的），首次安装后拉到的历史推送不弹。
- 国产定制系统（MIUI / HyperOS / ColorOS / OriginOS / HarmonyOS 等）若需要长时间息屏收推送与快捷回复，建议在系统应用设置中将该应用的省电策略设为 **无限制**，并允许 **自启动 / 后台弹出**。

---

## 本地构建与测试

依赖 **JDK 17**、**Android SDK 36**（`platforms;android-36`、`build-tools;35.0.0`）、Node.js、Git、curl 和 tar。首次配置会从固定的 Git 提交准备 Alma 源码，按 SHA-256 校验语音组件。可用 `UBRAIN_ALMA_SOURCE` 指定相同提交的干净本地仓库。在 `apps/android/` 目录下执行：

```bash
export JAVA_HOME="/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home"
export ANDROID_HOME="$HOME/Library/Android/sdk"

# 运行 JVM 单元测试（含与 @you-brain/protocol 的跨端密码学互通向量与本地代理测试）
./gradlew testDebugUnitTest

# 可选的双进程联调。仅使用本机管道、临时身份和合成任务，不需要设备或中转
UBRAIN_TEST_BUN="$(command -v bun)" ./gradlew --offline :app:testDebugUnitTest --rerun-tasks --tests 'ai.youbrain.mobile.MissionTest'

# 开发测试包，包名 ai.youbrain.mobile.debug，不能作为正式升级包
./gradlew assembleDebug
```

若本机网络需要 HTTP 代理（例如 `127.0.0.1:1082`），可通过环境变量临时传入（切勿写死进提交仓库的 `gradle.properties`）：

```bash
export GRADLE_OPTS="-Dhttp.proxyHost=127.0.0.1 -Dhttp.proxyPort=1082 -Dhttps.proxyHost=127.0.0.1 -Dhttps.proxyPort=1082"
```

Debug 产物：`apps/android/app/build/outputs/apk/debug/app-debug.apk`。GitHub Actions 同样只上传 Debug 测试包。

## 正式安卓发包

开发者或打包代理从仓库根目录运行唯一交付入口，传入用户手上最新的正式 APK 和一台已启动的专用空白模拟器。不得对用户的手机或日常使用的模拟器执行验收：脚本会安装并卸载测试应用。

本机 macOS 使用登录钥匙串和仓库外的正式签名文件。关闭 shell 命令跟踪后，从仓库根目录执行（模拟器编号按实际替换）：

```bash
set +x
export JAVA_HOME="/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home"
export ANDROID_HOME="$HOME/Library/Android/sdk"
export YOU_BRAIN_ANDROID_KEYSTORE="$HOME/.you-brain/android-signing/you-brain-mobile-release.p12"
export YOU_BRAIN_ANDROID_KEY_ALIAS="you-brain-mobile-release"
YOU_BRAIN_ANDROID_STORE_PASSWORD="$(security find-generic-password -w -s ai.youbrain.mobile.android-release -a "$USER" "$HOME/Library/Keychains/login.keychain-db")" && (
  export YOU_BRAIN_ANDROID_STORE_PASSWORD
  export YOU_BRAIN_ANDROID_KEY_PASSWORD="$YOU_BRAIN_ANDROID_STORE_PASSWORD"
  bash apps/android/release.sh dist/android/you-brain-mobile-1.0.2.apk emulator-5554
)
unset YOU_BRAIN_ANDROID_STORE_PASSWORD
```

- 每次发包沿用同一把密钥。签名文件及凭据不写入仓库或构建日志；本机加密密钥副本位于 `~/.you-brain/android-signing-backup/`，不能替代独立设备上的安全备份。恢复时需要同时能取得原密钥文件和对应凭据。
- `release-signing.sha256` 存的是已发布版本的公开证书指纹。缺少原密钥、证书不匹配或者上一版 APK 不可用时停止。不要修改指纹去适配一把新密钥，也不要从 Gradle 构建目录直接分发 APK。
- 脚本运行单测、核对新旧 APK 的签名及包名并检查版本递增，再在模拟器上验证新装、覆盖上一版以及两种场景下的启动。只有全部通过，才交付 `dist/android/you-brain-mobile-<版本号>.apk`；不覆盖历史包，不使用 `fresh-install`、时间戳或并行版后缀。
- `1.0.2` 是经确认的签名迁移版本。`1.0.0` 和 `1.0.1` 使用已无法恢复的旧签名，迁移时需要卸载重装。后续发包以 `1.0.2` 或其后最新的正式 APK 为覆盖安装基线，签名不符时停止，不允许把重签和卸载重装当作日常发包流程。
