'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createReceiver } = require('../electron/receiver');

function listAllFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listAllFiles(p));
    else out.push(p);
  }
  return out;
}

module.exports = function register(registerTest) {
  registerTest('落盘接收：多片、TypedArray 偏移视图、零长分片、0字节文件精确落盘', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-recv-'));
    const recv = createReceiver({ getRootDir: () => root });
    try {
      const r1 = await recv.begin({ name: 'demo.bin', size: 6, rel: 'folder/sub' });
      const backing = new Uint8Array([99, 1, 2, 3, 88, 88]);
      const view = new Uint8Array(backing.buffer, 1, 3);
      await recv.writeChunk(r1.id, view);
      await recv.writeChunk(r1.id, new Uint8Array(0));
      await recv.writeChunk(r1.id, new Uint8Array([4, 5, 6]).buffer);
      const done = await recv.end(r1.id);
      assert.equal(done.size, 6);
      assert.deepEqual(Array.from(fs.readFileSync(done.path)), [1, 2, 3, 4, 5, 6]);
      assert.ok(done.path.includes(path.join('folder', 'sub')));

      const zero = await recv.begin({ name: 'zero.txt', size: 0 });
      await recv.end(zero.id);
      assert.equal(fs.statSync(zero.path).size, 0);
      assert.equal(recv.activeCount(), 0);
      assert.ok(!listAllFiles(root).some((p) => p.endsWith('.part')));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  registerTest('落盘接收：同名文件自动重命名互不覆盖；abort 与 closeAll 清干净 .part', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-recv-'));
    const recv = createReceiver({ getRootDir: () => root });
    try {
      const a = await recv.begin({ name: 'same.txt', size: 3 });
      await recv.writeChunk(a.id, Buffer.from('one'));
      const da = await recv.end(a.id);
      const b = await recv.begin({ name: 'same.txt', size: 3 });
      await recv.writeChunk(b.id, Buffer.from('two'));
      const db = await recv.end(b.id);
      assert.notEqual(da.path, db.path);
      assert.equal(fs.readFileSync(da.path, 'utf8'), 'one');
      assert.equal(fs.readFileSync(db.path, 'utf8'), 'two');

      const c = await recv.begin({ name: 'cancelled.bin', size: 100, rel: 'deep' });
      await recv.writeChunk(c.id, Buffer.alloc(50, 1));
      assert.ok(listAllFiles(root).some((p) => p.endsWith('.part')));
      await recv.abort(c.id);
      assert.ok(!listAllFiles(root).some((p) => p.includes('cancelled')), '取消后无正式残留文件');
      assert.ok(!listAllFiles(root).some((p) => p.endsWith('.part')));

      const d = await recv.begin({ name: 'quit.bin', size: 100 });
      await recv.writeChunk(d.id, Buffer.alloc(10));
      await recv.closeAll();
      assert.equal(recv.activeCount(), 0);
      assert.ok(!listAllFiles(root).some((p) => p.endsWith('.part')));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  registerTest('落盘接收：字节数不符拒绝改名并清理 .part，绝不产出残缺正式文件', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-recv-'));
    const recv = createReceiver({ getRootDir: () => root });
    try {
      const s = await recv.begin({ name: 'trunc.bin', size: 10 });
      await recv.writeChunk(s.id, Buffer.alloc(3));
      await assert.rejects(() => recv.end(s.id), /大小不符/);
      assert.deepEqual(listAllFiles(root), [], '目录里没有任何部分文件或临时文件');

      await assert.rejects(() => recv.begin({ name: 'x', size: -5 }));
      await assert.rejects(() => recv.begin({ name: 'y', size: NaN }));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  registerTest('落盘接收：Windows 保留名、前导点、尾随点与目录逃逸处理', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-recv-safe-'));
    const parent = path.dirname(root);
    const recv = createReceiver({ getRootDir: () => root });
    try {
      assert.equal(recv._sanitize.sanitizeName('.gitignore'), '.gitignore');
      assert.equal(recv._sanitize.sanitizeName('CON.txt').startsWith('_'), true);
      assert.equal(recv._sanitize.sanitizeName('con'), '_con');
      assert.equal(recv._sanitize.sanitizeName('报告.  '), '报告');
      assert.equal(recv._sanitize.sanitizeName('a/b\\c:d*e?.txt').includes('/'), false);

      const cases = [
        { name: '.env', size: 2, rel: '../../escape/sub' },
        { name: 'NUL', size: 2, rel: 'C:\\temp\\evil' },
        { name: 'con.txt', size: 2, rel: 'a/./../b' }
      ];
      for (const c of cases) {
        const r = await recv.begin(c);
        await recv.writeChunk(r.id, Buffer.from('ok'));
        const d = await recv.end(r.id);
        const resolved = path.resolve(d.path);
        assert.ok(resolved.toLowerCase().startsWith(path.resolve(root).toLowerCase() + path.sep), '路径必须在接收根目录内：' + resolved);
        assert.ok(fs.existsSync(d.path));
      }
      assert.ok(!fs.existsSync(path.join(parent, 'escape')), '没有在父目录创建逃逸目录');
      assert.ok(!fs.existsSync('C:\\temp\\evil'), '没有在系统盘意外建目录');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
};
