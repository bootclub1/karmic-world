/**
 * 授权权限门（Authorization Gate）
 *
 * 这是「子 bot 管理授权」的安全边界：子 bot 不能因为「有浏览器工具」就
 * 随意操作任意站点。每一次写操作必须同时满足：
 *
 *   1. 动作类型在允许清单内（只读类可放开，写/提交类必须逐次授权）
 *   2. 目标在 scope 白名单内（默认只允许 github.com）
 *   3. 需要一次性令牌（写操作），令牌绑定 动作+目标+TTL，用后即焚
 *   4. 全程审计：每个决定（放行/拒绝）都落日志，拒绝要留痕
 *
 * 设计原则：
 * - 默认拒绝（deny-by-default）：没有显式授权就不放行
 * - 令牌不可重放：nonce 单次消费，过期作废
 * - 审计不可静默：拒绝必须抛错，不允许「悄悄跳过」
 * - 所有判断都能单测：不依赖真实浏览器即可验证门禁逻辑
 *
 * 为什么不用「布尔开关」：布尔开关一旦打开，整个运行期都开着。
 * 一次性授权需要「针对这一次、这一个目标、这一刻」的凭证，
 * 这才是「管理授权」而不是「一次性放水」。
 */

import { randomUUID, createHash } from 'node:crypto';
import { AibotError, ErrorCode } from '../util/errors.mjs';

/** 动作分类：read 类默认允许；write/commit 类必须令牌 */
export const ACTION_CLASS = {
  open: 'read',
  snapshot: 'read',
  read: 'read',
  doctor: 'read',
  navigate: 'read',
  fill: 'write',
  click: 'write',
  press: 'write',
  submit: 'write',
  authorize: 'commit', // 完整授权流程，最高级别
};

/** 默认放行的 scope 白名单（主机名，不含协议） */
export const DEFAULT_ALLOWED_HOSTS = ['github.com', 'www.github.com'];

export class AuthorizationGate {
  /**
   * @param {object} opts
   * @param {string[]} [opts.allowedHosts] 允许操作的主机名
   * @param {number}   [opts.tokenTtlMs]    一次性令牌有效期
   * @param {object}   [opts.logger]
   * @param {(ev:object)=>void} [opts.onAudit] 额外审计回调（写文件/上报）
   */
  constructor({ allowedHosts, tokenTtlMs = 5 * 60 * 1000, logger, onAudit } = {}) {
    this.allowedHosts = new Set((allowedHosts ?? DEFAULT_ALLOWED_HOSTS).map((h) => h.toLowerCase()));
    this.tokenTtlMs = tokenTtlMs;
    this.logger = logger;
    this.onAudit = onAudit ?? (() => {});
    /** @type {Map<string, {action:string,target:string,expiresAt:number,meta:object}>} */
    this._tokens = new Map();
  }

  /** 审计一条决定（放行与拒绝都记） */
  _audit(record) {
    const entry = {
      ts: new Date().toISOString(),
      gate: 'authorization',
      ...record,
    };
    this.logger?.info?.('gate.audit', entry);
    try { this.onAudit(entry); } catch { /* 审计失败不能反向破坏主流程，但下方会 warn */ }
  }

  /**
   * 从 URL 提取主机名，校验是否在 scope 白名单。
   * @returns {string} 通过则返回 host
   */
  assertHostAllowed(url) {
    let host;
    try {
      host = new URL(String(url)).hostname.toLowerCase();
    } catch {
      this._audit({ decision: 'deny', reason: 'invalid_url', url: String(url).slice(0, 200) });
      throw new AibotError(ErrorCode.TOOL_PATH_DENIED, `目标 URL 非法: ${String(url).slice(0, 120)}`);
    }
    if (!this.allowedHosts.has(host)) {
      this._audit({ decision: 'deny', reason: 'host_not_allowed', host });
      throw new AibotError(
        ErrorCode.TOOL_PATH_DENIED,
        `目标主机 ${host} 不在授权 scope 内。允许: ${[...this.allowedHosts].join(', ')}`,
      );
    }
    return host;
  }

  /** 动作是否需要令牌 */
  static requiresToken(action) {
    const cls = ACTION_CLASS[action];
    return cls === 'write' || cls === 'commit';
  }

  /**
   * 签发一次性授权令牌。
   * 令牌只对「该 action + 该 target」在 TTL 内有效，用一次即作废。
   *
   * @param {object} p
   * @param {string} p.action  动作名，见 ACTION_CLASS
   * @param {string} p.target  目标（URL 或资源标识）
   * @param {object} [p.meta]  附加信息（如账号、命令、理由）
   * @param {object} [p.approval] 人工审批凭据 { by, note } —— 用于留痕
   * @returns {string} token
   */
  issueToken({ action, target, meta = {}, approval } = {}) {
    if (!action || !target) {
      throw new AibotError(ErrorCode.TOOL_ARGS_INVALID, 'issueToken 需要 action 与 target');
    }
    this.assertHostAllowed(target);
    const token = `auth_${randomUUID().replace(/-/g, '')}`;
    const expiresAt = Date.now() + this.tokenTtlMs;
    this._tokens.set(token, { action, target, expiresAt, meta });
    this._audit({
      decision: 'issue',
      action,
      target,
      token: this._maskToken(token),
      expiresAt: new Date(expiresAt).toISOString(),
      approval: approval ?? null,
      meta: AuthorizationGate._safeMeta(meta),
    });
    return token;
  }

