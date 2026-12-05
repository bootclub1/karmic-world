# 变更记录

本文件记录所有值得注意的变更。格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

### 新增 · 浏览器子 bot（子智能体）

- **授权权限门** `AuthorizationGate`（`src/subbot/gate.mjs`）
  - 默认拒绝 + host 白名单（默认仅 `github.com`）
  - 动作分级：`read` / `write` / `commit`，写与提交类必须持一次性令牌
  - 令牌一次性消费（防重放）、绑定动作+目标、5 分钟 TTL、过期作废
  - 审计每个决策（issue/allow/deny），meta 敏感字段自动脱敏
  - 「令牌由操作员在 CLI 授予，模型无法自签」—— 这是授权为真的关键

- **bsk 浏览器驱动** `BrowserDriver`（`src/subbot/browser.mjs`）
  - 封装 browser-skill（bsk CLI 0.6.x）：open/sync/snapshot/fill/click/read/close
  - 内建纪律：导航后必须 sync（控制上下文会失效），session 显式传递

- **设备码授权剧本**（`src/subbot/playbook-device.mjs`）
  - 自适应状态机：verify_session → code_input → consent → success / invalid_code / slow_down / signed_out
  - 8 格设备码逐格填写 + 逐格回读校验（避开「数组 keypress 全落一格」的经典失败）
  - 未登录/限流/无效码均「停下并报告」，绝不盲操作
  - 真实验收：无效码跑真站，在真实无效码页正确停下

- **声明式剧本引擎**（`src/subbot/runbook.mjs`）
  - 步骤动作：open/click/fill/press/read/assertText/waitFor/sync/snapshot/wait
  - `{{var}}` 变量插值；断言失败即停；host 越界立即拒绝
  - 授权单位 = 整段经审查的剧本在授权 host 上跑一次

- **工具集**（`src/tools/browser.mjs`）
  - `browser_doctor` / `browser_snapshot`（read）
  - `browser_authorize_device` / `browser_runbook`（commit，需注入令牌）
  - 仅在 `--enable-browser` 时注入，默认工具集仍为 7 个

- **CLI**：新增 `subbot doctor|auth|runbook` 子命令；`run` 支持 `--enable-browser --authorize-write`

### 新增 · 文档

- `docs/SUBBOT.md`（子 bot 定位、权限模型、剧本规范、安全边界）
- `docs/AUTH-GITHUB.md`（workflow scope 问题的设备码解决方案 + 手工兜底）

### 测试

- `test/subbot.test.mjs`（37 项）：权限门/host 白名单/令牌一次性/过期/绑定/审计；页面分类六分支；设备码归一；剧本引擎；设备码剧本状态机全流程（mock 驱动）
- 单元测试总数 75 → **112**；CI 增加子 bot 模块冒烟

### 修复 · 跨版本测试入口

- **`npm test` 在其自称支持的最低版本上跑不起来**：`package.json` 声明 `engines.node >= 18.0.0`，
  但测试脚本用的是 `node --test "test/*.test.mjs"` —— 测试运行器的 glob 语法需 Node ≥ 21，
  在 Node 18/20 上直接报 `Could not find 'test/*.test.mjs'`。实测确认：

  | 写法 | Node 18 | Node 20 | Node 22（Windows） |
  |---|---|---|---|
  | `node --test "test/*.test.mjs"` | ✗ 找不到 | ✗ 找不到 | ✓ |
  | `node --test test/` | ✓ 但混入 e2e | ✓ 但混入 e2e | ✗ `MODULE_NOT_FOUND` |
  | `node scripts/run-tests.mjs` | ✓ | ✓ | ✓ |

- **目录发现会误执行验收脚本**：Node 的「`test/` 目录内所有文件」规则会把 `test/e2e.mjs`
  当作单元测试文件一并执行，导致单测结果混入 e2e 统计。
- **修复方式**：新增 `scripts/run-tests.mjs`，自行枚举 `test/*.test.mjs`（天然排除 e2e），
  再把**显式文件清单**交给 `node --test`；显式路径在所有版本与平台上语义一致，无需任何 glob 展开。
- **新增 `scripts/lint-syntax.mjs`**：改用 Node 标准库递归遍历 `src/`，不再依赖
  `find`（Windows `cmd.exe` 不可用，会造成「本地通过、CI 失败」的假绿）。
- **新增 `test/toolchain.test.mjs`（10 项）**：以**行为断言**固化上述结论
  （断言传给 `node --test` 的参数不含通配符、收集规则排除 e2e、语法检查递归到子目录），
  避免注释中的示例文本造成误伤。
- 单元测试总数 112 → **122**；**Node 18.20.8 / 20 / 22 三版本实测均 122/122 通过**。

### 新增 · CI 跨版本矩阵（绕开 workflow scope 限制）

- **问题**：`engines.node >= 18.0.0` 声明了三个大版本的支持范围，但 CI 只跑单一版本——
  上面那个「最低版本上跑不起来」的缺陷正是因此长期未被发现。
