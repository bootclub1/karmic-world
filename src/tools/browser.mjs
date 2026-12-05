/**
 * 浏览器子 bot 的工具集（挂给主 Agent）
 *
 * 设计要点 ——「授权」为什么是真授权：
 *
 *   写/提交类工具的令牌 **不从模型参数来**，而是由 CLI 启动时注入
 *   （operator 在命令行显式传 --authorize-write 才签发）。
 *   这样模型无论怎么被诱导，都无法自己给自己签发写权限 ——
 *   它只能用「人类在启动这一刻授予的那一张、那一个动作」的令牌。
 *
 *   读类工具（doctor / snapshot）无令牌，但受 host 白名单约束。
 *
 * 工具清单：
 *   browser_doctor            自检 bsk 与浏览器是否就绪（read）
 *   browser_snapshot          打开 URL 并返回页面结构快照（read）
 *   browser_authorize_device  跑设备码授权剧本（commit，需注入令牌）
 *   browser_runbook           跑自定义声明式剧本（commit，需注入令牌）
 */

import { AibotError, ErrorCode } from '../util/errors.mjs';

export function buildBrowserTools({ logger, subbot, writeToken = null }) {
  if (!subbot) throw new AibotError(ErrorCode.CONFIG_INVALID, 'buildBrowserTools 需要 subbot 实例');

  /** 统一的令牌获取：从注入值取，没有就给出可操作指引 */
  function requireWriteToken(action, target) {
    if (!writeToken) {
      throw new AibotError(
        ErrorCode.TOOL_PATH_DENIED,
        `动作 ${action} 需要一次性授权令牌，但本次运行未注入。` +
        '请由操作员以 `aibot run --enable-browser --authorize-write "<任务>"` 方式启动，以显式授予写权限。',
      );
    }
    return writeToken;
  }

  const tools = [];

  // ── browser_doctor ──
  tools.push({
    name: 'browser_doctor',
    description:
      '检查浏览器自动化子 bot 是否就绪：bsk 可执行文件、已连接的浏览器实例。' +
      '在尝试任何浏览器操作前，应先用它确认环境，避免盲目调用导致超时。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async handler() {
      const r = await subbot.doctor();
      return JSON.stringify({
        bsk_ok: r.bsk.ok,
        bsk_bin: r.bskBin,
        browsers_ok: r.browsers.ok,
        browsers: r.browsers.data ?? r.browsers.raw ?? r.browsers.error ?? null,
      }, null, 2);
    },
  });

  // ── browser_snapshot ──
  tools.push({
    name: 'browser_snapshot',
    description:
      '用浏览器打开一个 URL 并返回页面的可读结构快照（aria 文本）。' +
      '用于侦察页面结构、确认登录态、读取页面文案。只读，受目标主机白名单约束。' +
      '不执行任何点击或提交。',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', pattern: '^https?://', description: '要打开的 URL' },
      },
      required: ['url'],
      additionalProperties: false,
    },
    async handler(args) {
      subbot.gate.assertHostAllowed(args.url); // 只读也校验 host
      const opened = await subbot.driver.open(args.url, { scope: `aibot-read-${Date.now()}` });
      try {
        const snap = await subbot.driver.snapshot();
        return `URL: ${args.url}\nRefs: ${opened.refCount}\n\n${snap.slice(0, 12000)}`;
      } finally {
        await subbot.driver.close().catch(() => {});
      }
    },
  });

  // ── browser_authorize_device ──
  tools.push({
    name: 'browser_authorize_device',
    description:
      '在浏览器中完成 GitHub 设备码授权（OAuth device flow）的完整手工流程：' +
      '打开设备页 → 处理登录态/验证页 → 逐格填入 8 位设备码并回读校验 → 提交 → 处理授权同意页 → 确认成功。' +
      '这是「写/提交」类动作，需要操作员预先授权（--authorize-write）。' +
      'code 为 8 位设备码（形如 XXXX-XXXX）。失败时会返回具体页面状态与原因，不要盲目重试。',
    parameters: {
      type: 'object',
      properties: {
        code: { type: 'string', pattern: '^[A-Za-z0-9-]{8,9}$', description: '8 位设备码，可带连字符' },
        note: { type: 'string', maxLength: 200, description: '本次授权的用途说明（写入审计日志）' },
      },
      required: ['code'],
      additionalProperties: false,
    },
    dangerous: true,
    async handler(args) {
      const token = requireWriteToken('authorize', 'https://github.com/login/device');
      const res = await subbot.authorizeWithCode({ code: args.code, writeToken: token });
      const summary = {
        ok: res.ok,
        state: res.state,
        detail: res.detail,
        code: res.code,
        steps: res.steps.map((s) => `${s.name}: ${s.status}${s.detail ? ' — ' + String(s.detail).slice(0, 120) : ''}`),
      };
      return JSON.stringify(summary, null, 2);
    },
  });

  // ── browser_runbook ──
  tools.push({
    name: 'browser_runbook',
    description:
      '执行一段声明式剧本，用脚本模拟一串手工网页操作。steps 是步骤数组，支持动作：' +
      'open/click/fill/press/read/assertText/waitFor/sync/snapshot/wait。' +
      '字符串可用 {{var}} 引用 params 中的变量。这是「写/提交」类动作，需操作员预先授权。' +
      'targetHost 指定剧本操作的主机（授权范围），默认 github.com。',
    parameters: {
      type: 'object',
      properties: {
        targetHost: { type: 'string', description: '剧本操作的目标主机，如 github.com' },
        steps: {
          type: 'array',
          minItems: 1,
          maxItems: 60,
          items: { type: 'object' },
          description: '步骤数组，每步含 action 及该动作所需字段',
        },
        params: { type: 'object', description: '剧本变量表（供 {{var}} 插值）' },
      },
      required: ['steps'],
      additionalProperties: false,
    },
    dangerous: true,
    async handler(args) {
      const host = args.targetHost ?? 'github.com';
      const token = requireWriteToken('authorize', `https://${host}/`);
      const res = await subbot.runBook({ steps: args.steps, targetHost: host, writeToken: token, params: args.params ?? {} });
      return JSON.stringify({
        ok: res.ok,
        detail: res.detail,
        steps: res.steps.map((s) => `${s.name}: ${s.status}${s.detail ? ' — ' + String(s.detail).slice(0, 120) : ''}`),
      }, null, 2);
    },
  });

  logger?.debug?.('browser.subbot.tools', { count: tools.length, writeTokenPresent: Boolean(writeToken) });
  return tools;
}
