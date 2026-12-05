#!/usr/bin/env node
/**
 * aibot CLI 入口
 *
 * 子命令：
 *   run <prompt...>      单次执行（脚本友好，输出纯文本到 stdout）
 *   chat                 交互式多轮
 *   tools                列出工具清单
 *   config               显示生效配置（密钥脱敏）
 *   sessions             列历史会话
 *   resume <id> <prompt> 恢复会话继续
 *   doctor               环境自检
 *
 * 退出码：
 *   0 成功 / 1 运行失败 / 2 用法错误 / 3 配置错误
 */

import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

import { loadConfig, describeConfig, REPO_ROOT, DEFAULTS } from './config.mjs';
import { createProvider } from './llm/provider.mjs';
import { ToolRegistry } from './tools/registry.mjs';
import { buildTools } from './tools/builtin.mjs';
import { Agent } from './agent.mjs';
import { SessionStore } from './session-store.mjs';
import { createLogger, createPrettyLogger } from './util/logger.mjs';
import { AibotError, ErrorCode } from './util/errors.mjs';
import { BrowserAuthorizerSubbot } from './subbot/index.mjs';

const HELP = `
aibot —— 本地仓库智能体

用法:
  aibot run "<任务描述>"       单次执行，结果输出到 stdout
  aibot chat                  交互式多轮对话
  aibot tools                 列出已注册工具
  aibot config                显示生效配置（密钥脱敏）
  aibot sessions              列出历史会话
  aibot resume <id> "<任务>"   恢复会话继续
  aibot doctor                环境自检
  aibot subbot doctor         浏览器自动化子 bot 环境自检
  aibot subbot auth --code XXXX-XXXX [--note 用途]
                              纯脚本完成 GitHub 设备码授权（无需 LLM）
  aibot subbot runbook <file.json>
                              执行声明式网页剧本

选项:
  --model <name>       覆盖模型
  --provider <name>    覆盖 provider
  --max-turns <n>      覆盖最大轮次
  --workspace <path>   覆盖工作区
  --allow-shell        本次允许执行白名单命令
  --enable-browser     启用浏览器子 bot 工具集（browser_* 工具）
  --authorize-write <note>
                       为浏览器写/提交动作注入一次性授权令牌（仅操作员可授予）
  --bsk-bin <path>     指定 bsk 可执行文件路径
  --log-level <lvl>    debug|info|warn|error
  --json               以 JSON 输出结果（脚本用）
  -h, --help           显示帮助

环境变量:
  AIBOT_API_KEY        必填，API 密钥（唯一合法入口，禁止写进配置文件）
  AIBOT_BASE_URL       API 地址
  AIBOT_MODEL          模型名
  AIBOT_PROVIDER       openai|deepseek|moonshot|ollama|vllm|custom|anthropic
  AIBOT_ALLOW_SHELL    设为 1 允许 run_command
  AIBOT_LOG_LEVEL      日志级别
`.trim();

function exit(code, msg) {
  if (msg) (code === 0 ? process.stdout : process.stderr).write(msg + '\n');
  process.exit(code);
}

/** 构建完整运行时（config → logger → provider → registry → agent） */
function buildRuntime(overrides, { pretty = false, onEvent, subbot = null, writeToken = null } = {}) {
  const config = loadConfig(overrides);
  const logger = pretty
    ? createPrettyLogger({ level: config.logLevel })
    : createLogger({ level: config.logLevel });

  const provider = createProvider({ ...config, logger });
  const registry = new ToolRegistry({ logger });
  for (const t of buildTools({ config, logger, subbot, writeToken })) registry.register(t);

  const agent = new Agent({ provider, registry, config, logger, onEvent });
  return { config, logger, provider, registry, agent };
}

/**
 * 构造一个子 bot 实例 + 实时事件打印。
 * 子 bot 的审计事件直接打到 stderr，操作员能看到每一步授权决策。
 */
