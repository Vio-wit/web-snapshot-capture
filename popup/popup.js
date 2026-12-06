/* 弹窗逻辑：采集 → 写入已授权的本地文件夹（K 盘）→ 展示结果
 * 落盘走 File System Access：首次点「选择」授权一次，之后直接写文件，
 * 不经过浏览器下载目录，也就没有下载记录和多文件下载提示。
 */

const $ = (id) => document.getElementById(id);

const STAGES = {
  inject: { text: '注入采集脚本', pct: 6 },
  scroll: { text: '滚动页面，触发懒加载', pct: 16 },
  wait: { text: '等待图片加载', pct: 24 },
  css: { text: '内联样式表', pct: 32 },
  dom: { text: '改写页面结构', pct: 46 },
  clean: { text: '剥离脚本与远程依赖', pct: 56 },
  data: { text: '提取字段与弹窗', pct: 62 },
  serialize: { text: '生成离线 HTML', pct: 68 },
  fetch: { text: '抓取原始图片', pct: 72 },
  download: { text: '写入图片', pct: 80 },
  html: { text: '写入快照文件', pct: 92 },
  done: { text: '完成', pct: 100 }
};

const DB_NAME = 'snapshot-db';
const DB_STORE = 'kv';
const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
const MAX_VIDEO_BYTES = 300 * 1024 * 1024;

let rootHandle = null;
let running = false;
let lastSaved = null;

/* ---------------- IndexedDB：存目录句柄 ---------------- */

function idbOpen() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(DB_STORE)) req.result.createObjectStore(DB_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function kvGet(key) {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, 'readonly');
    const req = tx.objectStore(DB_STORE).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function kvSet(key, value) {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, 'readwrite');
    tx.objectStore(DB_STORE).put(value, key);
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
  });
}

/* ---------------- 工具 ---------------- */

function hash32(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

function safeName(s, fallback) {
  const t = String(s || '').replace(/[\\/:*?"<>|\s]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
  return t || fallback;
}

function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, '') || 'page'; } catch (e) { return 'page'; }
}

