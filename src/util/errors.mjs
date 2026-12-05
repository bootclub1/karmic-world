/**
 * 统一错误类型
 *
 * 分层的意义：调用方可以按 code 精确判定失败原因，
 * 而不是解析错误字符串（字符串匹配是最脆弱的契约）。
 */

/** 错误码枚举 —— 稳定契约，改动需同步 CHANGELOG */
export const ErrorCode = {
  // 配置类 1xxx
  CONFIG_NOT_FOUND: 'E1001',
  CONFIG_INVALID: 'E1002',
  CONFIG_MISSING_FIELD: 'E1003',

  // 工具类 2xxx
  TOOL_NOT_FOUND: 'E2001',
  TOOL_ARGS_INVALID: 'E2002',
  TOOL_EXEC_FAILED: 'E2003',
  TOOL_TIMEOUT: 'E2004',
  TOOL_PATH_DENIED: 'E2005',
  TOOL_CMD_DENIED: 'E2006',

  // LLM 类 3xxx
  LLM_REQUEST_FAILED: 'E3001',
  LLM_RATE_LIMITED: 'E3002',
  LLM_RESPONSE_INVALID: 'E3003',
  LLM_NO_PROVIDER: 'E3004',

  // Agent 类 4xxx
  AGENT_MAX_TURNS: 'E4001',
  AGENT_ABORTED: 'E4002',

  // 子 bot 类 5xxx
  SUBBOT_UNAUTHORIZED: 'E5001',
  SUBBOT_PLAYBOOK_FAILED: 'E5002',
  SUBBOT_BROWSER_UNAVAILABLE: 'E5003',
};

export class AibotError extends Error {
  /**
   * @param {string} code    错误码，见 ErrorCode
   * @param {string} message 人类可读描述
   * @param {object} [opts]  { cause, details }
   */
  constructor(code, message, opts = {}) {
    super(message, opts.cause ? { cause: opts.cause } : undefined);
    this.name = 'AibotError';
    this.code = code;
    this.details = opts.details ?? null;
  }

  /** 序列化为日志友好的纯对象 */
  toJSON() {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      details: this.details,
      cause: this.cause ? String(this.cause.message ?? this.cause) : undefined,
    };
  }
}

/** 断言辅助：条件不成立时抛出带错误码的 AibotError */
export function invariant(cond, code, message, details) {
  if (!cond) throw new AibotError(code, message, { details });
}

/** 把任意异常归一为 AibotError，便于统一处理 */
export function toAibotError(err, fallbackCode = ErrorCode.TOOL_EXEC_FAILED) {
  if (err instanceof AibotError) return err;
  return new AibotError(fallbackCode, err?.message ?? String(err), { cause: err });
}