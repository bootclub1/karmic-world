/**
 * 设备码授权剧本（GitHub OAuth Device Flow）
 *
 * 作用：用脚本精确复刻「人在浏览器里手点一下」的全过程。
 *
 * 真实人工步骤：
 *   1. 打开 https://github.com/login/device
 *   2. （若未登录）先登录
 *   3. 页面显示「Verify Session / Continue as <user>」→ 点 Continue
 *   4. 出现 8 格输入框 → 输入 8 位设备码
 *   5. 点 Continue 提交
 *   6. （可能）出现授权同意页，列出申请的权限（如 workflow）→ 点 Authorize
 *   7. 成功页「Congratulations, you're all set!」
 *
 * 本剧本把这些做成「执行一步 → 同步页面 → 分类 → 决定下一步」的状态机，
 * 而不是写死线性流程。因为页面可能因登录态、权限、限流而分叉：
 *   - 未登录 → 需人工接管（request-help），剧本停下并报告
 *   - 设备码错误 → invalid 分支，停止
 *   - 提交过快 → slow_down 分支，停止并提示等待
 *   - 需要同意 → consent 分支，点击授权
 *
 * 每一步都发事件，便于 CLI 实时展示；所有判定基于真实页面文本，不猜测。
 *
 * 安全：写/提交类动作必须先经 AuthorizationGate 授权（由上层注入 token）。
 * 剧本本身不签发令牌 —— 把「能不能做」和「怎么做」分开。
 */

import { AibotError, ErrorCode } from '../util/errors.mjs';

/** 页面分类用到的文案特征（基于 GitHub 真实页面，已实测校准） */
export const PAGE_MARKERS = {
  verifySession: ['Verify Session', 'Device Activation', 'Continue as'],
  codeInput: ['Authorize your device', 'Enter the code displayed', 'User code 0'],
  consent: ['wants to access your account', 'Authorize', 'The following scopes are requested'],
  success: ["Congratulations, you're all set", "Device activation successful", 'all set!', 'is now connected'],
  invalidCode: ["we couldn't find anything", 'Please make sure you entered the user code correctly'],
  slowDown: ['slow_down', 'too many requests', 'rate limit'],
  signedOut: ['Sign in to GitHub', 'Create your free account', 'Sign in'],
  // 追加 scope 时 GitHub 强制 sudo mode：要求重新输入账号密码才能并入新权限
  sudoMode: ['Confirm access', 'sudo mode', 'sudo_password', 're-authenticate'],
};

