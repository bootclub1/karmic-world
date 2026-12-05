# karmic-world · aibot

> 一个**可直接运行**的本地仓库智能体。不是框架、不是脚手架、不是 demo —— 配一个 API key 就能用。

[![CI](https://github.com/bootclub1/karmic-world/actions/workflows/gate.yml/badge.svg)](https://github.com/bootclub1/karmic-world/actions/workflows/gate.yml)
[![Node](https://img.shields.io/badge/node-%3E%3D18-brightgreen)](https://nodejs.org)
[![License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Dependencies](https://img.shields.io/badge/dependencies-0-success)](package.json)

---

## 这是什么

一个跑在你机器上的 AI 智能体（aibot）。给它一个任务，它自己决定调用哪些工具、读哪些文件、跑哪些命令，然后交回结果。

```
$ aibot run "看看 src/ 里哪个文件导入了 util/logger"

▶ search_text {"pattern":"logger.mjs"}
✓ search_text 42ms
▶ read_file {"path":"src/agent.mjs"}
✓ read_file 3ms

src/agent.mjs:18   导入 createLogger
src/cli.mjs:14     导入 createLogger / createPrettyLogger
src/tools/registry.mjs:22  通过构造参数注入，无直接导入
```

**核心特征：**

| 特征 | 说明 |
|---|---|
| **零依赖** | `dependencies` 是空对象。不装 node_modules 也能跑 |
| **工具沙箱** | 路径限制在允许根目录内，命令走白名单，拒绝符号链接逃逸 |
| **多 provider** | OpenAI / DeepSeek / Moonshot / Ollama / vLLM / Anthropic |
| **可审计** | 结构化日志 + 会话持久化 + 仓库门禁 |
| **可测试** | 75 项单元测试，覆盖沙箱攻击向量 |

---

## 快速开始

需要 Node.js ≥ 18（用内置 `fetch`，不引第三方 HTTP 库）。

```bash
git clone https://github.com/bootclub1/karmic-world.git
cd karmic-world
```

### 配置密钥

密钥**只能**通过环境变量注入 —— 写进配置文件会被直接拒绝加载。

```bash
# Linux / macOS / Git Bash
export AIBOT_API_KEY=sk-your-key-here

# Windows PowerShell
$env:AIBOT_API_KEY="sk-your-key-here"
```

### 检查环境

```bash
$ node src/cli.mjs doctor

环境自检：
  ✓ Node 版本          22.23.4
  ✓ 仓库根可定位        /path/to/karmic-world
  ✓ 配置文件           aibot.config.json 存在
  ✓ API 密钥           已设置（51 字符）
  ✓ fetch 可用         function
  ✓ 门禁已安装          .githooks/pre-commit
```

### 跑起来

```bash
# 单次执行
node src/cli.mjs run "统计 src/ 下每个文件的行数"

# 交互式多轮
node src/cli.mjs chat

# JSON 输出（脚本集成用）
node src/cli.mjs run "列出所有 mjs 文件" --json
```

---

## 命令一览

| 命令 | 作用 |
|---|---|
| `aibot run "<任务>"` | 单次执行，结果进 stdout，会话自动存档 |
| `aibot chat` | 交互多轮，`/exit` `/reset` `/tools` |
| `aibot tools` | 列出工具及参数 |
| `aibot config` | 显示生效配置（密钥脱敏） |
| `aibot sessions` | 列出历史会话 |
| `aibot resume <id> "<任务>"` | 恢复会话继续 |
| `aibot doctor` | 环境自检 |
| `aibot subbot doctor` | 浏览器子 bot 环境自检（bsk + 浏览器在线） |
| `aibot subbot auth --code XXXX-XXXX` | 纯脚本完成 GitHub 设备码授权（无需 LLM） |
| `aibot subbot runbook <file.json>` | 执行声明式网页剧本 |

**常用选项：** `--model` `--provider` `--max-turns` `--workspace` `--allow-shell` `--log-level` `--json`
浏览器相关：`--enable-browser` `--authorize-write <note>` `--bsk-bin <path>`

**退出码：** `0` 成功 ｜ `1` 运行失败 ｜ `2` 用法错误 ｜ `3` 配置错误

---

## 浏览器子 bot（子智能体）

主 Agent 之外的一个专用子 bot，用**脚本模拟手工网页操作**——例如 GitHub 设备码授权、登录态检查、固定表单流程。

```bash
# 环境自检
aibot subbot doctor

# 纯脚本跑完 GitHub 设备码授权（设备码来自 `gh auth refresh -s workflow`）
aibot subbot auth --code ABCD-EFGH --note "开 workflow scope"

# 主 Agent 也能用浏览器工具；写/提交动作需操作员显式授权
aibot run --enable-browser --authorize-write "批准设备授权" "用码 ABCD-EFGH 完成设备授权"
```

**为什么它比「模型随便点网页」可靠**：把已验证的步骤固化成剧本（状态机/声明式），而不是每步让模型临场决定点哪个元素。

**授权是真授权**：写/提交动作需要**一次性令牌**（绑定动作+目标+5 分钟 TTL，用后即焚），令牌由操作员在 CLI 授予，**模型无法自己签发**。Host 默认白名单仅 `github.com`。每个授权决策都写审计日志。

详见 [docs/SUBBOT.md](docs/SUBBOT.md)；卡住的 `workflow` scope 问题见 [docs/AUTH-GITHUB.md](docs/AUTH-GITHUB.md)。

---

## 工具清单

7 个内置工具，全部走沙箱：

| 工具 | 危险 | 作用 |
|---|---|---|
| `read_file` | | 读文本文件，带行号，支持 offset/limit 分段 |
| `write_file` | ⚠️ | 写文件，overwrite / append |
| `list_dir` | | 列目录，可选递归（深度上限 3） |
| `search_text` | | 正则搜索，返回 `文件:行号:内容` |
| `run_command` | ⚠️ | 白名单命令，不经 shell 解释 |
| `http_fetch` | | 抓 URL，HTML 自动转纯文本 |
| `now` | | 当前时间（模型没有内置时钟） |

详见 [docs/TOOLS.md](docs/TOOLS.md)。

---

## 安全模型

这个项目**假设模型的输出不可信**。它能生成 `../../etc/passwd`、`; rm -rf /`、指向外部的符号链接 —— 所有防线都针对这些。

```
模型输出 → 参数校验 → 路径沙箱 → 命令白名单 → 执行
                          ↓
                  resolve 消 .. → realpath 解链接 → 前缀匹配
```

**四道防线：**

1. **参数校验** — JSONSchema 严格匹配，`additionalProperties: false`
2. **路径沙箱** — `resolve` 消 `..` → `realpath` 解符号链接 → 前缀匹配（带分隔符，防 `ws-evil` 冒充 `ws`）
3. **命令白名单** — 只允许 24 个可执行文件，拒绝全部 shell 元字符
4. **预算硬限** — 轮次 + token 双上限，防死循环烧钱

**已测试的攻击向量：** 目录穿越、绝对路径逃逸、符号链接逃逸、空字节注入、UNC 路径、Windows 设备命名空间、前缀绕过、shell 元字符注入。

**已知局限：** TOCTOU 竞态、密钥正则只能抓常见前缀、本地 hooks 可被 `--no-verify` 绕过。完整威胁模型见 [docs/SECURITY.md](docs/SECURITY.md)。

---

## 仓库门禁

除了 agent 本身，这个仓库还有一套**自建门禁**，把「改历史 / 强推 / 密文入库 / 身份漂移」从事后追悔变成事前拦截。

```bash
bash .githooks/install.sh     # 安装（设 core.hooksPath）
bash .githooks/selftest.sh    # 自测 14 项
```

**三层防护：**

| 层 | 手段 | 能否绕过 |
|---|---|---|
| 本地 | `.githooks/` 六个检查点 | 能（`--no-verify`） |
| 远端 | 分支保护（禁强推/禁删/管理员受限） | **不能** |
| 远端 | CI 必需检查 + PR 流程 | **不能** |

章程见 [docs/GATE.md](docs/GATE.md)。

---

## 目录结构

```
karmic-world/
├── src/
│   ├── cli.mjs              CLI 入口与子命令
│   ├── agent.mjs            Agent 主循环（核心）
│   ├── config.mjs           配置加载与校验
│   ├── session-store.mjs    会话持久化
│   ├── llm/
│   │   └── provider.mjs     OpenAI / Anthropic 适配
│   ├── tools/
│   │   ├── registry.mjs     工具注册与 JSONSchema 校验
│   │   ├── sandbox.mjs      路径与命令沙箱
│   │   └── builtin.mjs      7 个内置工具
│   └── util/
│       ├── errors.mjs       错误码与断言
│       └── logger.mjs       结构化日志 + 脱敏
├── test/                    75 项单元测试
├── .githooks/               仓库门禁
├── docs/                    架构 / 工具 / 安全 / 门禁
└── aibot.config.json        可入库配置（不含密钥）
```

---

## 接其他模型

任何 OpenAI 兼容协议的服务，改 `baseUrl` + `model` 即可：

```bash
# DeepSeek
export AIBOT_PROVIDER=deepseek
export AIBOT_BASE_URL=https://api.deepseek.com/v1
export AIBOT_MODEL=deepseek-chat

# 本地 Ollama（零成本、数据不出机）
export AIBOT_PROVIDER=ollama
export AIBOT_BASE_URL=http://localhost:11434/v1
export AIBOT_MODEL=qwen2.5:7b
```

Anthropic 走单独适配层（协议差异较大）：

```bash
export AIBOT_PROVIDER=anthropic
export AIBOT_BASE_URL=https://api.anthropic.com
export AIBOT_MODEL=claude-sonnet-4-20250514
```

---

## 开发

```bash
npm test              # 133 项测试（Node 18/20/22 均通过）
npm run test:watch    # 监听模式
npm run lint:syntax   # 语法检查（src/ 全量，跨平台）
npm run smoke:subbot  # 子 bot 安全边界冒烟（不需浏览器）
npm run ci:matrix     # 跨版本矩阵：Node 18/20/22 × 语法/单测/E2E/冒烟
npm run ci            # 完整 CI：语法 + 测试 + 端到端 + 门禁
```

贡献前请读 [CONTRIBUTING.md](CONTRIBUTING.md)。提交信息遵循 [Conventional Commits](https://www.conventionalcommits.org/zh-hans/)。

---

## 文档

| 文档 | 内容 |
|---|---|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 架构、数据流、设计决策与取舍 |
| [docs/TOOLS.md](docs/TOOLS.md) | 工具协议规范与新增工具指南 |
| [docs/SECURITY.md](docs/SECURITY.md) | 威胁模型、防线分析、已知局限 |
| [docs/GATE.md](docs/GATE.md) | 仓库门禁章程与标准溯源 |
| [CHANGELOG.md](CHANGELOG.md) | 版本变更记录 |

---

## 许可

[MIT](LICENSE)
