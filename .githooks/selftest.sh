#!/usr/bin/env bash
# GATE · 自测 —— 在临时仓库内验证每条门禁真的能拦
# 不污染当前仓库，全部在 mktemp 沙箱内进行
set -uo pipefail

PASS=0; FAIL=0
ok()  { printf '  \033[32m✓ PASS\033[0m %s\n' "$1"; PASS=$((PASS+1)); }
no()  { printf '  \033[31m✗ FAIL\033[0m %s\n' "$1"; FAIL=$((FAIL+1)); }

SRC="$(cd "$(dirname "$0")" && pwd)"
SANDBOX="$(mktemp -d)"
trap 'rm -rf "$SANDBOX"' EXIT

echo "═══ GATE 自测（沙箱 $SANDBOX）═══"

setup() {
  rm -rf "$SANDBOX/repo"; mkdir -p "$SANDBOX/repo"
  cd "$SANDBOX/repo" || exit 1
  git init -q -b main
  cp -r "$SRC" .githooks
  chmod +x .githooks/pre-commit .githooks/commit-msg .githooks/pre-push
  git config core.hooksPath .githooks
  git config user.name bootclub1
  git config user.email cms10010@qq.com
  echo x > a.txt
}

# ── 1. 正常提交应放行 ──
setup
git add a.txt
if git commit -q -m "feat: initial" 2>/dev/null; then ok "合规提交放行"; else no "合规提交被误拦"; fi

# ── 2. 身份不匹配应拦截 ──
setup
git config user.name hacker
git add a.txt
if git commit -q -m "feat: bad identity" 2>/dev/null; then no "身份错配未被拦截"; else ok "身份错配被拦截"; fi

# ── 3. 敏感路径应拦截 ──
setup
mkdir -p secrets && echo "ghp_test" > secrets/token.txt
git add -f secrets/token.txt
if git commit -q -m "feat: leak" 2>/dev/null; then no "敏感路径未被拦截"; else ok "敏感路径被拦截"; fi

# ── 3b. .env.example 应放行（回归：曾被误判为敏感） ──
setup
printf 'AIBOT_API_KEY=placeholder\n' > .env.example
git add -f .env.example
if git commit -q -m "feat: add env example" 2>/dev/null; then ok ".env.example 被正确放行"; else no ".env.example 被误拦截"; fi

# ── 3c. 真实 .env 仍须拦截 ──
setup
printf 'AIBOT_API_KEY=real-secret\n' > .env
git add -f .env
if git commit -q -m "feat: leak env" 2>/dev/null; then no ".env 未被拦截"; else ok ".env 被拦截"; fi

# ── 4. .workbuddy 目录应拦截 ──
setup
mkdir -p .workbuddy && echo data > .workbuddy/x.json
git add -f .workbuddy/x.json
if git commit -q -m "feat: wb" 2>/dev/null; then no ".workbuddy 未被拦截"; else ok ".workbuddy 被拦截"; fi

# ── 5. 密钥指纹应拦截 ──
setup
printf 'token = "ghp_%s"\n' "$(head -c 36 /dev/zero | tr '\0' 'a')" > cfg.txt
git add cfg.txt
if git commit -q -m "feat: key" 2>/dev/null; then no "密钥指纹未被拦截"; else ok "密钥指纹被拦截"; fi

# ── 6. 提交信息不规范应拦截 ──
setup
git add a.txt
if git commit -q -m "随便写写" 2>/dev/null; then no "非规范提交信息未被拦截"; else ok "非规范提交信息被拦截"; fi

# ── 7. 首行超长应拦截 ──
setup
git add a.txt
long="feat: $(head -c 80 /dev/zero | tr '\0' 'a')"
if git commit -q -m "$long" 2>/dev/null; then no "超长首行未被拦截"; else ok "超长首行被拦截"; fi

# ── 8. 强推受保护分支应拦截（构造真实分叉：远端有 second，本地从 base 另起 diverge）──
setup
git add a.txt && git commit -q -m "feat: base" 2>/dev/null
git init -q --bare "$SANDBOX/remote.git"
git remote add origin "$SANDBOX/remote.git"
git push -q origin main 2>/dev/null
git commit -q --allow-empty -m "feat: second" 2>/dev/null
git push -q origin main 2>/dev/null          # 远端推进到 second
git reset -q --hard HEAD~1 2>/dev/null       # 本地退回 base
git commit -q --allow-empty -m "feat: diverge" 2>/dev/null  # 本地从 base 另起 → 真分叉
is_ff_before=$(git merge-base --is-ancestor origin/main HEAD 2>/dev/null && echo ff || echo diverge)
if [ "$is_ff_before" != "diverge" ]; then
  no "测试前置失效：未构造出分叉历史（无法验证强推拦截）"
fi
if git push -q --force origin main 2>/dev/null; then no "强推受保护分支未被拦截"; else ok "强推受保护分支被拦截"; fi

# ── 9. 带审批令牌的强推应放行 ──
if GATE_APPROVE_FORCE_PUSH=main git push -q --force origin main 2>/dev/null; then
  ok "审批令牌可放行强推"
else
  no "审批令牌未生效"
fi

# ── 10. 快进推送应放行 ──
setup
git add a.txt && git commit -q -m "feat: base" 2>/dev/null
git init -q --bare "$SANDBOX/remote2.git"
git remote add origin "$SANDBOX/remote2.git"
git push -q origin main 2>/dev/null
git commit -q --allow-empty -m "feat: ff" 2>/dev/null
if git push -q origin main 2>/dev/null; then ok "快进推送放行"; else no "快进推送被误拦"; fi

# ── 11. 删除受保护分支应拦截 ──
if git push -q origin :main 2>/dev/null; then no "删除受保护分支未被拦截"; else ok "删除受保护分支被拦截"; fi

# ── 12. 审计日志有记录 ──
if [ -s .git/gate-audit.log ]; then ok "审计日志已写入"; else no "审计日志为空"; fi

echo
printf '═══ 结果: \033[32m%d PASS\033[0m / \033[31m%d FAIL\033[0m ═══\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ] && exit 0 || exit 1