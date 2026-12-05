/**
 * 配置加载与校验
 *
 * 优先级（后者覆盖前者）：
 *   1. 内置默认值
 *   2. aibot.config.json（仓库根，可入库，不含密钥）
 *   3. 环境变量（密钥只能从这里进）
 *   4. 显式覆盖（CLI 参数）
 *
 * 关键设计：密钥绝不进配置文件。配置文件可入库，环境变量不可。
 */

import { readFileSync, existsSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AibotError, ErrorCode } from './util/errors.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * 仓库根定位
 * src/config.mjs → 上两级
 * 但如果被 symlink 或从别处调用，用 git rev-parse 更可靠（有 git 的仓库）
 */
function findRepoRoot() {
  const byPath = resolve(__dirname, '..');
  try {
    const out = execSync('git rev-parse --show-toplevel', {
      cwd: byPath, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (out) return out.replace(/\\/g, '/');
  } catch { /* 非 git 环境退回路径推导 */ }
  return byPath;
}

export const REPO_ROOT = findRepoRoot();

export const DEFAULTS = Object.freeze({
  provider: 'openai',
  baseUrl: 'https://api.openai.com/v1',
  model: 'gpt-4o-mini',
  temperature: 0,
  maxTurns: 12,
  timeoutMs: 60000,
  logLevel: 'info',
  streaming: false,
  workspace: process.cwd(),
  /** 工具沙箱：允许访问的根目录白名单（相对 REPO_ROOT 或绝对路径） */
  allowedRoots: ['<workspace>'],
  /** 是否允许执行 shell 命令（默认关，安全优先） */
  allowShell: false,
  /** 单次会话最大累计 token（防失控烧钱） */
  maxTotalTokens: 200000,
});

/** 配置项类型与校验规则 —— 单一事实来源 */
const SCHEMA = {
  provider:    { type: 'string', required: true },
  baseUrl:     { type: 'string', required: true, pattern: /^https?:\/\// },
  model:       { type: 'string', required: true },
  apiKey:      { type: 'string', required: true, secret: true },
  temperature: { type: 'number', min: 0, max: 2 },
  maxTurns:    { type: 'number', min: 1, max: 100, integer: true },
  timeoutMs:   { type: 'number', min: 1000, max: 600000, integer: true },
  logLevel:    { type: 'string', enum: ['debug', 'info', 'warn', 'error', 'silent'] },
  streaming:   { type: 'boolean' },
  workspace:   { type: 'string' },
  allowedRoots:{ type: 'array' },
  allowShell:  { type: 'boolean' },
  maxTotalTokens: { type: 'number', min: 1000, integer: true },
};

function validate(cfg) {
  const problems = [];
  for (const [key, rule] of Object.entries(SCHEMA)) {
    const v = cfg[key];
    if (v === undefined || v === null || v === '') {
      if (rule.required) problems.push({ key, reason: '缺失必填项' });
      continue;
    }
    if (rule.type === 'number') {
      if (typeof v !== 'number' || Number.isNaN(v)) {
        // 允许字符串数字，做一次转换
        const n = Number(v);
        if (Number.isNaN(n)) { problems.push({ key, reason: `应为数字，实际 ${typeof v}` }); continue; }
        cfg[key] = n;
      }
      if (rule.integer && !Number.isInteger(cfg[key])) problems.push({ key, reason: '应为整数' });
      if (rule.min !== undefined && cfg[key] < rule.min) problems.push({ key, reason: `应 ≥ ${rule.min}` });
      if (rule.max !== undefined && cfg[key] > rule.max) problems.push({ key, reason: `应 ≤ ${rule.max}` });
    } else if (rule.type === 'boolean') {
      if (typeof v !== 'boolean') problems.push({ key, reason: '应为布尔值' });
    } else if (rule.type === 'array') {
      if (!Array.isArray(v)) problems.push({ key, reason: '应为数组' });
    } else if (rule.type === 'string') {
      if (typeof v !== 'string') { problems.push({ key, reason: '应为字符串' }); continue; }
      if (rule.pattern && !rule.pattern.test(v)) problems.push({ key, reason: `格式不符 ${rule.pattern}` });
      if (rule.enum && !rule.enum.includes(v)) problems.push({ key, reason: `取值须为 ${rule.enum.join('|')}` });
    }
  }
  if (problems.length) {
    throw new AibotError(ErrorCode.CONFIG_INVALID, `配置校验失败（${problems.length} 项）`, { details: problems });
  }
  return cfg;
}

/** 从 JSON 文件读取（不存在则返回 null，不报错） */
function readConfigFile(path) {
  if (!existsSync(path)) return null;
  let raw;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (e) {
    throw new AibotError(ErrorCode.CONFIG_NOT_FOUND, `无法读取配置文件: ${path}`, { cause: e });
  }
  try {
    return JSON.parse(raw);
  } catch (e) {
    throw new AibotError(ErrorCode.CONFIG_INVALID, `配置文件不是合法 JSON: ${path}`, { cause: e });
  }
}

/** 从环境变量提取覆盖项（密钥唯一合法入口） */
export function configFromEnv(env = process.env) {
  const e = {};
  if (env.AIBOT_API_KEY) e.apiKey = env.AIBOT_API_KEY;
  if (env.AIBOT_PROVIDER) e.provider = env.AIBOT_PROVIDER;
  if (env.AIBOT_BASE_URL) e.baseUrl = env.AIBOT_BASE_URL;
  if (env.AIBOT_MODEL) e.model = env.AIBOT_MODEL;
  if (env.AIBOT_LOG_LEVEL) e.logLevel = env.AIBOT_LOG_LEVEL;
  if (env.AIBOT_MAX_TURNS) e.maxTurns = env.AIBOT_MAX_TURNS;
  if (env.AIBOT_ALLOW_SHELL) e.allowShell = env.AIBOT_ALLOW_SHELL === '1' || env.AIBOT_ALLOW_SHELL === 'true';
  return e;
}

/**
 * 组装最终配置
 * @param {object} [overrides] CLI 显式覆盖
 * @param {object} [opts] { env, configPath }
 */
export function loadConfig(overrides = {}, opts = {}) {
  const env = opts.env ?? process.env;
  const configPath = opts.configPath ?? join(REPO_ROOT, 'aibot.config.json');

  const cfg = { ...DEFAULTS };

  // 顺序即优先级（后覆盖前）：默认 → 文件 → 环境变量 → 显式覆盖
  const fileCfg = readConfigFile(configPath);
  if (fileCfg) {
    // 配置文件中若出现密钥字段，明确警告并忽略 —— 密钥必须走环境变量
    if (fileCfg.apiKey) {
      throw new AibotError(
        ErrorCode.CONFIG_INVALID,
        `配置文件 ${configPath} 内含 apiKey，密钥禁止入库。请改用环境变量 AIBOT_API_KEY`,
      );
    }
    Object.assign(cfg, fileCfg);
  }

  Object.assign(cfg, configFromEnv(env));
  Object.assign(cfg, overrides);

  // 展开占位符
  if (Array.isArray(cfg.allowedRoots)) {
    cfg.allowedRoots = cfg.allowedRoots.map((r) =>
      r === '<workspace>' ? resolve(cfg.workspace) : resolve(REPO_ROOT, r));
  }
  cfg.workspace = resolve(cfg.workspace);

  return validate(cfg);
}

/** 供 CLI --show-config 使用：导出但不泄露密钥 */
export function describeConfig(cfg) {
  const out = {};
  for (const [k, v] of Object.entries(cfg)) {
    if (k.startsWith('$')) continue; // 跳过注释等元字段
    out[k] = SCHEMA[k]?.secret && v ? `[REDACTED ${String(v).length} chars]` : v;
  }
  return out;
}