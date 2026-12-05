/**
 * bsk 浏览器驱动
 *
 * 把 browser-skill (bsk CLI) 封装成可编程接口，供子 bot 的剧本调用。
 *
 * 为什么单独封一层：
 * - bsk 的纪律（导航后必须 sync、session 必须显式传、控制上下文会失效）
 *   如果散落在业务代码里，迟早会被漏掉。这一层把它们变成「默认行为」。
 * - 所有输出归一为结构化结果，剧本只关心「成功/失败/页面文本」，不解析 CLI 字符串。
 * - 二进制路径可配（AIBOT_BSK_BIN），兼容装在 ~/.local/bin 的默认位置。
 *
 * 安全：本文件只负责「执行动作」，是否允许执行由 AuthorizationGate 决定。
 * 驱动层不内置授权逻辑，避免两处判断不一致。
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { AibotError, ErrorCode } from '../util/errors.mjs';

/** 解析 bsk 可执行文件路径 */
export function resolveBskBin(explicit) {
  if (explicit) return explicit;
  if (process.env.AIBOT_BSK_BIN) return process.env.AIBOT_BSK_BIN;
  const candidates = [
    join(homedir(), '.local', 'bin', process.platform === 'win32' ? 'bsk.exe' : 'bsk'),
    join(homedir(), '.local', 'bin', 'bsk'),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return process.platform === 'win32' ? 'bsk.exe' : 'bsk'; // 退回 PATH
}

/**
 * 子进程执行器（异步，带超时）
 * @returns {Promise<{code:number, stdout:string, stderr:string, timedOut:boolean}>}
 */
function run(bin, args, { timeoutMs = 60000, env } = {}) {
  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      shell: false,
      windowsHide: true,
      env: { ...process.env, ...env },
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);

    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: stderr + `\n[spawn error] ${e.message}`, timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr, timedOut });
    });
  });
}

/** 尝试从混有前缀日志的输出里抠出首个 JSON 对象 */
function extractJson(text) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1 || end < start) return null;
  try { return JSON.parse(text.slice(start, end + 1)); } catch { return null; }
}

export class BrowserDriver {
  constructor({ bin, logger, defaultTimeoutMs = 60000 } = {}) {
    this.bin = resolveBskBin(bin);
    this.logger = logger;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.sessionId = null;
    this.scope = null;
  }

  /** 底层执行，统一错误包装 */
  async _exec(args, opts = {}) {
    const full = [...args];
    if (this.sessionId && !full.includes('--session') && args[0] !== 'open' && args[0] !== 'doctor') {
      full.push('--session', this.sessionId);
    }
    this.logger?.debug?.('bsk.exec', { bin: this.bin, args: full.join(' ') });
    const r = await run(this.bin, full, { timeoutMs: opts.timeoutMs ?? this.defaultTimeoutMs, env: opts.env });
    if (r.timedOut) {
      throw new AibotError(ErrorCode.TOOL_TIMEOUT, `bsk ${args[0]} 超时 ${opts.timeoutMs ?? this.defaultTimeoutMs}ms`);
    }
    return r;
  }

  /** 环境自检：bsk 是否存在、browser 是否在线 */
  async doctor() {
    const r = await this._exec(['doctor'], { timeoutMs: 30000 });
    const report = {
      bin: this.bin,
      ok: r.code === 0,
      exitCode: r.code,
      output: (r.stdout + r.stderr).slice(0, 4000),
    };
    return report;
  }

  /** 列出已连接的浏览器实例 */
  async browsers() {
    const r = await this._exec(['browsers', '--json'], { timeoutMs: 30000 });
    const data = extractJson(r.stdout);
    return { ok: r.code === 0, data, raw: r.stdout.slice(0, 2000) };
  }

  /**
   * 打开 URL，建立/复用 scope 会话。
   * @returns {Promise<{sessionId:string, observationId:string, url:string, vom:string}>}
   */
  async open(url, { scope, timeoutMs = 45000, waitUntil = 'load' } = {}) {
    this.scope = scope ?? `aibot-${Date.now()}`;
    const r = await this._exec(
      ['open', url, '--scope', this.scope, '--json', '--wait-until', waitUntil, '--timeout-ms', String(Math.min(timeoutMs, 30000))],
      { timeoutMs },
    );
    // open 的 JSON 在 stdout；取 session_id / observation_id
    const data = extractJson(r.stdout);
    if (r.code !== 0 || !data?.session_id) {
      throw new AibotError(
        ErrorCode.TOOL_EXEC_FAILED,
        `bsk open 失败 (exit=${r.code}): ${(r.stderr || r.stdout).slice(0, 400)}`,
      );
    }
    this.sessionId = data.session_id;
    return {
      sessionId: data.session_id,
      observationId: data.observation_id ?? null,
      url,
      vom: data.observation?.text ?? '',
      refCount: data.observation?.ref_count ?? 0,
    };
  }

  /** 同步当前页（导航/交互后必须调用，刷新控制上下文） */
  async sync() {
    const r = await this._exec(['sync', '--json'], { timeoutMs: 30000 });
    const data = extractJson(r.stdout);
    return { ok: r.code === 0, observationId: data?.observation_id ?? null, vom: data?.observation?.text ?? data?.text ?? r.stdout.slice(0, 4000) };
  }

  /** 当前页文本快照（VOM aria snapshot） */
  async snapshot() {
    const r = await this._exec(['snapshot'], { timeoutMs: 30000 });
    return r.stdout + (r.stderr ? `\n${r.stderr}` : '');
  }

  /** 页面当前 HTML 是否包含某文案（用于状态判定） */
  async pageContains(needles) {
    const text = await this.snapshot();
    const list = Array.isArray(needles) ? needles : [needles];
    return { text, matched: list.filter((n) => text.includes(n)) };
  }

  /** 填单个输入框 */
  async fill(selector, value) {
    const r = await this._exec(
      ['fill', '--selector', selector, '--value', value, '--timeout', '15s'],
      { timeoutMs: 30000 },
    );
    return { ok: r.code === 0 && /fill ok/.test(r.stdout + r.stderr), detail: (r.stdout + r.stderr).trim().slice(0, 300) };
  }

  /** 点击 */
  async click(selector) {
    const r = await this._exec(
      ['click', '--selector', selector, '--timeout', '15s'],
      { timeoutMs: 30000 },
    );
    return { ok: r.code === 0 && /click ok/.test(r.stdout + r.stderr), detail: (r.stdout + r.stderr).trim().slice(0, 300) };
  }

  /** 读取元素 value/text（用于断言填值成功） */
  async readField(selector, field = 'value') {
    const fieldsJson = JSON.stringify([{ key: 'v', read: field === 'value' ? 'value' : 'text' }]);
    const r = await this._exec(
      ['read', '--selector', selector, '--fields-json', fieldsJson, '--json', '--max-nodes', '1'],
      { timeoutMs: 20000 },
    );
    const data = extractJson(r.stdout);
    const item = data?.items?.[0]?.values;
    return item ? (item.v ?? item.text ?? '') : '';
  }

  /** 关闭会话 */
  async close() {
    if (!this.sessionId) return { ok: true, skipped: true };
    const r = await this._exec(['close', '--session', this.sessionId], { timeoutMs: 20000 });
    const sid = this.sessionId;
    this.sessionId = null;
    return { ok: r.code === 0, sessionId: sid, detail: (r.stdout + r.stderr).slice(0, 200) };
  }
}
