#!/usr/bin/env bash
set -euo pipefail

LABEL="ai.you-brain.proxy-helper"
BIN_DIR="/usr/local/libexec"
BIN_PATH="${BIN_DIR}/you-brain-proxy-helper"
PLIST_PATH="/Library/LaunchDaemons/${LABEL}.plist"
SOCKET_PATH="/var/run/you-brain-proxy-helper.sock"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SWIFT_SRC="${SCRIPT_DIR}/macos-proxy-helper.swift"
PREBUILT_BIN="${SCRIPT_DIR}/you-brain-proxy-helper"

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
  rm -f "${PLIST_PATH}" "${BIN_PATH}" "${SOCKET_PATH}"
  echo "已卸载 ${LABEL}。"
  exit 0
fi

OWNER_UID="${SUDO_UID:-501}"
OWNER_USER="$(id -un "${OWNER_UID}" 2>/dev/null || echo "${SUDO_USER:-}")"
OWNER_HOME="$(dscl . -read "/Users/${OWNER_USER}" NFSHomeDirectory 2>/dev/null | awk '{print $2}' || true)"
CONFIG_ROOT="${OWNER_HOME:+${OWNER_HOME}/Library/Application Support/you-brain/proxy}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --uid)
      OWNER_UID="$2"
      shift 2
      ;;
    --config-root)
      CONFIG_ROOT="$2"
      shift 2
      ;;
    *)
      shift
      ;;
  esac
done

if [[ -z "${CONFIG_ROOT}" ]]; then
  echo "无法确定 config-root，请通过 --config-root 指定。" >&2
  exit 1
fi

mkdir -p "${BIN_DIR}"
mkdir -p "${CONFIG_ROOT}"
chown "${OWNER_UID}:staff" "${CONFIG_ROOT}" 2>/dev/null || true

if [[ -x "${PREBUILT_BIN}" ]]; then
  cp "${PREBUILT_BIN}" "${BIN_PATH}.tmp"
elif [[ -f "${SWIFT_SRC}" ]]; then
  swiftc -O "${SWIFT_SRC}" -o "${BIN_PATH}.tmp"
else
  echo "找不到 proxy-helper 二进制或源文件：${SWIFT_SRC}" >&2
  exit 1
fi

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
    <string>--socket</string>
    <string>${SOCKET_PATH}</string>
    <string>--uid</string>
    <string>${OWNER_UID}</string>
    <string>--config-root</string>
    <string>${CONFIG_ROOT}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardErrorPath</key>
  <string>/var/log/you-brain-proxy-helper.log</string>
</dict>
</plist>
EOF
chmod 644 "${PLIST_PATH}"
chown root:wheel "${PLIST_PATH}"

launchctl bootout "system/${LABEL}" 2>/dev/null || true
launchctl bootstrap system "${PLIST_PATH}"

for _ in $(seq 1 20); do
  if [[ -S "${SOCKET_PATH}" ]]; then
    echo "已安装并启动 ${LABEL}（socket=${SOCKET_PATH}, uid=${OWNER_UID}）。"
    exit 0
  fi
  sleep 0.2
done

echo "警告：${LABEL} 已加载，但尚未检测到 ${SOCKET_PATH}，请检查 /var/log/you-brain-proxy-helper.log。" >&2
exit 1
