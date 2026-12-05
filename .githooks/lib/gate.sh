#!/usr/bin/env bash
# ══════════════════════════════════════════════════════════════
#  GATE · 门禁共享函数库
#  被 pre-commit / commit-msg / pre-push 三个 hook source
#  设计原则：只读判断 + 拒绝放行 + 全量写审计日志
# ══════════════════════════════════════════════════════════════
GATE_VERSION="1.0.0"

if [ -t 2 ]; then
  C_RED=$'\033[31m'; C_GRN=$'\033[32m'; C_YEL=$'\033[33m'
  C_CYA=$'\033[36m'; C_DIM=$'\033[2m'; C_RST=$'\033[0m'
else
  C_RED=''; C_GRN=''; C_YEL=''; C_CYA=''; C_DIM=''; C_RST=''
fi

# ── 初始化：定位仓库 / 载入配置 / 默认值 ──
gate_init() {
  GATE_ROOT="$(git rev-parse --show-toplevel 2>/dev/null)" || {
    echo "gate: 不在 git 仓库内" >&2; exit 1; }
  GATE_GITDIR="$(cd "$GATE_ROOT" && git rev-parse --git-dir 2>/dev/null)"
  case "$GATE_GITDIR" in /*) ;; *) GATE_GITDIR="$GATE_ROOT/$GATE_GITDIR";; esac
  GATE_AUDIT="$GATE_GITDIR/gate-audit.log"
  GATE_CONF="$GATE_ROOT/.githooks/gate.conf"

  # 默认值（可被 gate.conf 覆盖）
  GATE_IDENTITY_NAME="bootclub1"
  GATE_IDENTITY_EMAIL="cms10010@qq.com"
  GATE_PROTECTED_BRANCHES="main master"
  GATE_MAX_FILE_MB=5
  GATE_COMMIT_TYPES="feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert"
  GATE_COMMIT_SUBJECT_MAX=72

  [ -f "$GATE_CONF" ] && . "$GATE_CONF"
  GATE_REASONS=()
}

gate_banner() {
  printf '%s\n' "${C_CYA}┌─ GATE v$GATE_VERSION · $1 ─────────────────────────${C_RST}" >&2
}
gate_ok() { printf '%s\n' "${C_GRN}└─ PASS${C_RST} $1" >&2; }
gate_reason() { GATE_REASONS+=("$1"); }

gate_block() {
  printf '%s\n' "${C_RED}│  ✗ $1${C_RST}" >&2
}

# 汇总拒绝并退出
gate_reject() {
  local n=${#GATE_REASONS[@]}
  printf '%s\n' "${C_RED}└─ BLOCKED${C_RST} 命中 $n 条门禁，提交/推送已阻止" >&2
  local i=1
  for r in "${GATE_REASONS[@]}"; do
    printf '%s\n' "${C_RED}   [$i] $r${C_RST}" >&2; i=$((i+1))
  done
  printf '%s\n' "${C_DIM}   绕过方式见 docs/GATE.md（会留审计记录）${C_RST}" >&2
  gate_audit "BLOCK" "$GATE_STAGE | ${GATE_REASONS[*]}"
  exit 1
}

# ── 审计日志：所有放行与拦截都落盘，含时间/操作人/原因 ──
gate_audit() {
  local result="$1" detail="$2"
  local ts; ts="$(date '+%Y-%m-%dT%H:%M:%S%z')"
  local who; who="$(git config user.name 2>/dev/null || echo unknown)"
  local br; br="$(git symbolic-ref --short -q HEAD 2>/dev/null || echo detached)"
  mkdir -p "$(dirname "$GATE_AUDIT")" 2>/dev/null
  printf '%s | %-6s | user=%s | branch=%s | %s\n' \
    "$ts" "$result" "$who" "$br" "$detail" >> "$GATE_AUDIT" 2>/dev/null || true
}

# ══════════════ 检查项 ══════════════

# 1) 身份白名单
gate_check_identity() {
  local n e
  n="$(git config user.name 2>/dev/null || true)"
  e="$(git config user.email 2>/dev/null || true)"
  local bad=0
  [ "$n" = "$GATE_IDENTITY_NAME" ]   || { gate_block "user.name  = '${n:-<空>}'，应为 '$GATE_IDENTITY_NAME'"
                                          gate_reason "身份不匹配：user.name='${n:-<空>}'"; bad=1; }
  [ "$e" = "$GATE_IDENTITY_EMAIL" ] || { gate_block "user.email = '${e:-<空>}'，应为 '$GATE_IDENTITY_EMAIL'"
                                          gate_reason "身份不匹配：user.email='${e:-<空>}'"; bad=1; }
  [ $bad -eq 0 ] && gate_ok "身份白名单 $n <$e>"
  return $bad
}

# 2) 敏感路径
gate_is_sensitive_path() {
  case "$1" in
    # ── 显式豁免：示例/模板文件不含真实密钥，必须放行 ──
    .env.example|*/.env.example)        return 1;;
    .env.sample|*/.env.sample)          return 1;;
    .env.template|*/.env.template)      return 1;;
  esac
  case "$1" in
    .workbuddy/*|*/.workbuddy/*)        return 0;;
    .env|.env.*|*.env)                  return 0;;
    *.pem|*.key|*.p12|*.pfx|*.jks|*.kdbx) return 0;;
    id_rsa*|id_ed25519*|id_ecdsa*|*.ppk) return 0;;
    *credential*|*Credential*)          return 0;;
    *secret*|*Secret*)                  return 0;;
    */secrets/*|*/secrets)              return 0;;
  esac
  return 1
}

