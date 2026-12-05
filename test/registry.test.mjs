/**
 * 工具注册表与参数校验测试
 *
 * 用 node:test 内置 runner —— 零依赖，Node 18+ 直接可跑。
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { ToolRegistry, validateArgs } from '../src/tools/registry.mjs';
import { AibotError } from '../src/util/errors.mjs';

describe('ToolRegistry', () => {
  test('注册合法工具', () => {
    const r = new ToolRegistry();
    r.register({ name: 'echo', description: '回声', handler: async (a) => a.text });
    assert.equal(r.list().length, 1);
    assert.ok(r.has('echo'));
  });

  test('拒绝非 snake_case 名称', () => {
    const r = new ToolRegistry();
    assert.throws(
      () => r.register({ name: 'BadName', description: 'x', handler: () => {} }),
      (e) => e instanceof AibotError && e.code === 'E2002',
    );
  });

  test('拒绝重名工具', () => {
    const r = new ToolRegistry();
    r.register({ name: 'a', description: 'x', handler: () => {} });
    assert.throws(() => r.register({ name: 'a', description: 'y', handler: () => {} }), /重名/);
  });

  test('拒绝缺少 handler', () => {
    const r = new ToolRegistry();
    assert.throws(() => r.register({ name: 'a', description: 'x' }), /handler/);
  });

  test('toOpenAITools 输出结构合法', () => {
    const r = new ToolRegistry();
    r.register({
      name: 'fn', description: 'd',
      parameters: { type: 'object', properties: { x: { type: 'string' } }, required: ['x'] },
      handler: () => {},
    });
    const t = r.toOpenAITools();
    assert.equal(t.length, 1);
    assert.equal(t[0].type, 'function');
    assert.equal(t[0].function.name, 'fn');
    assert.deepEqual(t[0].function.parameters.required, ['x']);
  });

  test('toAnthropicTools 用 input_schema', () => {
    const r = new ToolRegistry();
    r.register({ name: 'fn', description: 'd', handler: () => {} });
    const t = r.toAnthropicTools();
    assert.ok('input_schema' in t[0]);
    assert.ok(!('parameters' in t[0]));
  });

  test('toPromptSummary 只取首行', () => {
    const r = new ToolRegistry();
    r.register({ name: 'a', description: '第一行\n第二行细节', handler: () => {} });
    const s = r.toPromptSummary();
    assert.ok(s.includes('第一行'));
    assert.ok(!s.includes('第二行'));
  });
});

describe('validateArgs', () => {
  const schema = {
    type: 'object',
    properties: {
      path: { type: 'string', minLength: 1 },
      count: { type: 'integer', minimum: 1, maximum: 10 },
      mode: { type: 'string', enum: ['a', 'b'] },
      flag: { type: 'boolean' },
      tags: { type: 'array', items: { type: 'string' }, maxItems: 3 },
    },
    required: ['path'],
    additionalProperties: false,
  };

  test('全部合法时无错误', () => {
    const e = validateArgs(schema, { path: 'x', count: 5, mode: 'a', flag: true, tags: ['u'] });
    assert.deepEqual(e, []);
  });

  test('缺必填参数', () => {
    const e = validateArgs(schema, {});
    assert.equal(e.length, 1);
    assert.equal(e[0].path, 'path');
    assert.match(e[0].reason, /必填/);
  });

  test('类型错误被捕获', () => {
    const e = validateArgs(schema, { path: 'x', count: 'not-a-number' });
    assert.ok(e.some((x) => x.path === 'count' && /number/.test(x.reason)));
  });

  test('整数约束', () => {
    const e = validateArgs(schema, { path: 'x', count: 1.5 });
    assert.ok(e.some((x) => /整数/.test(x.reason)));
  });

  test('范围约束', () => {
    assert.ok(validateArgs(schema, { path: 'x', count: 0 }).length > 0);
    assert.ok(validateArgs(schema, { path: 'x', count: 11 }).length > 0);
  });

  test('枚举约束', () => {
    const e = validateArgs(schema, { path: 'x', mode: 'c' });
    assert.ok(e.some((x) => x.path === 'mode'));
  });

  test('数组元素类型与长度', () => {
    assert.ok(validateArgs(schema, { path: 'x', tags: [1] }).length > 0);
    assert.ok(validateArgs(schema, { path: 'x', tags: ['a', 'b', 'c', 'd'] }).length > 0);
  });

  test('additionalProperties:false 拒绝多余参数', () => {
    const e = validateArgs(schema, { path: 'x', extra: 1 });
    assert.ok(e.some((x) => x.path === 'extra'));
  });

  test('arg 为 null 时报错', () => {
    const e = validateArgs(schema, null);
    assert.ok(e.length > 0);
  });

  test('空 schema 放行任意对象', () => {
    assert.deepEqual(validateArgs({ type: 'object', properties: {} }, { any: 1 }), []);
  });
});