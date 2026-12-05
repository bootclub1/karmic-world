/**
 * Agent 主循环
 *
 * 循环语义（ReAct 简化版）：
 *   while turn < maxTurns:
 *     resp = llm.complete(messages, tools)
 *     if resp 无 toolCalls: 结束，返回文本
 *     for each toolCall:
 *       执行工具 → 把结果作为 tool message 追加
 *
 * 关键设计决策：
 * 1. 工具并行执行：同一轮的多个 toolCall 互不依赖，用 Promise.all
 *    （模型可能一次要求读 3 个文件，串行是纯粹的浪费）
 * 2. 单工具失败不中断整轮：错误转成 tool message 回给模型，
 *    让它自己决定换个方式 —— 这是 agent 自愈能力的来源
 * 3. 预算硬约束：turns / tokens 双上限，防止模型陷入死循环烧钱
 * 4. 每步都发事件：CLI 订阅后实时打印，也可换成写入文件
 */

import { AibotError, ErrorCode, toAibotError } from './util/errors.mjs';
import { Msg } from './llm/provider.mjs';
import { validateArgs } from './tools/registry.mjs';

export const DEFAULT_SYSTEM_PROMPT = `你是一个运行在本地仓库中的智能体（aibot）。

工作方式：
- 需要了解事实时先调用工具，不要凭记忆猜测文件内容或命令输出
- 能用专用工具（read_file / list_dir / search_text）就不要用 run_command
- 一次可以并行发起多个互不依赖的工具调用，减少往返
- 修改文件前先读，确认上下文再动手
- 完成后用简洁中文回答，说明做了什么、结果如何

边界：
- 你只能访问工作区白名单内的路径
- 不使用未经确认的破坏性操作
- 遇到工具报错，读错误信息后调整参数重试，或用其他工具交叉验证`;

/**
 * @typedef {object} AgentOptions
 * @property {object} provider     createProvider() 的产物
 * @property {import('./tools/registry.mjs').ToolRegistry} registry
 * @property {object} config
 * @property {object} logger
 * @property {string} [systemPrompt]
 * @property {(event: object) => void} [onEvent]  事件回调
 */

export class Agent {
  constructor({ provider, registry, config, logger, systemPrompt, onEvent }) {
    this.provider = provider;
    this.registry = registry;
    this.config = config;
    this.logger = logger;
    this.onEvent = onEvent ?? (() => {});
    this.messages = [];
    this.systemPrompt = systemPrompt ?? DEFAULT_SYSTEM_PROMPT;
    this.totalTokens = 0;
    this.turn = 0;
    this.aborted = false;

    this._resetMessages();
  }

  _resetMessages() {
    const toolSummary = this.registry.toPromptSummary();
    const sys = toolSummary
      ? `${this.systemPrompt}\n\n可用工具：\n${toolSummary}`
      : this.systemPrompt;
    this.messages = [Msg.system(sys)];
    this.totalTokens = 0;
    this.turn = 0;
  }

  /** 清空会话，开始新一轮（同时解除 abort 状态） */
  reset() {
    this.aborted = false;
    this._resetMessages();
    this.logger?.info('会话已重置');
  }

  /** 请求中止当前运行；需显式 resume() 才能继续 */
  abort() {
    this.aborted = true;
  }

  /** 解除中止状态 */
  resume() {
    this.aborted = false;
  }

  /** 暴露只读消息历史（供调试/持久化） */
  getHistory() {
    return this.messages.map((m) => ({ ...m }));
  }

