/**
 * 子 bot 测试：授权门 + 页面分类 + 剧本解析 + 剧本引擎（mock 驱动）
 *
 * 覆盖重点：
 * - 授权门：默认拒绝、host 白名单、一次性令牌（防重放）、过期、动作/目标绑定、审计
 * - 页面分类：成功/无效码/限流/输入页/验证页/未登录 六个分支
 * - 设备码归一与格式校验
 * - 剧本引擎：变量插值、步骤执行、断言失败即停、host 越界拒绝
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { AuthorizationGate, ACTION_CLASS } from '../src/subbot/gate.mjs';
import { classifyPage, normalizeUserCode, assertUserCode, PAGE_MARKERS } from '../src/subbot/playbook-device.mjs';
import { interpolate, runRunbook } from '../src/subbot/runbook.mjs';
import { AibotError, ErrorCode } from '../src/util/errors.mjs';

const silent = { info() {}, debug() {}, warn() {}, error() {}, child() { return silent; } };

// ═══════════ 授权门 ═══════════

test('授权门：默认 host 白名单只放行 github.com', () => {
  const gate = new AuthorizationGate({ logger: silent });
  assert.equal(gate.assertHostAllowed('https://github.com/login/device'), 'github.com');
  assert.equal(gate.assertHostAllowed('https://www.github.com/x'), 'www.github.com');
  assert.throws(() => gate.assertHostAllowed('https://evil.com/x'), /不在授权 scope/);
});

test('授权门：非法 URL 被拒', () => {
  const gate = new AuthorizationGate({ logger: silent });
  assert.throws(() => gate.assertHostAllowed('not-a-url'), /URL 非法/);
});

test('授权门：read 类动作无需令牌即可放行', () => {
  const gate = new AuthorizationGate({ logger: silent });
  const r = gate.authorize({ action: 'snapshot', target: 'https://github.com/x' });
  assert.equal(r.host, 'github.com');
});

test('授权门：write 类动作缺令牌被拒', () => {
  const gate = new AuthorizationGate({ logger: silent });
  assert.throws(
    () => gate.authorize({ action: 'click', target: 'https://github.com/x' }),
    /必须携带一次性授权令牌/,
  );
});

test('授权门：签发→消费 成功，且令牌用后即焚（防重放）', () => {
  const gate = new AuthorizationGate({ logger: silent });
  const t = gate.issueToken({ action: 'authorize', target: 'https://github.com/login/device' });
  assert.ok(t.startsWith('auth_'));
  // 第一次消费成功
  assert.equal(gate.authorize({ action: 'authorize', target: 'https://github.com/login/device', token: t }).host, 'github.com');
  // 第二次同一令牌被拒
  assert.throws(
    () => gate.authorize({ action: 'authorize', target: 'https://github.com/login/device', token: t }),
    /不存在或已被使用/,
  );
});

test('授权门：令牌动作不匹配被拒，且仍然作废', () => {
  const gate = new AuthorizationGate({ logger: silent });
  const t = gate.issueToken({ action: 'authorize', target: 'https://github.com/login/device' });
  assert.throws(
    () => gate.authorize({ action: 'click', target: 'https://github.com/login/device', token: t }),
    /动作不匹配/,
  );
  // 即使动作不匹配，令牌也已消费，不能再用
  assert.equal(gate.pendingCount(), 0);
});

test('授权门：令牌目标越界（不同 host）被拒', () => {
  const gate = new AuthorizationGate({ logger: silent });
  const t = gate.issueToken({ action: 'authorize', target: 'https://github.com/login/device' });
  assert.throws(
    () => gate.authorize({ action: 'authorize', target: 'https://github.com/other/path', token: t }),
    /目标不匹配/,
  );
});

test('授权门：令牌目标路径前缀匹配放行', () => {
  const gate = new AuthorizationGate({ logger: silent });
  const t = gate.issueToken({ action: 'authorize', target: 'https://github.com/login' });
  // /login/device 以 /login 为前缀，应放行
  assert.equal(
    gate.authorize({ action: 'authorize', target: 'https://github.com/login/device', token: t }).host,
    'github.com',
  );
});

test('授权门：令牌过期被拒', () => {
  const gate = new AuthorizationGate({ logger: silent, tokenTtlMs: -1 }); // 立即过期
  const t = gate.issueToken({ action: 'authorize', target: 'https://github.com/x' });
  assert.throws(
    () => gate.authorize({ action: 'authorize', target: 'https://github.com/x', token: t }),
    /已过期/,
  );
});

test('授权门：purgeExpired 清理过期令牌', () => {
  const gate = new AuthorizationGate({ logger: silent, tokenTtlMs: -1 });
  gate.issueToken({ action: 'authorize', target: 'https://github.com/x' });
  gate.issueToken({ action: 'click', target: 'https://github.com/y' });
  assert.equal(gate.pendingCount(), 2);
  assert.equal(gate.purgeExpired(), 2);
  assert.equal(gate.pendingCount(), 0);
});

test('授权门：审计记录 issue / allow / deny 三类决策', () => {
  const audits = [];
  const gate = new AuthorizationGate({ logger: silent, onAudit: (e) => audits.push(e) });
  const t = gate.issueToken({ action: 'authorize', target: 'https://github.com/x' });
  gate.authorize({ action: 'snapshot', target: 'https://github.com/x' }); // allow
  gate.authorize({ action: 'authorize', target: 'https://github.com/x', token: t }); // allow
  try { gate.authorize({ action: 'click', target: 'https://github.com/x' }); } catch { /* deny */ }

  const decisions = audits.map((a) => a.decision);
  assert.ok(decisions.includes('issue'));
  assert.ok(decisions.includes('allow'));
  assert.ok(decisions.includes('deny'));
});

