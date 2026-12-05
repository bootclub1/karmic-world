# 浏览器子 bot（Browser Authorizer Subbot）

> 一个「受限、可脚本化、可审计」的浏览器自动化子智能体。
> 它把「人手动在网页上点几下」变成可版本化、可审查、可复现的脚本。

## 1. 它是什么，不是什么

**是**：主 Agent 之外的一个专用子 bot，拥有**一套受限的浏览器工具**和**确定性剧本**，专门处理「需要真实浏览器交互」的重复性任务——例如 GitHub 设备码授权、跨站点登录态检查、固定的表单提交流程。

**不是**：
- 不是「给模型开一个浏览器随便点」——那不可控也不可审计
- 不是绕过授权的后门——所有写/提交动作都要一次性令牌
- 不是黑盒——每步都发事件、写审计，失败即停

设计动机来自一个真实教训：用模型临时决定「点哪个元素」在网页上极不稳定（选择器猜错、上下文失效、点进错误页面）。把已验证的步骤固化成剧本，比每次让模型临场发挥可靠一个数量级。

## 2. 三层结构

```
┌─────────────────────────────────────────────┐
│  主 Agent（编排层）                            │
│    · 决定「要不要用浏览器」                    │
│    · 通过 browser_* 工具调用子 bot             │
└───────────────┬─────────────────────────────┘
                │ 一次性写令牌（由操作员在 CLI 授予）
┌───────────────▼─────────────────────────────┐
│  子 bot（BrowserAuthorizerSubbot）            │
│    · AuthorizationGate  权限门：谁能做什么      │
│    · BrowserDriver      bsk 封装：怎么做        │
│    · Playbook/Runbook   剧本：按什么步骤做      │
└───────────────┬─────────────────────────────┘
                │ bsk CLI（browser-skill）
┌───────────────▼─────────────────────────────┐
│  真实浏览器（Chrome / Edge，经 bsk 扩展）       │
└─────────────────────────────────────────────┘
```

## 3. 权限模型（核心）

「授权」不是布尔开关，而是**一次性、绑定动作、绑定目标、限时、可审计**的凭证。

| 动作级别 | 例子 | 需要令牌 |
|---|---|---|
| `read` | open、snapshot、doctor | 否（仅校验 host 白名单） |
| `write` | fill、click、press | **是** |
| `commit` | authorize（完整授权流程）、runbook | **是** |

**令牌的三个硬约束**：
1. **一次性**：消费即焚，防重放
2. **绑定**：只对该 `action` + 该 `target`（host/path）有效
3. **限时**：默认 5 分钟 TTL，过期作废

**令牌从哪来？** 这是「真授权」的关键——令牌**不从模型参数来**：

- `aibot subbot auth --code XXXX` —— 操作员敲这条命令，本身就是授权动作
- `aibot run --enable-browser --authorize-write "用途" "<任务>"` —— 操作员显式传 `--authorize-write` 才注入写令牌

模型无法自己签发令牌。无论提示词怎么诱导，它只能用「人在启动这一刻授予的那一张令牌」。

**Host 白名单**：默认只允许 `github.com` / `www.github.com`。任何步骤试图访问白名单外的主机，立即拒绝并停止。

**审计**：每个决策（`issue` / `allow` / `deny`）都写结构化日志，meta 里的 token/password 等字段自动脱敏。

## 4. 剧本（Playbook）规范

### 4.1 设备码授权剧本（内置，自适应状态机）

`src/subbot/playbook-device.mjs`。它不是线性脚本，而是「执行一步 → 同步页面 → 分类 → 决定下一步」的状态机，能自适应真实页面的分叉：

```
判页 → verify_session  → 点 Continue as <user>
     → code_input      → 逐格填 8 位码，每格回读校验 → 提交
     → consent         → 点 Authorize（授予 scope）
     → success         → 完成
     → invalid_code    → 停止（码无效/过期）
     → slow_down       → 停止（被限流）
     → signed_out      → 停止（需人工登录，子 bot 不持登录凭据）
     → unknown×2       → 停止（不盲操作）
```

关键工程细节（都是踩坑得来，写进代码不再犯）：
- **8 格输入框**是 `#user-code-0..3` + `#user-code-5..8`（`#user-code-4` 是隐藏的 `-` 分隔符）。数组式 keypress 会把字符全灌进同一格，正确做法是**逐格 fill 单个字符 + 逐格回读校验**。
- **导航后必须 sync**：bsk 的控制上下文在页面跳转后失效，不 sync 直接操作会报「control context no longer belongs」。
- **提交按钮**是 `input[type=submit][value=Continue]`，不是 `button`。

### 4.2 自定义剧本（声明式引擎）

`src/subbot/runbook.mjs`。任何重复网页流程都能写成 JSON 步骤数组：

```json
{
  "targetHost": "github.com",
  "params": { "code": "ABCD-EFGH" },
  "steps": [
    { "action": "open", "url": "https://github.com/login/device" },
    { "action": "click", "selector": "form input[type=\"submit\"]" },
    { "action": "fill", "selector": "#user-code-0", "value": "{{code}}" },
    { "action": "assertText", "contains": ["Verify Session"] },
    { "action": "read", "selector": "#some-field", "save": "v1" },
    { "action": "waitFor", "selector": "#done", "state": "visible", "timeoutMs": 10000 }
  ]
}
```

支持的动作用见 `src/subbot/runbook.mjs` 文件头。字符串里的 `{{var}}` 会用 `params`（及运行时 `read` 的 `save`）插值。

**为什么剧本是安全的**：剧本是静态的、经人工审查的产物。授权单位是「整段剧本在某 host 上跑一次」，而不是每个按键。这样既避免「逐键审批」的不可用，又保证脚本不会在运行时变成任意点击——因为它只能执行写死的步骤。

执行：`aibot subbot runbook my-flow.json`

## 5. 命令

```bash
# 环境自检（bsk 可执行 + 浏览器在线）
aibot subbot doctor

# 纯脚本完成 GitHub 设备码授权（不需要 LLM）
aibot subbot auth --code ABCD-EFGH --note "为 karmic-world 开 workflow scope"

# 执行自定义声明式剧本
aibot subbot runbook flows/check-login.json

# 让主 Agent 也能用浏览器工具（读类默认可用，写类需 --authorize-write）
aibot run --enable-browser "检查 github.com 当前是否已登录"
aibot run --enable-browser --authorize-write "批准设备授权" "用码 ABCD-EFGH 完成设备授权"
```

## 6. 安全边界（如实列出）

| 能防 | 不能防 |
|---|---|
| 模型自行签发写令牌 | 已获得本机操作权的人（等同操作员） |
| 操作白名单外的站点 | 浏览器扩展本身被投毒 |
| 令牌重放 | 剧本自身逻辑写错（需人审查剧本） |
| 误操作不可审计 | 网络中间人篡改页面（依赖 bsk/浏览器） |
| 未登录时盲目尝试登录 | 已登录账号下的权限滥用（受 GitHub 侧保护约束） |

子 bot **不持有任何账号密码**。它只在「浏览器已登录」的前提下操作；检测到需要登录就停下，交回人工。

## 7. 测试

`test/subbot.test.mjs`（37 项）覆盖：权限门默认拒绝/host 白名单/令牌一次性/过期/动作与目标绑定/审计脱敏；页面分类六分支；设备码归一；剧本引擎插值与断言；设备码剧本状态机全流程（用 mock 驱动，无需真实浏览器）。

真实验收：用无效码跑真实剧本，应在真实无效码页正确停下并报告（见 CHANGELOG）。
