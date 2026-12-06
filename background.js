/* 后台服务：负责注入采集脚本、抓图、落盘（下载目录模式）
 * 说明：K 盘授权目录模式由 popup 用 File System Access 直接写文件，
 *       background 只负责“把页面采集下来”和“把结果交回去”。
 */

const OFFSCREEN_URL = 'offscreen.html';
const RUNNING = new Set();

const pad = (v) => String(v).padStart(2, '0');

function stamp() {
  const d = new Date();
  return d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '_' +
    pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
}

function humanTime() {
  const d = new Date();
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' +
    pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
}

function safeName(s, fallback) {
  const t = String(s || '').replace(/[\\/:*?"<>|\s]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48);
  return t || fallback;
}

function progress(stage, detail, extra) {
  chrome.runtime.sendMessage(Object.assign({ type: 'snapshot:progress', stage, detail: detail || '' }, extra || {}))
    .catch(() => { /* 没有监听者时忽略 */ });
}

function waitDownload(id, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => finish({ ok: false, error: '下载超时' }), timeoutMs || 120000);

    function onChanged(delta) {
      if (delta.id !== id) return;
      if (delta.state && delta.state.current === 'complete') finish({ ok: true });
      if (delta.state && delta.state.current === 'interrupted') {
        finish({ ok: false, error: (delta.error && delta.error.current) || '下载中断' });
      }
    }
    function finish(r) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.downloads.onChanged.removeListener(onChanged);
      resolve(r);
    }
    chrome.downloads.onChanged.addListener(onChanged);
  });
}

async function downloadBlob(blobUrl, filename) {
  const id = await chrome.downloads.download({ url: blobUrl, filename, conflictAction: 'overwrite', saveAs: false });
  const r = await waitDownload(id);
  return Object.assign({ id, filename }, r);
}

async function downloadRemote(url, filename) {
  const id = await chrome.downloads.download({ url, filename, conflictAction: 'overwrite', saveAs: false });
  const r = await waitDownload(id);
  return Object.assign({ id, filename }, r);
}

/* ---------------- 离屏文档 ---------------- */

async function ensureOffscreen() {
  if (chrome.offscreen && chrome.offscreen.hasDocument) {
    const exists = await chrome.offscreen.hasDocument();
    if (exists) return;
  }
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ['BLOBS'],
    justification: '在本地生成图片与快照文件的 Blob 地址，供下载使用'
  });
}

function callOffscreen(msg) {
  return chrome.runtime.sendMessage(msg);
}

async function saveTextFile(text, filename, mime) {
  await ensureOffscreen();
  const made = await callOffscreen({ type: 'offscreen:text', payload: { text, mime: mime || 'text/plain' } });
  if (!made || !made.ok) throw new Error('生成文件失败：' + ((made && made.error) || '未知错误'));
  return downloadBlob(made.blobUrl, filename);
}

/* ---------------- 采集 ---------------- */

async function capturePage(opts, forcedTabId) {
  const tab = forcedTabId != null
    ? await chrome.tabs.get(forcedTabId)
    : (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  if (!tab || !tab.id) throw new Error('没有找到当前标签页');
  if (RUNNING.has(tab.id)) throw new Error('这个标签页正在采集，请稍候');

  RUNNING.add(tab.id);
  try {
    progress('inject', '准备注入采集脚本');
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: (o) => { globalThis.__CAP_OPTS__ = o; },
        args: [opts]
      });
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ['lib/capture-core.js']
      });
    } catch (e) {
      throw new Error('无法在这个页面执行脚本（浏览器内部页、扩展商店、PDF 阅读器或受保护页面不支持采集）');
    }

    const [wrapped] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: async () => {
        try {
          const p = globalThis.__CAP_RESULT__;
          if (!p) return { ok: false, error: '采集脚本没有返回结果' };
          return await p;
        } catch (e) {
          return { ok: false, error: String((e && e.stack) || e) };
        }
      }
    });

    const res = wrapped && wrapped.result;
    if (!res) throw new Error('采集脚本执行失败（页面可能限制了脚本注入）');
    if (!res.ok) throw new Error(res.error || '采集失败');
    res.tabId = tab.id;
    return res;
  } finally {
    RUNNING.delete(tab.id);
  }
}

