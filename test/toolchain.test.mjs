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
import { readFileSync, readdirSync, writeFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { collectTestFiles, buildTestArgs, TEST_FILE_PATTERN } from '../scripts/run-tests.mjs';
import { collectMjs, checkFile } from '../scripts/lint-syntax.mjs';
import { DEFAULT_MATRIX, MATRIX_STEPS, parseMatrix, resolveRunner } from '../scripts/ci-matrix.mjs';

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

describe('工具链 · 跨版本矩阵', () => {
  test('默认矩阵覆盖 engines 下限与主流 LTS', () => {
    assert.deepEqual([...DEFAULT_MATRIX], [18, 20, 22]);
    const { engines } = readPkg();
    const minMajor = Number(String(engines.node).match(/(\d+)/)[1]);
    assert.equal(DEFAULT_MATRIX[0], minMajor, '矩阵首项必须等于 engines.node 下限');
  });

  test('矩阵版本解析：默认值、自定义、去重排序、拒绝非法输入', () => {
    assert.deepEqual(parseMatrix(undefined), [18, 20, 22]);
    assert.deepEqual(parseMatrix(''), [18, 20, 22]);
    assert.deepEqual(parseMatrix('22,18'), [18, 22]);
    assert.deepEqual(parseMatrix('20,20,18'), [18, 20]);
    assert.throws(() => parseMatrix('18,abc'), /非法的 Node 版本号/);
    assert.throws(() => parseMatrix('-1'), /非法的 Node 版本号/);
  });

  test('每一步都指向真实存在的脚本文件（杜绝内联代码与拼写漂移）', () => {
    for (const step of MATRIX_STEPS) {
      const full = join(ROOT, step.script);
      assert.ok(existsSync(full), `矩阵步骤 ${step.name} 指向不存在的文件：${step.script}`);
      assert.ok(!step.script.includes('*'), '矩阵步骤不得使用通配符');
    }
    const names = MATRIX_STEPS.map((s) => s.name);
    assert.deepEqual(names, ['syntax', 'unit', 'e2e', 'subbot-smoke']);
  });

  test('解析执行器：当前版本用自身可执行文件，其余走 npx', () => {
    const curMajor = Number(process.versions.node.split('.')[0]);
    const self = resolveRunner(curMajor);
    assert.equal(self.cmd, process.execPath);
    assert.deepEqual(self.prefix, []);

    const other = resolveRunner(curMajor === 18 ? 20 : 18);
    assert.equal(other.cmd, 'npx');
    assert.deepEqual(other.prefix, ['-y', `node@${curMajor === 18 ? 20 : 18}`]);
  });
});

describe('工具链 · CI 门禁接线（绕开 workflow scope 限制）', () => {
  const gateScript = () => readFileSync(join(ROOT, '.github', 'ci', 'gate-ci.sh'), 'utf8');
  /** 只保留真正的命令行，剔除注释 —— 否则注释里的示例文本会误伤断言 */
  const gateCommands = () =>
    gateScript()
      .split('\n')
      .filter((line) => {
        const t = line.trim();
        return t !== '' && !t.startsWith('#');
      })
      .join('\n');

  test('gate 门禁脚本调用矩阵，且实际命令不触碰 workflows 目录', () => {
    const raw = gateScript();
    assert.ok(raw.includes('scripts/ci-matrix.mjs'), 'gate-ci.sh 应调用矩阵脚本');
    // 关键不变量：矩阵不得依赖 .github/workflows/ —— 修改该目录需要 workflow scope
    assert.ok(
      !gateCommands().includes('.github/workflows/'),
      '门禁脚本的实际命令不应引用 workflows 目录',
    );
  });

  test('gate 门禁脚本不含内联 node 代码（引号转义地狱 + 无法单测）', () => {
    assert.ok(!/node\s+-e\s/.test(gateCommands()), 'gate-ci.sh 不得使用 node -e 内联代码');
  });

  test('矩阵脚本与冒烟脚本均可被 node --check 解析', async () => {
    assert.equal(await checkFile(join(ROOT, 'scripts', 'ci-matrix.mjs')), null);
    assert.equal(await checkFile(join(ROOT, 'scripts', 'smoke-subbot.mjs')), null);
  });

  test('冒烟脚本实际可运行且退出码为 0（不依赖浏览器）', async () => {
    const { execFileSync } = await import('node:child_process');
    const out = execFileSync(process.execPath, [join(ROOT, 'scripts', 'smoke-subbot.mjs')], {
      encoding: 'utf8',
    });
    assert.ok(out.includes('冒烟通过'), `冒烟输出异常：${out}`);
  });
});