  /**
   * 执行一次完整任务
   * @param {string} userInput
   * @returns {Promise<{text: string, turns: number, tokens: number, history: object[]}>}
   */
  async run(userInput) {
    if (typeof userInput !== 'string' || !userInput.trim()) {
      throw new AibotError(ErrorCode.AGENT_ABORTED, '输入不能为空');
    }
    // 注意：不在此处重置 aborted。
    // abort() 的语义是「本次及后续运行都应停止」，由调用方显式 resume() 恢复。
    // 若在 run 开头清零，预先调用的 abort() 会被静默吞掉。
    if (this.aborted) throw new AibotError(ErrorCode.AGENT_ABORTED, '任务被中止');

    this.messages.push(Msg.user(userInput));
    this.onEvent({ type: 'user', text: userInput });

    const tools = this.registry.toOpenAITools();
    const anthropicTools = this.registry.toAnthropicTools();
    const toolsForProvider = this.provider.name === 'anthropic' ? anthropicTools : tools;

    let finalText = null;

    while (this.turn < this.config.maxTurns) {
      if (this.aborted) throw new AibotError(ErrorCode.AGENT_ABORTED, '任务被中止');
      this.turn++;

      if (this.totalTokens > this.config.maxTotalTokens) {
        throw new AibotError(
          ErrorCode.AGENT_MAX_TURNS,
          `token 预算耗尽（${this.totalTokens} > ${this.config.maxTotalTokens}）`,
        );
      }

      this.onEvent({ type: 'turn_start', turn: this.turn });

      const resp = await this.provider.complete({
        messages: this.messages,
        tools: toolsForProvider,
      });

      this.totalTokens += resp.usage?.totalTokens ?? 0;
      this.onEvent({
        type: 'assistant',
        turn: this.turn,
        text: resp.content,
        toolCalls: resp.toolCalls.map((t) => ({ id: t.id, name: t.name, args: t.args })),
        usage: resp.usage,
      });

      // 无工具调用 → 任务结束
      if (!resp.toolCalls.length) {
        finalText = resp.content ?? '';
        this.messages.push(Msg.assistant(finalText));
        break;
      }

      // 记录 assistant 的工具意图（必须在 tool 结果之前入历史）
      this.messages.push(Msg.assistant(resp.content, resp.toolCalls));

      // 并行执行本轮所有工具
      const results = await Promise.all(
        resp.toolCalls.map((tc) => this._execTool(tc)),
      );

      for (const r of results) {
        this.messages.push(Msg.tool(r.id, r.name, r.content));
      }
    }

    if (finalText === null) {
      throw new AibotError(
        ErrorCode.AGENT_MAX_TURNS,
        `达到最大轮次 ${this.config.maxTurns} 仍未得到最终答复`,
      );
    }

    this.onEvent({ type: 'done', turns: this.turn, tokens: this.totalTokens, text: finalText });
    return {
      text: finalText,
      turns: this.turn,
      tokens: this.totalTokens,
      history: this.getHistory(),
    };
  }

  /** 执行单个工具，任何异常都转成可回喂模型的文本 */
  async _execTool(toolCall) {
    const { id, name, args } = toolCall;

    // 模型给出非法 JSON 的情况
    if (args?.__parseError) {
      const msg = `工具参数不是合法 JSON，原始值: ${String(args.__raw).slice(0, 200)}。请重新生成合法 JSON。`;
      this.onEvent({ type: 'tool_error', id, name, error: msg });
      return { id, name, content: `ERROR: ${msg}` };
    }

    const tool = this.registry.get(name);
    if (!tool) {
      const avail = this.registry.list().map((t) => t.name);
      const availText = avail.length ? avail.join(', ') : '(当前未注册任何工具)';
      const msg = `工具不存在: ${name}。可用工具: ${availText}`;
      this.onEvent({ type: 'tool_error', id, name, error: msg });
      return { id, name, content: `ERROR: ${msg}` };
    }

    // 参数校验：提前拦住，比让工具内部炸掉给出更精确的反馈
    const argErrors = validateArgs(tool.parameters, args);
    if (argErrors.length) {
      const msg = `参数校验失败:\n${argErrors.map((e) => `- ${e.path || '(root)'}: ${e.reason}`).join('\n')}`;
      this.onEvent({ type: 'tool_error', id, name, error: msg });
      return { id, name, content: `ERROR: ${msg}` };
    }

    this.onEvent({ type: 'tool_start', id, name, args });
    const t0 = Date.now();
    try {
      const out = await tool.handler(args ?? {});
      const content = typeof out === 'string' ? out : JSON.stringify(out, null, 2);
      const durationMs = Date.now() - t0;
      this.onEvent({ type: 'tool_result', id, name, durationMs, output: content.slice(0, 2000) });
      this.logger?.debug('工具完成', { name, durationMs, outLen: content.length });
      return { id, name, content };
    } catch (e) {
      const err = toAibotError(e);
      const durationMs = Date.now() - t0;
      const msg = `${err.code} ${err.message}${err.details ? '\n' + JSON.stringify(err.details, null, 2) : ''}`;
      this.onEvent({ type: 'tool_error', id, name, durationMs, error: msg });
      this.logger?.warn('工具失败', { name, code: err.code, msg: err.message });
      return { id, name, content: `ERROR: ${msg}` };
    }
  }
}