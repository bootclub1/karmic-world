/**
 * 工具链回归测试
 *
 * 背景：本仓库曾在 `package.json` 中使用 `node --test "test/*.test.mjs"`。
 * 该写法在 Node 18/20 上直接失败（`Could not find 'test/*.test.mjs'`），
 * 而 `package.json` 又声明 `engines.node >= 18.0.0` —— 即「自称支持的
 * 最低版本上单测跑不起来」。改为 `node --test test/` 同样不可行：
 * Node 21+ 会把目录当模块加载（MODULE_NOT_FOUND），且各版本发现规则
 * 不一致，会把 `test/e2e.mjs` 验收脚本当单测执行。
 *
 * 本文件把这些结论固化为**可执行的行为断言**（而非源码文本匹配，
 * 以免被注释里的示例文本误伤），防止回归。
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { collectTestFiles, buildTestArgs, TEST_FILE_PATTERN } from '../scripts/run-tests.mjs';
import { collectMjs, checkFile } from '../scripts/lint-syntax.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const readPkg = () => JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));

describe('工具链 · 测试入口', () => {
  test('npm test 不内联任何通配符', () => {
    const { scripts } = readPkg();
    assert.ok(scripts.test, 'package.json 缺少 scripts.test');
    assert.ok(!/\*/.test(scripts.test), `scripts.test 不得包含通配符：${scripts.test}`);
    assert.equal(scripts.test, 'node scripts/run-tests.mjs');
  });

  test('传给 node --test 的参数只含显式路径，无通配符', () => {
    const args = buildTestArgs([], ['test/agent.test.mjs', 'test/subbot.test.mjs']);
    assert.deepEqual(args, ['--test', 'test/agent.test.mjs', 'test/subbot.test.mjs']);
    for (const a of args) {
      assert.ok(!a.includes('*'), `参数不得含通配符：${a}`);
    }
  });

  test('额外参数（如 --watch）位于文件清单之前', () => {
    const args = buildTestArgs(['--watch'], ['test/agent.test.mjs']);
    assert.equal(args[0], '--test');
    assert.equal(args[1], '--watch');
    assert.equal(args[2], 'test/agent.test.mjs');
  });

  test('收集规则只认 *.test.mjs，验收脚本 e2e.mjs 不被当单测执行', () => {
    assert.ok(TEST_FILE_PATTERN.test('agent.test.mjs'));
    assert.ok(!TEST_FILE_PATTERN.test('e2e.mjs'));
    assert.ok(!TEST_FILE_PATTERN.test('e2e.test.mjs.bak'));
  });

  test('入口枚举结果与 test/ 目录实际内容一致，且不含 e2e', async () => {
    const onDisk = readdirSync(join(ROOT, 'test'))
      .filter((n) => n.endsWith('.test.mjs'))
      .sort()
      .map((n) => `test/${n}`);
    const collected = await collectTestFiles();
    assert.deepEqual(collected, onDisk);
    assert.ok(collected.length > 0, '未枚举到任何测试文件');
    assert.ok(!collected.some((f) => f.includes('e2e')), 'e2e 验收脚本不得混入单元测试入口');
  });
});

describe('工具链 · 语法检查', () => {
  test('递归收集 src/ 下全部 .mjs（含子目录）', async () => {
    const files = await collectMjs();
    assert.ok(files.length > 0, '未收集到任何 .mjs 文件');
    const rel = files.map((f) => f.split(/[\\/]/).join('/').replace(/^.*?(src\/)/, '$1'));
    assert.ok(rel.includes('src/agent.mjs'), '应包含 src/agent.mjs');
    assert.ok(rel.includes('src/subbot/browser.mjs'), '应递归到 src/subbot/ 子目录');
    assert.ok(rel.every((f) => f.endsWith('.mjs')));
  });

  test('合法文件通过、语法错误文件被拒', async () => {
    assert.equal(await checkFile(join(ROOT, 'src', 'agent.mjs')), null);

    const dir = mkdtempSync(join(tmpdir(), 'aibot-lint-'));
    const bad = join(dir, 'broken.mjs');
    writeFileSync(bad, 'export const x = ;\n');
    try {
      const err = await checkFile(bad);
      assert.ok(err !== null, '语法错误文件应被拒绝');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('npm run lint:syntax 指向跨平台脚本', () => {
    assert.equal(readPkg().scripts['lint:syntax'], 'node scripts/lint-syntax.mjs');
  });
});

describe('工具链 · 版本声明', () => {
  test('engines.node 下限不高于当前运行时', () => {
    const { engines } = readPkg();
    assert.ok(engines?.node, 'package.json 缺少 engines.node');
    const m = String(engines.node).match(/(\d+)(?:\.(\d+))?/);
    assert.ok(m, `无法解析 engines.node：${engines.node}`);
    const minMajor = Number(m[1]);
    const curMajor = Number(process.versions.node.split('.')[0]);
    assert.ok(curMajor >= minMajor, `当前 Node ${process.versions.node} 低于声明下限 ${engines.node}`);
  });

  test('CI 组合脚本包含语法检查、单测与端到端', () => {
    const { scripts } = readPkg();
    assert.ok(scripts.ci.includes('lint:syntax'));
    assert.ok(scripts.ci.includes('npm test'));
    assert.ok(scripts.ci.includes('test:e2e'));
  });
});
