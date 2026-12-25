#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"

if [[ ! -f "$ROOT_DIR/package.json" || ! -f "$ROOT_DIR/src-tauri/Cargo.toml" ]]; then
  echo "错误：请在 MonoGit 项目根目录运行此脚本。" >&2
  exit 1
fi

DEBUG_ONLY=0
if [[ "${1:-}" == "--debug" ]]; then
  DEBUG_ONLY=1
elif [[ -n "${1:-}" ]]; then
  echo "用法: $0 [--debug]" >&2
  echo "  默认      清理 src-tauri/target 和 dist" >&2
  echo "  --debug   仅清理 src-tauri/target/debug（保留 release 打包产物）" >&2
  exit 1
fi

if [[ "$DEBUG_ONLY" -eq 1 ]]; then
  TARGETS=("src-tauri/target/debug")
else
  TARGETS=("src-tauri/target" "dist")
fi

echo "MonoGit 本地构建缓存清理"
echo "项目目录: ${ROOT_DIR}"

remove_dir() {
  local target="$1"
  local attempt
  for attempt in 1 2 3; do
    rm -rf "${target}" 2>/dev/null || true
    [[ ! -e "${target}" ]] && return 0
    sleep 0.2
  done
  rm -rf "${target}"
}

CLEANED=0
for rel in "${TARGETS[@]}"; do
  path="${ROOT_DIR}/${rel}"
  if [[ -e "${path}" ]]; then
    size="$(du -sh "${path}" | awk '{print $1}')"
    echo "正在清理 ${rel}（实际约 ${size}）..."
    remove_dir "${path}"
    CLEANED=1
  else
    echo "跳过 ${rel}（不存在）"
  fi
done

if [[ "${CLEANED}" -eq 1 ]]; then
  echo "清理完成！当前项目总占用: $(du -sh "${ROOT_DIR}" | awk '{print $1}')"
else
  echo "无需清理，构建缓存目录均已清空。当前项目总占用: $(du -sh "${ROOT_DIR}" | awk '{print $1}')"
fi
