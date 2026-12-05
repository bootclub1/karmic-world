#!/usr/bin/env node
/**
 * 跨 Node 版本 / 跨平台的测试入口
 *
 * ── 为什么需要它 ──
 * 直接写 `node --test "test/*.test.mjs"` 有两个致命缺陷：
 *   1) 测试运行器的 glob 语法需 Node ≥ 21，Node 18/20 会报
 *      `Could not find 'test/*.test.mjs'`；
 *   2) 去掉引号交给 shell 展开，在 Windows（cmd.exe）下又不成立。
 * 而 `node --test test/`（目录发现）同样不稳：
 *   1) Node 21+ 会把目录当模块路径直接加载 → `MODULE_NOT_FOUND`；
 *   2) 各版本对 `test/` 目录的发现规则不一致，会把 `test/e2e.mjs`
 *      这类验收脚本一并当单测执行。
 *
 * ── 做法 ──
 * 自行枚举 `test/` 下的 `*.test.mjs`（天然排除 e2e 等非单测脚本），
 * 再把**显式文件清单**交给 `node --test` —— 显式路径在所有 Node 版本
 * 与所有平台上语义完全一致，无需任何 glob 展开。
 */
import { readdir } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEST_DIR = path.join(ROOT, 'test');

/** 单测文件命名约定：仅 `*.test.mjs` 视为单元测试 */
export const TEST_FILE_PATTERN = /\.test\.mjs$/;

/**
 * 枚举单元测试文件（相对仓库根目录的 posix 风格路径，跨平台稳定）
 * @param {string} [dir] 测试目录绝对路径
 * @returns {Promise<string[]>}
 */
export async function collectTestFiles(dir = TEST_DIR) {
  const entries = await readdir(dir, { withFileTypes: true });
  return entries
    .filter((e) => e.isFile() && TEST_FILE_PATTERN.test(e.name))
    .map((e) => e.name)
    .sort()
    .map((n) => path.posix.join('test', n));
}

/**
 * 构造传给 `node --test` 的参数列表
 *
 * 关键约束：参数中**不得出现任何通配符** —— 显式文件路径在所有
 * Node 版本与平台上语义一致，而 glob 需要 shell 或新版 Node 才能展开。
 *
 * @param {string[]} extra 额外参数（如 ['--watch']）
 * @param {string[]} files 显式测试文件路径
 * @returns {string[]}
 */
export function buildTestArgs(extra = [], files = []) {
  return ['--test', ...extra, ...files];
}

async function main() {
  const files = await collectTestFiles();

  if (files.length === 0) {
    console.error('[run-tests] 未发现任何 *.test.mjs 测试文件');
    process.exit(1);
  }

  console.log(`[run-tests] 发现 ${files.length} 个测试文件：${files.join(' ')}`);

  // 透传额外参数（如 --watch），始终放在文件清单之前
  const args = buildTestArgs(process.argv.slice(2), files);
  const child = spawn(process.execPath, args, {
    stdio: 'inherit',
    cwd: ROOT,
  });

  child.on('error', (err) => {
    console.error(`[run-tests] 无法启动 node --test：${err.message}`);
    process.exit(1);
  });

  child.on('exit', (code, signal) => {
    if (signal) {
      console.error(`[run-tests] 被信号 ${signal} 终止`);
      process.exit(1);
    }
    process.exit(code ?? 1);
  });
}

// 仅在直接运行时执行；被 import 时只导出函数，便于测试引用
const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  await main();
}