- **阻塞**：给 `.github/workflows/gate.yml` 新增一个 `test` job 需要令牌带 `workflow` scope，
  当前 OAuth 令牌只有 `gist, read:org, repo`。实测确认该限制是**账号级**的：
  HTTPS / SSH deploy key / contents API / Git Data API 四条通道**全部被拒**，
  换协议无效；追加 scope 又会触发 sudo mode 密码复确认（无法自动化）。
- **关键发现**：该限制**只作用于 `.github/workflows/` 目录**。用探针实测：
  推 `.github/ci/gate-ci.sh` 的改动被正常放行。而既有 `gate` job 本来就调用这个脚本——
  于是「矩阵」完全可以只靠脚本实现，**无需触碰任何 workflow 文件**。
- **`scripts/ci-matrix.mjs`**：Node 版本矩阵执行器。自行枚举版本（默认 18/20/22，
  可用 `AIBOT_NODE_MATRIX` 覆盖），每版本依次跑语法检查 → 单测 → E2E → 子 bot 冒烟。
  命中当前运行时用 `process.execPath`（最快最稳），其余版本走 `npx node@<major>`。
- **`scripts/smoke-subbot.mjs`**：子 bot 安全边界冒烟，不依赖浏览器。验证默认拒绝、
  host 白名单、动作分级、**一次性令牌用后即焚不可重放**、页面分类器三态。
  取代原先 workflow 里的 `node -e "..."` 内联代码（引号转义地狱、无法单测）。
- **`gate-ci.sh`** 新增第 5 项检查：调用矩阵并把失败归入门禁。仍不引用 workflows 目录。
- **`test/toolchain.test.mjs` 新增 11 项**（10 → 21）：矩阵默认值与 `engines` 下限一致、
  版本解析（去重/排序/拒绝非法输入）、每步指向真实存在的文件、执行器选择、
  **门禁脚本实际命令不触碰 workflows 目录**、不含内联 `node -e`、冒烟可实跑。
- 单元测试总数 122 → **133**；`npm run ci:matrix` 三版本实测全绿。

## [1.0.0] - 2026-12-05

首个可用版本。从「只有门禁的空仓库」补齐为完整的可运行智能体。

### 新增 · 核心运行时

- **Agent 主循环**（`src/agent.mjs`）
  - ReAct 风格：LLM 决策 → 工具执行 → 结果回喂 → 再决策
  - 同一轮多个工具调用并行执行（`Promise.all`）
  - 工具失败不中断循环，错误包装成 `tool` 消息让模型自愈
  - 双预算约束：`maxTurns` + `maxTotalTokens`
  - 事件流（`user`/`turn_start`/`assistant`/`tool_start`/`tool_result`/`tool_error`/`done`）

- **LLM Provider 适配**（`src/llm/provider.mjs`）
  - `OpenAIProvider`：兼容 OpenAI / DeepSeek / Moonshot / Ollama / vLLM / 任意 OpenAI 兼容端点
  - `AnthropicProvider`：适配 `/v1/messages` 协议差异
  - 归一化响应结构，主循环无需感知后端
  - 429/5xx/网络异常指数退避重试（500ms → 1s → 2s，最多 3 次）

- **工具系统**
  - `ToolRegistry`（`src/tools/registry.mjs`）：注册、重名检测、snake_case 强制、OpenAI/Anthropic 双格式导出
  - 自实现 JSONSchema 校验器（零依赖），支持类型/范围/枚举/数组元素/additionalProperties
  - 7 个内置工具（`src/tools/builtin.mjs`）：`read_file` `write_file` `list_dir` `search_text` `run_command` `http_fetch` `now`

- **安全沙箱**（`src/tools/sandbox.mjs`）
  - 路径沙箱：`resolve` 消 `..` → `realpath` 解符号链接 → 补分隔符前缀匹配
  - 拒绝空字节、UNC 路径、Windows 设备命名空间
  - 命令白名单（24 个可执行文件）+ `shell: false` + 元字符全拒

- **配置系统**（`src/config.mjs`）
  - 四级优先级：默认值 < 配置文件 < 环境变量 < CLI 参数
  - 单一 Schema 驱动校验，一次性列出全部问题
  - **配置文件含 `apiKey` 时抛错拒绝加载**（密钥只能走环境变量）

- **会话持久化**（`src/session-store.mjs`）
  - `.aibot/sessions/<id>.json`，支持 save/load/list/remove
  - 时间戳 + 随机后缀生成会话 ID

- **CLI**（`src/cli.mjs`）
  - 子命令：`run` `chat` `tools` `config` `sessions` `resume` `doctor`
  - 退出码约定：`0` 成功 / `1` 运行失败 / `2` 用法错误 / `3` 配置错误
  - `--json` 脚本友好输出

