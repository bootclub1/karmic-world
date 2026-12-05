# 贡献指南

## 环境准备

```bash
git clone https://github.com/bootclub1/karmic-world.git
cd karmic-world
bash .githooks/install.sh   # 安装仓库门禁
node --version              # 需 >= 18
```

**不需要 `npm install`** —— 本项目零依赖。

## 开发流程

```bash
# 1. 建分支
git checkout -b feat/your-feature

# 2. 写代码 + 写测试

# 3. 本地验证
npm run ci        # 语法检查 + 测试 + 门禁自测

# 4. 提交（必须符合 Conventional Commits）
git commit -m "feat(tools): add count_lines tool"

# 5. 推送并开 PR
git push -u origin feat/your-feature
gh pr create --fill
```

**注意：不能直接 push 到 `main`。** 远端已开分支保护 + 必需状态检查，必须走 PR。

## 提交信息规范

遵循 [Conventional Commits](https://www.conventionalcommits.org/zh-hans/)：

```
<type>(<scope>): <subject>
```

**类型：** `feat` `fix` `docs` `style` `refactor` `perf` `test` `build` `ci` `chore` `revert`

**约束：**
- 首行 ≤ 72 字符（门禁强制）
- 冒号后必须有空格
- 用祈使句，不加句号

```
✅ feat(agent): 支持并行工具执行
✅ fix(config): 修正环境变量优先级
✅ docs(readme): 补充 Ollama 配置示例

❌ 更新代码
❌ fix bug.
❌ feat: 加了很多东西还改了配置（一次只做一件事）
```

## 代码规范

### 必须遵守

- **零依赖** —— 新依赖需充分理由，优先用标准库实现
- **ESM + `.mjs`** —— 不用 CommonJS
- **文件行尾 LF** —— `.gitattributes` 已强制
- **错误用 `AibotError`** —— 带错误码，不用裸 `throw new Error`
- **路径必须过沙箱** —— 任何涉及文件 IO 的工具都要调 `resolveSafePath`
- **中文注释** —— 解释「为什么」，不是「是什么」

### 命名

| 对象 | 风格 | 示例 |
|---|---|---|
| 工具名 | snake_case | `read_file` |
| 变量/函数 | camelCase | `resolveSafePath` |
| 类 | PascalCase | `ToolRegistry` |
| 常量 | UPPER_SNAKE | `DEFAULT_OUTPUT_LIMIT` |
| 错误码 | `E` + 4位 | `E2001` |

## 测试要求

**新增功能必须带测试。** 提交 PR 前 `npm test` 必须全绿。

### 覆盖要求

| 改动类型 | 最低要求 |
|---|---|
| 新增工具 | 正常调用 + 参数校验失败 + 路径越界被拒 |
| 新增 provider | 响应解析 + 错误响应处理 |
| 修改沙箱 | 攻击向量用例必须全部仍通过 |
| 修复 bug | 复现该 bug 的回归用例 |

### 测试风格

```js
test('描述具体行为，不描述实现', async () => {
  // Arrange
  const { agent } = makeAgent([{ content: 'x' }]);
  // Act
  const r = await agent.run('t');
  // Assert
  assert.equal(r.text, 'x');
});
```

用 `node:test` + `node:assert/strict`，不引测试框架。

## 门禁说明

提交时 `.githooks/` 会检查六项：

1. 身份白名单（`bootclub1 <cms10010@qq.com>`）
2. 敏感路径（`.env`、`*.pem`、`id_rsa*` 等）
3. 密钥指纹（`ghp_`、`AKIA`、`sk-` 等）
4. 体积上限（单文件 5 MB）
5. 提交信息格式
6. 强推/删保护分支需审批令牌

**不要用 `--no-verify` 绕过。** 本地能绕，远端 CI 和分支保护绕不过，PR 会被拒。被拦说明有真问题，修掉它。

## 文档要求

| 改动 | 需更新的文档 |
|---|---|
| 新增工具 | `docs/TOOLS.md` 第六节表格 |
| 新增配置项 | `README.md` + `.env.example` + `aibot.config.json` |
| 新增错误码 | `docs/ARCHITECTURE.md` 第四节 |
| 架构调整 | `docs/ARCHITECTURE.md` |
| 安全相关 | `docs/SECURITY.md` |

## PR 检查清单

- [ ] `npm run ci` 全部通过
- [ ] 提交信息符合 Conventional Commits
- [ ] 新增功能有对应测试
- [ ] 涉及 IO 的代码过了沙箱
- [ ] 相关文档已更新
- [ ] 没有提交密钥、`.env`、`.aibot/`
- [ ] 提交历史干净（没有 "wip"、"fix typo" 这类噪音提交）

## 报告问题

Issue 请包含：

1. 复现步骤
2. 实际行为 vs 期望行为
3. Node 版本、操作系统
4. `aibot doctor` 输出
5. 相关日志（**注意先脱敏**）

安全问题不要开公开 issue，直接联系维护者。见 [docs/SECURITY.md](docs/SECURITY.md)。