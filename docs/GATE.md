# GATE · 仓库门禁章程

> 版本 1.0.0 ｜ 适用范围：本仓库所有提交与推送
> 设计目标：把「改历史 / 强推 / 密文入库 / 身份漂移」这类高风险操作，从**事后追悔**变成**事前拦截 + 全程审计**。

## 一、为什么要有门禁

本仓库在 2026-12-05 发生过一次历史重写（`filter-branch` 刷作者 + `--force-with-lease` 覆盖远端 + 删除回滚点）。这类操作合法但危险：一旦误判，远端历史不可逆。门禁把这套判断固化成**机器可执行规则**，不依赖人的记性。

## 二、五道关卡

| # | 关卡 | 触发时机 | 拦截条件 |
|---|---|---|---|
| 1 | **身份白名单** | `pre-commit` / `pre-push` | `user.name` ≠ `bootclub1` 或 `user.email` ≠ `cms10010@qq.com`；待推提交含非白名单作者 |
| 2 | **敏感路径** | `pre-commit` | `.workbuddy/`、`.env*`、`*.pem/key/p12/pfx/jks/kdbx`、`id_rsa*`、`*credential*`、`*secret*`、`*/secrets/*` |
| 3 | **密钥指纹** | `pre-commit` | 暂存内容命中 `ghp_/github_pat_/AKIA/xox*/sk-/AIza` 或 `PRIVATE KEY` 头 |
| 4 | **体积上限** | `pre-commit` | 单文件 > 5 MB（可调） |
| 5 | **推送审批** | `pre-push` | 强推受保护分支（`main`/`master`）、删除受保护分支 |

外加 `commit-msg` 关卡：**Conventional Commits** 格式 + 首行 ≤ 72 字符。

## 三、审批放行（唯一合法绕过方式）

强推受保护分支时，门禁要求一个显式令牌：

```bash
GATE_APPROVE_FORCE_PUSH=main git push --force-with-lease origin main
```

- 令牌只对**当次命令**有效，不落配置、不持久化
- 每次放行都会写审计日志，标记为 `APPROVED`
- 分支名必须精确匹配（`main` 不能放行 `master`）

## 四、审计日志

位置：`.git/gate-audit.log`（不入库）。格式：

```
2026-12-05T14:10:33+0800 | PASS   | user=bootclub1 | branch=main | pre-commit | 暂存区检查通过
2026-12-05T14:12:01+0800 | BLOCK  | user=bootclub1 | branch=main | pre-commit | 敏感路径：secrets/token.txt
2026-12-05T14:15:44+0800 | APPROVED | user=bootclub1 | branch=main | force-push main (abc1234 -> def5678)
```

查看最近拦截记录：
```bash
grep BLOCK .git/gate-audit.log | tail -20
```

## 五、配置文件

`.githooks/gate.conf` —— 改这个文件即改变门禁行为（无需改代码）：

```bash
GATE_IDENTITY_NAME="bootclub1"
GATE_IDENTITY_EMAIL="cms10010@qq.com"
GATE_PROTECTED_BRANCHES="main master"
GATE_MAX_FILE_MB=5
GATE_COMMIT_TYPES="feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert"
GATE_COMMIT_SUBJECT_MAX=72
```

## 六、运维命令

```bash
bash .githooks/install.sh              # 安装（设 core.hooksPath=.githooks）
bash .githooks/install.sh --status     # 查看状态
bash .githooks/install.sh --uninstall  # 卸载
bash .githooks/selftest.sh             # 自测 12 项（沙箱内跑，不污染仓库）
```

## 七、边界与未覆盖项

如实说明局限，避免误以为门禁是万能的：

1. **`--no-verify` 可绕过** —— git 原生行为，门禁无法阻止。但审计日志会缺记录，异常可被察觉。真正的护栏是**REMOTE 侧分支保护**（见下）。
2. **仅覆盖客户端** —— 网页端操作、API 直推绕过本地 hooks。建议在 GitHub 开启 `main` 分支保护（Require PR + 禁止 force push）。
3. **密钥指纹是正则近似** —— 只能抓常见前缀，无法保证零漏报。**真正的防线是 `.gitignore` + 不把密钥写到工作树**。
4. **体积检查只查暂存文件大小** —— 不扫描历史已有的大文件。

### 建议的服务端加固（需你在 GitHub 网页操作）
- Settings → Branches → 保护 `main`：Require PR before merging、Do not allow force pushes、Do not allow deletions
- 这一步做了之后，即使本地 `--no-verify` 也推不上去，门禁才算真正闭环。

### ✅ 服务端加固已完成（2026-12-05，经 REST API 写入）

`main` 分支保护当前生效配置：

| 设置项 | 值 | 含义 |
|---|---|---|
| `enforce_admins` | **true** | **管理员同样受限**，这是关键——否则 owner 可绕过全部保护 |
| `allow_force_pushes` | **false** | 禁止强推 |
| `allow_deletions` | **false** | 禁止删除分支 |
| `required_pull_request_reviews` | null（未要求） | 单人仓库不设 PR 流程，避免日常推送被卡 |
| `required_status_checks` | null（未要求） | 未接 CI |

