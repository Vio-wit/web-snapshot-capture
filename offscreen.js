/* 离屏文档：只负责「拿字节 / 造 Blob URL / 打 ZIP」
 * 说明：offscreen 文档只有 chrome.runtime 权限，下载动作仍由 service worker 完成。
 * 所以这里把图片抓成 Blob URL 返回给 background.js。
 */
import { makeZip } from './lib/zip.js';

const cache = new Map();   // token -> { bytes: Uint8Array, name: string }
const liveUrls = new Set();

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string') return;

  if (msg.type === 'offscreen:prepare') {
    prepare(msg.payload).then(sendResponse).catch((e) => sendResponse({ ok: false, error: String(e) }));
    return true;
  }
  if (msg.type === 'offscreen:text') {
    try {
      const payload = msg.payload || {};
      const blob = new Blob([String(payload.text || '')], { type: (payload.mime || 'text/plain') + ';charset=utf-8' });
      const blobUrl = URL.createObjectURL(blob);
      liveUrls.add(blobUrl);
      sendResponse({ ok: true, blobUrl, size: blob.size });
    } catch (e) {
      sendResponse({ ok: false, error: String(e) });
    }
    return true;
  }
  if (msg.type === 'offscreen:preview') {
    try {
      const payload = msg.payload || {};
      const blob = new Blob([String(payload.html || '')], { type: 'text/html;charset=utf-8' });
      const blobUrl = URL.createObjectURL(blob);
      liveUrls.add(blobUrl);
      sendResponse({ ok: true, url: blobUrl });
    } catch (e) {
      sendResponse({ ok: false, error: String(e) });
    }
    return true;
  }
  if (msg.type === 'offscreen:zip') {
    buildZip(msg.payload).then(sendResponse).catch((e) => sendResponse({ ok: false, error: String(e) }));
    return true;
  }
  if (msg.type === 'offscreen:revoke') {
    for (const url of liveUrls) { try { URL.revokeObjectURL(url); } catch (e) { /* ignore */ } }
    liveUrls.clear();
    cache.clear();
    sendResponse({ ok: true });
    return true;
  }
});

function extOf(contentType, url) {
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('jpeg') || ct.includes('jpg')) return 'jpg';
  if (ct.includes('png')) return 'png';
  if (ct.includes('gif')) return 'gif';
  if (ct.includes('webp')) return 'webp';
  if (ct.includes('avif')) return 'avif';
  if (ct.includes('svg')) return 'svg';
  if (ct.includes('bmp')) return 'bmp';
  if (ct.includes('icon') || ct.includes('x-icon')) return 'ico';
  const m = String(url || '').match(/\.(jpe?g|png|gif|webp|avif|svg|bmp|ico)(?=$|[?#])/i);
  if (m) {
    const e = m[1].toLowerCase();
    return e === 'jpeg' ? 'jpg' : e;
  }
  return 'jpg';
}

async function fetchBytes(url, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs || 25000);
  try {
    const resp = await fetch(url, {
      credentials: 'include',
      cache: 'force-cache',
      signal: ctrl.signal,
      redirect: 'follow'
    });
    if (!resp.ok) return { ok: false, error: 'HTTP ' + resp.status };
    const buf = new Uint8Array(await resp.arrayBuffer());
    if (!buf.length) return { ok: false, error: 'empty body' };
    return { ok: true, bytes: buf, contentType: resp.headers.get('content-type') || '' };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  } finally {
    clearTimeout(timer);
  }
}

async function prepare(payload) {
  const list = payload && Array.isArray(payload.images) ? payload.images : [];
  const maxBytes = (payload && payload.maxBytes) || 25 * 1024 * 1024;
  const results = new Array(list.length);

  let cursor = 0;
  const workers = Array.from({ length: 4 }, async () => {
    for (;;) {
      const idx = cursor++;
      if (idx >= list.length) return;
      const item = list[idx];
      const got = await fetchBytes(item.url);
      if (!got.ok || got.bytes.length > maxBytes) {
        results[idx] = {
          token: item.token,
          ok: false,
          error: got.ok ? 'too large (' + Math.round(got.bytes.length / 1024) + 'KB)' : got.error
        };
        continue;
      }
      const name = String(idx + 1).padStart(3, '0') + '.' + extOf(got.contentType, item.url);
      const blob = new Blob([got.bytes], { type: got.contentType || 'application/octet-stream' });
      const blobUrl = URL.createObjectURL(blob);
      liveUrls.add(blobUrl);
      cache.set(item.token, { bytes: got.bytes, name });
      results[idx] = {
        token: item.token,
        ok: true,
        name,
        size: got.bytes.length,
        blobUrl
      };
    }
  });

  await Promise.all(workers);
  return {
    ok: true,
    items: results,
    saved: results.filter((r) => r && r.ok).length,
    failed: results.filter((r) => r && !r.ok).length
  };
}

async function buildZip(payload) {
  const entries = [];
  const enc = new TextEncoder();
  const images = (payload && payload.images) || [];

  for (const item of images) {
    const hit = cache.get(item.token);
    if (hit) entries.push({ name: 'images/' + hit.name, data: hit.bytes });
  }
  entries.push({ name: 'index.html', data: enc.encode(payload.html || '') });
  if (payload.data) entries.push({ name: 'data.json', data: enc.encode(JSON.stringify(payload.data, null, 2)) });
  if (payload.readme) entries.push({ name: 'README.txt', data: enc.encode(payload.readme) });

  const zipBytes = makeZip(entries);
  const blobUrl = URL.createObjectURL(new Blob([zipBytes], { type: 'application/zip' }));
  liveUrls.add(blobUrl);
  return { ok: true, blobUrl, size: zipBytes.length, files: entries.length, images: images.length };
}
