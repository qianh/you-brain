#!/bin/sh
# 一键重装部署的入口，等同 `bun run redeploy`，但不依赖 shell 配置文件：
# 远程派活、ssh 执行命令、launchd 这类非交互 shell 不读 ~/.zshrc，PATH 里常常没有 bun 和 Node 24。
# 这里先把常见安装位置补进 PATH，再交给 scripts/redeploy.ts。参数原样传过去（如 --full）。
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)

# bun：官方安装脚本、Homebrew、系统目录。
for dir in "${BUN_INSTALL:-$HOME/.bun}/bin" "$HOME/.bun/bin" /opt/homebrew/bin /usr/local/bin "$HOME/.local/bin"; do
  if [ -d "$dir" ]; then PATH="$PATH:$dir"; fi
done
# Node 24：打包 DSH 运行时要用；手动解压安装的（如 VPS 上的 ~/.local/node24）放前面。
for dir in "$HOME"/.local/node*/bin /opt/homebrew/opt/node@24/bin; do
  if [ -d "$dir" ]; then PATH="$dir:$PATH"; fi
done
export PATH

if ! command -v bun >/dev/null 2>&1; then
  echo "找不到 bun：请先安装（https://bun.sh），或设置 BUN_INSTALL 指向安装目录。" >&2
  exit 127
fi

cd "$root"
exec bun scripts/redeploy.ts "$@"
