#!/usr/bin/env node
/**
 * 端到端验收脚本
 *
 * 起一个本地 mock LLM server，跑完整 Agent 流程：
 *   用户输入 → LLM 决定调用工具 → 工具真实执行 → 结果回喂 → 最终答复
 *
 * 这不是单元测试的替代，而是证明「整条链路能跑通」的验收证据。
 */

import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = join(__dirname, '..');

let callCount = 0;
const receivedBodies = [];

/** 模拟 LLM：第一轮要求调 list_dir，第二轮给出最终答复 */
function mockResponse(body) {
  callCount++;
  const msgs = body.messages ?? [];
  const hasToolResult = msgs.some((m) => m.role === 'tool');

  if (!hasToolResult) {
    // 第一轮：要求调用 read_file 读取 package.json
    return {
      id: 'chatcmpl-mock-1',
      object: 'chat.completion',
      model: body.model,
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: '我先看一下 package.json 确认项目信息。',
          tool_calls: [{
            id: 'call_abc123',
            type: 'function',
            function: {
              name: 'read_file',
              arguments: JSON.stringify({ path: 'package.json', limit: 5 }),
            },
          }],
        },
        finish_reason: 'tool_calls',
      }],
      usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 },
    };
  }

  // 第二轮：读取工具结果，给出总结
  const toolMsg = msgs.find((m) => m.role === 'tool');
  const sawName = toolMsg && toolMsg.content.includes('karmic-world');
  return {
    id: 'chatcmpl-mock-2',
    object: 'chat.completion',
    model: body.model,
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        content: sawName
          ? '项目名 karmic-world 已确认。工具调用链路正常。'
          : '工具已返回，但未读到预期内容。',
      },
      finish_reason: 'stop',
    }],
    usage: { prompt_tokens: 200, completion_tokens: 20, total_tokens: 220 },
  };
}

const server = createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    if (!req.url.includes('/chat/completions')) {
      res.writeHead(404).end('not found');
      return;
    }
    try {
      const body = JSON.parse(raw);
      receivedBodies.push(body);
      const out = mockResponse(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out));
    } catch (e) {
      res.writeHead(400).end(JSON.stringify({ error: e.message }));
    }
  });
});

async function main() {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  console.log(`[mock-llm] 监听 127.0.0.1:${port}`);

  const env = {
    ...process.env,
    AIBOT_API_KEY: 'mock-key-for-e2e',
    AIBOT_BASE_URL: `http://127.0.0.1:${port}/v1`,
    AIBOT_MODEL: 'mock-model',
    AIBOT_LOG_LEVEL: 'error',
  };

  console.log('[e2e] 运行 aibot run ...\n');
  const child = spawn(process.execPath, [
    join(REPO, 'src/cli.mjs'), 'run', '项目叫什么名字？', '--json',
  ], { cwd: REPO, env, stdio: ['ignore', 'pipe', 'pipe'] });

  let stdout = '', stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });

  const code = await new Promise((r) => child.on('close', r));

  console.log('─'.repeat(56));
  console.log(`exit code: ${code}`);
  console.log(`LLM 调用次数: ${callCount}`);
  console.log(`工具调用: ${JSON.stringify(receivedBodies[0]?.tools?.map((t) => t.function.name) ?? [])}`);
  console.log('─'.repeat(56));

  const checks = [];
  const add = (name, ok, detail = '') => {
    checks.push({ name, ok, detail });
    console.log(`${ok ? '✓' : '✗'} ${name}${detail ? '  ' + detail : ''}`);
  };

  // stdout 里可能混了会话保存提示（在 stderr），所以 JSON 应可解析
  let parsed = null;
  try {
    const jsonStart = stdout.indexOf('{');
    parsed = JSON.parse(stdout.slice(jsonStart));
  } catch { /* 下面会报 */ }

  add('进程正常退出', code === 0, `code=${code}`);
  add('LLM 被调用两次（工具前 + 工具后）', callCount === 2, `实际 ${callCount}`);
  add('工具定义已随请求发送', (receivedBodies[0]?.tools?.length ?? 0) === 7);
  add('第一轮触发工具调用', receivedBodies[1]?.messages?.some((m) => m.role === 'tool') ?? false);
  add('工具真实读到文件内容',
    (receivedBodies[1]?.messages?.find((m) => m.role === 'tool')?.content ?? '').includes('karmic-world'));
  add('输出为合法 JSON', parsed !== null);
  add('最终答复正确', (parsed?.text ?? '').includes('karmic-world'), parsed?.text ?? '');
  add('轮次统计正确', parsed?.turns === 2, `turns=${parsed?.turns}`);
  add('token 累加正确', parsed?.tokens === 370, `tokens=${parsed?.tokens}`);

  const failed = checks.filter((c) => !c.ok);
  console.log('─'.repeat(56));
  console.log(`结果: ${checks.length - failed.length} PASS / ${failed.length} FAIL`);

  if (failed.length && stderr) {
    console.log('\nstderr 片段:');
    console.log(stderr.slice(0, 800));
  }

  server.close();
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error('验收脚本自身失败:', e);
  server.close();
  process.exit(1);
});