/** 设备码归一：去空格/连字符，保留字母数字大写 */
export function normalizeUserCode(raw) {
  const cleaned = String(raw ?? '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  return cleaned;
}

/** 校验 8 位设备码格式 */
export function assertUserCode(raw) {
  const code = normalizeUserCode(raw);
  if (code.length !== 8) {
    throw new AibotError(ErrorCode.TOOL_ARGS_INVALID, `设备码应为 8 位字母数字，实际 "${raw}"（清洗后 ${code.length} 位）`);
  }
  return code;
}

/** 页面分类：输入页面文本，返回状态标签 + 命中的特征 */
export function classifyPage(text) {
  const t = String(text ?? '');
  const hit = (arr) => arr.filter((m) => t.includes(m));
  // 判定优先级：成功 > 错误 > sudo > 输入页 > 同意 > 验证页 > 未登录
  if (hit(PAGE_MARKERS.success).length) return { state: 'success', hits: hit(PAGE_MARKERS.success) };
  if (hit(PAGE_MARKERS.invalidCode).length) return { state: 'invalid_code', hits: hit(PAGE_MARKERS.invalidCode) };
  if (hit(PAGE_MARKERS.slowDown).length) return { state: 'slow_down', hits: hit(PAGE_MARKERS.slowDown) };
  if (hit(PAGE_MARKERS.sudoMode).length) return { state: 'sudo_mode', hits: hit(PAGE_MARKERS.sudoMode) };
  if (hit(PAGE_MARKERS.codeInput).length) return { state: 'code_input', hits: hit(PAGE_MARKERS.codeInput) };
  if (hit(PAGE_MARKERS.consent).length >= 2) return { state: 'consent', hits: hit(PAGE_MARKERS.consent) };
  if (hit(PAGE_MARKERS.verifySession).length >= 2) return { state: 'verify_session', hits: hit(PAGE_MARKERS.verifySession) };
  if (hit(PAGE_MARKERS.signedOut).length >= 1 && !t.includes('Device Activation')) return { state: 'signed_out', hits: hit(PAGE_MARKERS.signedOut) };
  return { state: 'unknown', hits: [] };
}

/** 设备码 8 格选择器（#user-code-4 是隐藏的 "-" 分隔符，跳过） */
export const CODE_INPUT_SELECTORS = [
  '#user-code-0', '#user-code-1', '#user-code-2', '#user-code-3',
  '#user-code-5', '#user-code-6', '#user-code-7', '#user-code-8',
];

/**
 * 执行设备码授权剧本
 *
 * @param {object} p
 * @param {import('./browser.mjs').BrowserDriver} p.driver
 * @param {import('./gate.mjs').AuthorizationGate} p.gate
 * @param {string} p.userCode            8 位设备码（原始或归一化均可）
 * @param {string} [p.deviceUrl]         设备授权页 URL
 * @param {string} p.writeToken          AuthorizationGate 针对 authorize 动作签发的一次性令牌
 * @param {object} [p.logger]
 * @param {(ev:object)=>void} [p.onEvent]
 * @param {number} [p.maxSteps]
 * @returns {Promise<{ok:boolean, state:string, steps:object[], detail:string}>}
 */
export async function runDevicePlaybook({
  driver, gate, userCode, deviceUrl = 'https://github.com/login/device',
  writeToken, logger, onEvent = () => {}, maxSteps = 12,
}) {
  const code = assertUserCode(userCode);
  const steps = [];
  const record = (step) => { steps.push(step); onEvent({ type: 'step', ...step }); logger?.info?.('subbot.step', step); };

  // —— 授权门：整个授权流程属于 commit 级动作，必须持令牌 ——
  if (!gate) throw new AibotError(ErrorCode.TOOL_PATH_DENIED, '缺少授权门（AuthorizationGate）');
  gate.authorize({ action: 'authorize', target: deviceUrl, token: writeToken });
  record({ name: 'gate', status: 'ok', detail: 'authorize 动作已获一次性令牌授权' });

  // —— 第 1 步：打开设备授权页 ——
  const opened = await driver.open(deviceUrl, { scope: `aibot-auth-${Date.now()}` });
  record({ name: 'open', status: 'ok', detail: `已打开 ${deviceUrl}（refs=${opened.refCount}）` });

  let lastState = 'unknown';
  for (let i = 0; i < maxSteps; i++) {
    // 每轮先同步，拿到最新页面文本
    const snap = await driver.snapshot();
    const cls = classifyPage(snap);
    lastState = cls.state;
    record({ name: `classify#${i}`, status: cls.state, detail: cls.hits.join(' / ') || '(无特征命中)' });

    switch (cls.state) {
      case 'success': {
        await driver.close().catch(() => {});
        return { ok: true, state: 'success', steps, detail: '设备授权成功：账号已连接到应用' };
      }

      case 'invalid_code': {
        await driver.close().catch(() => {});
        return { ok: false, state: 'invalid_code', steps, detail: '设备码无效或已过期，请重新获取设备码' };
      }

      case 'slow_down': {
        await driver.close().catch(() => {});
        return { ok: false, state: 'slow_down', steps, detail: '提交过快被限流，请等待后重试（OAuth slow_down）' };
      }

      case 'signed_out': {
        // 未登录：需要人工接管，剧本不尝试自动登录（无凭据，也不该有）
        record({ name: 'need_human', status: 'blocked', detail: '页面要求登录，子 bot 不持有登录凭据，需人工登录后重试' });
        await driver.close().catch(() => {});
        return { ok: false, state: 'signed_out', steps, detail: '浏览器未登录 GitHub，请先人工登录再运行' };
      }

      case 'sudo_mode': {
        // 追加 scope 时 GitHub 强制 sudo mode：要求重输账号密码才能并入新权限。
        // 这一步无法也不应该自动化 —— 子 bot 不持有凭据，必须把控制权交还操作员。
        // 关键：**不关闭浏览器**，页面要留给操作员当场输入密码。
        record({
          name: 'need_human',
          status: 'blocked',
          detail: 'GitHub 要求 sudo mode 密码复确认（追加 scope 的强制安全步骤），已保留浏览器页面待操作员输入',
        });
        return {
          ok: false,
          state: 'sudo_mode',
          needsHuman: true,
          steps,
          detail:
            'GitHub 要求 sudo mode 密码复确认：在浏览器当前页输入账号密码并点 Confirm 即可完成授权。' +
            '子 bot 不持有任何凭据，故停在此处交还控制权（浏览器已保持打开）。',
        };
      }

      case 'verify_session': {
        // 「Continue as <user>」页：点提交按钮是 <input type=submit value=Continue>
        const r = await driver.click('form input[type="submit"][value="Continue"]');
        record({ name: 'click_continue', status: r.ok ? 'ok' : 'fail', detail: r.detail });
        if (!r.ok) {
          await driver.close().catch(() => {});
          throw new AibotError(ErrorCode.TOOL_EXEC_FAILED, `点击 Continue 失败: ${r.detail}`);
        }
        await driver.sync().catch(() => {});
        continue;
      }

      case 'code_input': {
        // 逐格填充，模拟人工逐字符输入；每格回读校验
        for (let k = 0; k < 8; k++) {
          const sel = CODE_INPUT_SELECTORS[k];
          const ch = code[k];
          const f = await driver.fill(sel, ch);
          if (!f.ok) {
            await driver.close().catch(() => {});
            throw new AibotError(ErrorCode.TOOL_EXEC_FAILED, `填写第 ${k + 1} 格失败: ${f.detail}`);
          }
          const back = await driver.readField(sel, 'value');
          if (String(back).toUpperCase() !== ch) {
            await driver.close().catch(() => {});
            throw new AibotError(ErrorCode.TOOL_EXEC_FAILED, `第 ${k + 1} 格回读不一致：期望 ${ch} 实际 "${back}"`);
          }
        }
        record({ name: 'fill_code', status: 'ok', detail: `8 格已逐格填写并回读校验：${code.slice(0, 2)}****${code.slice(-2)}` });

        // 提交
        const sub = await driver.click('input[type="submit"][value="Continue"]');
        record({ name: 'submit_code', status: sub.ok ? 'ok' : 'fail', detail: sub.detail });
        if (!sub.ok) {
          await driver.close().catch(() => {});
          throw new AibotError(ErrorCode.TOOL_EXEC_FAILED, `提交设备码失败: ${sub.detail}`);
        }
        await driver.sync().catch(() => {});
        continue;
      }

      case 'consent': {
        // 授权同意页：这是「授予 scope」的关键一步，点 Authorize
        const r = await driver.click('input[type="submit"][value*="Authorize"], button[type="submit"][value*="Authorize"]');
        record({ name: 'click_authorize', status: r.ok ? 'ok' : 'fail', detail: r.detail });
        if (!r.ok) {
          // 有些版本 Authorize 是普通 button，退而用文本匹配的 ref 点击
          await driver.close().catch(() => {});
          throw new AibotError(ErrorCode.TOOL_EXEC_FAILED, `点击 Authorize 失败: ${r.detail}`);
        }
        await driver.sync().catch(() => {});
        continue;
      }

      default: {
        // unknown：可能是加载中，等一下再同步；连续两次 unknown 则放弃
        if (i > 0 && lastState === 'unknown') {
          await driver.close().catch(() => {});
          return { ok: false, state: 'unknown', steps, detail: '无法识别页面状态，已停止（避免盲操作）。请人工检查浏览器当前页面。' };
        }
        await new Promise((r) => setTimeout(r, 1200));
        await driver.sync().catch(() => {});
        continue;
      }
    }
  }

  await driver.close().catch(() => {});
  return { ok: false, state: `max_steps(${lastState})`, steps, detail: `超过最大步数 ${maxSteps} 仍未完成` };
}
