# 工具协议规范

> 工具是 agent 与外部世界唯一的交互通道。这个文件定义协议契约，
> 以及新增工具时必须遵守的约束。

## 一、协议结构

工具是一个普通对象：

```js
{
  name: 'read_file',                    // 必填，snake_case，全局唯一
  description: '读取工作区内的文本文件…',  // 必填，给模型看
  parameters: {                          // 必填，JSONSchema (draft-07 子集)
    type: 'object',
    properties: { path: { type: 'string', description: '…' } },
    required: ['path'],
    additionalProperties: false,
  },
  handler: async (args, ctx) => 'string', // 必填，返回 string 或可 JSON 序列化对象
  dangerous: true,                       // 可选，标记需谨慎的工具
}
```

## 二、description 的写作规范

**description 是工具契约的一部分，不是注释。** 它决定模型能否正确调用。

必须回答三个问题：

1. **什么时候用** —— 明确触发场景
2. **什么时候不用** —— 指向替代工具，避免误用
3. **关键约束** —— 单位、上限、格式要求

对比：

```
❌ 差：读取文件

✅ 好：读取工作区内的文本文件并返回带行号的内容。
      用于查看源码、配置、文档。读大文件时用 offset/limit 分段读取，
      避免一次占满上下文。
```

差版本模型会拿它去读二进制、读整本日志；好版本把边界写清了。

**长度：** 首行是摘要（会注入 system prompt，务必精炼），细节放在后续行。

## 三、parameters 的约束

### 必须遵守

| 规则 | 原因 |
|---|---|
| `additionalProperties: false` | 防模型幻觉多余参数被静默忽略 |
| 所有 `required` 字段在 `properties` 里声明 | 否则校验器报错 |
| 每个参数写 `description` | 模型靠这个决定填什么值 |
| 数值参数显式 `minimum`/`maximum` | 防止 `limit: 999999` 撑爆内存 |
| 字符串枚举用 `enum` | 比描述里写「可选 a 或 b」可靠 |

### 支持的类型

本项目的校验器（`src/tools/registry.mjs` 的 `validateArgs`）支持：

- `string`：`minLength` `maxLength` `enum` `pattern`
- `number` / `integer`：`minimum` `maximum`
- `boolean`
- `array`：`items` `minItems` `maxItems`
- `object`：仅类型检查，不递归校验嵌套（保持简单）

**不支持**（刻意）：`$ref`、`oneOf`、`anyOf`、`allOf`、`if/then`、`patternProperties`。
复杂 schema 拆成多个工具，而不是堆一个巨型 schema —— 后者模型更容易调用出错。

## 四、handler 契约

```js
async handler(args, ctx) => result
```

### 输入

- `args` — 已通过 `validateArgs` 校验的参数对象。仍应自行防御性检查关键值。
- `ctx` — `{ workspace, allowedRoots }`，用于沙箱校验。

### 输出

- 返回 `string` 直接作为 tool message 内容
- 返回对象会被 `JSON.stringify(out, null, 2)`
- **必须控制大小**：建议 ≤ 20000 字符。超出的部分会占满上下文窗口，挤掉其他有用信息。用 `truncate()` 辅助。

### 错误

- 抛出 `AibotError(code, message, { details })` 表达已知失败
- 抛其他异常也可，会被 `toAibotError()` 归一化
- **不要自己 catch 后返回 "失败" 字符串** —— 抛错能让 agent 记录 `tool_error` 事件并保留错误码，便于排查

## 五、新增工具指南

### 步骤 1：在 builtin.mjs 里添加

```js
tools.push({
  name: 'count_lines',
  description: '统计指定文件的行数。用于快速了解文件规模，比 read_file 更省上下文。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '文件路径' },
    },
    required: ['path'],
    additionalProperties: false,
  },
  async handler(args) {
    const p = resolveSafePath(args.path, ctx);   // ← 必须走沙箱
    const text = await readFile(p, 'utf8');
    return `${args.path}: ${text.split('\n').length} 行`;
  },
});
```

### 步骤 2：写测试

在 `test/` 下新增用例，至少覆盖：

- 正常调用返回值
- 缺必填参数时报错
- 参数类型错误时报错
- **路径越界被拒绝**（涉及文件操作的工具）

### 步骤 3：更新文档

在 `docs/TOOLS.md` 第六节表格加一行，说明工具用途与参数。

### 检查清单

在提交前逐项确认：

- [ ] `name` 是 snake_case 且不重名
- [ ] `description` 写清了「何时用/何时不用」
- [ ] `parameters` 有 `additionalProperties: false`
- [ ] 所有路径经 `resolveSafePath()`
- [ ] 命令经 `assertCommandAllowed()`
- [ ] 输出有长度上限
- [ ] 有对应的测试用例
- [ ] 更新了本节表格

## 六、内置工具清单

| 工具 | 危险 | 参数 | 说明 |
|---|---|---|---|
| `read_file` | | `path`* `offset` `limit` | 带行号读取，默认 2000 行 / 5MB 上限 |
| `write_file` | ⚠️ | `path`* `content`* `mode` | `overwrite` 或 `append` |
| `list_dir` | | `path` `recursive` | 递归深度上限 3，跳过 `.git`/`node_modules` |
| `search_text` | | `pattern`* `path` `ignoreCase` `maxResults` | 正则搜索，单文件 2MB 上限 |
| `run_command` | ⚠️ | `command`* `args` `cwd` `timeoutMs` | 白名单命令，`shell: false` |
| `http_fetch` | | `url`* `maxChars` | 仅 http/https，HTML 转纯文本 |
| `now` | | — | ISO / 本地时间 / Unix / 时区 |

`*` = 必填

## 七、危险工具的处理

标记 `dangerous: true` 的工具目前只是元数据（CLI 展示时加 `[危险]` 标记），**没有强制二次确认机制**。

这是已知缺口。完整实现需要：

1. 在执行前向用户求确认（交互模式可行，`run` 模式不可行）
2. 或引入 `--yes` / `--dry-run` 语义
3. 或按工具分级：只读工具直接跑，写操作需确认

当前依赖的是**沙箱约束**而非确认流程：`write_file` 只能写工作区内，`run_command` 只能跑白名单命令且默认禁用。这个防护层级对本地单用户场景够用，但不应被视为「有审批流程」。

## 八、工具与沙箱的关系

**沙箱不是工具的职责，但每个涉及 IO 的工具必须主动调用沙箱。**

```
registry  →  只做参数类型校验（不知道文件系统存在）
handler   →  必须调 resolveSafePath / assertCommandAllowed
```

为什么不在 registry 层统一拦截？因为不同工具的危险面不同 —— `now` 不需要路径校验，`http_fetch` 需要 URL 协议校验而非路径校验。统一在 handler 里做，各工具自己决定要哪些防线。

**这是有风险的设计：新增工具的人可能忘记调沙箱。** 缓解措施是测试清单里强制要求「路径越界被拒绝」用例。