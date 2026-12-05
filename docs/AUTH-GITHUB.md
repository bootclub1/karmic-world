# GitHub 授权实操手册（设备码流程）

> 本文档解决一个具体问题：**本机 `gh` CLI 缺 `workflow` scope，导致无法推送 `.github/workflows/` 下的改动。**
> 解决方式是 GitHub OAuth Device Flow，可以用子 bot 脚本跑完整个流程。

## 1. 问题背景

`gh auth status` 显示当前 scope：
```
Token scopes: 'gist', 'read:org', 'repo'
```
缺 **`workflow`**。后果：任何推送里若包含 `.github/workflows/*.yml` 的新增或修改，都会被 GitHub 拒绝：
```
refusing to allow an OAuth App to create or update workflow
`.github/workflows/gate.yml` without `workflow` scope
```
这是**路径硬限制**，对 HTTPS push / SSH / contents API / Git Data API 四条通道全都生效，不是用法问题。唯一解法是给 token 补 `workflow` scope。

## 2. 用子 bot 补 scope（推荐，全脚本化）

### 步骤 1：拿到设备码

在本机运行（会进入等待状态，并在剪贴板里放好一次性码）：
```bash
gh auth refresh -h github.com -s workflow
```
输出形如：
```
! One-time code (ABCD-EFGH) copied to clipboard
Open this URL to continue in your web browser: https://github.com/login/device
```
记下那个 **8 位码**（`ABCD-EFGH`）。**此命令会阻塞等待授权完成**，另开一个终端做下一步。

### 步骤 2：子 bot 自动完成浏览器侧流程

```bash
aibot subbot auth --code ABCD-EFGH --note "为 karmic-world 开 workflow scope"
```

子 bot 会：
1. 打开 `https://github.com/login/device`
2. 处理「Verify Session → Continue as bootclub1」
3. 逐格填入 8 位码并逐格回读校验
4. 提交
5. 处理授权同意页（点 Authorize，这里会列出 `workflow` 权限）
6. 确认「Congratulations, you're all set!」

### 步骤 3：确认结果

步骤 2 成功、且步骤 1 的 `gh auth refresh` 进程返回后，验证：
```bash
gh auth status
# Token scopes 里应出现 'workflow'
```

### 步骤 4：继续推送

```bash
git push -u origin feat/xxx
```

## 3. 子 bot 会遇到的页面分支

| 页面状态 | 子 bot 行为 | 你需要做的 |
|---|---|---|
| `verify_session` | 自动点 Continue | 无 |
| `code_input` | 自动逐格填写+提交 | 无 |
| `consent` | 自动点 Authorize | 无（但请留意它展示的 scope 是否符合预期） |
| `success` | 成功返回 | 无 |
| `invalid_code` | 停下，报「码无效或已过期」 | 重新跑步骤 1 拿新码（码有时效，通常 15 分钟） |
| `slow_down` | 停下，报「被限流」 | 等几分钟再试 |
| `signed_out` | 停下，报「需登录」 | 先在浏览器里手动登录 GitHub，再重试 |

**注意**：子 bot 不持有账号密码。它假设浏览器已登录 `bootclub1`。若未登录，它会停下而不是尝试自动登录。

## 4. 纯手工兜底（子 bot 不可用时）

1. 跑 `gh auth refresh -h github.com -s workflow`，记下码和 URL
2. 浏览器打开 `https://github.com/login/device`
3. 若显示「Verify Session / Continue as X」→ 点 Continue
4. 在 8 个格子里依次输入 8 位码（连字符跳过）
5. 点 Continue
6. 若出现授权同意页，确认 scope 含 `workflow`，点 Authorize
7. 看到 `Congratulations, you're all set!` 即成功
8. 回到终端，步骤 1 的进程应已返回

## 5. 为什么改成了设备码而不是账号密码

更早的做法是在浏览器里用账号密码登录。这有两个问题：
- **密码要落盘/落剪贴板**，安全面更大
- **违反最小特权**：登录拿到的是一揽子会话，而设备码只授予你勾选的那几个 scope

设备码流程是 GitHub 官方为「无浏览器/CLI」场景设计的，天然适合脚本化，且 scope 可控。子 bot 因此**完全不接触密码**。

## 6. 安全提示

- 设备码一次性、短时效：`ABCD-EFGH` 泄露的风险窗口很小，但仍不要贴到公开渠道
- 子 bot 的写令牌是操作员在 CLI 显式授予的，TTL 5 分钟；跑完即焚
- 所有授权决策都会写进审计日志（`gate.audit` 事件），可追溯谁在何时批准了什么
- 授权完成后建议 `gh auth status` 复核一次 scope，确认没有多授