function extOf(contentType, url) {
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('jpeg') || ct.includes('jpg')) return 'jpg';
  if (ct.includes('png')) return 'png';
  if (ct.includes('gif')) return 'gif';
  if (ct.includes('webp')) return 'webp';
  if (ct.includes('avif')) return 'avif';
  if (ct.includes('svg')) return 'svg';
  if (ct.includes('bmp')) return 'bmp';
  if (ct.includes('icon')) return 'ico';
  const m = String(url || '').match(/\.(jpe?g|png|gif|webp|avif|svg|bmp|ico)(?=$|[?#])/i);
  if (m) return m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase();
  return 'jpg';
}

function videoExtOf(contentType, url) {
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('webm')) return 'webm';
  if (ct.includes('quicktime')) return 'mov';
  if (ct.includes('matroska')) return 'mkv';
  if (ct.includes('mp4') || ct.includes('m4v')) return 'mp4';
  const m = String(url || '').match(/\.(mp4|m4v|webm|mov|mkv)(?=$|[?#])/i);
  if (m) return m[1].toLowerCase().replace('m4v', 'mp4');
  return 'mp4';
}

function nowText() {
  const d = new Date();
  const p = (v) => String(v).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' +
    p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

function setProgress(stage, detail, pct) {
  const meta = STAGES[stage] || { text: detail || stage, pct: null };
  $('progress').hidden = false;
  $('progressText').textContent = detail || meta.text;
  const target = pct != null ? pct : meta.pct;
  if (target != null) {
    const cur = parseFloat($('barIn').style.width) || 6;
    $('barIn').style.width = Math.max(cur, target) + '%';
  }
}

/* ---------------- 目录授权 ---------------- */

function supportsFsa() {
  return typeof window.showDirectoryPicker === 'function';
}

async function pickRoot() {
  const handle = await window.showDirectoryPicker({ id: 'snapshot-root', mode: 'readwrite' });
  rootHandle = handle;
  await kvSet('root', handle);
  renderDest();
  return handle;
}

async function ensurePermission(handle, interactive) {
  if (!handle) return false;
  const opts = { mode: 'readwrite' };
  try {
    if ((await handle.queryPermission(opts)) === 'granted') return true;
    if (!interactive) return false;
    return (await handle.requestPermission(opts)) === 'granted';
  } catch (e) {
    return false;
  }
}

function renderDest() {
  if (rootHandle) {
    $('destPath').textContent = rootHandle.name;
    $('destTip').textContent = '直接写入该文件夹，结构：站点 / 页面 / round-N';
  } else {
    $('destPath').textContent = supportsFsa() ? '未选择文件夹' : '当前浏览器不支持目录授权';
    $('destTip').textContent = supportsFsa()
      ? '首次使用请选一个本地文件夹（例如 D:\\快照）'
      : '将退回到浏览器下载目录';
  }
}

/* ---------------- 写文件 ---------------- */

async function writeFile(dir, name, data) {
  const fh = await dir.getFileHandle(name, { create: true });
  const w = await fh.createWritable();
  await w.write(data);
  await w.close();
}

async function fetchImage(url) {
  try {
    const resp = await fetch(url, { credentials: 'include', cache: 'force-cache' });
    if (!resp.ok) return { ok: false, error: 'HTTP ' + resp.status };
    const blob = await resp.blob();
    if (!blob.size) return { ok: false, error: '空文件' };
    if (blob.size > MAX_IMAGE_BYTES) return { ok: false, error: '超过 ' + Math.round(blob.size / 1048576) + 'MB' };
    return { ok: true, blob };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

/* 视频直接流式写盘，避免几百 MB 全塞进内存 */
async function fetchVideoToFile(url, dirHandle, name) {
  let resp;
  try {
    resp = await fetch(url, { credentials: 'include' });
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
  if (!resp.ok) {
    try { await resp.body?.cancel(); } catch (e) { /* ignore */ }
    return { ok: false, error: 'HTTP ' + resp.status };
  }
  const total = Number(resp.headers.get('content-length') || 0);
  if (total > MAX_VIDEO_BYTES) {
    return { ok: false, error: '超过 ' + Math.round(total / 1048576) + 'MB' };
  }
  let writable = null;
  try {
    const fh = await dirHandle.getFileHandle(name, { create: true });
    writable = await fh.createWritable();
    const reader = resp.body.getReader();
    let written = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      written += value.byteLength;
      if (written > MAX_VIDEO_BYTES) {
        await writable.abort();
        writable = null;
        return { ok: false, error: '超过 300MB 已中止' };
      }
      await writable.write(value);
    }
    await writable.close();
    writable = null;
    if (!written) return { ok: false, error: '空文件' };
    return { ok: true, bytes: written };
  } catch (e) {
    try { if (writable) await writable.abort(); } catch (e2) { /* ignore */ }
    return { ok: false, error: String((e && e.message) || e) };
  }
}

/* ---------------- 主流程 ---------------- */

async function writeSnapshot(capture) {
  const url = capture.report.url;
  const title = capture.report.title || '未命名页面';
  const sig = capture.report.signature || '';
  const pageKey = 'p_' + hash32(url);
  const stored = (await chrome.storage.local.get(pageKey))[pageKey] || null;

  // 内容没变就不落盘，只记一次「检查过」
  if (stored && stored.sig === sig) {
    const next = Object.assign({}, stored, {
      checks: (stored.checks || 1) + 1,
      lastCheckAt: nowText()
    });
    await chrome.storage.local.set({ [pageKey]: next });
    return {
      ok: true,
      skipped: true,
      round: stored.rounds,
      checks: next.checks,
      dirLabel: stored.site + '/' + stored.page,
      title
    };
  }

  const site = safeName(hostOf(url), 'site');
  const page = safeName(title, 'page') + '_' + hash32(url).slice(0, 8);
  const round = (stored && stored.rounds ? stored.rounds : 0) + 1;

  const siteDir = await rootHandle.getDirectoryHandle(site, { create: true });
  const pageDir = await siteDir.getDirectoryHandle(page, { create: true });
  const roundDir = await pageDir.getDirectoryHandle('round-' + round, { create: true });

  // 1) 图片
  const images = capture.images || [];
  const nameByToken = new Map();
  const failed = [];
  let imgDir = null;

  if (images.length) {
    imgDir = await roundDir.getDirectoryHandle('images', { create: true });
    let cursor = 0;
    let done = 0;
    const workers = Array.from({ length: 3 }, async () => {
      for (;;) {
        const idx = cursor++;
        if (idx >= images.length) return;
        const item = images[idx];
        const got = await fetchImage(item.url);
        if (got.ok) {
          const name = String(idx + 1).padStart(3, '0') + '.' + extOf(got.blob.type, item.url);
          try {
            await writeFile(imgDir, name, got.blob);
            nameByToken.set(item.token, name);
          } catch (e) {
            failed.push({ url: item.url, error: '写入失败 ' + ((e && e.message) || e) });
          }
        } else {
          failed.push({ url: item.url, error: got.error });
        }
        done += 1;
        setProgress('download', '已写入 ' + done + '/' + images.length + ' 张图片');
      }
    });
    await Promise.all(workers);
  }

  // 1.5) 视频
  const videos = capture.videos || [];
  const videoFiles = [];       // { index, file, bytes, url }
  const videoFailed = [];
  if (videos.length) {
    let vidDir = null;
    for (let i = 0; i < videos.length; i++) {
      const v = videos[i];
      setProgress('download', '下载视频 ' + (i + 1) + '/' + videos.length);
      if (!v.url || v.blob) {
        videoFailed.push({ url: v.url || '', error: v.blob ? 'blob 地址无法直接保存' : '空地址' });
        continue;
      }
      try {
        if (!vidDir) vidDir = await roundDir.getDirectoryHandle('videos', { create: true });
        const name = String(i + 1).padStart(3, '0') + '.' + videoExtOf('', v.url);
        const got = await fetchVideoToFile(v.url, vidDir, name);
        if (got.ok) videoFiles.push({ index: v.index, file: name, bytes: got.bytes, url: v.url });
        else videoFailed.push({ url: v.url, error: got.error });
      } catch (e) {
        videoFailed.push({ url: v.url, error: String((e && e.message) || e) });
      }
    }
  }

  // 2) HTML：占位符换成真实文件名
  const urlByToken = new Map(images.map((i) => [i.token, i.url]));
  let html = String(capture.html).replace(/%%IMG_(\d+)%%/g, (token) => {
    const name = nameByToken.get(token);
    if (name) return 'images/' + name;
    return urlByToken.get(token) || '';
  });
  html = html.replace(/data-snap-src="/g, 'src="');

  // 视频槽位换成真正的 <video>
  videoFiles.forEach((v) => {
    const re = new RegExp('<div[^>]*data-snap-video-slot="' + v.index + '"[^>]*>[\\s\\S]*?</div>');
    html = html.replace(re,
      '<video controls preload="metadata" playsinline src="videos/' + v.file + '"' +
      ' style="max-width:100%;height:auto;background:#0f172a;border-radius:8px;"></video>');
  });
  // 没下到的视频，把提示文字改成「未能保存」
  html = html.replace(/(<div[^>]*data-snap-video-slot="\d+"[^>]*>)([\s\S]*?)(<\/div>)/g,
    (m, open, inner, close) => open + inner.replace(/视频未随快照保存（仅封面）/g, '视频未能保存（仅封面）') + close);

  setProgress('html', '写入 index.html');
  await writeFile(roundDir, 'index.html', html);

  // 3) 原件
  if (capture.rawHtml) {
    const rawDir = await pageDir.getDirectoryHandle('_raw', { create: true });
    await writeFile(rawDir, 'round-' + round + '.html', capture.rawHtml);
  }

  // 4) 字段清单 / 弹窗
  let data = capture.data;
  if (data) {
    data.images = (data.images || []).map((img, i) => {
      const token = images[i] && images[i].token;
      const name = token ? nameByToken.get(token) : null;
      return Object.assign({}, img, { localFile: name ? 'images/' + name : '' });
    });
    data.videos = (data.videos || []).map((v) => {
      const hit = videoFiles.find((f) => f.index === v.index);
      return Object.assign({}, v, {
        localFile: hit ? 'videos/' + hit.file : '',
        bytes: hit ? hit.bytes : 0
      });
    });
    data.snapshot = {
      round,
      site,
      page,
      signature: sig,
      savedAt: nowText(),
      imagesSaved: nameByToken.size,
      imagesFailed: failed.length,
      videosSaved: videoFiles.length,
      videosFailed: videoFailed.length,
      warnings: capture.report.warnings,
      stats: capture.report.stats
    };
    await writeFile(roundDir, 'data.json', JSON.stringify(data, null, 2));
    if (data.dialogs && data.dialogs.length) {
      await writeFile(roundDir, 'dialogs.json', JSON.stringify(data.dialogs, null, 2));
    }
  }

  // 5) README + 页面清单
  const readme = [
    '网页快照 · ' + title,
    '='.repeat(56),
    '',
    '页面地址：' + url,
    '本轮时间：' + nowText(),
    '轮次：round-' + round,
    '内容指纹：' + sig,
    '',
    '【目录说明】',
    '  round-N/index.html   离线快照，双击即可看（断网可读）',
    '  round-N/data.json    字段清单：标题/正文/表单/表格/链接/图片/弹窗',
    '  round-N/dialogs.json 页面内弹窗与浮层内容（如有）',
    '  round-N/images/      页面上的原始图片',
    '  round-N/videos/      页面上的视频文件（如有）',
    '  _raw/round-N.html    原件：未改写的 DOM（含脚本），仅供分析',
    '',
    '【本轮统计】',
    '  图片：' + nameByToken.size + ' 张成功 / ' + failed.length + ' 张失败（共 ' + images.length + ' 张）',
    '  视频：' + videoFiles.length + ' 个成功 / ' + videoFailed.length + ' 个失败（共 ' + videos.length + ' 个）',
    '  表单字段：' + ((capture.report.stats && capture.report.stats.formFields) || 0) + ' 个',
    '  弹窗/浮层：' + ((capture.report.stats && capture.report.stats.dialogs) || 0) + ' 个',
    '  采集耗时：' + ((capture.report.stats && capture.report.stats.ms) || 0) + ' ms',
    '',
    '【已知限制】',
    '  · 音频、iframe 内部内容、实时接口数据不保存；',
    '  · 分片流（HLS/DASH）视频只能拿到单段地址，可能不完整；',
    '  · 跨域样式表未开放 CORS 时可能缺样式；',
    '  · 虚拟滚动列表只保留滚动过程中出现过的内容；',
    '  · 密码字段不写入快照。'
  ];
  if (failed.length) {
    readme.push('', '【图片失败清单（前 30 条）】');
    failed.slice(0, 30).forEach((f) => readme.push('  · ' + f.error + ' → ' + f.url));
  }
  if (videoFailed.length) {
    readme.push('', '【视频失败清单】');
    videoFailed.slice(0, 10).forEach((f) => readme.push('  · ' + f.error + ' → ' + f.url));
  }
  await writeFile(pageDir, 'README.txt', readme.join('\n'));

  const manifest = {
    url,
    title,
    updatedAt: nowText(),
    rounds: (stored && stored.history ? stored.history : []).concat([{
      round,
      at: nowText(),
      signature: sig,
      images: nameByToken.size,
      imagesFailed: failed.length,
      videos: videoFiles.length,
      videosFailed: videoFailed.length,
      dialogs: (capture.report.stats && capture.report.stats.dialogs) || 0
    }])
  };
  await writeFile(pageDir, 'manifest.json', JSON.stringify(manifest, null, 2));

  await chrome.storage.local.set({
    [pageKey]: {
      sig,
      rounds: round,
      site,
      page,
      title,
      url,
      checks: stored ? (stored.checks || 1) : 1,
      lastCheckAt: nowText(),
      history: manifest.rounds
    }
  });

  lastSaved = { site, page, round, title };
  return {
    ok: true,
    skipped: false,
    round,
    dirLabel: site + '/' + page + '/round-' + round,
    imagesSaved: nameByToken.size,
    imagesFailed: failed.length,
    videosSaved: videoFiles.length,
    videosFailed: videoFailed.length,
    dialogs: (capture.report.stats && capture.report.stats.dialogs) || 0,
    title
  };
}

/* ---------------- 结果展示 ---------------- */

function showError(msg) {
  $('result').hidden = false;
  $('resultMain').textContent = '保存失败';
  $('resultMain').className = 'result-main err';
  $('resultSub').textContent = msg || '未知错误';
  $('resultWarn').hidden = true;
}

function showFolderResult(r) {
  $('result').hidden = false;
  $('resultMain').className = 'result-main ok';

  if (r.skipped) {
    $('resultMain').textContent = '内容没变化，已跳过写盘';
    $('resultSub').textContent = r.dirLabel + ' · 第 ' + r.checks + ' 次检查';
    $('resultWarn').hidden = true;
  } else {
    $('resultMain').textContent = '已保存第 ' + r.round + ' 轮（' + r.imagesSaved + ' 张图' +
      (r.videosSaved ? '、' + r.videosSaved + ' 个视频' : '') + '）';
    $('resultSub').textContent = r.dirLabel + (r.imagesFailed ? ' · 图片失败 ' + r.imagesFailed + ' 张' : '') +
      (r.videosFailed ? ' · 视频失败 ' + r.videosFailed + ' 个' : '') +
      (r.dialogs ? ' · 弹窗 ' + r.dialogs + ' 个' : '');
    $('resultWarn').hidden = true;
  }
  $('lastTip').textContent = '上次：' + (r.dirLabel || '') + ' ' + nowText();
}

function showDownloadResult(r) {
  $('result').hidden = false;
  $('resultMain').className = 'result-main ok';
  $('resultMain').textContent = '已保存到下载目录（' + r.images.saved + ' 张图）';
  $('resultSub').textContent = r.folder;
  const warn = $('resultWarn');
  if (r.warnings && r.warnings.length) {
    warn.hidden = false;
    warn.textContent = '提示：' + r.warnings[0];
  } else {
    warn.hidden = true;
  }
  $('lastTip').textContent = '上次：' + r.folder;
}

/* ---------------- 选项 ---------------- */

function readOpts() {
  const scope = document.querySelector('input[name="scope"]:checked');
  return {
    fullPage: !scope || scope.value !== 'viewport',
    images: $('opt-images').checked,
    videos: $('opt-videos').checked,
    fields: $('opt-fields').checked,
    dialogs: $('opt-dialogs').checked,
    raw: $('opt-raw').checked,
    unfix: $('opt-unfix').checked,
    banner: $('opt-banner').checked,
    zip: false
  };
}

function applyOpts(o) {
  if (!o) return;
  const scope = o.fullPage === false ? 'viewport' : 'full';
  const radio = document.querySelector('input[name="scope"][value="' + scope + '"]');
  if (radio) radio.checked = true;
  const map = {
    'opt-images': o.images,
    'opt-videos': o.videos,
    'opt-fields': o.fields,
    'opt-dialogs': o.dialogs,
    'opt-raw': o.raw,
    'opt-unfix': o.unfix,
    'opt-banner': o.banner
  };
  Object.keys(map).forEach((id) => {
    if (typeof map[id] === 'boolean' && $(id)) $(id).checked = map[id];
  });
}

/* ---------------- 打开 ---------------- */

async function previewSnapshot() {
  if (!lastSaved || !rootHandle) return null;
  try {
    const siteDir = await rootHandle.getDirectoryHandle(lastSaved.site);
    const pageDir = await siteDir.getDirectoryHandle(lastSaved.page);
    const roundDir = await pageDir.getDirectoryHandle('round-' + lastSaved.round);
    const fh = await roundDir.getFileHandle('index.html');
    let html = await (await fh.getFile()).text();

    // 预览时把图片换成 data URL，避免 blob 相对路径失效
    try {
      const imgDir = await roundDir.getDirectoryHandle('images');
      for await (const [name, handle] of imgDir.entries()) {
        if (handle.kind !== 'file') continue;
        const file = await handle.getFile();
        const b64 = await new Promise((resolve) => {
          const fr = new FileReader();
          fr.onload = () => resolve(String(fr.result).split(',')[1] || '');
          fr.readAsDataURL(file);
        });
        if (!b64) continue;
        html = html.split('images/' + name).join('data:' + (file.type || 'image/png') + ';base64,' + b64);
      }
    } catch (e) { /* 没有图片目录就跳过 */ }

    const made = await chrome.runtime.sendMessage({ type: 'offscreen:preview', payload: { html } });
    if (made && made.ok) {
      await chrome.tabs.create({ url: made.url });
      return true;
    }
  } catch (e) {
    showError('预览失败：' + ((e && e.message) || e));
  }
  return false;
}

/* ---------------- 事件 ---------------- */

async function init() {
  const stored = await chrome.storage.local.get(['snapshotOpts', 'lastResult']);
  applyOpts(stored.snapshotOpts);
  if (stored.lastResult) {
    $('lastTip').textContent = (stored.lastResult.finishedAt || '') + ' 保存过 ' + (stored.lastResult.folder || '');
  }

  try {
    rootHandle = await kvGet('root');
    if (rootHandle) await ensurePermission(rootHandle, false);
  } catch (e) { rootHandle = null; }
  renderDest();

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab) {
    $('pageTitle').textContent = tab.title || '(无标题)';
    $('pageHost').textContent = tab.url || '';
    const u = tab.url || '';
    if (u && !/^(https?|file):/i.test(u)) {
      $('run').disabled = true;
      $('run').textContent = '此页面不支持采集';
    }
  }
}

$('pickDir').addEventListener('click', async () => {
  if (!supportsFsa()) {
    $('destTip').textContent = '当前环境不支持目录授权，将退回到浏览器下载目录';
    return;
  }
  try {
    await pickRoot();
  } catch (e) {
    // 用户取消，保持原状态
  }
});

$('run').addEventListener('click', async () => {
  if (running) return;
  running = true;
  const btn = $('run');
  btn.disabled = true;
  btn.textContent = '正在保存…';
  $('result').hidden = true;
  $('barIn').style.width = '6%';

  const opts = readOpts();
  await chrome.storage.local.set({ snapshotOpts: opts });

  try {
    // 首次使用：在点击手势里完成授权
    if (supportsFsa() && !rootHandle) {
      try { await pickRoot(); } catch (e) { /* 用户取消 → 走下载 */ }
    }

    const canWriteLocal = rootHandle && await ensurePermission(rootHandle, true);

    setProgress('inject', '注入采集脚本');
    if (canWriteLocal) {
      const r = await chrome.runtime.sendMessage({ type: 'snapshot:capture', opts });
      if (!r || !r.ok) throw new Error((r && r.error) || '采集失败');
      setProgress('fetch', '抓取原始图片（' + (r.capture.images || []).length + ' 张）');
      const saved = await writeSnapshot(r.capture);
      $('barIn').style.width = '100%';
      showFolderResult(saved);
    } else {
      const r = await chrome.runtime.sendMessage({ type: 'snapshot:start', opts });
      if (!r || !r.ok) throw new Error((r && r.error) || '保存失败');
      $('barIn').style.width = '100%';
      showDownloadResult(r);
    }
    setProgress('done', '完成');
    setTimeout(() => { $('progress').hidden = true; }, 1000);
  } catch (e) {
    showError(String((e && e.message) || e));
    $('progress').hidden = true;
  } finally {
    running = false;
    btn.disabled = false;
    btn.textContent = '保存当前页';
  }
});

$('openFolder').addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'snapshot:openFolder' });
});

$('openSnapshot').addEventListener('click', () => {
  if (lastSaved && rootHandle) previewSnapshot();
  else chrome.runtime.sendMessage({ type: 'snapshot:open', id: null });
});

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || msg.type !== 'snapshot:progress') return;
  setProgress(msg.stage, msg.detail);
});

// 自动化测试钩子：把任意 FileSystemDirectoryHandle 注入成保存根目录
globalThis.__snapTest = {
  setRoot(handle) { rootHandle = handle; renderDest(); },
  writeSnapshot,
  readOpts
};

init();
