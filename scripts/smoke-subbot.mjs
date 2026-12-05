#!/usr/bin/env node
/**
 * 子 bot 冒烟（不依赖浏览器）
 *
 * ── 目的 ──
 * 在没有浏览器的 CI 环境里，验证子 bot 的**安全边界**仍然成立：
 * 模块可加载、默认拒绝、host 白名单生效、一次性令牌用后即焚。
 * 这些是子 bot 最核心的不变量，一旦被破坏即为回归。
 *
 * ── 为什么单独成文件 ──
 * 早期把这段逻辑写成 workflow 里的 `node -e "..."` 单行内联：
 * 引号转义地狱、无法单测、跨平台易碎。改为独立脚本后，
 * 既能被 CI 矩阵在多个 Node 版本下复用，也能被单元测试直接断言。
 */
import assert from 'node:assert/strict';
import { AuthorizationGate, classifyPage } from '../src/subbot/index.mjs';

function main() {
  // 1) 白名单内主机放行
  const gate = new AuthorizationGate();
  assert.equal(gate.assertHostAllowed('https://github.com/login/device'), 'github.com');

  // 2) 默认拒绝：白名单外主机必须抛错（deny-by-default）
  assert.throws(
    () => gate.assertHostAllowed('https://evil.example.com/x'),
    /不在授权 scope/,
    '白名单外主机必须被拒绝',
  );

  // 3) 动作分级：写/提交类必须令牌，读类不需要
  assert.equal(AuthorizationGate.requiresToken('fill'), true, 'fill 属于写类');
  assert.equal(AuthorizationGate.requiresToken('submit'), true, 'submit 属于提交类');
  assert.equal(AuthorizationGate.requiresToken('snapshot'), false, 'snapshot 属于读类');
  assert.throws(
    () => gate.authorize({ action: 'fill', target: 'https://github.com/x' }),
    /一次性授权令牌/,
    '写动作缺少令牌必须被拒绝',
  );

  // 4) 一次性令牌用后即焚（不可重放）
  const token = gate.issueToken({ action: 'fill', target: 'https://github.com/x' });
  gate.authorize({ action: 'fill', target: 'https://github.com/x', token });
  assert.throws(
    () => gate.authorize({ action: 'fill', target: 'https://github.com/x', token }),
    /已被使用|不存在/,
    '已消费的令牌不得重放',
  );

  // 5) 页面分类器：设备码流程的三个关键态
  assert.equal(
    classifyPage('Sign in to GitHub Username or email address Password').state,
    'signed_out',
    '未登录页应被识别',
  );
  assert.equal(
    classifyPage('Confirm access Password').state,
    'sudo_mode',
    'sudo mode 页应被识别并交还操作员',
  );
  assert.equal(
    classifyPage('Authorize your device User code 0').state,
    'code_input',
    '设备码输入页应被识别',
  );

  console.log('[smoke-subbot] 子 bot 安全边界冒烟通过');
}

main();
