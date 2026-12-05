#!/usr/bin/env node
/**
 * 跨 Node 版本测试矩阵
 *
 * ── 为什么需要它 ──
 * 1) package.json 声明 `engines.node >= 18.0.0`，但历史上从未在 Node 18/20
 *    上真实验证过 —— 结果发现 `npm test` 在这两个版本上根本跑不起来
 *    （测试运行器的 glob 语法需 Node ≥ 21）。声明的支持范围必须被实测覆盖。
 *
 * 2) GitHub 的 workflow scope 限制使「新增一个 CI job」不可行：修改
 *    `.github/workflows/` 需要带 `workflow` scope 的令牌。而**矩阵本身
 *    不需要 workflow 文件** —— 它完全可以用脚本实现，由既有的 gate job
 *    调用（`.github/ci/` 不在该限制范围内）。这正是本文件存在的原因。
 *
 * ── 矩阵内容 ──
 * 每个 Node 版本依次跑：语法检查 → 单元测试 → 端到端验收 → 子 bot 冒烟。
 * 全部使用**文件路径**而非内联代码，保证跨平台（含 Windows）与
 * 跨 Node 版本语义一致。
 *
 * ── 用法 ──
 *   node scripts/ci-matrix.mjs                 # 默认 18,20,22
 *   AIBOT_NODE_MATRIX=18,20 node scripts/ci-matrix.mjs
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 默认矩阵：与 package.json 的 engines 下限、当前主流 LTS 对齐 */
export const DEFAULT_MATRIX = Object.freeze([18, 20, 22]);

/** 每个 Node 版本下依次执行的步骤（顺序即短路顺序） */
export const MATRIX_STEPS = Object.freeze([
  { name: 'syntax', script: 'scripts/lint-syntax.mjs', desc: '语法检查' },
  { name: 'unit', script: 'scripts/run-tests.mjs', desc: '单元测试' },
  { name: 'e2e', script: 'test/e2e.mjs', desc: '端到端验收' },
  { name: 'subbot-smoke', script: 'scripts/smoke-subbot.mjs', desc: '子 bot 冒烟' },
]);

/**
 * 解析矩阵版本列表
 * @param {string|undefined|null} raw 形如 "18,20,22"；空则用默认值
 * @returns {number[]} 去重、升序的版本列表
 */
export function parseMatrix(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return [...DEFAULT_MATRIX];
  }
  const items = String(raw)
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
  const out = [];
  for (const item of items) {
    const n = Number(item);
    if (!Number.isInteger(n) || n < 1) {
      throw new Error(`非法的 Node 版本号：${item}`);
    }
    if (!out.includes(n)) out.push(n);
  }
  if (out.length === 0) throw new Error('矩阵为空');
  return out.sort((a, b) => a - b);
}

/**
 * 决定用哪个可执行文件跑指定版本
 * - 命中当前运行时：直接用 process.execPath（无需 npx，最快也最稳）
 * - 其余版本：用 npx 拉取对应版本（npm 包 `node@<major>`）
 * @param {number} version
 * @returns {{cmd:string, prefix:string[]}}
 */
export function resolveRunner(version) {
  const currentMajor = Number(process.versions.node.split('.')[0]);
  if (currentMajor === version) {
    return { cmd: process.execPath, prefix: [] };
  }
  return { cmd: 'npx', prefix: ['-y', `node@${version}`] };
}

/**
 * 执行一个步骤
 * @returns {Promise<{ok:boolean, code:number|null, signal:string|null, error?:string}>}
 */
export function runStep(version, step, { cwd = ROOT, env = process.env, stdio = 'inherit' } = {}) {
  const { cmd, prefix } = resolveRunner(version);
  const args = [...prefix, step.script];
  // Windows 上 npx 是 .cmd，Node 无法直接 spawn，必须经 shell
  const shell = process.platform === 'win32' && cmd !== process.execPath;
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, env, stdio, shell });
    child.on('error', (err) => resolve({ ok: false, code: null, signal: null, error: err.message }));
    child.on('exit', (code, signal) =>
      resolve({ ok: code === 0 && !signal, code, signal: signal ?? null }),
    );
  });
}

async function main() {
  let matrix;
  try {
    matrix = parseMatrix(process.env.AIBOT_NODE_MATRIX);
  } catch (err) {
    console.error(`[ci-matrix] ${err.message}`);
    process.exit(2);
  }

  console.log(`[ci-matrix] Node 版本矩阵：${matrix.join(', ')}`);
  console.log(`[ci-matrix] 每个版本执行 ${MATRIX_STEPS.length} 步：${MATRIX_STEPS.map((s) => s.desc).join(' → ')}`);

  /** @type {{version:number, step:string, code:number|null, error?:string}[]} */
  const failures = [];

  for (const version of matrix) {
    console.log(`\n═══ Node ${version} ═══`);
    for (const step of MATRIX_STEPS) {
      const t0 = Date.now();
      const r = await runStep(version, step);
      const secs = ((Date.now() - t0) / 1000).toFixed(1);
      if (r.ok) {
        console.log(`  ✓ ${step.name}（${step.desc}） ${secs}s`);
      } else {
        const why = r.error ?? (r.signal ? `被信号 ${r.signal} 终止` : `退出码 ${r.code}`);
        console.error(`  ✗ ${step.name}（${step.desc}） ${secs}s —— ${why}`);
        failures.push({ version, step: step.name, code: r.code, error: r.error });
      }
    }
  }

  console.log('');
  if (failures.length > 0) {
    console.error(`[ci-matrix] 矩阵失败 ${failures.length} 项：`);
    for (const f of failures) {
      console.error(`  · Node ${f.version} · ${f.step}${f.error ? ` —— ${f.error}` : ''}`);
    }
    process.exit(1);
  }
  console.log(`[ci-matrix] 全部通过（${matrix.length} 个 Node 版本 × ${MATRIX_STEPS.length} 步）`);
}

const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  await main();
}