test('授权门：审计里的 meta 过滤敏感字段', () => {
  const audits = [];
  const gate = new AuthorizationGate({ logger: silent, onAudit: (e) => audits.push(e) });
  gate.issueToken({ action: 'authorize', target: 'https://github.com/x', meta: { token: 'secret-value', password: 'p', note: 'ok' } });
  const ev = audits.find((a) => a.decision === 'issue');
  assert.equal(ev.meta.token, '[REDACTED]');
  assert.equal(ev.meta.password, '[REDACTED]');
  assert.equal(ev.meta.note, 'ok');
});

test('授权门：ACTION_CLASS 分类正确', () => {
  assert.equal(ACTION_CLASS.open, 'read');
  assert.equal(ACTION_CLASS.click, 'write');
  assert.equal(ACTION_CLASS.authorize, 'commit');
  assert.equal(AuthorizationGate.requiresToken('click'), true);
  assert.equal(AuthorizationGate.requiresToken('snapshot'), false);
});

test('授权门：自定义 host 白名单生效', () => {
  const gate = new AuthorizationGate({ logger: silent, allowedHosts: ['example.com'] });
  assert.equal(gate.assertHostAllowed('https://example.com/a'), 'example.com');
  assert.throws(() => gate.assertHostAllowed('https://github.com/a'), /不在授权 scope/);
});

// ═══════════ 页面分类 ═══════════

test('页面分类：成功页', () => {
  const c = classifyPage('Congratulations, you\'re all set! bootclub1 is now connected');
  assert.equal(c.state, 'success');
});

test('页面分类：无效码页（实测文案）', () => {
  const c = classifyPage("Uh oh, we couldn't find anything Please make sure you entered the user code correctly.");
  assert.equal(c.state, 'invalid_code');
});

test('页面分类：限流页', () => {
  assert.equal(classifyPage('error: slow_down').state, 'slow_down');
  assert.equal(classifyPage('too many requests').state, 'slow_down');
});

test('页面分类：设备码输入页（实测文案）', () => {
  const c = classifyPage('Authorize your device Signed in as bootclub1 Enter the code displayed in the app... User code 0');
  assert.equal(c.state, 'code_input');
});

test('页面分类：验证会话页（实测文案）', () => {
  const c = classifyPage('Device Activation Signed in as bootclub1 Form @e2 button "Continue as bootclub1"');
  assert.equal(c.state, 'verify_session');
});

test('页面分类：未登录页', () => {
  const c = classifyPage('Sign in to GitHub Username or email address Password');
  assert.equal(c.state, 'signed_out');
});

test('页面分类：sudo mode 密码复确认页（实测文案）', () => {
  const c = classifyPage(
    'Confirm access Signed in as @bootclub1 Password Forgot password? Confirm ' +
    "Tip: You are entering sudo mode. After you've performed a sudo-protected action, " +
    "you'll only be asked to re-authenticate again after a few hours of inactivity."
  );
  assert.equal(c.state, 'sudo_mode');
  assert.ok(c.hits.includes('Confirm access'));
});

test('页面分类：sudo mode 优先于同意页（追加 scope 时的真实页面顺序）', () => {
  const c = classifyPage('Confirm access Password Confirm Authorize github');
  assert.equal(c.state, 'sudo_mode');
});