**远端实测（绕过本地门禁 `--no-verify` 直接推）**：

```
remote: error: GH006: Protected branch update failed for refs/heads/main.
remote: - Cannot force-push to this branch
 ! [remote rejected] main -> main (protected branch hook declined)
```

即：本地门禁可被 `--no-verify` 绕过，**远端保护不可绕过**。两层叠加才是闭环。

复验命令：
```bash
gh api repos/bootclub1/karmic-world/branches/main/protection \
  --jq '{enforce_admins:.enforce_admins.enabled, allow_force_pushes:.allow_force_pushes.enabled, allow_deletions:.allow_deletions.enabled}'
```

> 维护提示：确需强推（如历史重写）时，须先用 PUT 整包把 `allow_force_pushes` 临时设为 `true`，操作完**立刻改回 `false`**。2026-12-05 清理探针提交时执行过一次该窗口流程，已完成并复验恢复。

## 八、CI 必需状态检查（2026-12-05 补齐）

### 为什么必须配合 PR 流程

开启 `required_status_checks` 后，**直接 `git push` 到 `main` 会被永久拒绝**，即使提交完全合规：

```
remote: error: GH006: Protected branch update failed for refs/heads/main.
remote: - Required status check "gate" is expected.
```

原因是 GitHub 的固有设计：新提交在推上去之前不存在对应的检查状态，服务端只能判定「检查缺失」。`strict: true/false` 都不影响这个行为（已实测两者均被拒）。**这不是配置错误，是必需检查只能通过 PR 生效。**

### 最终配置

```json
{
  "required_status_checks": { "strict": true, "contexts": ["gate"] },
  "enforce_admins": true,
  "required_pull_request_reviews": { "required_approving_review_count": 0, "dismiss_stale_reviews": true },
  "allow_force_pushes": false,
  "allow_deletions": false
}
```

- 审批数设为 **0**：单人仓库可自己合并，不必找第二个人
- `enforce_admins: true`：管理员也要走 PR，否则保护形同虚设

### 日常协作流程

```bash
git checkout -b <type>/<short-desc>
git commit -m "feat(scope): ..."
git push -u origin <branch>
gh pr create --fill
gh pr checks --watch          # 等 gate 通过
gh pr merge --merge --delete-branch
```

### 实测验证（真实 PR #1）

| 场景 | 结果 |
|---|---|
| 直接 `git push` 到 main（合规提交） | **REJECTED** `Required status check "gate" is expected` |
| 推送分支 | PASS |
| PR 上 CI 运行 | `gate` **pass**，9 秒 |
| 合并 PR | PASS，`5ba0f88..47c05c5` |

### 三层防护汇总

| 层 | 手段 | 能否绕过 | 作用 |
|---|---|---|---|
| 本地 | `.githooks/` | 能（`--no-verify`） | 及时反馈，省一次往返 |
| 远端 | 分支保护（禁强推/禁删/管理员受限） | **不能** | 保护历史不可变 |
| 远端 | CI 必需检查 + PR 流程 | **不能** | 拦截内容违规 |

## 九、变更记录

| 版本 | 日期 | 变更 |
|---|---|---|
| 1.0.0 | 2026-12-05 | 初版：5 关 + commit-msg + 审计 + 自测 12 项 |
| 1.1.0 | 2026-12-05 | 补齐 CI 必需状态检查；确认必需检查必须配合 PR 流程，直接 push 会死锁 |

## 九、实测验证记录（2026-12-05）

自测 12/12 全通过（`.githooks/selftest.sh`，mktemp 沙箱内进行）。此外在**真实仓库**做了端到端验证：

| 场景 | 命令 | 实测结果 |
|---|---|---|
| 合规提交 | `git commit -m "feat(gate): ..."` | PASS，实际生成 `3997fc3` |
| 非规范提交信息 | `git commit -m "随便写个说明"` | **BLOCKED** `exit=1` |
| 敏感路径入库 | `git add -f .env` | **BLOCKED** `exit=1` |
| 快进推送 | `git push origin main` | PASS，`62fb4ae..3997fc3` |
| 强推受保护分支（无审批） | `git push --force origin main` | **BLOCKED** `exit=1` |
| 强推受保护分支（带审批） | `GATE_APPROVE_FORCE_PUSH=main git push --force-with-lease ...` | **APPROVED**，`exit=0` |

审计日志 `.git/gate-audit.log` 已完整记录 PASS / BLOCK / APPROVED 三类事件，含时间戳、操作人、分支、原因。

### 一个已知的语义陷阱（本次实测踩到）

「NOT 快进」不等于「`--force`」。`git reset --hard HEAD~1` 后再提交，若基线恰好等于远端 HEAD，则仍是**快进**推送，门禁按设计放行。构造真正的分叉必须让本地与远端**各自前进**（如：远端有 A→B，本地退到 A 后提交 C）。验证强推拦截时请按此构造，否则会误以为门禁失效。
