---
name: verify-ubrain
description: U-Brain 改变行为或准备交付时，按受影响功能选择自动化测试、实际入口和反例。用于 Mac 原生、Web、Android、daemon、VPS 及 Drive 的分层验收。
---

# 按用户路径验收 U-Brain

从本次约定的成功条件选行。先确认运行的是哪个版本、哪台设备、哪个账号范围，区分独立 Web、内嵌页和原生页面。优先使用隔离目录与虚构数据。只测试涉及的路径，列出的命令都从仓库根目录运行，按本机约定加命令前缀。

| 影响面 | 可先运行的检查 | 从使用入口核对 |
| --- | --- | --- |
| 社区与 Drive | `bun --no-env-file test packages/core/test/daemon/community.test.ts` | Mac 与 Android 选对设备，切换来源、未读、收藏，重启再查。云端验收按文件 ID 回读内容，核对重复提交和取消后的副本，测试文件仅按授权处理。 |
| 磁盘分析与清理 | `bun --no-env-file test ./packages/core/test/daemon/storage.test.ts ./apps/web/test/pages/settings/storage.test.tsx` | 用隔离样本验证推荐项默认选中、一次点击清理、排除项和手动清单保留在磁盘上。检查重新扫描和手动清理确认。区分已处理大小与实际可用空间变化。 |
| Muse | `bun --no-env-file test packages/core/test/deck/muse.test.ts` | 用未运行官方客户端的环境，从 U-Brain 输入，检查唤醒、投递、回复与重开历史。外发须有授权，拒绝或超时后确认无重复消息。 |
| 画像与开发任务 | `bun --no-env-file test packages/core/test/portrait packages/core/test/tasks/project-context.test.ts packages/core/test/consolidate/portrait.test.ts`，再单独运行 `bun --no-env-file test packages/core/test/tasks/integration.test.ts` | 以隔离项目核对实际发给 T3 的内容，覆盖无匹配、计划待确认、敏感操作限制和重试。真实派发另核实目标会话和执行回执。 |
| 记忆与同步 | `bun --no-env-file test packages/core/test/sync packages/core/test/consolidate` | 从原入口查看新增、离线后恢复与跨日归属，核对原文和增量游标。隔离实验不触发个人全库同步。 |
| Mac 原生与 Web | `cargo test --manifest-path apps/desktop-native/Cargo.toml --locked` 或 `bun --no-env-file test apps/web/test` | 在改动所属端实际操作。按 [界面约定](../../../DESIGN.md) 切换侧栏三态、明暗背景、宽窄窗口。查看正文、焦点与选中态，确认不遮挡且切回保留状态。 |
| Android 与跨设备 | `bun --no-env-file test packages/core/test/dispatch`，客户端在 `apps/android` 运行 `./gradlew :app:testDebugUnitTest` | 从手机切换目标设备，核对离线、重连、回执与账号隔离。正式包另按 [Android 发包流程](../../../apps/android/README.md#正式安卓发包) 验签、新装和覆盖启动。 |
| VPS 与发布 | 按改动选本地测试，先读 [部署说明](../../../docs/部署.md) | 仅在已授权设备核实版本、服务状态与一次目标功能操作。构建完成、服务启动、用户可用分别取证。 |

涉及 TypeScript 接口时按受影响工作区做类型检查。对任务执行与回执有疑问时查 [自主任务能力验收](../../../docs/自主任务能力验收.md)。不要为补证据擅自启动真实同步、发布、覆盖安装、清理或发送消息。

交付时按结果概括实际操作、观察到的行为、测试范围和未核实环节。只运行了模拟测试就指明替代的边界。未通过的条件保留错误现象和复现方式，避免用测试总数掩盖缺失的用户路径。
