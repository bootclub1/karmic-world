/**
 * Agent 主循环测试
 *
 * 用假 provider 精确控制每一轮的响应 —— 不需要真实 API，
 * 但走的是完整的 Agent 代码路径（历史构造、工具调度、错误回喂）。
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { Agent } from '../src/agent.mjs';
import { ToolRegistry } from '../src/tools/registry.mjs';
import { AibotError } from '../src/util/errors.mjs';

/** 可编排的假 provider：按顺序吐出预设响应 */
class ScriptedProvider {
  constructor(responses) {
    this.name = 'openai';
    this.responses = [...responses];
    this.calls = [];
  }
  async complete(req) {
    this.calls.push({ messages: structuredClone(req.messages), toolCount: req.tools?.length ?? 0 });
    if (!this.responses.length) throw new Error('ScriptedProvider 响应耗尽');
    const r = this.responses.shift();
    return {
      content: r.content ?? null,
      toolCalls: r.toolCalls ?? [],
      usage: r.usage ?? { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
      stopReason: r.toolCalls?.length ? 'tool_use' : 'stop',
    };
  }
}

function makeAgent(responses, { tools = [], config = {} } = {}) {
  const registry = new ToolRegistry();
  for (const t of tools) registry.register(t);
  const provider = new ScriptedProvider(responses);
  const events = [];
  const agent = new Agent({
    provider, registry,
    config: { maxTurns: 5, maxTotalTokens: 100000, ...config },
    logger: null,
    onEvent: (e) => events.push(e),
  });
  return { agent, provider, events, registry };
}

const echoTool = {
  name: 'echo', description: '回声',
  parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  handler: async (a) => `echo:${a.text}`,
};

describe('Agent · 基本流程', () => {
  test('无工具调用时直接返回文本', async () => {
    const { agent } = makeAgent([{ content: '你好' }]);
    const r = await agent.run('打招呼');
    assert.equal(r.text, '你好');
    assert.equal(r.turns, 1);
  });

  test('单轮工具调用后返回结果', async () => {
    const { agent, provider } = makeAgent([
      { content: null, toolCalls: [{ id: 'c1', name: 'echo', args: { text: 'hi' } }] },
      { content: '完成' },
    ], { tools: [echoTool] });
    const r = await agent.run('测试');
    assert.equal(r.text, '完成');
    assert.equal(r.turns, 2);
    // 第二次调用时历史里应含 tool 消息
    const second = provider.calls[1].messages;
    assert.ok(second.some((m) => m.role === 'tool' && m.content === 'echo:hi'));
  });

  test('多轮链式工具调用', async () => {
    const { agent } = makeAgent([
      { toolCalls: [{ id: 'c1', name: 'echo', args: { text: 'a' } }] },
      { toolCalls: [{ id: 'c2', name: 'echo', args: { text: 'b' } }] },
      { content: '结束' },
    ], { tools: [echoTool] });
    const r = await agent.run('链式');
    assert.equal(r.turns, 3);
    assert.equal(r.text, '结束');
  });

  test('同一轮多个工具并行执行', async () => {
    let concurrent = 0, maxConcurrent = 0;
    const slowTool = {
      name: 'slow', description: '慢工具',
      parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      handler: async (a) => {
        concurrent++;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        await new Promise((r2) => setTimeout(r2, 30));
        concurrent--;
        return a.id;
      },
    };
    const { agent } = makeAgent([
      { toolCalls: [
        { id: 'c1', name: 'slow', args: { id: '1' } },
        { id: 'c2', name: 'slow', args: { id: '2' } },
        { id: 'c3', name: 'slow', args: { id: '3' } },
      ] },
      { content: 'done' },
    ], { tools: [slowTool] });
    await agent.run('并发测试');
    assert.equal(maxConcurrent, 3, '三个工具应同时执行');
  });

  test('usage 累加到 totalTokens', async () => {
    const { agent } = makeAgent([
      { toolCalls: [{ id: 'c1', name: 'echo', args: { text: 'x' } }], usage: { totalTokens: 100 } },
      { content: 'ok', usage: { totalTokens: 50 } },
    ], { tools: [echoTool] });
    const r = await agent.run('t');
    assert.equal(r.tokens, 150);
  });
});

describe('Agent · 错误处理', () => {
  test('工具执行抛错不中断循环，错误回喂模型', async () => {
    const boom = {
      name: 'boom', description: '必炸',
      parameters: { type: 'object', properties: {} },
      handler: async () => { throw new Error('内部爆炸'); },
    };
    const { agent, provider } = makeAgent([
      { toolCalls: [{ id: 'c1', name: 'boom', args: {} }] },
      { content: '我看到错误了' },
    ], { tools: [boom] });
    const r = await agent.run('触发');
    assert.equal(r.text, '我看到错误了');
    const toolMsg = provider.calls[1].messages.find((m) => m.role === 'tool');
    assert.match(toolMsg.content, /ERROR/);
    assert.match(toolMsg.content, /内部爆炸/);
  });

  test('调用不存在的工具', async () => {
    const { agent, provider } = makeAgent([
      { toolCalls: [{ id: 'c1', name: 'ghost', args: {} }] },
      { content: 'ok' },
    ], { tools: [echoTool] });
    await agent.run('x');
    const toolMsg = provider.calls[1].messages.find((m) => m.role === 'tool');
    assert.match(toolMsg.content, /工具不存在/);
    assert.match(toolMsg.content, /echo/, '应提示可用工具');
  });

  test('无注册工具时给出明确提示而非空列表', async () => {
    const { agent, provider } = makeAgent([
      { toolCalls: [{ id: 'c1', name: 'ghost', args: {} }] },
      { content: 'ok' },
    ]);
    await agent.run('x');
    const toolMsg = provider.calls[1].messages.find((m) => m.role === 'tool');
    assert.match(toolMsg.content, /当前未注册任何工具/);
  });

  test('参数校验失败时给出精确原因', async () => {
    const { agent, provider } = makeAgent([
      { toolCalls: [{ id: 'c1', name: 'echo', args: {} }] },
      { content: 'ok' },
    ], { tools: [echoTool] });
    await agent.run('x');
    const toolMsg = provider.calls[1].messages.find((m) => m.role === 'tool');
    assert.match(toolMsg.content, /参数校验失败/);
    assert.match(toolMsg.content, /text/);
  });

  test('工具参数为非法 JSON 时不崩溃', async () => {
    const { agent, provider } = makeAgent([
      { toolCalls: [{ id: 'c1', name: 'echo', args: { __parseError: true, __raw: '{bad' } }] },
      { content: 'ok' },
    ], { tools: [echoTool] });
    await agent.run('x');
    const toolMsg = provider.calls[1].messages.find((m) => m.role === 'tool');
    assert.match(toolMsg.content, /不是合法 JSON/);
  });

  test('超过 maxTurns 抛 E4001', async () => {
    const looping = Array.from({ length: 5 }, (_, i) => ({
      toolCalls: [{ id: `c${i}`, name: 'echo', args: { text: 'loop' } }],
    }));
    const { agent } = makeAgent(looping, { tools: [echoTool], config: { maxTurns: 3 } });
    await assert.rejects(
      () => agent.run('无限循环'),
      (e) => e instanceof AibotError && e.code === 'E4001',
    );
  });

  test('token 预算耗尽时停止', async () => {
    const big = Array.from({ length: 5 }, (_, i) => ({
      toolCalls: [{ id: `c${i}`, name: 'echo', args: { text: 'x' } }],
      usage: { totalTokens: 100000 },
    }));
    const { agent } = makeAgent(big, { tools: [echoTool], config: { maxTotalTokens: 1000 } });
    await assert.rejects(() => agent.run('烧钱'), /预算/);
  });

  test('空输入被拒绝', async () => {
    const { agent } = makeAgent([]);
    await assert.rejects(() => agent.run('   '), /不能为空/);
  });

  test('abort 中断执行', async () => {
    const { agent } = makeAgent([{ content: 'never' }]);
    agent.abort();
    await assert.rejects(() => agent.run('x'), /中止/);
  });

  test('reset 后可继续执行（解除 abort）', async () => {
    const { agent } = makeAgent([{ content: '恢复后的响应' }]);
    agent.abort();
    agent.reset();
    const r = await agent.run('继续');
    assert.equal(r.text, '恢复后的响应');
  });
});

describe('Agent · 历史与会话', () => {
  test('system prompt 含工具清单', async () => {
    const { agent, provider } = makeAgent([{ content: 'x' }], { tools: [echoTool] });
    await agent.run('t');
    const sys = provider.calls[0].messages.find((m) => m.role === 'system');
    assert.match(sys.content, /echo/);
  });

  test('reset 清空历史', async () => {
    const { agent } = makeAgent([{ content: 'a' }], { tools: [echoTool] });
    await agent.run('第一轮');
    assert.ok(agent.getHistory().length > 2);
    agent.reset();
    assert.equal(agent.getHistory().length, 1, '只剩 system');
  });

  test('getHistory 返回副本而非引用', async () => {
    const { agent } = makeAgent([{ content: 'a' }]);
    await agent.run('t');
    const h = agent.getHistory();
    h[0].content = '篡改';
    assert.notEqual(agent.getHistory()[0].content, '篡改');
  });
});

describe('Agent · 事件流', () => {
  test('事件顺序符合预期', async () => {
    const { agent, events } = makeAgent([
      { toolCalls: [{ id: 'c1', name: 'echo', args: { text: 'x' } }] },
      { content: 'fin' },
    ], { tools: [echoTool] });
    await agent.run('t');
    const types = events.map((e) => e.type);
    assert.deepEqual(types, [
      'user', 'turn_start', 'assistant', 'tool_start', 'tool_result',
      'turn_start', 'assistant', 'done',
    ]);
  });

  test('工具出错时发出 tool_error 事件', async () => {
    const boom = {
      name: 'boom', description: 'x',
      parameters: { type: 'object', properties: {} },
      handler: async () => { throw new Error('炸'); },
    };
    const { agent, events } = makeAgent([
      { toolCalls: [{ id: 'c1', name: 'boom', args: {} }] },
      { content: 'ok' },
    ], { tools: [boom] });
    await agent.run('t');
    assert.ok(events.some((e) => e.type === 'tool_error'));
  });
});