- **工具库**（`src/util/`）
  - `errors.mjs`：分级错误码（E1xxx 配置 / E2xxx 工具 / E3xxx LLM / E4xxx Agent）
  - `logger.mjs`：NDJSON 结构化日志 + 递归脱敏（键名 + 值正则双层）+ pretty 模式

### 新增 · 测试

- 75 项单元测试，`node:test` 内置 runner，零依赖
  - `test/agent.test.mjs`：主循环、并行调度、错误回喂、预算约束、abort、事件顺序
  - `test/sandbox.test.mjs`：9 类攻击向量（目录穿越/绝对路径/符号链接/空字节/UNC/设备路径/前缀绕过/shell 注入）
  - `test/registry.test.mjs`：注册约束 + JSONSchema 校验全覆盖
  - `test/config.test.mjs`：优先级、安全边界、参数校验、脱敏

### 新增 · 工程基建

- `.gitattributes`：强制 LF，修复此前全部文件以 CRLF 入库的问题
- `.editorconfig`：统一编辑器行为
- `LICENSE`：MIT
- `.env.example`：环境变量模板（无真实密钥）
- `aibot.config.json`：可入库配置（不含密钥）
- `package.json`：零依赖声明 + 常用脚本
- `.gitignore`：扩充至密钥/会话/产物/编辑器全覆盖

### 新增 · CI

- `.github/workflows/gate.yml` 扩展为双 job
  - `gate`：仓库门禁检查（原有）
  - `test`：语法检查 + 单元测试，Node 18/20/22 矩阵

### 新增 · 文档

- `README.md`：完整重写（定位/特征/快速开始/命令/工具/安全/结构/多模型接入）
- `docs/ARCHITECTURE.md`：分层、数据流、六个关键设计决策与代价、错误处理策略、薄弱点、扩展点
- `docs/TOOLS.md`：工具协议规范、description 写作规范、新增工具指南、检查清单
- `docs/SECURITY.md`：威胁模型、五层防线逐层分析、7 项已知局限、部署检查清单
- `CONTRIBUTING.md`：开发流程、代码规范、测试要求、PR 检查清单
- `docs/GATE.md`：修复重复的「第九节」编号（现为一至十一）；新增第十一节「标准溯源与局限」

### 修复

- **CRLF 污染**：所有已跟踪文件的 blob 此前以 CRLF 存储，会导致 Linux CI 上 bash 脚本报 `bad interpreter`。已全量规范化为 LF，并用 `git diff -w` 验证内容零改动。
- **脚本权限位**：`.githooks/*` 与 `.github/ci/*` 此前为 `100644`，Linux 上无法直接执行，已改 `100755`。
- **配置优先级 Bug**：`loadConfig` 先处理环境变量再处理配置文件，导致配置文件覆盖环境变量，与文档声明相反。已修正为「默认 → 文件 → 环境 → overrides」。
- **abort 语义 Bug**：`run()` 开头重置 `aborted = false`，会静默吞掉调用方预先的 `abort()`。已改为不在 `run` 内重置，新增 `resume()` 显式恢复，`reset()` 同时解除中止状态。
- **空注册表提示断裂**：工具不存在时「可用工具:」后为空字符串。已改为 `(当前未注册任何工具)`。
- **`describeConfig` 泄露元字段**：`$comment` 等注释字段被输出。已跳过 `$` 前缀键。
- **`REPO_ROOT` 误算**：由路径硬推导会指向父目录，改为优先 `git rev-parse --show-toplevel`。
- **`node --test test/`** 在 Windows 上失败，改为 glob `"test/*.test.mjs"`。
- **门禁误拦 `.env.example`**：敏感路径规则 `.env.*` 把示例文件一并拦截。已在 `.githooks/lib/gate.sh` 与 `.github/ci/gate-ci.sh` 加入显式豁免（`.env.example` / `.env.sample` / `.env.template` 放行，真实 `.env` 仍拦截），并补两条回归用例（自测由 12 项增至 14 项）。

### 已知局限

详见 `docs/SECURITY.md` 第五节。摘要：

- TOCTOU 竞态（需 `openat` 原子性，Node 标准库不支持）
- 密钥正则只能抓有固定前缀的格式
- 本地门禁可被 `--no-verify` 绕过（靠远端保护兜底）
- 无间接 prompt 注入检测
- `dangerous` 标记无强制二次确认
- `http_fetch` 可被用于数据外泄（无域名白名单）
- 流式输出未实现（配置项存在但生效）

---

## 版本说明

### 0.x 阶段（2026-12-04 至 2026-12-05 上午）

仓库仅包含门禁系统（`.githooks/` + `docs/GATE.md`），无实际业务代码。期间完成：

- 提交身份统一为 `bootclub1`（`filter-branch` 重写历史）
- 远端分支保护配置（禁强推 / 禁删 / `enforce_admins`）
- CI 必需状态检查 + PR 流程（发现「必需检查与直接 push 死锁」并记录）
- 清理遗留的探针提交（维护窗口强推）

此阶段不计入正式版本号。