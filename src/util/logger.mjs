/**
 * 结构化日志
 *
 * 设计取舍：
 * - 输出 NDJSON 到 stderr/stdout，方便管道给 jq 或采集器
 * - 级别过滤在前端做，简单可预测
 * - 支持从环境变量注入 traceId，串联一次完整 agent 运行
 * - 绝不记录密钥：redact() 在序列化前拦截
 */

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

/** 需要脱敏的键名（小写比较） */
const SECRET_KEYS = new Set([
  'apikey', 'api_key', 'token', 'authorization', 'password',
  'secret', 'accesstoken', 'access_token', 'refreshtoken',
  'privatekey', 'private_key', 'cookie', 'set-cookie',
]);

/** 值里形如凭证的片段也一并抹掉 */
const SECRET_VALUE_PATTERNS = [
  /(gh[pousr]_[A-Za-z0-9]{20,})/g,
  /(github_pat_[A-Za-z0-9_]{20,})/g,
  /(AKIA[0-9A-Z]{16})/g,
  /(sk-[A-Za-z0-9]{20,})/g,
  /(xox[baprs]-[A-Za-z0-9-]{10,})/g,
  /(AIza[0-9A-Za-z_-]{30,})/g,
  /(Bearer\s+[A-Za-z0-9._-]{10,})/gi,
];

function redactValue(v) {
  if (typeof v !== 'string') return v;
  let out = v;
  for (const re of SECRET_VALUE_PATTERNS) out = out.replace(re, '[REDACTED]');
  return out;
}

/** 递归脱敏：键名命中直接替换，值内命中做正则抹除 */
export function redact(obj, depth = 0) {
  if (depth > 8) return '[depth-limit]';
  if (obj === null || obj === undefined) return obj;
  if (typeof obj === 'string') return redactValue(obj);
  if (typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map((x) => redact(x, depth + 1));
  if (obj instanceof Error) return redact(obj.toJSON?.() ?? { message: obj.message }, depth + 1);

  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (SECRET_KEYS.has(k.toLowerCase())) {
      out[k] = typeof v === 'string' && v.length > 0 ? '[REDACTED]' : v;
    } else {
      out[k] = redact(v, depth + 1);
    }
  }
  return out;
}

export function createLogger({ level = 'info', stream = process.stderr, base = {} } = {}) {
  const threshold = LEVELS[level] ?? LEVELS.info;

  function emit(lvl, msg, fields) {
    if (LEVELS[lvl] < threshold) return;
    const record = {
      ts: new Date().toISOString(),
      level: lvl,
      msg: redactValue(String(msg)),
      ...redact(base),
      ...redact(fields ?? {}),
    };
    let line;
    try {
      line = JSON.stringify(record);
    } catch {
      line = JSON.stringify({ ts: record.ts, level: lvl, msg: record.msg, _error: 'unserializable' });
    }
    stream.write(line + '\n');
  }

  return {
    level,
    debug: (m, f) => emit('debug', m, f),
    info: (m, f) => emit('info', m, f),
    warn: (m, f) => emit('warn', m, f),
    error: (m, f) => emit('error', m, f),
    /** 派生带固定字段的子 logger（如绑定 traceId / turn） */
    child(extra) {
      return createLogger({ level, stream, base: { ...base, ...extra } });
    },
  };
}

/** 人类可读格式（CLI 交互模式用，非 NDJSON） */
export function createPrettyLogger({ level = 'info', stream = process.stderr, useColor = true } = {}) {
  const threshold = LEVELS[level] ?? LEVELS.info;
  const c = useColor && stream.isTTY
    ? { dim: '\x1b[2m', red: '\x1b[31m', yel: '\x1b[33m', cyn: '\x1b[36m', rst: '\x1b[0m' }
    : { dim: '', red: '', yel: '', cyn: '', rst: '' };
  const tag = { debug: `${c.dim}DBG${c.rst}`, info: `${c.cyn}INF${c.rst}`, warn: `${c.yel}WRN${c.rst}`, error: `${c.red}ERR${c.rst}` };

  function emit(lvl, msg, fields) {
    if (LEVELS[lvl] < threshold) return;
    const extra = fields && Object.keys(fields).length
      ? ' ' + c.dim + JSON.stringify(redact(fields)) + c.rst
      : '';
    stream.write(`${tag[lvl]} ${redactValue(String(msg))}${extra}\n`);
  }
  return {
    level,
    debug: (m, f) => emit('debug', m, f),
    info: (m, f) => emit('info', m, f),
    warn: (m, f) => emit('warn', m, f),
    error: (m, f) => emit('error', m, f),
    child: (extra) => createPrettyLogger({ level, stream, useColor }),
  };
}