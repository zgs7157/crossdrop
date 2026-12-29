'use strict';

/* 桌面端接收落盘核心（纯 Node 模块，便于独立测试）：
 * 1. 先写同目录 .part 临时文件，字节数校验通过后再原子改名成正式文件；
 * 2. 写入、结束、取消全部串行到同一条链上，杜绝句柄关闭与写入并发；
 * 3. 文件名清理保留合法前导点（.gitignore），处理 Windows 保留名、尾随点和路径逃逸。
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_SEGMENTS = 8;

function cleanSegment(raw, fallback) {
  let base = String(raw == null ? '' : raw)
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_')
    .trim()
    .replace(/[ .]+$/g, '');

  if (!base || base === '.' || base === '..') base = fallback || 'file';
  /* Windows 保留设备名（含带扩展名形式，如 CON.txt） */
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(base)) base = '_' + base;

  if (base.length > 100) {
    const ext = path.extname(base);
    const safeExt = ext && ext.length <= 20 ? ext : '';
    const stem = safeExt ? base.slice(0, base.length - ext.length) : base;
    base = stem.slice(0, 100 - safeExt.length) + safeExt;
    base = base.replace(/[ .]+$/g, '') || 'file';
  }
  return base;
}

function sanitizeName(name) {
  return cleanSegment(name, 'file');
}

function sanitizeSegments(rel) {
  const result = [];
  for (const raw of String(rel || '').split(/[\\/]+/)) {
    if (!raw || raw === '.' || raw === '..') continue;
    result.push(cleanSegment(raw, 'dir'));
    if (result.length >= MAX_SEGMENTS) break;
  }
  return result;
}

function isInside(root, candidate) {
  const a = path.resolve(root);
  const b = path.resolve(candidate);
  const left = process.platform === 'win32' ? a.toLowerCase() : a;
  const right = process.platform === 'win32' ? b.toLowerCase() : b;
  return right === left || right.startsWith(left + path.sep);
}

async function uniqueTarget(dir, name) {
  const ext = path.extname(name);
  const stem = path.basename(name, ext);
  let candidate = path.join(dir, name);
  let index = 1;
  while (index < 10000) {
    try {
      await fsp.access(candidate);
      candidate = path.join(dir, `${stem} (${index})${ext}`);
      index += 1;
    } catch {
      return candidate;
    }
  }
  throw new Error('同名文件过多，请清理接收目录后重试');
}

function toBuffer(data) {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer || Object.prototype.toString.call(data) === '[object ArrayBuffer]') {
    return Buffer.from(data);
  }
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  if (data && data.buffer && (data.byteLength !== undefined || data.length !== undefined)) {
    const len = data.byteLength !== undefined ? data.byteLength : data.length;
    const off = data.byteOffset || 0;
    return Buffer.from(data.buffer, off, len);
  }
  if (data && typeof data.length === 'number') return Buffer.from(data);
  throw new Error('无法识别的文件分片格式');
}

function createReceiver(options) {
  const getRootDir = (options && options.getRootDir) || function () { return options.saveDir; };
  const sessions = new Map();

  async function begin(meta) {
    const info = meta || {};
    const size = Number(info.size);
    if (!Number.isFinite(size) || size < 0 || Math.floor(size) !== size) {
      throw new Error('文件大小参数无效');
    }
    const root = path.resolve(getRootDir());
    await fsp.mkdir(root, { recursive: true });
    const segments = sanitizeSegments(info.rel);
    let dir = path.resolve.apply(path, [root].concat(segments));
    if (!isInside(root, dir)) dir = root;
    await fsp.mkdir(dir, { recursive: true });

    const name = sanitizeName(info.name);
    const target = await uniqueTarget(dir, name);
    const id = crypto.randomUUID();
    /* .part 与最终文件同目录，确保 rename 原子完成且不跨盘 */
    const partPath = path.join(dir, `.${name}.${id.slice(0, 8)}.part`);
    const handle = await fsp.open(partPath, 'wx');

    sessions.set(id, {
      id,
      handle,
      partPath,
      target,
      expectedSize: size,
      written: 0,
      chain: Promise.resolve(),
      writeError: null,
      closed: false
    });
    return { id, path: target };
  }

  function getOpenSession(id) {
    const session = sessions.get(id);
    if (!session) throw new Error('接收会话不存在或已结束');
    return session;
  }

  async function writeChunk(id, data) {
    const session = sessions.get(id);
    if (!session || session.closed) return false;
    const buffer = toBuffer(data);
    if (!buffer.length) return true;

    const task = session.chain.then(async () => {
      await session.handle.write(buffer, 0, buffer.length);
      session.written += buffer.length;
    });
    session.chain = task.catch((error) => {
      session.writeError = session.writeError || error;
    });
    await task;
    return true;
  }

  function closeHandleQuietly(session) {
    return Promise.resolve()
      .then(() => session.handle.close())
      .catch(() => {});
  }

  async function end(id) {
    const session = getOpenSession(id);
    session.closed = true;

    const task = session.chain.then(async () => {
      sessions.delete(id);
      if (session.writeError) throw session.writeError;
      if (session.written !== session.expectedSize) {
        throw new Error(`文件大小不符（已收 ${session.written} / 应为 ${session.expectedSize}）`);
      }
      try {
        await session.handle.close();
      } catch (error) {
        throw new Error('关闭接收文件失败：' + error.message);
      }
      const finalTarget = await uniqueTarget(path.dirname(session.target), path.basename(session.target));
      await fsp.rename(session.partPath, finalTarget);
      return { path: finalTarget, size: session.written };
    });

    session.chain = task.catch(() => {});
    try {
      return await task;
    } catch (error) {
      await closeHandleQuietly(session);
      try { await fsp.unlink(session.partPath); } catch { /* 已删除 */ }
      sessions.delete(id);
      throw error;
    }
  }

  async function abort(id) {
    const session = sessions.get(id);
    if (!session) return false;
    session.closed = true;
    const task = session.chain.catch(() => {}).then(async () => {
      sessions.delete(id);
      await closeHandleQuietly(session);
      try { await fsp.unlink(session.partPath); } catch { /* 已不存在 */ }
    });
    session.chain = task.catch(() => {});
    await task;
    return true;
  }

  async function closeAll() {
    const ids = Array.from(sessions.keys());
    await Promise.all(ids.map((id) => abort(id).catch(() => false)));
  }

  function activeCount() {
    return sessions.size;
  }

  return { begin, writeChunk, end, abort, closeAll, activeCount, _sanitize: { sanitizeName, sanitizeSegments } };
}

module.exports = { createReceiver, sanitizeName, sanitizeSegments, isInside };