function makeSubbot(values, { quiet = false } = {}) {
  const logger = createLogger({ level: values['log-level'] ?? 'info' });
  const subbot = new BrowserAuthorizerSubbot({
    bskBin: values['bsk-bin'],
    logger,
    onAudit: quiet ? undefined : (ev) => {
      const mark = ev.decision === 'deny' ? '\x1b[31m✗\x1b[0m'
        : ev.decision === 'issue' ? '\x1b[33m◆\x1b[0m'
        : '\x1b[32m✓\x1b[0m';
      process.stderr.write(`${mark} \x1b[2m[gate] ${ev.decision} ${ev.action ?? ''} ${ev.reason ?? ''} ${ev.target ?? ev.host ?? ''}\x1b[0m\n`);
    },
  });
  return subbot;
}

/** 交互模式事件渲染 */
function makeRenderer(out = process.stdout) {
  return (ev) => {
    switch (ev.type) {
      case 'turn_start':
        out.write(`\x1b[2m── 第 ${ev.turn} 轮 ──\x1b[0m\n`);
        break;
      case 'assistant':
        if (ev.text) out.write(`${ev.text}\n`);
        for (const tc of ev.toolCalls) {
          const brief = JSON.stringify(tc.args);
          out.write(`\x1b[36m▶ ${tc.name}\x1b[0m \x1b[2m${brief.length > 120 ? brief.slice(0, 120) + '…' : brief}\x1b[0m\n`);
        }
        break;
      case 'tool_result':
        out.write(`\x1b[32m✓\x1b[0m \x1b[2m${ev.name} ${ev.durationMs}ms\x1b[0m\n`);
        break;
      case 'tool_error':
        out.write(`\x1b[31m✗ ${ev.name}\x1b[0m \x1b[33m${String(ev.error).slice(0, 300)}\x1b[0m\n`);
        break;
      case 'done':
        out.write(`\x1b[2m── 完成：${ev.turns} 轮，${ev.tokens} tokens ──\x1b[0m\n\n`);
        break;
      default:
        break;
    }
  };
}

async function cmdTools() {
  const config = loadConfig({ apiKey: 'x'.repeat(8) }, {});
  const logger = createLogger({ level: 'silent' });
  const registry = new ToolRegistry({ logger });
  for (const t of buildTools({ config, logger })) registry.register(t);

  console.log(`已注册 ${registry.list().length} 个工具：\n`);
  for (const t of registry.list()) {
    const req = t.parameters?.required ?? [];
    const props = Object.keys(t.parameters?.properties ?? {});
    console.log(`  ${t.name}${t.dangerous ? ' [危险]' : ''}`);
    console.log(`    ${t.description.split('\n')[0]}`);
    console.log(`    参数: ${props.length ? props.map((p) => (req.includes(p) ? `<${p}>` : p)).join(', ') : '(无)'}`);
    console.log('');
  }
  exit(0);
}

async function cmdConfig(overrides) {
  try {
    const cfg = loadConfig(overrides);
    console.log(JSON.stringify(describeConfig(cfg), null, 2));
    exit(0);
  } catch (e) {
    if (e instanceof AibotError && e.code === ErrorCode.CONFIG_INVALID) {
      const missingApi = e.details?.some?.((d) => d.key === 'apiKey');
      if (missingApi) {
        console.error('配置不完整：缺少 apiKey（环境变量 AIBOT_API_KEY）');
        console.error('\n其他生效配置：');
        const partial = { ...DEFAULTS };
        console.error(JSON.stringify(describeConfig(partial), null, 2));
        exit(3);
      }
    }
    throw e;
  }
}