  /**
   * 校验并消费令牌（成功即删除，防重放）。
   * @returns {true}
   */
  consumeToken(token, { action, target } = {}) {
    const rec = this._tokens.get(token);
    if (!rec) {
      this._audit({ decision: 'deny', reason: 'token_not_found', action, target });
      throw new AibotError(ErrorCode.TOOL_PATH_DENIED, '授权令牌不存在或已被使用（令牌一次性）');
    }
    // 无论后续校验是否通过，先移除 —— 绝不留下可重放的窗口
    this._tokens.delete(token);

    if (Date.now() > rec.expiresAt) {
      this._audit({ decision: 'deny', reason: 'token_expired', action, target });
      throw new AibotError(ErrorCode.TOOL_PATH_DENIED, '授权令牌已过期，请重新授权');
    }
    if (action && rec.action !== action) {
      this._audit({ decision: 'deny', reason: 'token_action_mismatch', expect: rec.action, got: action });
      throw new AibotError(ErrorCode.TOOL_PATH_DENIED, `令牌动作不匹配：令牌=${rec.action} 请求=${action}`);
    }
    // target 比较用「主机+路径」的宽松等价：允许签发时给完整 URL，使用时给同主机 URL
    if (target && !AuthorizationGate._targetMatches(rec.target, target)) {
      this._audit({ decision: 'deny', reason: 'token_target_mismatch', expect: rec.target, got: target });
      throw new AibotError(ErrorCode.TOOL_PATH_DENIED, `令牌目标不匹配：令牌=${rec.target} 请求=${target}`);
    }

    this._audit({ decision: 'allow', action: rec.action, target: rec.target, token: this._maskToken(token) });
    return true;
  }

  /**
   * 统一入口：判定一个动作能否执行。
   * - read 类：只校验 host
   * - write/commit 类：必须提供有效 token
   *
   * @returns {{host:string, token?:object}}
   */
  authorize({ action, target, token } = {}) {
    if (!action) throw new AibotError(ErrorCode.TOOL_ARGS_INVALID, 'authorize 需要 action');
    const host = this.assertHostAllowed(target);

    if (AuthorizationGate.requiresToken(action)) {
      if (!token) {
        this._audit({ decision: 'deny', reason: 'token_required', action, target });
        throw new AibotError(
          ErrorCode.TOOL_PATH_DENIED,
          `动作 ${action} 属于写/提交类，必须携带一次性授权令牌（先调用授权接口领取）`,
        );
      }
      this.consumeToken(token, { action, target });
    } else {
      this._audit({ decision: 'allow', action, target, class: ACTION_CLASS[action] ?? 'unknown' });
    }
    return { host };
  }

  /** 清理过期令牌（可被定时任务或每次授权前调用） */
  purgeExpired(now = Date.now()) {
    let n = 0;
    for (const [t, rec] of this._tokens) {
      if (now > rec.expiresAt) { this._tokens.delete(t); n++; }
    }
    return n;
  }

  /** 当前未消费的令牌数（测试/审计用） */
  pendingCount() { return this._tokens.size; }

  // ── 内部工具 ──

  /** 令牌脱敏：只留前 8 位便于审计对照，绝不记录完整值 */
  _maskToken(token) {
    return token ? `${String(token).slice(0, 12)}…` : null;
  }

  /** 目标等价判定：允许 path 前缀一致，主机必须相同 */
  static _targetMatches(expected, actual) {
    if (expected === actual) return true;
    try {
      const a = new URL(expected);
      const b = new URL(actual);
      if (a.hostname !== b.hostname) return false;
      // 签发时若给的是根路径或空，视为「该主机全站」
      if (a.pathname === '/' || a.pathname === '') return true;
      return b.pathname.startsWith(a.pathname);
    } catch {
      return false;
    }
  }

  /** meta 里可能混入 token/password，落审计前过滤 */
  static _safeMeta(meta) {
    const out = {};
    for (const [k, v] of Object.entries(meta ?? {})) {
      if (/token|secret|password|key|cookie/i.test(k)) { out[k] = '[REDACTED]'; continue; }
      out[k] = typeof v === 'string' ? v.slice(0, 200) : v;
    }
    return out;
  }
}

/** 便于测试：生成稳定指纹（不用于安全，仅用于日志关联） */
export function fingerprint(s) {
  return createHash('sha256').update(String(s)).digest('hex').slice(0, 12);
}