/* ---------------- 下载目录模式 ---------------- */

async function saveByDownload(res, opts) {
  opts = opts || {};
  const host = (() => {
    try { return new URL(res.report.url).hostname.replace(/^www\./, ''); } catch (e) { return 'page'; }
  })();
  const folder = '网页快照/' + safeName(host, 'page') + '_' + stamp();

  progress('fetch', '抓取原始图片（' + res.images.length + ' 张）', { total: res.images.length });
  await ensureOffscreen();
  const prep = await callOffscreen({
    type: 'offscreen:prepare',
    payload: {
      images: res.images.map((i) => ({ url: i.url, token: i.token })),
      maxBytes: (opts.maxImageMB || 25) * 1024 * 1024
    }
  });
  if (!prep || !prep.ok) throw new Error('图片抓取失败：' + ((prep && prep.error) || '未知错误'));

  const nameByToken = new Map();
  const failed = [];
  const downloaded = [];

  let cursor = 0;
  let doneCount = 0;
  const workers = Array.from({ length: 3 }, async () => {
    for (;;) {
      const idx = cursor++;
      if (idx >= prep.items.length) return;
      const item = prep.items[idx];
      const src = res.images[idx] || { url: '', token: '' };
      try {
        if (item && item.ok) {
          const filename = folder + '/images/' + item.name;
          const dl = await downloadBlob(item.blobUrl, filename);
          if (dl.ok) {
            nameByToken.set(item.token, item.name);
            downloaded.push(filename);
          } else {
            failed.push({ url: src.url, error: dl.error });
          }
        } else if (src.url) {
          const ext = (String(src.url).match(/\.(jpe?g|png|gif|webp|avif|svg|bmp|ico)(?=$|[?#])/i) || [])[1] || 'jpg';
          const fallbackName = String(idx + 1).padStart(3, '0') + '.' +
            (ext.toLowerCase() === 'jpeg' ? 'jpg' : ext.toLowerCase());
          const dl = await downloadRemote(src.url, folder + '/images/' + fallbackName);
          if (dl.ok) {
            nameByToken.set(item.token, fallbackName);
            downloaded.push(folder + '/images/' + fallbackName);
          } else {
            failed.push({ url: src.url, error: (item && item.error) || dl.error });
          }
        } else {
          failed.push({ url: src.url, error: '空地址' });
        }
      } catch (e) {
        failed.push({ url: src.url, error: String((e && e.message) || e) });
      }
      doneCount += 1;
      if (doneCount % 5 === 0 || doneCount === prep.items.length) {
        progress('download', '已处理 ' + doneCount + '/' + prep.items.length + ' 张图片');
      }
    }
  });
  await Promise.all(workers);

  // 视频：下载模式只能直接抓地址（不带 Cookie，部分站点会 403）
  const vids = res.videos || [];
  const videoSaved = [];
  const videoFailed = [];
  for (let i = 0; i < vids.length; i++) {
    const v = vids[i];
    const src = v.fetchUrl || v.url || '';
    if (!src || v.blob) {
      videoFailed.push({ url: src, error: v.blob ? 'blob 地址无法直接保存' : '空地址' });
      continue;
    }
    const name = String(i + 1).padStart(3, '0') + '.' +
      ((String(src).match(/\.(mp4|m4v|webm|mov)(?=$|[?#])/i) || [])[1] || 'mp4').toLowerCase().replace('m4v', 'mp4');
    const dl = await downloadRemote(src, folder + '/videos/' + name);
    if (dl.ok) videoSaved.push({ index: v.index, file: name, url: src });
    else videoFailed.push({ url: src, error: dl.error });
  }

  const urlByToken = new Map(res.images.map((i) => [i.token, i.url]));
  let html = String(res.html).replace(/%%IMG_(\d+)%%/g, (token) => {
    const name = nameByToken.get(token);
    if (name) return 'images/' + name;
    return urlByToken.get(token) || '';
  });
  html = html.replace(/data-snap-src="/g, 'src="');

  videoSaved.forEach((v) => {
    const re = new RegExp('<div[^>]*data-snap-video-slot="' + v.index + '"[^>]*>([\\s\\S]*?)</div>');
    const slot = html.match(re);
    // 占位块里的封面图挂到 poster 上，离线打开时视频仍有封面
    const poster = slot ? ((slot[1].match(/src="([^"]+)"/) || [])[1] || '') : '';
    html = html.replace(re,
      '<video controls preload="metadata" playsinline' + (poster ? ' poster="' + poster + '"' : '') +
      ' src="videos/' + v.file + '"' +
      ' style="max-width:100%;height:auto;background:#0f172a;border-radius:8px;"></video>');
  });

  let data = res.data;
  if (data) {
    data.images = (data.images || []).map((img, i) => {
      const token = res.images[i] && res.images[i].token;
      const name = token ? nameByToken.get(token) : null;
      return Object.assign({}, img, { localFile: name ? 'images/' + name : '' });
    });
    data.videos = (data.videos || []).map((v) => {
      const hit = videoSaved.find((f) => f.index === v.index);
      return Object.assign({}, v, { localFile: hit ? 'videos/' + hit.file : '' });
    });
    data.snapshot = {
      folder,
      savedAt: humanTime(),
      signature: res.report.signature,
      imagesSaved: downloaded.length,
      imagesFailed: failed.length,
      videosSaved: videoSaved.length,
      videosFailed: videoFailed.length,
      warnings: res.report.warnings,
      stats: res.report.stats
    };
  }

  const readme = buildReadme(res, { folder, downloaded, failed });
  let htmlDownloadId = null;
  let mainFile = '';

  if (opts.zip) {
    progress('pack', '打包 ZIP');
    const zip = await callOffscreen({
      type: 'offscreen:zip',
      payload: {
        html, data, readme,
        images: res.images.filter((i) => nameByToken.has(i.token)).map((i) => ({ token: i.token }))
      }
    });
    if (!zip || !zip.ok) throw new Error('打包失败：' + ((zip && zip.error) || '未知错误'));
    const zipDl = await downloadBlob(zip.blobUrl, folder + '.zip');
    if (!zipDl.ok) throw new Error('ZIP 下载失败：' + zipDl.error);
    htmlDownloadId = zipDl.id;
    mainFile = zipDl.filename;
  } else {
    progress('html', '写入 index.html');
    const htmlDl = await saveTextFile(html, folder + '/index.html', 'text/html');
    if (!htmlDl.ok) throw new Error('index.html 写入失败：' + htmlDl.error);
    htmlDownloadId = htmlDl.id;
    mainFile = htmlDl.filename;

    if (res.rawHtml) {
      await saveTextFile(res.rawHtml, folder + '/original.html', 'text/html');
    }
    if (data) {
      await saveTextFile(JSON.stringify(data, null, 2), folder + '/data.json', 'application/json');
      if (data.dialogs && data.dialogs.length) {
        await saveTextFile(JSON.stringify(data.dialogs, null, 2), folder + '/dialogs.json', 'application/json');
      }
    }
    await saveTextFile(readme, folder + '/README.txt', 'text/plain');
  }

  await callOffscreen({ type: 'offscreen:revoke' }).catch(() => {});

  const result = {
    ok: true,
    mode: 'download',
    folder,
    mainFile,
    htmlDownloadId,
    title: res.report.title,
    url: res.report.url,
    images: { total: res.images.length, saved: downloaded.length, failed: failed.length },
    videos: { total: vids.length, saved: videoSaved.length, failed: videoFailed.length },
    fields: res.report.stats.fieldsExtracted || 0,
    dialogs: res.report.stats.dialogs || 0,
    warnings: res.report.warnings || [],
    failedList: failed.slice(0, 20),
    stats: res.report.stats
  };
  await chrome.storage.local.set({ lastResult: Object.assign({ finishedAt: humanTime() }, result) });
  return result;
}

function buildReadme(res, ctx) {
  const s = res.report.stats || {};
  const lines = [
    '网页快照 · ' + res.report.title,
    '='.repeat(60),
    '',
    '采集时间：' + res.report.capturedAt,
    '页面地址：' + res.report.url,
    '保存位置：' + ctx.folder,
    '内容指纹：' + (res.report.signature || ''),
    '',
    '【内容统计】',
    '  节点总数：' + (s.elements || 0),
    '  图片：' + ctx.downloaded.length + ' 张已保存 / ' + ctx.failed.length + ' 张失败（共 ' + (s.images || 0) + ' 张）',
    '  背景图：' + (s.backgroundImages || 0) + ' 处',
    '  表单字段：' + (s.formFields || 0) + ' 个',
    '  弹窗/浮层：' + (s.dialogs || 0) + ' 个',
    '  内嵌 iframe：' + (s.iframes || 0) + ' 个（未保存内容）',
    '  视频：' + (s.videosFound || 0) + ' 个地址（下载模式不带 Cookie，可能失败）',
    '  样式体积：' + Math.round((s.cssBytes || 0) / 1024) + ' KB，HTML 体积：' + Math.round((s.htmlBytes || 0) / 1024) + ' KB',
    '  采集耗时：' + (s.ms || 0) + ' ms',
    '',
    '【文件说明】',
    '  index.html    离线快照，双击即可看（断网可读）；',
    '  original.html 原件，未改写的 DOM（含脚本），仅供分析，不建议直接打开；',
    '  data.json     字段清单：标题、正文、表单、表格、链接、图片、弹窗；',
    '  dialogs.json  页面内弹窗/浮层的内容（如有）；',
    '  images/       页面上的原始图片文件。',
    '  videos/       页面上的视频文件（如有）。',
    '',
    '【已知限制】',
    '  · 音频、iframe 内部内容、需要实时请求的数据不会保存；',
    '  · 跨域样式表若站点未开放 CORS，可能缺部分样式；',
    '  · 自定义字体、CSS 里的相对路径小图标离线后可能丢失；',
    '  · 依赖 JS 渲染的虚拟滚动列表，只保存滚动过程中出现过的内容；',
    '  · 密码字段不写入快照。'
  ];
  if (res.report.warnings && res.report.warnings.length) {
    lines.push('', '【采集告警】');
    res.report.warnings.forEach((w) => lines.push('  · ' + w));
  }
  if (ctx.failed.length) {
    lines.push('', '【图片失败清单（前 50 条）】');
    ctx.failed.slice(0, 50).forEach((f) => lines.push('  · ' + f.error + ' → ' + f.url));
  }
  return lines.join('\n');
}

/* ---------------- 消息路由 ---------------- */

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string') return;

  if (msg.type === 'snapshot:progress' && sender && sender.tab) {
    progress(msg.stage, msg.detail, { fromContent: true });
    return;
  }

  if (msg.type === 'snapshot:capture') {
    capturePage(msg.opts || {}, msg.tabId)
      .then((r) => sendResponse({ ok: true, capture: r }))
      .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
    return true;
  }

  if (msg.type === 'snapshot:save') {
    saveByDownload(msg.capture, msg.opts || {})
      .then((r) => sendResponse(r))
      .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
    return true;
  }

  if (msg.type === 'snapshot:start') {
    (async () => {
      const res = await capturePage(msg.opts || {}, msg.tabId);
      return saveByDownload(res, msg.opts || {});
    })()
      .then((r) => sendResponse(r))
      .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
    return true;
  }

  if (msg.type === 'snapshot:last') {
    chrome.storage.local.get('lastResult').then((v) => sendResponse(v.lastResult || null));
    return true;
  }

  if (msg.type === 'snapshot:open') {
    try { chrome.downloads.show(msg.id); } catch (e) { chrome.downloads.showDefaultFolder(); }
    return;
  }

  if (msg.type === 'snapshot:openFolder') {
    chrome.downloads.showDefaultFolder();
    return;
  }
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'save-snapshot') return;
  const { snapshotOpts } = await chrome.storage.local.get('snapshotOpts');
  startCapture(Object.assign({ fullPage: true, images: true, fields: true, banner: true, raw: true }, snapshotOpts || {}))
    .catch(() => {});
});

async function startCapture(opts, tabId) {
  const res = await capturePage(opts, tabId);
  return saveByDownload(res, opts);
}

// 供自动化测试 / 调试直接调用（不影响正常流程）
globalThis.__snapshotStart = startCapture;
globalThis.__snapshotCapture = capturePage;

