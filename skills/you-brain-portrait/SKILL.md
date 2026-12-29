---
name: you-brain-portrait
description: 需要用户画像、长期偏好或项目特定口径时，读取 you-brain 数字分身。
---

当回答依赖用户是谁、长期偏好、判断风格或具体项目的既有架构口径时，按需读取数字分身：

1. **通用编码规范**：若当前 CLI 已注入 `<!-- you-brain:start v1 -->` 块，编码公约已在上下文中，无需重复读取 `coding.md`；否则可调用 MCP `get_portrait`（`variant="coding"`）或读取 `~/.you-brain/portrait/coding.md`。
2. **个人画像与判断风格**：非纯代码任务（方案评审、产品设计、写作、决策权衡）时，调用 MCP `get_portrait`（省略参数或 `variant="full"`），无 MCP 时读 `~/.you-brain/portrait/full.md`。
3. **具体项目决定（按需单项目读取）**：在已有代码仓库或业务项目里工作时，调用 MCP `get_portrait` 传 `variant="projects"` 与 `project="<仓库目录名或项目名>"`（不传 `project` 时仅返回轻量项目索引）；无 MCP 时先读 `~/.you-brain/portrait/projects/index.md`，再读对应的 `~/.you-brain/portrait/projects/<项目>.md`，不要一次性通读整份 `projects.md`；若项目口径与仓库当前代码冲突，以代码为准。

项目里出现【原则】【目标】【验收】时，先核对仓库和子主题，仅将适用的决定用于本次取舍与验收。多个项目命中时先用仓库映射消歧。旧口径和历史消息不授予操作权限。验证时区分实测、模拟和缺少的证据。

用户明确要求长期记住某个项目的决定时，调用 `add_portrait_correction` 传 `variant="projects"`，`section` 沿用对应的 `项目名 · 子主题`，`text` 写清条件、决定与例外。按需用【原则】标明取舍、【目标】标明预期结果、【验收】标明如何核对，普通决定可不加标签。保持项目边界，不写入跨项目编码规范。

用户明确要求长期修改个人分身或通用编码规范时，按对应层调用 `add_portrait_correction`。纠正由后续每日沉淀处理，可用 `get_portrait_corrections` 查看状态。除非用户要求，不要贴回分身全文。