# 3) 体积
gate_check_size_of() {
  local p="$1" size
  size="$(git cat-file -s ":$p" 2>/dev/null)" || return 0
  local limit=$(( GATE_MAX_FILE_MB * 1024 * 1024 ))
  if [ "$size" -gt "$limit" ]; then
    gate_block "$p 体积 $(( size / 1024 / 1024 ))MB > 上限 ${GATE_MAX_FILE_MB}MB"
    gate_reason "超大文件：$p ($size bytes)"
    return 1
  fi
  return 0
}

# 4) 暂存区全量扫描（敏感路径 + 体积 + 密钥指纹）
gate_check_staged() {
  local bad=0
  local files
  files="$(git diff --cached --name-only --diff-filter=ACMR 2>/dev/null)"
  if [ -z "$files" ]; then
    gate_ok "暂存区为空，无文件需检查"
    return 0
  fi

  local cnt=0
  while IFS= read -r f; do
    [ -z "$f" ] && continue
    cnt=$((cnt+1))
    if gate_is_sensitive_path "$f"; then
      gate_block "敏感路径禁止入库：$f"
      gate_reason "敏感路径：$f"
      bad=1
    fi
    gate_check_size_of "$f" || bad=1
  done <<< "$files"

  # 密钥指纹（只扫文本，跳过二进制）
  local pat='gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|xox[baprs]-[A-Za-z0-9-]{10,}|sk-[A-Za-z0-9]{32,}|AIza[0-9A-Za-z_-]{35}'
  local hits
  hits="$(git grep --cached -I -n -E "$pat" -- . 2>/dev/null | head -20)"
  if [ -n "$hits" ]; then
    while IFS= read -r line; do
      [ -z "$line" ] && continue
      gate_block "疑似凭证泄漏：${line%%:*}"
      gate_reason "密钥指纹：$(echo "$line" | cut -c1-120)"
    done <<< "$hits"
    bad=1
  fi

  [ $bad -eq 0 ] && gate_ok "暂存区 $cnt 个文件通过（路径/体积/密钥）"
  return $bad
}

# 5) Conventional Commits
gate_check_commit_msg() {
  local file="$1" first
  first="$(head -n 1 "$file" 2>/dev/null)"
  # 允许 merge / revert 自动生成消息
  case "$first" in
    "Merge "*|"Revert "*|"revert:"*) gate_ok "合并/回滚提交，放行"; return 0;;
  esac
  local bad=0
  local re="^($GATE_COMMIT_TYPES)(\([a-z0-9._-]+\))?!?: .+$"
  if ! printf '%s' "$first" | grep -qE "$re"; then
    gate_block "提交信息不符合 Conventional Commits"
    gate_reason "格式错误：'${first}' 应为 'type(scope): subject'"
    bad=1
  fi
  local len=${#first}
  if [ "$len" -gt "$GATE_COMMIT_SUBJECT_MAX" ]; then
    gate_block "首行 $len 字符 > 上限 $GATE_COMMIT_SUBJECT_MAX"
    gate_reason "首行超长：$len > $GATE_COMMIT_SUBJECT_MAX"
    bad=1
  fi
  [ $bad -eq 0 ] && gate_ok "提交信息合规（$len 字符）"
  return $bad
}

# 6) 受保护分支判定
gate_is_protected_branch() {
  local b="$1" x
  for x in $GATE_PROTECTED_BRANCHES; do [ "$b" = "$x" ] && return 0; done
  return 1
}

gate_zero_sha() { [ "$1" = "0000000000000000000000000000000000000000" ]; }
