/**
 * 子 bot：BrowserAuthorizer 的完整组装
 *
 * 一个「子 bot」在本框架里的定义：
 *   受限工具集 + 确定性剧本 + 独立授权边界 + 可审计
 *
 * 它不像主 Agent 那样自由编排工具，而是：
 *   - 只能调用白名单内的浏览器动作
 *   - 写/提交动作必须持一次性令牌
 *   - 优先走审查过的剧本（runbook / device playbook），不临场发明点击
 *
 * 对外门面（facade）：
 *   doctor()                       环境自检（bsk + browser 在线）
 *   issueWriteToken(action, meta)  领一次性令牌（写/提交类动作前必须）
 *   authorizeWithCode({code})      跑设备码授权剧本
 *   runBook({steps, targetHost})   跑自定义剧本
 *   tools()                        返回可挂给主 Agent 的工具清单
 */

import { AuthorizationGate, DEFAULT_ALLOWED_HOSTS } from './gate.mjs';
import { BrowserDriver, resolveBskBin } from './browser.mjs';
import { runDevicePlaybook, classifyPage, assertUserCode } from './playbook-device.mjs';
import { runRunbook } from './runbook.mjs';
import { AibotError, ErrorCode } from '../util/errors.mjs';

export { AuthorizationGate, ACTION_CLASS } from './gate.mjs';
export { BrowserDriver, resolveBskBin } from './browser.mjs';
export { runDevicePlaybook } from './playbook-device.mjs';
export { runRunbook } from './runbook.mjs';

export class BrowserAuthorizerSubbot {
  /**
   * @param {object} opts
   * @param {string[]} [opts.allowedHosts]
   * @param {string}   [opts.bskBin]
   * @param {object}   [opts.logger]
   * @param {(ev:object)=>void} [opts.onAudit]
   */
  constructor({ allowedHosts, bskBin, logger, onAudit } = {}) {
    this.logger = logger;
    this.gate = new AuthorizationGate({ allowedHosts, logger, onAudit });
    this.driver = new BrowserDriver({ bin: bskBin, logger });
    this.name = 'browser-authorizer';
  }

  /** bsk 是否就绪、浏览器是否在线 */
  async doctor() {
    const [bsk, browsers] = await Promise.all([
      this.driver.doctor(),
      this.driver.browsers().catch((e) => ({ ok: false, error: e.message })),
    ]);
    return { bsk, browsers, bskBin: resolveBskBin(this.driver.bin) };
  }

  /**
   * 领一次性写令牌。humanApproval 用于留痕（谁批准的、为什么）。
   * 默认目标是设备授权页所在 host。
   */
  issueWriteToken({ action = 'authorize', target = 'https://github.com/login/device', approval } = {}) {
    return this.gate.issueToken({ action, target, approval, meta: { subbot: this.name } });
  }

  /**
   * 跑设备码授权剧本（完整授权流程）
   * @param {{code:string, writeToken:string, deviceUrl?:string}} p
   */
  async authorizeWithCode({ code, writeToken, deviceUrl }) {
    const norm = assertUserCode(code);
    const res = await runDevicePlaybook({
      driver: this.driver,
      gate: this.gate,
      userCode: norm,
      deviceUrl,
      writeToken,
      logger: this.logger,
    });
    return { ...res, code: `${norm.slice(0, 2)}****${norm.slice(-2)}` };
  }

  /** 跑自定义声明式剧本 */
  async runBook({ steps, targetHost = 'github.com', writeToken, params }) {
    return runRunbook({
      steps, driver: this.driver, gate: this.gate,
      targetHost, writeToken, params, logger: this.logger,
    });
  }
}

export { classifyPage };
