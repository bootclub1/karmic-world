#!/usr/bin/env bash
# GATE · 安装器 —— 把 .githooks 挂到 core.hooksPath
# 用法: bash .githooks/install.sh          安装
#       bash .githooks/install.sh --uninstall  卸载
#       bash .githooks/install.sh --status     查看状态
set -uo pipefail

ROOT="$(git rev-parse --show-toplevel)"
HOOKS="$ROOT/.githooks"

chmod +x "$HOOKS"/pre-commit "$HOOKS"/commit-msg "$HOOKS"/pre-push "$HOOKS"/install.sh 2>/dev/null || true
chmod +x "$HOOKS"/lib/gate.sh 2>/dev/null || true

case "${1:-}" in
  --uninstall)
    git config --unset core.hooksPath 2>/dev/null || true
    echo "✓ 已卸载门禁（core.hooksPath 已清除，hooks 不再生效）"
    exit 0 ;;
  --status)
    hp="$(git config --get core.hooksPath || echo '(未设置)')"
    echo "core.hooksPath = $hp"
    echo "配置文件       = $HOOKS/gate.conf"
    echo "审计日志       = $(git rev-parse --git-dir)/gate-audit.log"
    exit 0 ;;
esac

git config core.hooksPath .githooks
echo "✓ 门禁已安装"
echo "  core.hooksPath = $(git config --get core.hooksPath)"
echo "  hooks          = pre-commit / commit-msg / pre-push"
echo "  配置           = .githooks/gate.conf"
echo "  审计           = .git/gate-audit.log"
echo
echo "自测: bash .githooks/selftest.sh"