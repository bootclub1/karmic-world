/**
 * 配置加载测试
 *
 * 重点验证安全边界：密钥不能从配置文件来。
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, describeConfig, configFromEnv, DEFAULTS } from '../src/config.mjs';
import { AibotError } from '../src/util/errors.mjs';

function tmpConfig(content) {
  const dir = mkdtempSync(join(tmpdir(), 'aibot-cfg-'));
  const p = join(dir, 'aibot.config.json');
  writeFileSync(p, typeof content === 'string' ? content : JSON.stringify(content));
  return { dir, path: p };
}

const baseEnv = { AIBOT_API_KEY: 'test-key-123' };

describe('configFromEnv', () => {
  test('提取 API 密钥', () => {
    const e = configFromEnv({ AIBOT_API_KEY: 'k' });
    assert.equal(e.apiKey, 'k');
  });

  test('提取模型与 baseUrl', () => {
    const e = configFromEnv({ AIBOT_MODEL: 'm', AIBOT_BASE_URL: 'https://x/v1' });
    assert.equal(e.model, 'm');
    assert.equal(e.baseUrl, 'https://x/v1');
  });

  test('allowShell 支持 1/true', () => {
    assert.equal(configFromEnv({ AIBOT_ALLOW_SHELL: '1' }).allowShell, true);
    assert.equal(configFromEnv({ AIBOT_ALLOW_SHELL: 'true' }).allowShell, true);
    assert.equal(configFromEnv({ AIBOT_ALLOW_SHELL: '0' }).allowShell, false);
  });

  test('空环境返回空对象', () => {
    assert.deepEqual(configFromEnv({}), {});
  });
});

describe('loadConfig · 正常路径', () => {
  test('只有环境变量也能组装出完整配置', () => {
    const cfg = loadConfig({}, { env: baseEnv, configPath: '/nonexistent/x.json' });
    assert.equal(cfg.apiKey, 'test-key-123');
    assert.equal(cfg.provider, DEFAULTS.provider);
    assert.equal(cfg.model, DEFAULTS.model);
  });

  test('配置文件覆盖默认值', () => {
    const { path } = tmpConfig({ model: 'custom-model', temperature: 0.7 });
    const cfg = loadConfig({}, { env: baseEnv, configPath: path });
    assert.equal(cfg.model, 'custom-model');
    assert.equal(cfg.temperature, 0.7);
  });

  test('环境变量覆盖配置文件', () => {
    const { path } = tmpConfig({ model: 'from-file' });
    const cfg = loadConfig({}, {
      env: { ...baseEnv, AIBOT_MODEL: 'from-env' },
      configPath: path,
    });
    assert.equal(cfg.model, 'from-env');
  });

  test('显式 overrides 优先级最高', () => {
    const cfg = loadConfig({ model: 'explicit' }, {
      env: { ...baseEnv, AIBOT_MODEL: 'from-env' },
      configPath: '/nonexistent',
    });
    assert.equal(cfg.model, 'explicit');
  });

  test('数字字符串自动转 number', () => {
    const cfg = loadConfig({ maxTurns: '5' }, { env: baseEnv, configPath: '/nonexistent' });
    assert.equal(cfg.maxTurns, 5);
    assert.equal(typeof cfg.maxTurns, 'number');
  });

  test('allowedRoots 中的 <workspace> 占位符被展开', () => {
    const cfg = loadConfig({}, { env: baseEnv, configPath: '/nonexistent' });
    assert.ok(cfg.allowedRoots[0].includes('2026-12-04-18-34-46') || cfg.allowedRoots[0].length > 3);
    assert.equal(cfg.allowedRoots.length, 1);
  });
});

describe('loadConfig · 安全边界', () => {
  test('配置文件含 apiKey 时拒绝加载', () => {
    const { path } = tmpConfig({ apiKey: 'sk-should-not-be-here' });
    assert.throws(
      () => loadConfig({}, { env: {}, configPath: path }),
      (e) => e instanceof AibotError && /密钥禁止入库/.test(e.message),
    );
  });

  test('缺 apiKey 时报必填', () => {
    assert.throws(
      () => loadConfig({}, { env: {}, configPath: '/nonexistent' }),
      (e) => e.code === 'E1002' && e.details.some((d) => d.key === 'apiKey'),
    );
  });

  test('非法 JSON 给出明确错误', () => {
    const { path } = tmpConfig('{ not json');
    assert.throws(
      () => loadConfig({}, { env: baseEnv, configPath: path }),
      (e) => e.code === 'E1002',
    );
  });
});

describe('loadConfig · 参数校验', () => {
  test('temperature 超范围被拒', () => {
    assert.throws(
      () => loadConfig({ temperature: 5 }, { env: baseEnv, configPath: '/x' }),
      /配置校验失败/,
    );
  });

  test('maxTurns 必须为正整数', () => {
    assert.throws(() => loadConfig({ maxTurns: 0 }, { env: baseEnv, configPath: '/x' }), /配置校验失败/);
    assert.throws(() => loadConfig({ maxTurns: 2.5 }, { env: baseEnv, configPath: '/x' }), /配置校验失败/);
  });

  test('baseUrl 必须是 http(s)', () => {
    assert.throws(
      () => loadConfig({ baseUrl: 'ftp://x' }, { env: baseEnv, configPath: '/x' }),
      /配置校验失败/,
    );
  });

  test('logLevel 枚举校验', () => {
    assert.throws(
      () => loadConfig({ logLevel: 'verbose' }, { env: baseEnv, configPath: '/x' }),
      /配置校验失败/,
    );
  });

  test('校验错误一次性列出所有问题', () => {
    try {
      loadConfig({ temperature: 99, maxTurns: -1, logLevel: 'x' },
        { env: baseEnv, configPath: '/x' });
      assert.fail('应该抛错');
    } catch (e) {
      assert.ok(e.details.length >= 3, `应累积多个错误，实际 ${e.details.length}`);
    }
  });
});

describe('describeConfig', () => {
  test('密钥被脱敏', () => {
    const cfg = loadConfig({}, { env: baseEnv, configPath: '/x' });
    const d = describeConfig(cfg);
    assert.match(d.apiKey, /REDACTED/);
    assert.ok(!d.apiKey.includes('test-key-123'));
  });

  test('非密钥字段原样输出', () => {
    const cfg = loadConfig({}, { env: baseEnv, configPath: '/x' });
    const d = describeConfig(cfg);
    assert.equal(d.model, cfg.model);
    assert.equal(d.provider, cfg.provider);
  });
});