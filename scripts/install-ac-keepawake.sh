#!/usr/bin/env bash
set -euo pipefail

LABEL="ai.you-brain.ac-keepawake"
BIN_DIR="/usr/local/libexec"
BIN_PATH="${BIN_DIR}/you-brain-ac-keepawake"
PLIST_PATH="/Library/LaunchDaemons/${LABEL}.plist"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SWIFT_SRC="${SCRIPT_DIR}/macos-ac-keepawake.swift"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "仅支持 macOS。" >&2
  exit 1
fi

if [[ "${EUID}" -ne 0 ]]; then
  echo "请使用 sudo 运行：sudo bash \"$0\" $*" >&2
  exit 1
fi

if [[ "${1:-}" == "--uninstall" ]]; then
  launchctl bootout "system/${LABEL}" 2>/dev/null || true
  rm -f "${PLIST_PATH}" "${BIN_PATH}"
  /usr/bin/pmset -a disablesleep 0
  echo "已卸载 ${LABEL}，并恢复 SleepDisabled=0。"
  exit 0
fi

if [[ ! -f "${SWIFT_SRC}" ]]; then
  echo "找不到源文件：${SWIFT_SRC}" >&2
  exit 1
fi

mkdir -p "${BIN_DIR}"
swiftc -O "${SWIFT_SRC}" -o "${BIN_PATH}.tmp"
chmod 755 "${BIN_PATH}.tmp"
chown root:wheel "${BIN_PATH}.tmp"
mv "${BIN_PATH}.tmp" "${BIN_PATH}"

cat > "${PLIST_PATH}" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${BIN_PATH}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardErrorPath</key>
  <string>/var/log/you-brain-ac-keepawake.log</string>
</dict>
</plist>
EOF
chmod 644 "${PLIST_PATH}"
chown root:wheel "${PLIST_PATH}"

launchctl bootout "system/${LABEL}" 2>/dev/null || true
launchctl bootstrap system "${PLIST_PATH}"

echo "已安装并启动 ${LABEL}。"
echo "规则：接电源时自动 disablesleep=1（合盖不睡），断电时自动 disablesleep=0（合盖正常休眠）。"
echo "当前状态："
/usr/bin/pmset -g | grep -E "SleepDisabled|^\s*sleep\b"
