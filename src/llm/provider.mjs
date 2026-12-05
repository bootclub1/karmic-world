/**
 * LLM Provider 抽象层
 *
 * 归一化协议：内部统一用「消息数组 + 工具定义 + 工具调用」这套语义，
 * provider 各自负责转换。这样 Agent 主循环不需要知道后端是谁。
 *
 * 支持的 provider：
 *   openai     —— OpenAI /v1/chat/completions，兼容绝大多数国内厂商
 *                 （DeepSeek、Moonshot、通义、智谱、vLLM、Ollama 均支持）
 *   anthropic  —— Anthropic /v1/messages（结构差异较大，单独适配）
 *
 * 归一化后的响应格式：
 *   {
 *     content: string | null,
 *     toolCalls: [{ id, name, args }],
 *     usage: { promptTokens, completionTokens, totalTokens },
 *     stopReason: 'stop' | 'tool_use' | 'length' | 'error'
 *   }
 */

import { AibotError, ErrorCode } from '../util/errors.mjs';

/**
 * 统一消息构造器 —— 避免各处手写 role 字段出错
 */
export const Msg = {
  system: (content) => ({ role: 'system', content }),
  user: (content) => ({ role: 'user', content }),
  assistant: (content, toolCalls) => ({ role: 'assistant', content: content ?? null, toolCalls }),
  tool: (toolCallId, name, content) => ({ role: 'tool', toolCallId, name, content }),
};

/** 带退避重试的 fetch —— 只重试幂等的 429/5xx */
async function fetchWithRetry(url, init, { retries = 3, timeoutMs = 60000, logger } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetch(url, { ...init, signal: ac.signal });
      clearTimeout(timer);

      if (res.status === 429 || (res.status >= 500 && res.status < 600)) {
        const body = await res.text().catch(() => '');
        lastErr = new AibotError(
          res.status === 429 ? ErrorCode.LLM_RATE_LIMITED : ErrorCode.LLM_REQUEST_FAILED,
          `HTTP ${res.status}: ${body.slice(0, 300)}`,
        );
        if (attempt < retries) {
          const wait = Math.min(2 ** attempt * 500, 8000);
          logger?.warn('llm 请求失败，退避重试', { attempt: attempt + 1, status: res.status, waitMs: wait });
          await new Promise((r) => setTimeout(r, wait));
          continue;
        }
        throw lastErr;
      }
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new AibotError(ErrorCode.LLM_REQUEST_FAILED, `HTTP ${res.status}: ${body.slice(0, 500)}`);
      }
      return res;
    } catch (e) {
      clearTimeout(timer);
      if (e instanceof AibotError) throw e;
      lastErr = new AibotError(
        e.name === 'AbortError' ? ErrorCode.LLM_REQUEST_FAILED : ErrorCode.LLM_REQUEST_FAILED,
        e.name === 'AbortError' ? `请求超时 ${timeoutMs}ms` : `网络错误: ${e.message}`,
        { cause: e },
      );
      if (attempt >= retries) throw lastErr;
      const wait = Math.min(2 ** attempt * 500, 8000);
      logger?.warn('llm 网络异常，退避重试', { attempt: attempt + 1, err: e.message, waitMs: wait });
      await new Promise((r) => setTimeout(r, wait));
    }
  }
  throw lastErr;
}

// ══════════════════ OpenAI 兼容 ══════════════════

function toOpenAIMessages(messages) {
  return messages.map((m) => {
    if (m.role === 'tool') {
      return { role: 'tool', tool_call_id: m.toolCallId, content: m.content };
    }
    if (m.role === 'assistant' && m.toolCalls?.length) {
      return {
        role: 'assistant',
        content: m.content ?? null,
        tool_calls: m.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: JSON.stringify(tc.args ?? {}) },
        })),
      };
    }
    return { role: m.role, content: m.content };
  });
}

export class OpenAIProvider {
  constructor({ baseUrl, apiKey, model, temperature, timeoutMs, logger }) {
    this.name = 'openai';
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.apiKey = apiKey;
    this.model = model;
    this.temperature = temperature;
    this.timeoutMs = timeoutMs;
    this.logger = logger;
  }

  /** @param {{messages, tools, signal?}} req */
  async complete({ messages, tools }) {
    const body = {
      model: this.model,
      messages: toOpenAIMessages(messages),
      temperature: this.temperature,
    };
    if (tools?.length) {
      body.tools = tools;
      body.tool_choice = 'auto';
    }

    const res = await fetchWithRetry(
      `${this.baseUrl}/chat/completions`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(body),
      },
      { timeoutMs: this.timeoutMs, logger: this.logger },
    );

