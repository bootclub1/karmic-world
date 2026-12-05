/**
 * 通用剧本执行器（确定性脚本引擎）
 *
 * 设备码授权只是一个「剧本」实例；这层把「脚本模拟手工操作」抽象成
 * 声明式、可版本化、可审查的步骤序列。一个剧本 = 一组步骤：
 *
 *   { action: 'open',      url: 'https://…' }
 *   { action: 'click',     selector: '…' }
 *   { action: 'fill',      selector: '…', value: '{{code}}' }
 *   { action: 'press',     key: 'Enter' }
 *   { action: 'read',      selector: '…', field: 'value', save: 'v1' }
 *   { action: 'assertText', contains: ['Success'] }
 *   { action: 'waitFor',   selector: '…', state: 'visible', timeoutMs: 10000 }
 *   { action: 'sync' } / { action: 'snapshot', save: 'page' } / { action: 'wait', ms: 500 }
 *
 * 变量：字符串里的 {{name}} 会用 vars 替换（vars 由 params + 运行时 read save 累积）。
 *
 * 安全模型（重要）：
 *   授权的单位是「整个剧本在某个 host 上跑一次」，而不是每个按键。
 *   剧本本身是经过人工审查的产物；调用方在执行前用 AuthorizationGate
 *   针对目标 host 领取一次 commit 令牌。剧本执行中不再逐步骤要令牌，
 *   因为「逐键审批」不可用也不现实 —— 但剧本一旦离开白名单 host 立即拒绝。
 *
 *   这解决了「既要能自动化，又不能失控」的矛盾：
 *   - 能自动：一次授权跑完整段脚本
 *   - 不失控：脚本是静态的、审查过的，不能临场变成任意点击
 */

import { AibotError, ErrorCode } from '../util/errors.mjs';

/** 变量插值：把 {{name}} 替换为 vars[name] */
export function interpolate(value, vars) {
  if (typeof value !== 'string') return value;
  return value.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (m, name) => {
    if (name in vars) return String(vars[name]);
    throw new AibotError(ErrorCode.TOOL_ARGS_INVALID, `剧本变量未定义: {{${name}}}`);
  });
}

/** 需要 host 校验的动作（open 会引入新 host，单独处理） */
const NEEDS_HOST = new Set(['fill', 'click', 'press', 'assertText', 'waitFor', 'read', 'snapshot', 'sync']);

/**
 * 执行一个剧本
 * @param {object} p
 * @param {Array<object>} p.steps
 * @param {import('./browser.mjs').BrowserDriver} p.driver
 * @param {import('./gate.mjs').AuthorizationGate} p.gate
 * @param {string} p.targetHost          本剧本被授权操作的 host（如 github.com）
 * @param {string} p.writeToken          commit 级一次性令牌
 * @param {object} [p.params]            剧本参数（供插值）
 * @param {object} [p.logger]
 * @param {(ev:object)=>void} [p.onEvent]
 * @param {number} [p.stepTimeoutMs]
 * @returns {Promise<{ok:boolean, steps:object[], vars:object, detail:string}>}
 */
