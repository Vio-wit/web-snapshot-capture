/* ZIP 打包器单元测试：node test/zip.test.mjs */
import { makeZip } from '../lib/zip.js';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const enc = new TextEncoder();
const dir = mkdtempSync(join(tmpdir(), 'zip-test-'));
const files = [
  { name: 'index.html', data: enc.encode('<h1>你好，快照</h1>') },
  { name: 'images/001.png', data: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]) },
  { name: '中文目录/说明.txt', data: enc.encode('中文文件名测试') }
];

const zip = makeZip(files);
const out = join(dir, 'test.zip');
writeFileSync(out, zip);
console.log('ZIP written:', out, zip.length, 'bytes');