async function cmdDoctor() {
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok, detail });

  add('Node 版本', Number(process.versions.node.split('.')[0]) >= 18, process.versions.node);
  add('仓库根可定位', existsSync(REPO_ROOT), REPO_ROOT);
  add('配置文件', existsSync(`${REPO_ROOT}/aibot.config.json`) ? 'optional' : 'missing',
    existsSync(`${REPO_ROOT}/aibot.config.json`) ? 'aibot.config.json 存在' : '使用内置默认值');
  add('API 密钥', Boolean(process.env.AIBOT_API_KEY),
    process.env.AIBOT_API_KEY ? `已设置（${process.env.AIBOT_API_KEY.length} 字符）` : '未设置 AIBOT_API_KEY');
  add('fetch 可用', typeof fetch === 'function', typeof fetch);
  add('门禁已安装', (() => {
    try {
      return existsSync(`${REPO_ROOT}/.githooks/pre-commit`);
    } catch { return false; }
  })(), '.githooks/pre-commit');

  console.log('环境自检：\n');
  let allOk = true;
  for (const c of checks) {
    const mark = c.ok === true ? '\x1b[32m✓\x1b[0m' : c.ok === 'optional' ? '\x1b[33m○\x1b[0m' : '\x1b[31m✗\x1b[0m';
    if (c.ok === false) allOk = false;
    console.log(`  ${mark} ${c.name.padEnd(16)} ${c.detail}`);
  }
  console.log('');
  if (!process.env.AIBOT_API_KEY) {
    console.log('提示：设置 AIBOT_API_KEY 后才能调用模型。');
    console.log('  bash:  export AIBOT_API_KEY=sk-...');
    console.log('  pwsh:  $env:AIBOT_API_KEY="sk-..."');
  }
  exit(allOk ? 0 : 1);
}

/**
 * 子 bot 子命令
 *   aibot subbot doctor            自检浏览器自动化环境
 *   aibot subbot auth --code XXXX  纯脚本完成 GitHub 设备码授权（无需 LLM）
 *   aibot subbot runbook <file>    执行声明式剧本文件（JSON）
 */
async function cmdSubbot(values, positionals) {
  const sub = positionals[1];

  if (sub === 'doctor') {
    const subbot = makeSubbot(values, { quiet: true });
    const r = await subbot.doctor();
    console.log('浏览器自动化环境自检：\n');
    console.log(`  ${r.bsk.ok ? '\x1b[32m✓\x1b[0m' : '\x1b[31m✗\x1b[0m'} bsk 可执行    ${r.bskBin}`);
    if (!r.bsk.ok) console.log(`    \x1b[2m${r.bsk.output.split('\n')[0]}\x1b[0m`);
    const br = r.browsers;
    console.log(`  ${br.ok ? '\x1b[32m✓\x1b[0m' : '\x1b[33m○\x1b[0m'} 浏览器实例   ${br.data ? JSON.stringify(br.data).slice(0, 120) : (br.error ?? '无在线实例')}`);
    console.log('');
    exit(r.bsk.ok ? 0 : 1);
    return;
  }

  if (sub === 'auth') {
    // 纯脚本授权：操作员在命令行敲这条命令，本身就是人工授权动作
    const code = values.code;
    if (!code) exit(2, '用法: aibot subbot auth --code XXXX-XXXX [--note "用途"]');

    const subbot = makeSubbot(values);
    // 1) 环境自检，避免带病操作
    const doc = await subbot.doctor();
    if (!doc.bsk.ok) exit(1, 'bsk 未就绪，请先运行 `aibot subbot doctor`');

    // 2) 操作员敲命令 = 授权。签发 commit 级令牌（默认 TTL 5 分钟）
    const token = subbot.issueWriteToken({
      action: 'authorize',
      target: 'https://github.com/login/device',
      approval: { by: 'operator-cli', note: values.note ?? 'CLI 直接授权' },
    });
    process.stderr.write('\x1b[2m[gate] 已签发一次性授权令牌（operator-cli），开始执行设备码授权剧本…\x1b[0m\n');

    // 3) 跑剧本
    const res = await subbot.authorizeWithCode({ code, writeToken: token });

    // 4) 报告
    console.log('\n──── 授权结果 ────');
    const stateTag = res.needsHuman
      ? '\x1b[33m需人工介入\x1b[0m'
      : res.ok ? '\x1b[32m成功\x1b[0m' : '\x1b[31m失败\x1b[0m';
    console.log(`  状态: ${stateTag}  (${res.state})`);
    console.log(`  设备码: ${res.code}`);
    console.log(`  说明: ${res.detail}`);
    if (res.needsHuman) {
      console.log('');
      console.log('  ┌─ 需要你亲自完成的一步 ─────────────────────────────');
      console.log('  │ 在已打开的浏览器页面输入 GitHub 账号密码并点 Confirm。');
      console.log('  │ 子 bot 不持有任何凭据，故停在此处；完成后终端会自行返回。');
      console.log('  └─────────────────────────────────────────────────────');
    }
    console.log('  步骤轨迹:');
    for (const s of res.steps) {
      const mk = s.status === 'ok' ? '\x1b[32m✓\x1b[0m' : s.status === 'fail' || s.status === 'blocked' ? '\x1b[31m✗\x1b[0m' : '\x1b[33m·\x1b[0m';
      console.log(`    ${mk} ${s.name}: ${s.status}${s.detail ? ' — ' + String(s.detail).slice(0, 100) : ''}`);
    }
    console.log('');
    exit(res.ok ? 0 : 1);
    return;
  }

  if (sub === 'runbook') {
    const file = positionals[2];
    if (!file) exit(2, '用法: aibot subbot runbook <path.json> [--host github.com]');
    const { readFile } = await import('node:fs/promises');
    let spec;
    try { spec = JSON.parse(await readFile(file, 'utf8')); }
    catch (e) { exit(2, `剧本文件读取/解析失败: ${e.message}`); return; }

    const subbot = makeSubbot(values);
    const token = subbot.issueWriteToken({ action: 'authorize', target: `https://${spec.targetHost ?? 'github.com'}/`, approval: { by: 'operator-cli', note: 'runbook' } });
    const res = await subbot.runBook({ steps: spec.steps, targetHost: spec.targetHost ?? 'github.com', writeToken: token, params: spec.params ?? {} });
    console.log(JSON.stringify({ ok: res.ok, detail: res.detail, steps: res.steps }, null, 2));
    exit(res.ok ? 0 : 1);
    return;
  }

  exit(2, `未知 subbot 子命令: ${sub ?? '(空)'}\n用法: aibot subbot doctor | auth --code XXXX | runbook <file>`);
}

