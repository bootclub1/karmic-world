/**
 * 工具注册表
 *
 * 工具协议（与 OpenAI function calling 对齐，也可映射到 Anthropic tools）：
 *   {
 *     name: string                   唯一标识，snake_case
 *     description: string            给模型看的说明，决定调用准确率
 *     parameters: JSONSchema        参数结构
 *     handler(args, ctx) => any     实际执行
 *     dangerous?: boolean           是否需要额外确认
 *   }
 *
 * 设计原则：
 * - description 是工具契约的一部分，必须写清「何时用、何时不用」
 * - handler 只做单件事，复杂逻辑拆多个工具
 * - 所有错误归一为 AibotError，由 Agent 转成 tool message 回给模型
 */

import { AibotError, ErrorCode } from '../util/errors.mjs';

export class ToolRegistry {
  constructor({ logger } = {}) {
    /** @type {Map<string, object>} */
    this.tools = new Map();
    this.logger = logger;
  }

  /**
   * 注册工具
   * @param {object} tool 见文件头协议
   */
  register(tool) {
    if (!tool?.name || typeof tool.name !== 'string') {
      throw new AibotError(ErrorCode.TOOL_ARGS_INVALID, '工具缺少 name');
    }
    if (!/^[a-z][a-z0-9_]*$/.test(tool.name)) {
      throw new AibotError(ErrorCode.TOOL_ARGS_INVALID, `工具名必须 snake_case: ${tool.name}`);
    }
    if (typeof tool.handler !== 'function') {
      throw new AibotError(ErrorCode.TOOL_ARGS_INVALID, `工具 ${tool.name} 缺少 handler`);
    }
    if (this.tools.has(tool.name)) {
      throw new AibotError(ErrorCode.TOOL_ARGS_INVALID, `工具重名: ${tool.name}`);
    }
    this.tools.set(tool.name, {
      dangerous: false,
      parameters: { type: 'object', properties: {}, required: [] },
      ...tool,
    });
    return this;
  }

  has(name) { return this.tools.has(name); }
  get(name) { return this.tools.get(name); }
  list() { return [...this.tools.values()]; }

  /** 导出为 OpenAI tools 格式 */
  toOpenAITools() {
    return this.list().map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    }));
  }

  /** 导出为 Anthropic tools 格式 */
  toAnthropicTools() {
    return this.list().map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters,
    }));
  }

  /** 精简清单（用于注入 system prompt，省 token） */
  toPromptSummary() {
    return this.list()
      .map((t) => `- ${t.name}: ${t.description.split('\n')[0]}`)
      .join('\n');
  }
}

/**
 * 轻量 JSONSchema 校验器
 *
 * 为什么不用 ajv：零依赖是这个项目的硬约束，
 * 且我们只需要 object/string/number/boolean/array 这几种基本类型。
 * 不支持 $ref / oneOf 等高级特性 —— 工具 schema 不需要它们。
 */
export function validateArgs(schema, args) {
  const errors = [];
  const s = schema ?? { type: 'object', properties: {} };

  if (s.type === 'object') {
    if (args === null || typeof args !== 'object' || Array.isArray(args)) {
      return [{ path: '', reason: '参数必须是对象' }];
    }
    const props = s.properties ?? {};
    const required = new Set(s.required ?? []);

    for (const k of required) {
      if (args[k] === undefined || args[k] === null) {
        errors.push({ path: k, reason: '必填参数缺失' });
      }
    }
    for (const [k, v] of Object.entries(args)) {
      if (!(k in props)) {
        if (s.additionalProperties === false) {
          errors.push({ path: k, reason: '未定义的参数' });
        }
        continue;
      }
      errors.push(...validateOne(props[k], v, k));
    }
  } else {
    errors.push(...validateOne(s, args, ''));
  }
  return errors;
}

function validateOne(rule, v, path) {
  const errs = [];
  if (v === undefined || v === null) {
    if (rule.type && rule.type !== 'null') errs.push({ path, reason: '不可为 null' });
    return errs;
  }
  switch (rule.type) {
    case 'string':
      if (typeof v !== 'string') return [{ path, reason: `应为 string，实际 ${typeof v}` }];
      if (rule.minLength !== undefined && v.length < rule.minLength) errs.push({ path, reason: `长度应 ≥ ${rule.minLength}` });
      if (rule.maxLength !== undefined && v.length > rule.maxLength) errs.push({ path, reason: `长度应 ≤ ${rule.maxLength}` });
      if (rule.enum && !rule.enum.includes(v)) errs.push({ path, reason: `取值须为 ${rule.enum.join('|')}` });
      if (rule.pattern && !new RegExp(rule.pattern).test(v)) errs.push({ path, reason: '格式不符' });
      break;
    case 'number':
    case 'integer': {
      if (typeof v !== 'number' || Number.isNaN(v)) return [{ path, reason: `应为 number，实际 ${typeof v}` }];
      if (rule.type === 'integer' && !Number.isInteger(v)) errs.push({ path, reason: '应为整数' });
      if (rule.minimum !== undefined && v < rule.minimum) errs.push({ path, reason: `应 ≥ ${rule.minimum}` });
      if (rule.maximum !== undefined && v > rule.maximum) errs.push({ path, reason: `应 ≤ ${rule.maximum}` });
      break;
    }
    case 'boolean':
      if (typeof v !== 'boolean') errs.push({ path, reason: `应为 boolean，实际 ${typeof v}` });
      break;
    case 'array':
      if (!Array.isArray(v)) return [{ path, reason: `应为 array，实际 ${typeof v}` }];
      if (rule.minItems !== undefined && v.length < rule.minItems) errs.push({ path, reason: `元素数应 ≥ ${rule.minItems}` });
      if (rule.maxItems !== undefined && v.length > rule.maxItems) errs.push({ path, reason: `元素数应 ≤ ${rule.maxItems}` });
      if (rule.items) {
        v.forEach((item, i) => errs.push(...validateOne(rule.items, item, `${path}[${i}]`)));
      }
      break;
    case 'object':
      if (typeof v !== 'object' || Array.isArray(v)) return [{ path, reason: '应为 object' }];
      break;
    default:
      // 未声明 type：放行
      break;
  }
  return errs;
}