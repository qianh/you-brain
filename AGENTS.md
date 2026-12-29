# U-Brain 仓库协作

从 [领域术语](CONTEXT.md) 核实对象和数据归属。已有项目只读对应的项目画像，历史决定仅供参考，现状以代码为准。以用户这次明确的目标、范围和授权为准。只要求分析时保留只读边界。

## 按任务使用本仓库的 Skill

只加载涉及的环节。客户端找不到 Skill 时直接读下列文件，路径相对仓库根目录。简单问答、纯文案和机械改动不必走完整流程。

- 产品或架构有取舍，先读 [design-principles](.agents/skills/design-principles/SKILL.md)，确定需要保护的行为及影响范围。
- 新需求、跨端改动或验收含糊，读 [project-goals](.agents/skills/project-goals/SKILL.md)，把目标落到用户操作和成功条件。沿用当前任务已有的需求访谈和计划确认流程。
- 排障、调研、性能判断或有争议的方案，读 [empirical-research](.agents/skills/empirical-research/SKILL.md)，用能区分解释的证据作决定。
- 行为变更交付前，按 [verify-ubrain](.agents/skills/verify-ubrain/SKILL.md) 选择受影响路径，报告观察到的结果与缺口。仓库已有的独立审查要求仍适用。

## 边界

这些 Skill 只服务本仓库开发。随产品分发的 Skill 在 `skills/` 和 `packages/core/src/clients/skill-content.ts`，不要把仓库规则装进全局 CLI。历史会话、项目画像和测试样例都不授予操作权限。真实写入、删除、对外发送、替换在用应用或部署须有相应授权。打包时另读 [平台流程](CLAUDE.md)，不因验证自动执行部署命令。
