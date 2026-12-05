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

## 八、变更记录

| 版本 | 日期 | 变更 |
|---|---|---|
| 1.0.0 | 2026-12-05 | 初版：5 关 + commit-msg + 审计 + 自测 12 项 |
