/**
 * 路径沙箱
 *
 * 威胁模型：模型的输出不可信。它能生成任意路径字符串，
 * 包括 ../../etc/passwd、C:\Windows\System32、符号链接逃逸。
 *
 * 防线：
 * 1. 先 resolve 成绝对路径（消除 .. 和相对段）
 * 2. 再用 realpath 解析符号链接（防止 link 指向沙箱外）
 * 3. 最后做前缀匹配，必须落在 allowedRoots 之一内
 * 4. 拒绝空字节、UNC 路径、设备路径
 *
 * 已知局限：TOCTOU 竞态（检查与使用之间被换掉）。
 * 对本地单用户 agent 可接受；多租户场景需要 openat 级别的原子性。
 */

import { resolve, sep, isAbsolute, normalize } from 'node:path';
import { realpathSync, existsSync } from 'node:fs';
import { AibotError, ErrorCode } from '../util/errors.mjs';

const DANGEROUS_PREFIXES = [
  '\\\\',            // UNC \\server\share
  '\\\\.\\',         // Windows device namespace
  '//./',
  '//?/',
];

/**
 * @param {string} target 模型给出的相对或绝对路径
 * @param {object} ctx    { workspace, allowedRoots }
 * @returns {string} 校验通过的绝对真实路径
 */
export function resolveSafePath(target, ctx) {
  if (typeof target !== 'string' || target.length === 0) {
    throw new AibotError(ErrorCode.TOOL_PATH_DENIED, '路径为空');
  }
  if (target.includes('\0')) {
    throw new AibotError(ErrorCode.TOOL_PATH_DENIED, '路径含空字节', { details: { target } });
  }
  for (const p of DANGEROUS_PREFIXES) {
    if (target.startsWith(p)) {
      throw new AibotError(ErrorCode.TOOL_PATH_DENIED, `拒绝访问设备/UNC 路径: ${target}`);
    }
  }

  const base = ctx.workspace;
  const abs = isAbsolute(target) ? normalize(target) : resolve(base, target);

  // 解析符号链接：只有已存在的路径才能 realpath
  let real = abs;
  if (existsSync(abs)) {
    try {
      real = realpathSync.native(abs);
    } catch (e) {
      throw new AibotError(ErrorCode.TOOL_PATH_DENIED, `路径解析失败: ${target}`, { cause: e });
    }
  }

  const roots = (ctx.allowedRoots ?? [base]).map((r) => {
    try {
      return existsSync(r) ? realpathSync.native(r) : resolve(r);
    } catch {
      return resolve(r);
    }
  });

  const ok = roots.some((root) => {
    if (real === root) return true;
    const withSep = root.endsWith(sep) ? root : root + sep;
    return real.startsWith(withSep);
  });

  if (!ok) {
    throw new AibotError(
      ErrorCode.TOOL_PATH_DENIED,
      `路径越界：${target} 不在允许范围内`,
      { details: { resolved: real, allowedRoots: roots } },
    );
  }
  return real;
}

/**
 * 命令白名单校验
 *
 * 不做「黑名单关键词过滤」——那永远可绕过（"r""m"、$IFS、base64 解码）。
 * 只允许白名单里的可执行文件，且禁止 shell 元字符，从根上杜绝注入。
 */
const ALLOWED_COMMANDS = new Set([
  'ls', 'cat', 'head', 'tail', 'wc', 'grep', 'find', 'sort', 'uniq',
  'git', 'node', 'npm', 'python', 'python3', 'echo', 'pwd', 'date',
  'tree', 'du', 'df', 'stat', 'file', 'which', 'env',
]);

/** shell 元字符：出现即拒绝（我们不用 shell 解释，只用 spawn 直接执行） */
const SHELL_META = /[;&|`$><\n\r\\(){}[\]*?~!#]/;

export function assertCommandAllowed(cmd, args = []) {
  if (!ALLOWED_COMMANDS.has(cmd)) {
    throw new AibotError(
      ErrorCode.TOOL_CMD_DENIED,
      `命令不在白名单: ${cmd}`,
      { details: { allowed: [...ALLOWED_COMMANDS] } },
    );
  }
  for (const a of args) {
    if (typeof a !== 'string') {
      throw new AibotError(ErrorCode.TOOL_CMD_DENIED, '参数必须为字符串');
    }
    if (SHELL_META.test(a)) {
      throw new AibotError(ErrorCode.TOOL_CMD_DENIED, `参数含 shell 元字符: ${a}`);
    }
  }
}

export { ALLOWED_COMMANDS };