test('页面分类：未知页', () => {
  assert.equal(classifyPage('some random unrelated page').state, 'unknown');
});

test('页面分类：成功优先于其他（防止误判）', () => {
  // 一个同时含 "Authorize" 与成功文案的页面应判为 success
  const c = classifyPage("Authorize your device ... Congratulations, you're all set!");
  assert.equal(c.state, 'success');
});

// ═══════════ 设备码归一 ═══════════

test('设备码归一：去除连字符与空格并大写', () => {
  assert.equal(normalizeUserCode('abcd-efgh'), 'ABCDEFGH');
  assert.equal(normalizeUserCode(' AB CD EF GH '), 'ABCDEFGH');
  assert.equal(normalizeUserCode('232c-cd71'), '232CCD71');
});

test('设备码校验：8 位通过，非 8 位抛错', () => {
  assert.equal(assertUserCode('ABCD-EFGH'), 'ABCDEFGH');
  assert.throws(() => assertUserCode('ABC'), /8 位/);
  assert.throws(() => assertUserCode('ABCDEFGHI'), /8 位/);
});

// ═══════════ 剧本引擎 ═══════════

test('插值：替换 {{var}}，缺失变量抛错', () => {
  assert.equal(interpolate('code={{code}}', { code: 'ABCD' }), 'code=ABCD');
  assert.equal(interpolate('no-var', {}), 'no-var');
  assert.throws(() => interpolate('{{missing}}', {}), /变量未定义/);
});

/** 构造一个假驱动，记录调用，模拟 bsk 行为 */
function makeFakeDriver({ pages = [], failAt = null } = {}) {
  const calls = [];
  let pageIdx = 0;
  return {
    sessionId: null,
    calls,
    async open(url) { calls.push(['open', url]); this.sessionId = 'fake-session'; return { sessionId: 'fake-session', url, refCount: 5, vom: '' }; },
    async sync() { calls.push(['sync']); return { ok: true }; },
    async snapshot() { calls.push(['snapshot']); const p = pages[Math.min(pageIdx, pages.length - 1)]; pageIdx++; return p ?? ''; },
    async fill(sel, val) { calls.push(['fill', sel, val]); if (failAt === 'fill') return { ok: false, detail: 'mock fill fail' }; return { ok: true, detail: 'fill ok' }; },
    async click(sel) { calls.push(['click', sel]); if (failAt === 'click') return { ok: false, detail: 'mock click fail' }; return { ok: true, detail: 'click ok' }; },
    async readField(sel, f) { calls.push(['read', sel, f]); return 'A'; },
    async close() { calls.push(['close']); this.sessionId = null; return { ok: true }; },
    async _exec(args) { calls.push(['exec', ...args]); return { code: 0, stdout: 'ok', stderr: '' }; },
  };
}

function freshToken(gate, target = 'https://github.com/') {
  return gate.issueToken({ action: 'authorize', target });
}

test('剧本引擎：正常执行 open→click→snapshot，close 收尾', async () => {
  const gate = new AuthorizationGate({ logger: silent });
  const driver = makeFakeDriver();
  const res = await runRunbook({
    steps: [
      { action: 'open', url: 'https://github.com/login/device' },
      { action: 'click', selector: 'input[type="submit"]' },
      { action: 'snapshot' },
    ],
    driver, gate, targetHost: 'github.com', writeToken: freshToken(gate),
    logger: silent,
  });
  assert.equal(res.ok, true);
  assert.equal(res.steps.length, 3);
  assert.ok(driver.calls.some((c) => c[0] === 'close'), '应关闭会话');
});

test('剧本引擎：变量插值填充', async () => {
  const gate = new AuthorizationGate({ logger: silent });
  const driver = makeFakeDriver();
  const res = await runRunbook({
    steps: [
      { action: 'open', url: 'https://github.com/login/device' },
      { action: 'fill', selector: '#code', value: '{{code}}' },
    ],
    driver, gate, targetHost: 'github.com', writeToken: freshToken(gate),
    params: { code: 'ZZZZ9999' }, logger: silent,
  });
  assert.equal(res.ok, true);
  const fillCall = driver.calls.find((c) => c[0] === 'fill');
  assert.equal(fillCall[2], 'ZZZZ9999');
});

