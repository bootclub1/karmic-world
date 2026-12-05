#!/usr/bin/env node
/**
 * 跨平台语法检查：对 `src/` 下全部 `.mjs` 执行 `node --check`
 *
 * ── 为什么不用 find/grep ──
 * `find src -name '*.mjs'` 在 Windows（cmd.exe）下不可用，
 * 会造成「本地通过、CI 失败」的假绿。用 Node 标准库遍历，
 * 保证 Windows 与 Linux 结果完全一致。
 */
import { readdir } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC_DIR = path.join(ROOT, 'src');

/** 递归收集目录下的 .mjs 文件 */
export async function collectMjs(dir = SRC_DIR) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await collectMjs(full)));
    else if (entry.isFile() && entry.name.endsWith('.mjs')) out.push(full);
  }
  return out.sort();
}

/** 对单个文件执行 node --check，返回 null 表示通过 */
export function checkFile(file) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--check', file], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.stdout.on('data', () => {});
    child.on('error', (err) => resolve(err.message));
    child.on('exit', (rc) => resolve(rc === 0 ? null : stderr.trim() || `退出码 ${rc}`));
  });
}

async function main() {
  if (!SRC_DIR) {
    console.error('[lint-syntax] 未找到 src/ 目录');
    process.exit(1);
  }

  const files = await collectMjs();
  if (files.length === 0) {
    console.error('[lint-syntax] src/ 下没有 .mjs 文件');
    process.exit(1);
  }

  let failed = 0;
  for (const file of files) {
    const rel = path.relative(ROOT, file).split(path.sep).join('/');
    const err = await checkFile(file);
    if (err === null) {
      console.log(`  ✓ ${rel}`);
    } else {
      console.error(`  ✗ ${rel}\n${err}`);
      failed += 1;
    }
  }

  const total = files.length;
  if (failed > 0) {
    console.error(`[lint-syntax] ${failed}/${total} 个文件语法检查失败`);
    process.exit(1);
  }
  console.log(`[lint-syntax] ${total}/${total} 个文件语法检查通过`);
}

const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  await main();
}
