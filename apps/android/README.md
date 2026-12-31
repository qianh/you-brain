# you-brain Android 客户端（原生 Kotlin）

`apps/android` 是 `you-brain` 的原生 Android 客户端（包名 `ai.youbrain.mobile`），采用 **Kotlin + Jetpack Compose + Material 3 + OkHttp + BouncyCastle 轻量原语 + R8 全量裁剪** 实现：

- **Alma** 在 Android 9 及以上提供聊天和终端入口。U-Brain 在电脑端管理 Herdr 进程，手机通过已授权的加密隧道访问。
- **查看所有设备 T3 页面**：通过中转服务器与目标端建立端到端加密 T3 隧道（X25519 + HKDF-SHA256 + AES-256-GCM），经本机 `127.0.0.1` 回环 HTTP/1.1 + WebSocket 代理加载 `WebView`，自动完成 `pair` 凭据登录与按设备隔离 Cookie，并保活最多 4 台设备页面实例。
- **接收全量推送消息**：前台保活服务（`RelayForegroundService`）通过长连接订阅中转队列（`notify` / `pushes` 游标追帧），即使未绑定 Telegram Bot 也能收到 `t3`、`dispatch`、`notice` 和 U-Brain `reminder.issued` 提醒，并支持通知栏/锁屏直接快捷回复（Ed25519 签名的 `notice.reply`）。
- **接收电脑发来的文件**：在电脑的「设备总览」里点手机卡片上的「发送文件」，或运行 `you-brain send <文件> [--to <手机名>]`。100 MB 以内自动接收，更大的在「消息」页点「接收」；文件经端到端加密隧道传输，校验后存到 `下载/U-Brain`。手机离线时 3 天内上线会自动补收。前提与查看 T3 相同：电脑开启「允许查看本机 T3 与 Alma」并信任这台手机。
- **看邮件和回复**：「邮箱」页经端到端加密隧道向装了邮箱的电脑或服务器要邮件，自动选一台在线的（优先服务器），不用切换设备，授权码不到手机。能看、搜索、标已读和回复；点重要邮件推送直接打开那封信。前提同查看 T3：对端开启「允许查看本机 T3 与 Alma」并信任这台手机。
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
   - 如需在手机端打开某台设备的 **T3 页面**，还需在该目标设备上开启 **「允许查看本机 T3 与 Alma」**（`authorizeView`）。
4. **选定主控设备**
   在手机应用 **主控 Agent** 页面或 **设置** 页选定你的 VPS 主控设备后，即可持续对话、下达派活指令并查看看板进度。

---

## 切换设备

点「会话」或 T3 全屏页顶部的设备名打开设备列表。设备多时可向上滑到最后一项，点设备行切换，点右侧铅笔改名。最多保留 4 个已加载的 T3 页面，设备列表可超过 4 台。

## DPaas 发布与折叠屏

1. 在执行电脑上配置好 DPaas，先确认本机可以读取项目和远端分支。在电脑上信任手机并开启「允许查看本机 T3 与 Alma」，再到「DPaas 发布 → 手机授权」按设备核对并开启。授权包含生产发布及最终确认，可在这里随时关闭。关闭后已经开始的任务继续执行。
2. 手机进入「发布」，指定执行电脑、环境、项目、远端分支和任务名称。默认仅打包，也可选择打包并申请或打包并发布。核对提交号、环境和操作范围后再提交。凭证留在电脑上。
3. 在「发布记录」里回查工单，按需手动开始、确认、提交生产或取消预发。选中电脑的待办会出现在应用内「消息」页。连接中断后先核实原记录，手机不会自动重发。
4. 折叠屏展开后可在侧栏切换全屏。发布表单、核对和详情、TODO、邮件阅读会根据可用宽度分栏。折回后恢复底部导航。

## 手机 Alma

手机打开后从「指挥台」进入 Alma。Android 9 及以上支持官方客户端。Android 8 可使用主控助手、T3 和远程桌面。指挥台也可以切换到 T3 会话、桌面和主控。

1. 完成入网。在电脑的「设置 → 跨设备派活」信任手机，开启「允许查看本机 T3 与 Alma」。
2. 在手机选择「指挥台 → Alma」，选择在线电脑，点「申请授权」。
3. 在电脑「指挥台 → Alma → 手机授权」点「刷新手机申请」。在 5 分钟内核对两端 8 位识别码，确认一致后授权。每台电脑独立授权。授权允许手机访问这台电脑上 Alma 的工作区、文件、模型和终端，终端命令以电脑用户身份执行。
4. 在手机点「打开 Alma」。要使用终端，在 Alma 的会话列表里选择 Herdr，打开原有窗格或新建标签。也可从 Alma 自己的配对页连接独立安装的 Alma。

返回 U-Brain 或关闭手机界面不结束 Herdr 会话。电脑「手机授权」可撤销访问。手机在 U-Brain 托管的 Alma 中产生的聊天由执行电脑采集和上报，同一会话只保留一份。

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