    let json;
    try {
      json = await res.json();
    } catch (e) {
      throw new AibotError(ErrorCode.LLM_RESPONSE_INVALID, '响应不是合法 JSON', { cause: e });
    }

    const choice = json.choices?.[0];
    if (!choice) {
      throw new AibotError(ErrorCode.LLM_RESPONSE_INVALID, '响应缺少 choices[0]', {
        details: { keys: Object.keys(json) },
      });
    }

    const msg = choice.message ?? {};
    const toolCalls = (msg.tool_calls ?? []).map((tc) => {
      let args = {};
      const raw = tc.function?.arguments;
      if (raw) {
        try {
          args = JSON.parse(raw);
        } catch {
          // 模型偶尔会给出非法 JSON —— 不静默吞掉，交给上层决定
          args = { __parseError: true, __raw: raw };
        }
      }
      return { id: tc.id, name: tc.function?.name, args };
    });

    return {
      content: msg.content ?? null,
      toolCalls,
      usage: {
        promptTokens: json.usage?.prompt_tokens ?? 0,
        completionTokens: json.usage?.completion_tokens ?? 0,
        totalTokens: json.usage?.total_tokens ?? 0,
      },
      stopReason: toolCalls.length ? 'tool_use' : (choice.finish_reason === 'length' ? 'length' : 'stop'),
      raw: json,
    };
  }
}

// ══════════════════ Anthropic ══════════════════

function toAnthropicMessages(messages) {
  const out = [];
  for (const m of messages) {
    if (m.role === 'system') continue; // system 单独传
    if (m.role === 'tool') {
      out.push({
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: m.toolCallId, content: m.content }],
      });
      continue;
    }
    if (m.role === 'assistant' && m.toolCalls?.length) {
      const blocks = [];
      if (m.content) blocks.push({ type: 'text', text: m.content });
      for (const tc of m.toolCalls) {
        blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.args ?? {} });
      }
      out.push({ role: 'assistant', content: blocks });
      continue;
    }
    out.push({ role: m.role, content: m.content });
  }
  return out;
}

export class AnthropicProvider {
  constructor({ baseUrl, apiKey, model, temperature, timeoutMs, logger }) {
    this.name = 'anthropic';
    this.baseUrl = (baseUrl || 'https://api.anthropic.com').replace(/\/+$/, '');
    this.apiKey = apiKey;
    this.model = model;
    this.temperature = temperature;
    this.timeoutMs = timeoutMs;
    this.logger = logger;
  }

  async complete({ messages, tools }) {
    const sys = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    const body = {
      model: this.model,
      max_tokens: 4096,
      temperature: this.temperature,
      messages: toAnthropicMessages(messages),
    };
    if (sys) body.system = sys;
    if (tools?.length) body.tools = tools;

    const res = await fetchWithRetry(
      `${this.baseUrl}/v1/messages`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': this.apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(body),
      },
      { timeoutMs: this.timeoutMs, logger: this.logger },
    );

    let json;
    try {
      json = await res.json();
    } catch (e) {
      throw new AibotError(ErrorCode.LLM_RESPONSE_INVALID, '响应不是合法 JSON', { cause: e });
    }

    const blocks = json.content ?? [];
    const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('');
    const toolCalls = blocks.filter((b) => b.type === 'tool_use')
      .map((b) => ({ id: b.id, name: b.name, args: b.input ?? {} }));

    return {
      content: text || null,
      toolCalls,
      usage: {
        promptTokens: json.usage?.input_tokens ?? 0,
        completionTokens: json.usage?.output_tokens ?? 0,
        totalTokens: (json.usage?.input_tokens ?? 0) + (json.usage?.output_tokens ?? 0),
      },
      stopReason: json.stop_reason === 'tool_use' ? 'tool_use' : (json.stop_reason === 'max_tokens' ? 'length' : 'stop'),
      raw: json,
    };
  }
}

// ══════════════════ 工厂 ══════════════════

export function createProvider(config) {
  const common = {
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    model: config.model,
    temperature: config.temperature,
    timeoutMs: config.timeoutMs,
    logger: config.logger,
  };
  switch (config.provider) {
    case 'openai':
    case 'deepseek':
    case 'moonshot':
    case 'ollama':
    case 'vllm':
    case 'custom':
      // 这些都是 OpenAI 兼容协议，只是 baseUrl 不同
      return new OpenAIProvider(common);
    case 'anthropic':
      return new AnthropicProvider(common);
    default:
      throw new AibotError(
        ErrorCode.LLM_NO_PROVIDER,
        `未知 provider: ${config.provider}（支持 openai/deepseek/moonshot/ollama/vllm/custom/anthropic）`,
      );
  }
}