test('剧本引擎：步骤失败即停并返回失败', async () => {
  const gate = new AuthorizationGate({ logger: silent });
  const driver = makeFakeDriver({ failAt: 'click' });
  const res = await runRunbook({
    steps: [
      { action: 'open', url: 'https://github.com/x' },
      { action: 'click', selector: '#nope' },
      { action: 'snapshot' }, // 不应执行到这里
    ],
    driver, gate, targetHost: 'github.com', writeToken: freshToken(gate), logger: silent,
  });
  assert.equal(res.ok, false);
  assert.match(res.detail, /第 2 步失败/);
  assert.ok(!driver.calls.some((c) => c[0] === 'snapshot'), '失败后不应继续执行');
});

test('剧本引擎：open 到越界 host 被拒（步骤失败即停，不继续执行）', async () => {
  const gate = new AuthorizationGate({ logger: silent });
  const driver = makeFakeDriver();
  const res = await runRunbook({
    steps: [
      { action: 'open', url: 'https://evil.com/x' },
      { action: 'snapshot' }, // 越界后不应执行
    ],
    driver, gate, targetHost: 'github.com', writeToken: freshToken(gate), logger: silent,
  });
  assert.equal(res.ok, false);
  assert.match(res.detail, /不在授权 scope/);
  assert.ok(!driver.calls.some((c) => c[0] === 'snapshot'), '越界 host 后不应继续执行');
});

test('剧本引擎：无写令牌被拒（整段剧本需一次 commit 授权）', async () => {
  const gate = new AuthorizationGate({ logger: silent });
  const driver = makeFakeDriver();
  await assert.rejects(
    () => runRunbook({
      steps: [{ action: 'open', url: 'https://github.com/x' }],
      driver, gate, targetHost: 'github.com', writeToken: null, logger: silent,
    }),
    /必须携带一次性授权令牌/,
  );
});

test('剧本引擎：空剧本被拒', async () => {
  const gate = new AuthorizationGate({ logger: silent });
  await assert.rejects(
    () => runRunbook({ steps: [], driver: makeFakeDriver(), gate, targetHost: 'github.com', writeToken: freshToken(gate), logger: silent }),
    /剧本为空/,
  );
});

test('剧本引擎：assertText 命中通过，缺少文案则失败', async () => {
  const gate = new AuthorizationGate({ logger: silent });
  const driver = makeFakeDriver({ pages: ['Welcome to the success page'] });
  const ok = await runRunbook({
    steps: [
      { action: 'open', url: 'https://github.com/x' },
      { action: 'assertText', contains: ['success'] },
    ],
    driver, gate, targetHost: 'github.com', writeToken: freshToken(gate), logger: silent,
  });
  assert.equal(ok.ok, true);

  const driver2 = makeFakeDriver({ pages: ['nothing here'] });
  const bad = await runRunbook({
    steps: [
      { action: 'open', url: 'https://github.com/x' },
      { action: 'assertText', contains: ['success'] },
    ],
    driver: driver2, gate, targetHost: 'github.com', writeToken: freshToken(gate), logger: silent,
  });
  assert.equal(bad.ok, false);
  assert.match(bad.detail, /断言失败/);
});

