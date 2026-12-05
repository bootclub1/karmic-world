#!/usr/bin/env bash
# GATE CI · 在 GitHub Actions 上复跑与本地门禁等价的检查
# 供 .github/workflows/gate.yml 调用；任一项失败即让检查变红
set -uo pipefail

fail=0
say() { echo "── $*"; }
err() { echo "::error::$*"; fail=1; }

# 1) 提交身份（tip commit）
say "identity check"
an="$(git log -1 --format='%an')"
ae="$(git log -1 --format='%ae')"
echo "tip author: $an <$ae>"
if [ "$an" != "bootclub1" ] || [ "$ae" != "cms10010@qq.com" ]; then
  err "tip commit author not whitelisted: $an <$ae>"
fi

# 2) 禁用路径
say "forbidden path check"
# 先排除显式豁免（示例/模板文件不含真实密钥），再匹配敏感模式
bad="$(git ls-files \
  | grep -vE '(^|/)\.env\.(example|sample|template)$' \
  | grep -E '(^|/)\.workbuddy/|(^|/)\.env($|\.)|\.(pem|key|p12|pfx|jks|kdbx)$|(^|/)id_(rsa|ed25519|ecdsa)|credential|secret' || true)"
if [ -n "$bad" ]; then
  err "forbidden/sensitive paths tracked:"
  echo "$bad"
else
  echo "OK"
fi

# 3) 密钥指纹
say "secret scan"
pat='gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|xox[baprs]-[A-Za-z0-9-]{10,}|sk-[A-Za-z0-9]{32,}|AIza[0-9A-Za-z_-]{35}'
hits="$(git grep -I -n -E "$pat" -- . || true)"
if [ -n "$hits" ]; then
  err "possible secret leak:"
  echo "$hits" | head -20
else
  echo "OK"
fi

# 4) 提交信息（Conventional Commits + 首行 <= 72）
say "commit message check"
types='feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert'
range=""
if [ "${GITHUB_EVENT_NAME:-}" = "pull_request" ] && [ -n "${PR_BASE:-}" ]; then
  range="$PR_BASE..${GITHUB_SHA}"
elif [ -n "${PUSH_BEFORE:-}" ] && [ "${PUSH_BEFORE}" != "0000000000000000000000000000000000000000" ]; then
  range="$PUSH_BEFORE..${GITHUB_SHA}"
fi
if [ -n "$range" ]; then
  msgs="$(git log --format='%s' "$range")"
else
  msgs="$(git log -1 --format='%s')"
fi
while IFS= read -r m; do
  [ -z "$m" ] && continue
  case "$m" in
    "Merge "*|"Revert "*|"revert:"*) echo "skip merge/revert: $m"; continue;;
  esac
  if ! printf '%s' "$m" | grep -qE "^($types)(\([a-z0-9._-]+\))?!?: .+"; then
    err "bad commit subject (not Conventional Commits): $m"
  fi
  len=${#m}
  if [ "$len" -gt 72 ]; then
    err "commit subject too long ($len > 72): $m"
  fi
done <<< "$msgs"
[ "$fail" -eq 0 ] && echo "all commit subjects OK"

if [ "$fail" -ne 0 ]; then
  echo "::error::GATE CI failed with $fail issue(s)"
  exit 1
fi
echo "GATE CI: all checks passed"