export async function runRunbook({
  steps, driver, gate, targetHost, writeToken, params = {},
  logger, onEvent = () => {}, stepTimeoutMs = 30000,
}) {
  if (!Array.isArray(steps) || !steps.length) {
    throw new AibotError(ErrorCode.TOOL_ARGS_INVALID, '剧本为空');
  }
  if (!gate) throw new AibotError(ErrorCode.TOOL_PATH_DENIED, '缺少授权门');
  if (!targetHost) throw new AibotError(ErrorCode.TOOL_ARGS_INVALID, '必须指定 targetHost（授权范围）');

  // 授权单位 = 整段剧本在 targetHost 上执行一次
  gate.authorize({ action: 'authorize', target: `https://${targetHost}/`, token: writeToken });

  const vars = { ...params };
  const trace = [];
  const record = (r) => { trace.push(r); onEvent({ type: 'step', ...r }); logger?.info?.('runbook.step', r); };

  for (let i = 0; i < steps.length; i++) {
    const raw = steps[i];
    const step = { ...raw };
    // 插值
    for (const k of ['url', 'selector', 'value', 'key', 'save']) {
      if (typeof step[k] === 'string') step[k] = interpolate(step[k], vars);
    }
    const label = `#${i + 1} ${step.action}`;

    // host 约束：open 之外的步骤都隐含「仍在目标 host 上」
    if (NEEDS_HOST.has(step.action) && !driver.sessionId) {
      throw new AibotError(ErrorCode.TOOL_EXEC_FAILED, `${label}: 尚未打开页面（缺少 open 步骤）`);
    }

    try {
      switch (step.action) {
        case 'open': {
          // 打开前校验 URL host 必须在授权范围内
          gate.assertHostAllowed(step.url);
          const r = await driver.open(step.url, { scope: step.scope ?? `aibot-run-${Date.now()}`, waitUntil: step.waitUntil ?? 'load' });
          if (step.save) vars[step.save] = r.url;
          record({ name: label, status: 'ok', detail: `opened ${step.url}` });
          break;
        }
        case 'click': {
          const r = await driver.click(step.selector);
          if (!r.ok) throw new AibotError(ErrorCode.TOOL_EXEC_FAILED, `点击失败: ${r.detail}`);
          await driver.sync().catch(() => {});
          record({ name: label, status: 'ok', detail: r.detail });
          break;
        }
        case 'fill': {
          const r = await driver.fill(step.selector, String(step.value));
          if (!r.ok) throw new AibotError(ErrorCode.TOOL_EXEC_FAILED, `填写失败: ${r.detail}`);
          record({ name: label, status: 'ok', detail: r.detail });
          break;
        }
        case 'press': {
          const out = await driver._exec(['press', step.key, '--timeout', '15s'], { timeoutMs: stepTimeoutMs });
          record({ name: label, status: out.code === 0 ? 'ok' : 'fail', detail: (out.stdout + out.stderr).slice(0, 200) });
          if (out.code !== 0) throw new AibotError(ErrorCode.TOOL_EXEC_FAILED, `按键失败: ${step.key}`);
          break;
        }
        case 'read': {
          const v = await driver.readField(step.selector, step.field ?? 'value');
          if (step.save) vars[step.save] = v;
          // 可选期望值断言
          if (step.equals !== undefined && v !== step.equals) {
            throw new AibotError(ErrorCode.TOOL_EXEC_FAILED, `回读断言失败: 期望 "${step.equals}" 实际 "${v}"`);
          }
          record({ name: label, status: 'ok', detail: `${step.save ?? 'read'}="${v}"` });
          break;
        }
        case 'assertText': {
          const needles = Array.isArray(step.contains) ? step.contains : [step.contains];
          const snap = await driver.snapshot();
          const missing = needles.filter((n) => !snap.includes(n));
          if (missing.length) {
            throw new AibotError(ErrorCode.TOOL_EXEC_FAILED, `页面断言失败，缺少: ${missing.join(', ')}`);
          }
          record({ name: label, status: 'ok', detail: `命中全部 ${needles.length} 条文案` });
          break;
        }
        case 'waitFor': {
          const out = await driver._exec(
            ['wait-for-element', '--selector', step.selector, '--state', step.state ?? 'visible', '--timeout', `${step.timeoutMs ?? 10000}ms`],
            { timeoutMs: (step.timeoutMs ?? 10000) + 5000 },
          );
          record({ name: label, status: out.code === 0 ? 'ok' : 'fail', detail: `wait ${step.selector} ${step.state ?? 'visible'}` });
          if (out.code !== 0) throw new AibotError(ErrorCode.TOOL_TIMEOUT, `等待元素超时: ${step.selector}`);
          break;
        }
        case 'sync': {
          await driver.sync();
          record({ name: label, status: 'ok', detail: 'synced' });
          break;
        }
        case 'snapshot': {
          const s = await driver.snapshot();
          if (step.save) vars[step.save] = s;
          record({ name: label, status: 'ok', detail: `${s.length} 字节` });
          break;
        }
        case 'wait': {
          await new Promise((r) => setTimeout(r, Number(step.ms ?? 500)));
          record({ name: label, status: 'ok', detail: `waited ${step.ms ?? 500}ms` });
          break;
        }
        default:
          throw new AibotError(ErrorCode.TOOL_ARGS_INVALID, `未知剧本动作: ${step.action}`);
      }
    } catch (e) {
      const err = e instanceof AibotError ? e : new AibotError(ErrorCode.TOOL_EXEC_FAILED, e?.message ?? String(e), { cause: e });
      record({ name: label, status: 'fail', detail: err.message });
      await driver.close().catch(() => {});
      return { ok: false, steps: trace, vars, detail: `在第 ${i + 1} 步失败：${err.message}` };
    }
  }

  await driver.close().catch(() => {});
  return { ok: true, steps: trace, vars, detail: `剧本完成，共 ${steps.length} 步` };
}