test('剧本引擎：read 回读断言 equals 生效', async () => {
  const gate = new AuthorizationGate({ logger: silent });
  const driver = makeFakeDriver(); // readField 恒返回 'A'
  const ok = await runRunbook({
    steps: [
      { action: 'open', url: 'https://github.com/x' },
      { action: 'read', selector: '#f', equals: 'A', save: 'v' },
    ],
    driver, gate, targetHost: 'github.com', writeToken: freshToken(gate), logger: silent,
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.vars.v, 'A');

  const bad = await runRunbook({
    steps: [
      { action: 'open', url: 'https://github.com/x' },
      { action: 'read', selector: '#f', equals: 'B' },
    ],
    driver, gate, targetHost: 'github.com', writeToken: freshToken(gate), logger: silent,
  });
  assert.equal(bad.ok, false);
});

// ═══════════ 设备码剧本（状态机，mock 驱动走完整流程） ═══════════

import { runDevicePlaybook } from '../src/subbot/playbook-device.mjs';

/** 假驱动：按脚本顺序返回页面，用于驱动状态机 */
function makeFlowDriver(pageSequence) {
  let idx = 0;
  const calls = [];
  const filled = new Map(); // selector -> value（回读真实反映已填值）
  const lastPage = () => pageSequence[Math.min(idx, pageSequence.length - 1)];
  return {
    sessionId: null,
    calls,
    async open(url) { calls.push(['open', url]); this.sessionId = 'flow'; return { sessionId: 'flow', url, refCount: 13, vom: '' }; },
    async sync() { calls.push(['sync']); return { ok: true }; },
    async snapshot() { calls.push(['snapshot']); const p = lastPage(); return p; },
    async fill(sel, val) { calls.push(['fill', sel, val]); filled.set(sel, val); return { ok: true, detail: 'fill ok' }; },
    async click(sel) { calls.push(['click', sel]); idx++; return { ok: true, detail: 'click ok' }; },
    async readField(sel) { calls.push(['read', sel]); return filled.get(sel) ?? ''; },
    async close() { calls.push(['close']); this.sessionId = null; return { ok: true }; },
    async _exec() { return { code: 0, stdout: 'ok', stderr: '' }; },
  };
}

test('设备码剧本：verify→输入→授权同意→成功 全流程走通', async () => {
  const gate = new AuthorizationGate({ logger: silent });
  const driver = makeFlowDriver([
    PAGE_MARKERS.verifySession.join(' '),               // 0: 验证会话页
    PAGE_MARKERS.codeInput.join(' '),                   // 1: 输入页
    PAGE_MARKERS.consent.join(' ') + ' Authorize',      // 2: 同意页
    PAGE_MARKERS.success.join(' '),                     // 3: 成功页
  ]);
  const res = await runDevicePlaybook({
    driver, gate, userCode: 'ABCD-EFGH',
    writeToken: gate.issueToken({ action: 'authorize', target: 'https://github.com/login/device' }),
    logger: silent,
  });
  assert.equal(res.ok, true);
  assert.equal(res.state, 'success');
  // 应逐格填写 8 次
  assert.equal(driver.calls.filter((c) => c[0] === 'fill').length, 8);
  // 应关闭会话
  assert.ok(driver.calls.some((c) => c[0] === 'close'));
});

test('设备码剧本：无效码即停，返回 invalid_code', async () => {
  const gate = new AuthorizationGate({ logger: silent });
  const driver = makeFlowDriver([
    PAGE_MARKERS.verifySession.join(' '),
    PAGE_MARKERS.codeInput.join(' '),
    PAGE_MARKERS.invalidCode.join(' '),
  ]);
  const res = await runDevicePlaybook({
    driver, gate, userCode: 'ZZZZZZZZ',
    writeToken: gate.issueToken({ action: 'authorize', target: 'https://github.com/login/device' }),
    logger: silent,
  });
  assert.equal(res.ok, false);
  assert.equal(res.state, 'invalid_code');
});

test('设备码剧本：未登录即停，不尝试自动登录', async () => {
  const gate = new AuthorizationGate({ logger: silent });
  const driver = makeFlowDriver([PAGE_MARKERS.signedOut.join(' ')]);
  const res = await runDevicePlaybook({
    driver, gate, userCode: 'ABCDEFGH',
    writeToken: gate.issueToken({ action: 'authorize', target: 'https://github.com/login/device' }),
    logger: silent,
  });
  assert.equal(res.ok, false);
  assert.equal(res.state, 'signed_out');
  assert.ok(!driver.calls.some((c) => c[0] === 'fill'), '未登录不应尝试填写');
});

test('设备码剧本：sudo mode 即停并交还操作员，且不关闭浏览器', async () => {
  const gate = new AuthorizationGate({ logger: silent });
  const driver = makeFlowDriver([
    PAGE_MARKERS.codeInput.join(' '),
    PAGE_MARKERS.sudoMode.join(' ') + ' Password Confirm',
  ]);
  const res = await runDevicePlaybook({
    driver, gate, userCode: 'ABCD-EFGH',
    writeToken: gate.issueToken({ action: 'authorize', target: 'https://github.com/login/device' }),
    logger: silent,
  });
  assert.equal(res.ok, false);
  assert.equal(res.state, 'sudo_mode');
  assert.equal(res.needsHuman, true, '应标记为需人工介入');
  // 关键：页面要留给操作员当场输入密码，不能关掉
  assert.ok(!driver.calls.some((c) => c[0] === 'close'), 'sudo mode 时不应关闭浏览器');
  // 也绝不能尝试自动填密码
  assert.ok(!driver.calls.some((c) => c[0] === 'fill' && String(c[1]).includes('password')));
});

test('设备码剧本：无令牌时拒绝执行', async () => {
  const gate = new AuthorizationGate({ logger: silent });
  const driver = makeFlowDriver([PAGE_MARKERS.success.join(' ')]);
  await assert.rejects(
    () => runDevicePlaybook({ driver, gate, userCode: 'ABCDEFGH', writeToken: null, logger: silent }),
    /必须携带一次性授权令牌/,
  );
});
