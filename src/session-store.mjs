/**
 * 会话持久化
 *
 * 存储位置：.aibot/sessions/<id>.json（不入库，见 .gitignore）
 * 格式：完整消息历史 + 元数据，可直接 --resume 恢复
 *
 * 为什么用整文件而不是 JSONL：会话文件不大（几十 KB），
 * 整体读写比追加日志更容易保证一致性，且便于人工查看。
 */

import { readFile, writeFile, mkdir, readdir, unlink, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { AibotError, ErrorCode } from './util/errors.mjs';

export class SessionStore {
  constructor({ root }) {
    this.dir = join(root, '.aibot', 'sessions');
  }

  async _ensure() {
    await mkdir(this.dir, { recursive: true });
  }

  static newId() {
    const ts = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);
    return `${ts}-${randomBytes(3).toString('hex')}`;
  }

  /** 保存会话（覆盖同 id） */
  async save(id, { messages, meta = {} }) {
    await this._ensure();
    const payload = {
      id,
      updatedAt: new Date().toISOString(),
      createdAt: meta.createdAt ?? new Date().toISOString(),
      meta,
      messageCount: messages.length,
      messages,
    };
    await writeFile(join(this.dir, `${id}.json`), JSON.stringify(payload, null, 2), 'utf8');
    return id;
  }

  async load(id) {
    const p = join(this.dir, `${id}.json`);
    let raw;
    try {
      raw = await readFile(p, 'utf8');
    } catch (e) {
      throw new AibotError(ErrorCode.CONFIG_NOT_FOUND, `会话不存在: ${id}`, { cause: e });
    }
    try {
      return JSON.parse(raw);
    } catch (e) {
      throw new AibotError(ErrorCode.CONFIG_INVALID, `会话文件损坏: ${id}`, { cause: e });
    }
  }

  async list() {
    try {
      await this._ensure();
      const files = (await readdir(this.dir)).filter((f) => f.endsWith('.json'));
      const out = [];
      for (const f of files) {
        const p = join(this.dir, f);
        try {
          const s = await stat(p);
          const data = JSON.parse(await readFile(p, 'utf8'));
          out.push({
            id: data.id ?? f.replace(/\.json$/, ''),
            updatedAt: data.updatedAt,
            messageCount: data.messageCount ?? 0,
            bytes: s.size,
            preview: (data.messages ?? []).find((m) => m.role === 'user')?.content?.slice(0, 60) ?? '',
          });
        } catch { /* 跳过损坏文件 */ }
      }
      return out.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    } catch {
      return [];
    }
  }

  async remove(id) {
    try {
      await unlink(join(this.dir, `${id}.json`));
      return true;
    } catch {
      return false;
    }
  }
}

/** 内容指纹（用于幂等/去重场景） */
export function fingerprint(text) {
  return createHash('sha256').update(String(text)).digest('hex').slice(0, 16);
}