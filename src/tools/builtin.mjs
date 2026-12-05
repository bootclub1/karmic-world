/**
 * 内置工具集
 *
 * 每个工具都遵循同一契约：
 * - 参数 JSONSchema 严格声明，additionalProperties: false
 * - 所有路径经 resolveSafePath
 * - 输出裁剪到 outputLimit，防止撑爆上下文窗口
 *
 * 工具清单：
 *   read_file     读文本文件（带行号）
 *   write_file    写文件（覆盖/追加）
 *   list_dir      列目录
 *   search_text   正则搜索（类似 grep -rn）
 *   run_command   执行白名单命令
 *   http_fetch    抓取 URL（仅 http/https）
 *   now           当前时间（模型无法感知真实时间，必须给工具）
 */

import { readFile, writeFile, readdir, stat, appendFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { resolveSafePath, assertCommandAllowed } from './sandbox.mjs';
import { buildBrowserTools } from './browser.mjs';
import { AibotError, ErrorCode } from '../util/errors.mjs';

const DEFAULT_OUTPUT_LIMIT = 20000;

function truncate(text, limit = DEFAULT_OUTPUT_LIMIT) {
  if (typeof text !== 'string') text = String(text);
  if (text.length <= limit) return text;
  const omitted = text.length - limit;
  return text.slice(0, limit) + `\n…[已截断 ${omitted} 字符，共 ${text.length} 字符]`;
}

/** 数字行号前缀，便于模型精确定位 */
function withLineNumbers(text) {
  const lines = text.split('\n');
  const width = String(lines.length).length;
  return lines.map((l, i) => `${String(i + 1).padStart(width, ' ')}│ ${l}`).join('\n');
}

export function buildTools({ config, logger, subbot = null, writeToken = null } = {}) {
  const ctx = { workspace: config.workspace, allowedRoots: config.allowedRoots };
  const tools = [];

  // ── read_file ──
  tools.push({
    name: 'read_file',
    description:
      '读取工作区内的文本文件并返回带行号的内容。' +
      '用于查看源码、配置、文档。读大文件时用 offset/limit 分段读取，避免一次占满上下文。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件路径，相对工作区或绝对路径（须在允许范围内）' },
        offset: { type: 'integer', minimum: 0, description: '起始行（0 基），默认 0' },
        limit: { type: 'integer', minimum: 1, maximum: 5000, description: '最多读取行数，默认 2000' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    async handler(args) {
      const p = resolveSafePath(args.path, ctx);
      const s = await stat(p);
      if (s.isDirectory()) throw new AibotError(ErrorCode.TOOL_EXEC_FAILED, `是目录不是文件: ${args.path}`);
      if (s.size > 5 * 1024 * 1024) throw new AibotError(ErrorCode.TOOL_EXEC_FAILED, `文件过大 ${(s.size / 1048576).toFixed(1)}MB > 5MB 上限`);
      const raw = await readFile(p, 'utf8');
      const all = raw.split('\n');
      const off = args.offset ?? 0;
      const lim = args.limit ?? 2000;
      const slice = all.slice(off, off + lim);
      const header = `# ${args.path}  (共 ${all.length} 行, 显示 ${off + 1}-${off + slice.length})`;
      return truncate(header + '\n' + withLineNumbers(slice.join('\n')));
    },
  });

  // ── write_file ──
  tools.push({
    name: 'write_file',
    description:
      '向工作区文件写入文本。mode=overwrite 覆盖整个文件，mode=append 追加到末尾。' +
      '父目录不存在会自动创建。危险操作：覆盖前请先用 read_file 确认内容。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '目标路径' },
        content: { type: 'string', description: '要写入的文本' },
        mode: { type: 'string', enum: ['overwrite', 'append'], description: '默认 overwrite' },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
    dangerous: true,
    async handler(args) {
      const p = resolveSafePath(args.path, ctx);
      const mode = args.mode ?? 'overwrite';
      if (mode === 'append') {
        await appendFile(p, args.content, 'utf8');
      } else {
        await writeFile(p, args.content, 'utf8');
      }
      return `已${mode === 'append' ? '追加' : '写入'} ${args.path} (${Buffer.byteLength(args.content, 'utf8')} 字节)`;
    },
  });

  // ── list_dir ──
  tools.push({
    name: 'list_dir',
    description: '列出目录内容，返回名称/类型/大小。用于探查项目结构，比 run_command ls 更安全且结构化。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '目录路径，默认为工作区根' },
        recursive: { type: 'boolean', description: '是否递归，默认 false（递归深度上限 3）' },
      },
      additionalProperties: false,
    },
    async handler(args) {
      const p = resolveSafePath(args.path ?? '.', ctx);
      const maxDepth = args.recursive ? 3 : 1;
      const out = [];
      async function walk(dir, depth) {
        if (depth > maxDepth) return;
        const entries = await readdir(dir, { withFileTypes: true });
        entries.sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1));
        for (const e of entries) {
          if (e.name === '.git' || e.name === 'node_modules') continue;
          const full = join(dir, e.name);
          const rel = full.slice(ctx.workspace.length + 1) || e.name;
          if (e.isDirectory()) {
            out.push(`${'  '.repeat(depth)}${rel}/`);
            await walk(full, depth + 1);
          } else {
            let size = 0;
            try { size = (await stat(full)).size; } catch { /* ignore */ }
            out.push(`${'  '.repeat(depth)}${rel}  ${size}B`);
          }
        }
      }
      await walk(p, 0);
      return truncate(out.join('\n') || '(空目录)');
    },
  });

  // ── search_text ──
  tools.push({
    name: 'search_text',
    description:
      '在工作区内按正则搜索文本，返回 文件:行号:内容。' +
      '用于定位符号定义、配置项、错误信息。等价于 grep -rn 但受沙箱约束。',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: '正则表达式（JS 语法）' },
        path: { type: 'string', description: '搜索根目录，默认工作区' },
        ignoreCase: { type: 'boolean', description: '忽略大小写' },
        maxResults: { type: 'integer', minimum: 1, maximum: 500, description: '默认 100' },
      },
      required: ['pattern'],
      additionalProperties: false,
    },
    async handler(args) {
      const root = resolveSafePath(args.path ?? '.', ctx);
      let re;
      try {
        re = new RegExp(args.pattern, args.ignoreCase ? 'i' : '');
      } catch (e) {
        throw new AibotError(ErrorCode.TOOL_ARGS_INVALID, `正则无效: ${args.pattern}`, { cause: e });
      }
      const max = args.maxResults ?? 100;
      const hits = [];

      async function walk(dir, depth) {
        if (hits.length >= max || depth > 6) return;
        let entries;
        try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
          if (hits.length >= max) return;
          if (e.name === '.git' || e.name === 'node_modules' || e.name === '.workbuddy') continue;
          const full = join(dir, e.name);
          if (e.isDirectory()) { await walk(full, depth + 1); continue; }
          if (e.name.match(/\.(png|jpg|jpeg|gif|ico|pdf|zip|gz|woff2?|ttf|exe|dll|so|dylib)$/i)) continue;
          let content;
          try {
            const s = await stat(full);
            if (s.size > 2 * 1024 * 1024) continue;
            content = await readFile(full, 'utf8');
          } catch { continue; }
          const lines = content.split('\n');
          for (let i = 0; i < lines.length && hits.length < max; i++) {
            if (re.test(lines[i])) {
              const rel = full.slice(ctx.workspace.length + 1);
              hits.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
            }
          }
        }
      }
      await walk(root, 0);
      return hits.length ? truncate(hits.join('\n')) : `未找到匹配: ${args.pattern}`;
    },
  });

  // ── run_command ──
  tools.push({
    name: 'run_command',
    description:
      '执行白名单内的命令（ls/cat/git/node/npm/python 等），不经过 shell 解释。' +
      '需要真实终端能力时用这个；能用专用工具（read_file/list_dir/search_text）时优先用专用工具。',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '可执行文件名，如 git / node' },
        args: { type: 'array', items: { type: 'string' }, description: '参数数组，不要拼接成字符串' },
        cwd: { type: 'string', description: '工作目录，默认工作区' },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 120000, description: '默认 30000' },
      },
      required: ['command'],
      additionalProperties: false,
    },
    dangerous: true,
    async handler(args) {
      if (!config.allowShell) {
        throw new AibotError(ErrorCode.TOOL_CMD_DENIED,
          'shell 执行已禁用。设 AIBOT_ALLOW_SHELL=1 或配置 allowShell=true 后启用');
      }
      const cwd = resolveSafePath(args.cwd ?? '.', ctx);
      assertCommandAllowed(args.command, args.args ?? []);
      const timeout = args.timeoutMs ?? 30000;

      return await new Promise((resolvePromise, rejectPromise) => {
        const child = spawn(args.command, args.args ?? [], {
          cwd, shell: false, windowsHide: true,
          env: { PATH: process.env.PATH, HOME: process.env.HOME, LANG: process.env.LANG ?? 'C.UTF-8' },
        });
        let stdout = '', stderr = '', done = false;
        const timer = setTimeout(() => {
          if (done) return;
          done = true;
          child.kill('SIGKILL');
          rejectPromise(new AibotError(ErrorCode.TOOL_TIMEOUT, `命令超时 ${timeout}ms: ${args.command}`));
        }, timeout);

        child.stdout.on('data', (d) => { if (stdout.length < 200000) stdout += d.toString(); });
        child.stderr.on('data', (d) => { if (stderr.length < 50000) stderr += d.toString(); });

        child.on('error', (e) => {
          if (done) return;
          done = true; clearTimeout(timer);
          rejectPromise(new AibotError(ErrorCode.TOOL_EXEC_FAILED, `启动失败: ${e.message}`, { cause: e }));
        });
        child.on('close', (code) => {
          if (done) return;
          done = true; clearTimeout(timer);
          resolvePromise(truncate(
            `exit=${code}\n--- stdout ---\n${stdout || '(空)'}\n--- stderr ---\n${stderr || '(空)'}`
          ));
        });
      });
    },
  });

  // ── http_fetch ──
  tools.push({
    name: 'http_fetch',
    description: '抓取 http/https URL 的文本内容（HTML 会去标签转纯文本）。用于查文档、API。不支持其他协议。',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', pattern: '^https?://', description: '完整 URL，必须以 http:// 或 https:// 开头' },
        maxChars: { type: 'integer', minimum: 100, maximum: 50000, description: '返回最大字符数，默认 8000' },
      },
      required: ['url'],
      additionalProperties: false,
    },
    async handler(args) {
      const ac = new AbortController();
      const t = setTimeout(() => ac.abort(), Math.min(config.timeoutMs, 30000));
      try {
        const res = await fetch(args.url, {
          signal: ac.signal,
          headers: { 'User-Agent': 'aibot/1.0 (+https://github.com/bootclub1/karmic-world)' },
          redirect: 'follow',
        });
        const ct = res.headers.get('content-type') ?? '';
        const body = await res.text();
        let text = body;
        if (ct.includes('text/html')) {
          text = body
            .replace(/<script[\s\S]*?<\/script>/gi, '')
            .replace(/<style[\s\S]*?<\/style>/gi, '')
            .replace(/<[^>]+>/g, ' ')
            .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
            .replace(/\s{2,}/g, ' ')
            .trim();
        }
        return truncate(`HTTP ${res.status} ${ct}\n\n${text}`, args.maxChars ?? 8000);
      } finally {
        clearTimeout(t);
      }
    },
  });

  // ── now ──
  tools.push({
    name: 'now',
    description: '返回当前日期时间（含时区与 Unix 时间戳）。模型没有内建时钟，需要时间信息时必须调用。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async handler() {
      const d = new Date();
      return JSON.stringify({
        iso: d.toISOString(),
        local: d.toString(),
        unix: Math.floor(d.getTime() / 1000),
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      }, null, 2);
    },
  });

  // ── 可选：浏览器子 bot 工具集（仅在传入 subbot 时注入） ──
  if (subbot) {
    for (const t of buildBrowserTools({ logger, subbot, writeToken })) tools.push(t);
  }

  return tools;
}