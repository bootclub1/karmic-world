/**
 * 路径沙箱测试
 *
 * 这是安全边界，测试必须覆盖攻击向量：
 *   - 目录穿越 ../
 *   - 绝对路径逃逸
 *   - 符号链接逃逸
 *   - 空字节注入
 *   - Windows 设备/UNC 路径
 *   - 前缀绕过（/workspace-evil 不应匹配 /workspace）
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveSafePath, assertCommandAllowed } from '../src/tools/sandbox.mjs';
import { AibotError } from '../src/util/errors.mjs';

let root, workspace, outside;
let ctx;

before(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'aibot-sandbox-')));
  workspace = join(root, 'ws');
  outside = join(root, 'outside');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(workspace, 'inside.txt'), 'ok');
  writeFileSync(join(outside, 'secret.txt'), 'secret');
  // 前缀陷阱：/ws-evil 与 /ws 共享字符串前缀但不是子目录
  mkdirSync(join(root, 'ws-evil'), { recursive: true });
  writeFileSync(join(root, 'ws-evil', 'evil.txt'), 'evil');
  ctx = { workspace, allowedRoots: [workspace] };
});

after(() => {
  try { rmSync(root, { recursive: true, force: true }); } catch { /* windows 可能锁文件 */ }
});

const denied = (e) => e instanceof AibotError && e.code === 'E2005';

describe('resolveSafePath · 正常路径', () => {
  test('相对路径解析到工作区内', () => {
    const p = resolveSafePath('inside.txt', ctx);
    assert.ok(p.endsWith('inside.txt'));
  });

  test('工作区自身可访问', () => {
    assert.doesNotThrow(() => resolveSafePath('.', ctx));
  });

  test('不存在的子路径也放行（用于写文件）', () => {
    assert.doesNotThrow(() => resolveSafePath('new-file.txt', ctx));
  });

  test('返回真实绝对路径', () => {
    const p = resolveSafePath('inside.txt', ctx);
    assert.ok(p.startsWith(root));
  });
});

describe('resolveSafePath · 攻击向量', () => {
  test('拒绝 ../ 穿越到工作区外', () => {
    assert.throws(() => resolveSafePath('../outside/secret.txt', ctx), denied);
  });

  test('拒绝多层 ../ 穿越', () => {
    assert.throws(() => resolveSafePath('a/b/../../../outside/secret.txt', ctx), denied);
  });

  test('拒绝绝对路径逃逸', () => {
    assert.throws(() => resolveSafePath(join(outside, 'secret.txt'), ctx), denied);
  });

  test('拒绝符号链接逃逸', () => {
    const link = join(workspace, 'link-to-outside');
    try {
      symlinkSync(outside, link, 'junction');
    } catch {
      return; // 无权限创建链接则跳过
    }
    assert.throws(() => resolveSafePath('link-to-outside/secret.txt', ctx), denied);
  });

  test('拒绝空字节', () => {
    assert.throws(() => resolveSafePath('inside.txt\0.png', ctx), denied);
  });

  test('拒绝 UNC 路径', () => {
    assert.throws(() => resolveSafePath('\\\\server\\share\\x', ctx), denied);
  });

  test('拒绝 Windows 设备命名空间', () => {
    assert.throws(() => resolveSafePath('\\\\.\\C:\\Windows', ctx), denied);
  });

  test('拒绝空路径', () => {
    assert.throws(() => resolveSafePath('', ctx), denied);
  });

  test('前缀绕过不成立（ws-evil ≠ ws）', () => {
    // 关键：不能用字符串 startsWith 直接判断，必须加分隔符
    assert.throws(() => resolveSafePath('../ws-evil/evil.txt', ctx), denied);
  });
});

describe('assertCommandAllowed', () => {
  test('白名单命令放行', () => {
    assert.doesNotThrow(() => assertCommandAllowed('git', ['status']));
    assert.doesNotThrow(() => assertCommandAllowed('node', ['--version']));
    assert.doesNotThrow(() => assertCommandAllowed('ls', ['-la']));
  });

  test('拒绝非白名单命令', () => {
    for (const cmd of ['rm', 'curl', 'wget', 'bash', 'sh', 'powershell', 'sudo']) {
      assert.throws(() => assertCommandAllowed(cmd, []),
        (e) => e instanceof AibotError && e.code === 'E2006',
        `${cmd} 应被拒绝`);
    }
  });

  test('拒绝 shell 元字符注入', () => {
    const vectors = [
      ['status; rm -rf /'],
      ['status && echo pwned'],
      ['status | cat /etc/passwd'],
      ['$(whoami)'],
      ['`id`'],
      ['status > /tmp/x'],
      ['*.txt'],
      ['~/.ssh'],
    ];
    for (const [arg] of vectors) {
      assert.throws(() => assertCommandAllowed('git', [arg]),
        (e) => e instanceof AibotError && e.code === 'E2006',
        `应拒绝: ${arg}`);
    }
  });

  test('拒绝非字符串参数', () => {
    assert.throws(() => assertCommandAllowed('git', [123]), /字符串/);
  });

  test('允许含安全特殊字符的参数', () => {
    // . 和 / 和 - 和 _ 是常见且安全的
    assert.doesNotThrow(() => assertCommandAllowed('git', ['log', '--oneline', '-n', '5']));
    assert.doesNotThrow(() => assertCommandAllowed('cat', ['./src/a.mjs']));
    assert.doesNotThrow(() => assertCommandAllowed('git', ['commit', '-m', 'fix: something']));
  });
});