function cliOverrides(values) {
  const o = {};
  if (values.provider) o.provider = values.provider;
  if (values['max-turns']) o.maxTurns = Number(values['max-turns']);
  if (values.workspace) o.workspace = values.workspace;
  if (values['allow-shell']) o.allowShell = true;
  if (values['log-level']) o.logLevel = values['log-level'];
  return o;
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        model: { type: 'string' },
        provider: { type: 'string' },
        'max-turns': { type: 'string' },
        workspace: { type: 'string' },
        'allow-shell': { type: 'boolean' },
        'enable-browser': { type: 'boolean' },
        'authorize-write': { type: 'string' },
        'bsk-bin': { type: 'string' },
        code: { type: 'string' },
        note: { type: 'string' },
        'log-level': { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (e) {
    exit(2, `参数错误: ${e.message}\n\n${HELP}`);
  }

  const { values, positionals } = parsed;
  const sub = positionals[0];

  if (values.help || !sub) exit(values.help ? 0 : 2, HELP);

  try {
    switch (sub) {
      case 'tools':
        await cmdTools();
        break;
      case 'config':
        await cmdConfig(cliOverrides(values));
        break;
      case 'doctor':
        await cmdDoctor();
        break;
      case 'subbot':
        await cmdSubbot(values, positionals);
        break;

      case 'sessions': {
        const store = new SessionStore({ root: REPO_ROOT });
        const list = await store.list();
        if (!list.length) exit(0, '暂无历史会话');
        console.log(`共 ${list.length} 个会话：\n`);
        for (const s of list) {
          console.log(`  ${s.id}  ${s.messageCount} 条  ${(s.bytes / 1024).toFixed(1)}KB`);
          if (s.preview) console.log(`    \x1b[2m${s.preview}\x1b[0m`);
        }
        exit(0);
        break;
      }

      case 'run': {
        const prompt = positionals.slice(1).join(' ').trim();
        if (!prompt) exit(2, '缺少任务描述。用法: aibot run "<任务>"');

        const events = [];
        let subbot = null;
        let writeToken = null;
        if (values['enable-browser']) {
          subbot = makeSubbot(values, { quiet: true });
          // 只有操作员在命令行传了 --authorize-write 才注入写令牌：
          // 模型无法自己签发，这是「授权是真授权」的核心
          if (values['authorize-write'] !== undefined) {
            writeToken = subbot.issueWriteToken({
              action: 'authorize',
              target: 'https://github.com/login/device',
              approval: { by: 'operator-cli', note: values['authorize-write'] || '(no note)' },
            });
          }
        }
        const { agent } = buildRuntime(cliOverrides(values), {
          onEvent: (ev) => { events.push(ev); },
          subbot, writeToken,
        });
        const result = await agent.run(prompt);

        if (values.json) {
          process.stdout.write(JSON.stringify({
            text: result.text,
            turns: result.turns,
            tokens: result.tokens,
            events: events.map((e) => ({ type: e.type, name: e.name, error: e.error })),
          }, null, 2) + '\n');
        } else {
          process.stdout.write(result.text + '\n');
        }

        const store = new SessionStore({ root: REPO_ROOT });
        const id = SessionStore.newId();
        await store.save(id, {
          messages: result.history,
          meta: { prompt, turns: result.turns, tokens: result.tokens, model: '' },
        });
        process.stderr.write(`\x1b[2m[会话已保存: ${id}]\x1b[0m\n`);
        exit(0);
        break;
      }

      case 'resume': {
        const id = positionals[1];
        const prompt = positionals.slice(2).join(' ').trim();
        if (!id || !prompt) exit(2, '用法: aibot resume <session-id> "<任务>"');

        const store = new SessionStore({ root: REPO_ROOT });
        const sess = await store.load(id);
        const { agent } = buildRuntime(cliOverrides(values), {
          onEvent: makeRenderer(),
        });
        agent.messages = sess.messages;
        agent.messages.push({ role: 'user', content: prompt });
        const result = await agent.run(prompt);
        process.stdout.write('\n' + result.text + '\n');
        await store.save(id, { messages: result.history, meta: sess.meta });
        exit(0);
        break;
      }

      case 'chat': {
        const { agent } = buildRuntime(cliOverrides(values), { pretty: true, onEvent: makeRenderer() });
        const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });

        process.stdout.write('\x1b[1maibot 交互模式\x1b[0m（/exit 退出，/reset 重置，/tools 工具）\n\n');
        const store = new SessionStore({ root: REPO_ROOT });
        const sid = SessionStore.newId();

        const ask = () => new Promise((resolve) => rl.question('\x1b[1m> \x1b[0m', resolve));
        for (;;) {
          const line = (await ask()).trim();
          if (!line) continue;
          if (line === '/exit' || line === '/quit') break;
          if (line === '/reset') { agent.reset(); process.stdout.write('已重置\n'); continue; }
          if (line === '/tools') {
            process.stdout.write(agent.registry.list().map((t) => `  ${t.name}`).join('\n') + '\n');
            continue;
          }
          try {
            const r = await agent.run(line);
            await store.save(sid, { messages: r.history, meta: { mode: 'chat' } });
          } catch (e) {
            process.stdout.write(`\x1b[31m错误: ${e.message}\x1b[0m\n`);
          }
        }
        rl.close();
        process.stdout.write(`\n会话已保存: ${sid}\n`);
        exit(0);
        break;
      }

      default:
        exit(2, `未知子命令: ${sub}\n\n${HELP}`);
    }
  } catch (e) {
    if (e instanceof AibotError) {
      process.stderr.write(`\x1b[31m错误 ${e.code}:\x1b[0m ${e.message}\n`);
      if (e.details) process.stderr.write(JSON.stringify(e.details, null, 2) + '\n');
      if (e.code === ErrorCode.CONFIG_INVALID || e.code === ErrorCode.LLM_NO_PROVIDER) exit(3);
      exit(1);
    }
    process.stderr.write(`\x1b[31m未捕获异常:\x1b[0m ${e?.stack ?? e}\n`);
    exit(1);
  }
}

// 顶层兜底：任何未处理的 rejection 都不该静默消失
process.on('unhandledRejection', (e) => {
  process.stderr.write(`\x1b[31m未处理的 Promise 拒绝:\x1b[0m ${e?.stack ?? e}\n`);
  process.exit(1);
});

main();