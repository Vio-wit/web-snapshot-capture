/* 网页快照采集核心（页面注入脚本）
 *
 * 由 background.js 通过
 *   chrome.scripting.executeScript({ files: ['lib/capture-core.js'] })
 * 注入到当前标签页的隔离世界执行，结果挂在 globalThis.__CAP_RESULT__（Promise）。
 *
 * 设计要点：
 * 1. 只读活 DOM、只在 clone 上做破坏性改写，采集结束后页面本身不受影响。
 * 2. 样式全部内联成一段 <style>，图片换成本地相对路径占位符 %%IMG_n%%
 *    （真实文件名等下载完成后由 offscreen.js 决定）。
 * 3. 脚本、事件属性、remote 资源引用全部剥离，保证离线可打开。
 */
(() => {
  'use strict';

  const VERSION = '1.2.0';
  const EXT_RE = /\.(jpe?g|png|gif|webp|avif|svg|bmp|ico)(?=$|[?#])/i;
  // 能直接下载的视频地址特征：直链 mp4/webm，或抖音一类 CDN 的取流地址
  const VIDEO_URL_RE = /\.(mp4|m4v|webm|mov)(?=$|[?#])|mime_type=video|video\/tos|douyinvod|bytevc\d|\/video\/play/i;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const absUrl = (u) => {
    try { return new URL(u, document.baseURI).href; } catch (e) { return ''; }
  };
  const clean = (s, n) => {
    const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
    return n && t.length > n ? t.slice(0, n) + '…' : t;
  };
  const stamp = () => {
    const d = new Date();
    const p = (v) => String(v).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' +
      p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  };

  const progress = (stage, detail) => {
    try {
      chrome.runtime.sendMessage({ type: 'snapshot:progress', stage, detail: detail || '' });
    } catch (e) { /* 扩展重载后 chrome 可能失效，忽略 */ }
  };

  /* ---------------- 1. 懒加载预热 ---------------- */

  const docHeight = () => Math.max(
    document.documentElement ? document.documentElement.scrollHeight : 0,
    document.body ? document.body.scrollHeight : 0
  );

  async function autoScroll(stepRatio) {
    const budget = Date.now() + 45000;
    const step = Math.max(240, Math.floor(window.innerHeight * (stepRatio || 0.85)));
    let prevH = -1;
    let same = 0;

    for (let i = 0; i < 400; i++) {
      if (Date.now() > budget) break;
      const h = docHeight();
      if (h === prevH) same += 1; else same = 0;
      prevH = h;

      const atBottom = window.scrollY + window.innerHeight >= h - 4;
      if (atBottom) {
        if (same >= 3) break;
        await sleep(320);               // 给无限滚动的站点一点加载时间
      } else {
        window.scrollBy(0, step);
        await sleep(130);
      }
    }

    /* 回滚：一步跳回顶部会让「视口内才赋 src」的懒加载图来不及触发。
     * 逐屏回放一遍，给 IntersectionObserver 真正的进入视口机会。 */
    const back = Math.max(400, Math.floor(window.innerHeight * 2.4));
    for (let i = 0; i < 200 && window.scrollY > 0; i++) {
      if (Date.now() > budget + 12000) break;
      window.scrollBy(0, -back);
      await sleep(45);
    }
    window.scrollTo(0, 0);
  }

  async function waitImages(timeout) {
    const pending = Array.from(document.images).filter((i) => !i.complete);
    if (!pending.length) return;
    await Promise.race([
      Promise.all(pending.map((i) => new Promise((resolve) => {
        i.addEventListener('load', resolve, { once: true });
        i.addEventListener('error', resolve, { once: true });
      }))),
      sleep(timeout || 6000)
    ]);
  }

  /* MSE 播放的站点只有真正「播起来」才会有取流请求。采集前轻推一下播放，
   * 让 performance 里出现完整文件的地址；否则可能一个地址都扫不到，或只扫到一小段。 */
  async function primeVideos(maxWait, seekRatio) {
    const vids = Array.from(document.querySelectorAll('video')).slice(0, 3);
    if (!vids.length) return 0;
    const bigNet = () => {
      try {
        return performance.getEntriesByType('resource').filter((e) =>
          /^https?:/i.test(e.name || '') && VIDEO_URL_RE.test(e.name || '') &&
          Math.max(e.transferSize || 0, e.decodedBodySize || 0) >= 500000).length;
      } catch (e) { return 0; }
    };
    const had = bigNet();
    const states = vids.map((v) => ({ v, muted: v.muted, paused: v.paused }));
    let started = 0;
    for (const s of states) {
      try {
        s.v.muted = true;                       // 静音才能自动播
        /* 只播开头时站点可能只给一小段预览；把进度往后拖，才拉得到真正的正片 */
        if (seekRatio && (s.v.duration || 0) > 10) {
          try { s.v.currentTime = Math.min(s.v.duration * seekRatio, 30); } catch (e) { /* ignore */ }
        }
        const p = s.v.play();
        if (p && p.catch) p.catch(() => {});
        started += 1;
      } catch (e) { /* 某些站点禁止程序化播放，忽略 */ }
    }
    const end = Date.now() + (maxWait || 2500);
    while (Date.now() < end) {
      if (bigNet() > had) break;
      await sleep(200);
    }
    for (const s of states) {
      try { if (s.paused) s.v.pause(); s.v.muted = s.muted; } catch (e) { /* ignore */ }
    }
    return started;
  }

  /* ---------------- 2. 样式收集 ---------------- */

  async function collectCss() {
    const parts = [];
    const failed = [];
    for (const sheet of Array.from(document.styleSheets)) {
      const owner = sheet.ownerNode;
      if (owner && owner.tagName === 'STYLE') {
        parts.push(owner.textContent || '');
        continue;
      }
      try {
        const rules = sheet.cssRules;
        let buf = '';
        for (const r of rules) buf += r.cssText + '\n';
        if (buf) parts.push(buf);
      } catch (e) {
        // 跨域样式表读不到 cssRules，退回 fetch（受站点 CORS 限制）
        const href = sheet.href;
        if (!href) { failed.push('(unknown inline sheet)'); continue; }
        try {
          const resp = await fetch(href, { credentials: 'omit', cache: 'force-cache' });
          if (resp.ok) parts.push(await resp.text());
          else failed.push(href);
        } catch (e2) {
          failed.push(href);
        }
      }
    }
    return { css: parts.join('\n').replace(/@import[^;]*;/gi, ''), failed };
  }

  /* ---------------- 3. 图片判定 ---------------- */

  function looksLikeJunk(url, w, h) {
    if (!url) return true;
    if (url.startsWith('data:')) return false;
    if (w > 0 && h > 0 && w <= 3 && h <= 3) return true;          // 1x1 埋点
    if (/([/_.-])(spacer|blank|pixel|tracking|beacon|clear)\.(gif|png)(\?|$)/i.test(url)) return true;
    return false;
  }

  function bestSource(img) {
    if (img.currentSrc) return img.currentSrc;
    const srcset = img.getAttribute('srcset');
    if (srcset) {
      let best = '', bestW = -1;
      for (const part of srcset.split(',')) {
        const bits = part.trim().split(/\s+/);
        if (!bits[0]) continue;
        const d = bits[1] || '1x';
        let w = 1;
        if (/^\d+w$/.test(d)) w = parseFloat(d);
        else if (/^\d+(\.\d+)?x$/.test(d)) w = parseFloat(d) * 1000;
        if (w > bestW) { bestW = w; best = bits[0]; }
      }
      if (best) return best;
    }
    for (const attr of ['data-src', 'data-original', 'data-lazy-src', 'data-actualsrc', 'data-echo', 'data-url']) {
      const v = img.getAttribute(attr);
      if (v) return v;
    }
    return img.getAttribute('src') || '';
  }

  /* ---------------- 4. 表单 / 数据提取 ---------------- */

  function labelOf(el) {
    if (el.labels && el.labels.length) return clean(el.labels[0].innerText, 80);
    const aria = el.getAttribute('aria-label');
    if (aria) return clean(aria, 80);
    const ph = el.getAttribute('placeholder');
    if (ph) return clean(ph, 80);
    let p = el.parentElement;
    for (let i = 0; i < 3 && p; i++, p = p.parentElement) {
      const t = clean(p.innerText, 80);
      if (t && t.length <= 60) return t;
    }
    return '';
  }

  function extractFields() {
    const fields = [];
    const nodes = document.querySelectorAll('input, textarea, select');
    for (const el of nodes) {
      const tag = el.tagName.toLowerCase();
      if (tag === 'input' && (el.type === 'hidden')) continue;
      let value = '';
      if (tag === 'select') {
        value = Array.from(el.selectedOptions || []).map((o) => clean(o.text, 120)).join(' | ');
      } else if (el.type === 'password') {
        value = '（已跳过：密码字段不入库）';
      } else if (el.type === 'checkbox' || el.type === 'radio') {
        value = el.checked ? '已勾选' : '未勾选';
      } else if (el.type === 'file') {
        value = el.files && el.files.length ? Array.from(el.files).map((f) => f.name).join(' | ') : '';
      } else {
        value = clean(el.value, 2000);
      }
      fields.push({
        tag,
        type: (el.getAttribute('type') || '').toLowerCase(),
        name: el.getAttribute('name') || '',
        id: el.id || '',
        label: labelOf(el),
        placeholder: el.getAttribute('placeholder') || '',
        required: el.hasAttribute('required'),
        value
      });
    }
    return fields;
  }

  function extractTables() {
    const out = [];
    for (const table of Array.from(document.querySelectorAll('table')).slice(0, 40)) {
      const rows = [];
      for (const tr of Array.from(table.querySelectorAll('tr')).slice(0, 200)) {
        const cells = Array.from(tr.querySelectorAll('th,td')).map((c) => clean(c.innerText, 300));
        if (cells.some(Boolean)) rows.push(cells);
      }
      if (rows.length) out.push(rows);
    }
    return out;
  }

  function extractHeadings() {
    return Array.from(document.querySelectorAll('h1,h2,h3,h4,h5,h6'))
      .slice(0, 400)
      .map((h) => ({ tag: h.tagName.toLowerCase(), text: clean(h.innerText, 200) }))
      .filter((h) => h.text);
  }

  function extractLinks() {
    const seen = new Set();
    const out = [];
    for (const a of Array.from(document.querySelectorAll('a[href]'))) {
      const href = absUrl(a.getAttribute('href'));
      if (!href || href.startsWith('javascript:')) continue;
      const key = href + '|' + clean(a.innerText, 60);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ text: clean(a.innerText, 160), href });
      if (out.length >= 800) break;
    }
    return out;
  }

  function extractJsonLd() {
    const out = [];
    for (const s of Array.from(document.querySelectorAll('script[type="application/ld+json"]'))) {
      const raw = (s.textContent || '').trim();
      if (!raw) continue;
      try { out.push(JSON.parse(raw)); } catch (e) { /* 忽略坏 JSON */ }
      if (out.length >= 10) break;
    }
    return out;
  }

  /* 页面内弹窗 / 浮层：这类内容通常是一层遮罩 + 一个 fixed 面板，
     结构化抽一份出来，方便后续分析「当时提示了什么」。 */
  function extractDialogs() {
    const out = [];
    const seen = new Set();
    const cands = new Set();

    document.querySelectorAll('[role="dialog"],[role="alertdialog"],dialog[open],[aria-modal="true"]')
      .forEach((e) => cands.add(e));
    document.querySelectorAll(
      '[class*="modal"],[class*="Modal"],[class*="dialog"],[class*="Dialog"],' +
      '[class*="popup"],[class*="Popup"],[class*="lightbox"],[class*="toast"],' +
      '[id*="modal"],[id*="Modal"],[id*="dialog"],[id*="Dialog"]'
    ).forEach((e) => cands.add(e));

    const vw = window.innerWidth;
    const vh = window.innerHeight;

    for (const el of cands) {
      if (out.length >= 20) break;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') < 0.05) continue;
      const r = el.getBoundingClientRect();
      if (r.width * r.height < vw * vh * 0.015) continue;      // 按钮级小元素不算弹窗
      if (r.bottom < 0 || r.top > vh) continue;                 // 完全在视口外
      const text = clean(el.innerText, 2000);
      if (!text) continue;
      const key = text.slice(0, 60);
      if (seen.has(key)) continue;
      seen.add(key);

      const titleEl = el.querySelector('h1,h2,h3,[class*="title"],[class*="Title"]');
      out.push({
        tag: el.tagName.toLowerCase(),
        role: el.getAttribute('role') || '',
        id: el.id || '',
        className: clean(el.className, 120),
        rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
        title: titleEl ? clean(titleEl.innerText, 120) : '',
        text,
        buttons: Array.from(el.querySelectorAll('button,[role="button"]'))
          .slice(0, 20).map((b) => clean(b.innerText, 40)).filter(Boolean)
      });
    }
    return out;
  }

  function hash32(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16).padStart(8, '0');
  }

  function metaInfo() {
    const pick = (sel, attr) => {
      const el = document.querySelector(sel);
      return el ? clean(el.getAttribute(attr), 400) : '';
    };
    return {
      description: pick('meta[name="description"]', 'content'),
      keywords: pick('meta[name="keywords"]', 'content'),
      canonical: pick('link[rel="canonical"]', 'href'),
      ogTitle: pick('meta[property="og:title"]', 'content'),
      ogImage: pick('meta[property="og:image"]', 'content'),
      lang: document.documentElement.lang || ''
    };
  }

  /* ---------------- 5. 主流程 ---------------- */

  async function run(opts) {
    const O = Object.assign({
      fullPage: true,
      images: true,
      fields: true,
      banner: true,
      unfix: false,
      raw: true,
      videos: true,
      maxVideos: 8,
      maxImages: 400,
      maxText: 200000
    }, opts || {});

    const t0 = performance.now();
    const report = {
      version: VERSION,
      url: location.href,
      title: document.title,
      capturedAt: stamp(),
      atBottom: false,
      warnings: [],
      errors: [],
      stats: {}
    };

    // ---- 预热：整页模式先滚一遍，触发懒加载 ----
    if (O.fullPage) {
      progress('scroll', '滚动页面，触发懒加载');
      const sx = window.scrollX;
      const sy = window.scrollY;
      await autoScroll(O.scrollStep);
      window.scrollTo(sx, sy);
      await sleep(320);
    }
    progress('wait', '等待图片加载完成');
    await waitImages(6000);

    // 视频：MSE 站点需要先播起来才留得下取流地址
    if (O.videos) {
      progress('video', '预热视频播放，抓取真实取流地址');
      await primeVideos(2500);
    }

    // ---- 样式 ----
    progress('css', '内联样式表');
    const { css, failed } = await collectCss();
    if (failed.length) {
      report.warnings.push('有 ' + failed.length + ' 个跨域样式表无法完整内联（离线后可能缺样式）：' +
        failed.slice(0, 4).join(' , '));
    }

    // ---- 原件：未改写的 DOM（保留脚本与远程引用），只用于后续分析 ----
    let rawHtml = '';
    if (O.raw) {
      rawHtml = '<!DOCTYPE html>\n' + document.documentElement.outerHTML;
    }

    // ---- 活 DOM 与克隆 DOM 并行遍历 ----
    let liveEls = [];
    let cloneRoot = null;
    let cloneEls = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      liveEls = [document.documentElement].concat(Array.from(document.documentElement.querySelectorAll('*')));
      cloneRoot = document.documentElement.cloneNode(true);
      cloneEls = [cloneRoot].concat(Array.from(cloneRoot.querySelectorAll('*')));
      if (liveEls.length === cloneEls.length) break;
      await sleep(150);
    }
    if (liveEls.length !== cloneEls.length) {
      report.warnings.push('页面在采集过程中持续变化（' + liveEls.length + ' vs ' + cloneEls.length +
        ' 个节点），部分元素可能未完整改写。');
    }

    const registry = [];
    const byUrl = new Map();
    const register = (rawUrl, meta) => {
      const u = absUrl(rawUrl);
      if (!u || u.startsWith('blob:')) return null;
      if (byUrl.has(u)) {
        const rec = byUrl.get(u);
        if (meta && (meta.w * meta.h) > (rec.w * rec.h)) { rec.w = meta.w; rec.h = meta.h; }
        return rec;
      }
      const rec = Object.assign({ url: u, token: '', local: '', w: 0, h: 0, kind: 'img', alt: '' }, meta || {});
      rec.token = '%%IMG_' + registry.length + '%%';
      byUrl.set(u, rec);
      registry.push(rec);
      return rec;
    };

    /* ---- 视频收集 ----
     * 两条来源：
     * 1) <video> / <source> 的地址（抖音这类站点是 blob:，无法直接抓，仅作记录）
     * 2) performance 资源里像视频的请求（MSE 分片 / 直链 mp4），这才是能真正下载的地址
     */
    const videoList = [];
    const videoElMap = new Map();
    /* 同一视频常以多个码率/多档清晰度各发一次请求（ratio / br / line 等参数不同），
     * 判定「是否同一条视频」时忽略这些易变参数，只保留 video_id 这类真正区分内容的参数；
     * 同一个 key 下只留体积最大的那个，避免把同一段片子存成两份 */
    const VOLATILE_PARAMS = 'range|br_range|start|end|ratio|br|bt|line|logo|water|watermark|l|dy_q';
    const vkey = (u) => String(u)
      .replace(new RegExp('([?&])(' + VOLATILE_PARAMS + ')=[^&]*', 'gi'), '$1')
      .replace(/[?&]$/, '')
      .replace(/&&+/g, '&')
      .replace(/\?&/, '?');

    /* 分片地址去掉 range 参数才是完整文件；保留原地址仅供追溯 */
    const stripRange = (u) => {
      const out = String(u).replace(/([?&])(range|br_range|start|end)=[^&]*/gi, '$1')
        .replace(/[?&]$/, '');
      return out.replace(/&&/g, '&').replace(/\?&/, '?');
    };

    if (O.videos) {
      const elementCands = [];

      Array.from(document.querySelectorAll('video')).forEach((v) => {
        const best = v.currentSrc || v.src || '';
        const poster = v.poster ? absUrl(v.poster) : '';
        const sources = Array.from(v.querySelectorAll('source')).map((s) => s.src).filter(Boolean);
        const candidates = [best].concat(sources).filter(Boolean);
        for (const c of candidates) {
          const u = absUrl(c);
          if (!u) continue;
          elementCands.push({
            el: v, url: u, kind: 'element', blob: u.startsWith('blob:'), poster,
            duration: Math.round(v.duration || 0),
            w: v.videoWidth || 0, h: v.videoHeight || 0, from: 'video'
          });
          break;
        }
      });

      // 网络层：MSE 分片请求会留下记录，去掉 range 后通常就是完整文件
      const scanNet = () => {
        const out = [];
        try {
          performance.getEntriesByType('resource').forEach((e) => {
            const name = e.name || '';
            if (!/^https?:/i.test(name)) return;
            if (!VIDEO_URL_RE.test(name)) return;
            const size = Math.max(e.transferSize || 0, e.decodedBodySize || 0);
            if (size < 20000) return;
            out.push({ url: name, kind: 'network', size, from: e.initiatorType || 'network' });
          });
        } catch (e) { /* 某些页面禁用 performance，忽略 */ }
        return out;
      };

      let netCands = scanNet();

      /* 只扫到小文件（几十万字节）时，多半是站点只给了开头几秒的预览。
       * 把播放进度往后拖一段再扫一次，通常就能拿到正片的完整地址。 */
      if (!netCands.some((n) => n.size >= 800000)) {
        const retried = await primeVideos(3500, 0.3);
        if (retried) netCands = scanNet();
      }

      /* 抖音这类站点会放一个隐藏的解码探测视频（0 时长、0 尺寸、静态小文件），
       * 只要网络层已经拿到真实取流地址，就把这种探测项丢掉，避免存下一个假视频 */
      const realNet = netCands.filter((n) => n.size >= 100000);
      const keptElements = elementCands.filter((c) => {
        if (!c.blob && !realNet.length) return true;
        if (c.blob) return false;                       // blob 地址取不到字节
        if (c.duration > 0 || c.w > 0 || c.h > 0) return true;
        return !realNet.length;                          // 全是 0 且已有真实地址 → 丢弃
      });

      const seen = new Map();
      const push = (rec) => {
        const u = rec.url;
        const key = vkey(u);
        const hit = seen.get(key);
        if (hit) {
          /* 同一视频的更高码率版本：换成更大的那个地址，下载时用新地址 */
          if (rec.size && rec.size > (hit.size || 0)) {
            hit.size = rec.size; hit.url = u;
            hit.fetchUrl = rec.blob ? '' : stripRange(u);
          }
          return hit;
        }
        if (videoList.length >= O.maxVideos) return null;
        const item = Object.assign({ index: videoList.length, size: 0 }, rec);
        delete item.el;                       // DOM 节点不能进序列化结果
        item.fetchUrl = item.blob ? '' : stripRange(u);
        seen.set(key, item);
        videoList.push(item);
        return item;
      };

      netCands.sort((a, b) => b.size - a.size).forEach(push);

      keptElements.forEach((c) => {
        const item = push(c);
        if (item && c.el) videoElMap.set(c.el, item.index);
      });
    }

    const doc = document;
    const rewriteCssUrls = (value, recKind, alt) => {
      let changed = false;
      const out = String(value).replace(/url\((\s*["']?)([^"')]+)\1\s*\)/g, (m, q, raw) => {
        const u = absUrl(raw.trim());
        if (!u) return m;
        if (u.startsWith('data:')) return m;
        if (registry.length >= O.maxImages) return m;
        const rec = register(u, { kind: recKind || 'bg', alt: alt || '' });
        if (!rec) return m;
        changed = true;
        return 'url("' + rec.token + '")';
      });
      return changed ? out : null;
    };

    progress('dom', '改写页面结构');
    let imgCount = 0;
    let bgCount = 0;
    let formCount = 0;
    let videoCount = 0;
    let iframeCount = 0;
    const bodyLive = document.body;

    const total = Math.min(liveEls.length, cloneEls.length);
    for (let i = 0; i < total; i++) {
      const el = liveEls[i];
      const cl = cloneEls[i];
      const tag = el.tagName;

      if (tag === 'IMG') {
        if (O.images) {
          const src = bestSource(el);
          const w = el.naturalWidth || 0;
          const h = el.naturalHeight || 0;
          if (src && src.startsWith('data:')) {
            cl.setAttribute('src', src);
          } else if (src && !looksLikeJunk(src, w, h) && registry.length < O.maxImages) {
            const rec = register(src, { kind: 'img', alt: el.getAttribute('alt') || '', w, h });
            if (rec) {
              // 用 data-snap-src 暂存，避免脱离文档的 <img> 立刻去请求 %%IMG_n%%
              cl.removeAttribute('src');
              cl.setAttribute('data-snap-src', rec.token);
              imgCount += 1;
            }
          } else if (looksLikeJunk(src, w, h)) {
            cl.removeAttribute('src');
          }
          if (!cl.getAttribute('width') && w) cl.setAttribute('width', String(w));
          if (!cl.getAttribute('height') && h) cl.setAttribute('height', String(h));
        }
        cl.removeAttribute('srcset');
        cl.removeAttribute('sizes');
        cl.removeAttribute('loading');
        cl.removeAttribute('decoding');
        cl.removeAttribute('fetchpriority');
        continue;
      }

      if (tag === 'SOURCE' || tag === 'TRACK') { cl.remove(); continue; }

      if (tag === 'VIDEO') {
        videoCount += 1;
        const slot = videoElMap.has(el) ? videoElMap.get(el) : -1;
        const poster = el.getAttribute('poster');
        const box = doc.createElement('div');
        box.setAttribute('data-snap-video-slot', String(slot));
        box.setAttribute('style', 'display:flex;align-items:center;justify-content:center;min-height:120px;' +
          'border:1px dashed #94a3b8;border-radius:8px;background:#f8fafc;color:#64748b;' +
          'font:13px/1.6 system-ui,sans-serif;padding:12px;text-align:center;');
        if (poster && O.images && registry.length < O.maxImages) {
          const rec = register(poster, { kind: 'poster', alt: '视频封面' });
          if (rec) {
            const im = doc.createElement('img');
            im.setAttribute('data-snap-src', rec.token);
            im.setAttribute('alt', '视频封面（离线快照）');
            im.setAttribute('style', 'max-width:100%;height:auto;display:block;');
            box.appendChild(im);
            const cap = doc.createElement('span');
            cap.setAttribute('style', 'display:block;margin-top:8px;font-size:12px;color:#94a3b8;');
            cap.textContent = '视频未随快照保存（仅封面）';
            box.appendChild(cap);
          }
        } else {
          box.textContent = '视频未保存（离线快照只保留封面）';
        }
        if (cl.parentNode) cl.parentNode.replaceChild(box, cl);
        continue;
      }

      if (tag === 'IFRAME' || tag === 'FRAME') {
        iframeCount += 1;
        const src = el.getAttribute('src') || '';
        const box = doc.createElement('div');
        box.setAttribute('data-snapshot-iframe', src);
        box.setAttribute('style', 'border:1px dashed #94a3b8;border-radius:8px;background:#f8fafc;' +
          'color:#64748b;font:12px/1.6 system-ui,sans-serif;padding:10px;min-height:60px;');
        box.textContent = '内嵌框架未保存' + (src ? '（' + clean(src, 200) + '）' : '');
        if (cl.parentNode) cl.parentNode.replaceChild(box, cl);
        continue;
      }

      if (tag === 'CANVAS') {
        try {
          const dataUrl = el.toDataURL('image/png');
          if (dataUrl && dataUrl.length > 200) {
            const im = doc.createElement('img');
            im.setAttribute('src', dataUrl);
            im.setAttribute('width', String(el.width));
            im.setAttribute('height', String(el.height));
            im.setAttribute('style', 'max-width:100%;height:auto;');
            im.setAttribute('data-snapshot-canvas', '1');
            if (cl.parentNode) cl.parentNode.replaceChild(im, cl);
            continue;
          }
        } catch (e) {
          report.warnings.push('有 canvas 无法导出像素（跨域污染）。');
        }
        continue;
      }

      if (tag === 'INPUT') {
        const type = (el.getAttribute('type') || 'text').toLowerCase();
        formCount += 1;
        if (type === 'checkbox' || type === 'radio') {
          if (el.checked) cl.setAttribute('checked', 'checked'); else cl.removeAttribute('checked');
        } else if (type === 'password') {
          cl.setAttribute('value', '');
        } else if (type !== 'file') {
          cl.setAttribute('value', el.value == null ? '' : String(el.value));
        }
        continue;
      }

      if (tag === 'TEXTAREA') {
        formCount += 1;
        cl.textContent = el.value == null ? '' : String(el.value);
        continue;
      }

      if (tag === 'SELECT') {
        formCount += 1;
        const selected = new Set(Array.from(el.selectedOptions || []).map((o) => o.index));
        Array.from(cl.options || []).forEach((o, idx) => {
          if (selected.has(idx)) o.setAttribute('selected', 'selected'); else o.removeAttribute('selected');
        });
        continue;
      }

      if (tag === 'A' && cl.hasAttribute('href')) {
        const h = absUrl(cl.getAttribute('href'));
        if (h) cl.setAttribute('href', h);
      }

      // 背景图（只处理有实际面积的元素，避免遍历全部样式开销）
      if (O.images && registry.length < O.maxImages &&
          el.clientWidth > 8 && el.clientHeight > 8 &&
          ['DIV', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER', 'ASIDE', 'A', 'SPAN', 'LI', 'FIGURE', 'TD', 'MAIN', 'BODY'].includes(tag)) {
        const inlineBg = el.style && el.style.backgroundImage;
        const cs = (inlineBg && inlineBg.includes('url(')) ? el.style : getComputedStyle(el);
        const bg = cs.backgroundImage;
        if (bg && bg.includes('url(')) {
          const rewritten = rewriteCssUrls(bg, 'bg');
          if (rewritten) {
            cl.style.backgroundImage = rewritten;
            cl.style.backgroundSize = cs.backgroundSize;
            cl.style.backgroundPosition = cs.backgroundPosition;
            cl.style.backgroundRepeat = cs.backgroundRepeat;
            cl.style.backgroundOrigin = cs.backgroundOrigin;
            cl.style.backgroundClip = cs.backgroundClip;
            bgCount += 1;
          }
        }
      }
    }

    // ---- 清理：脚本、事件、远程引用 ----
    progress('clean', '剥离脚本与远程依赖');
    cloneRoot.querySelectorAll(
      'script, noscript, base, object, embed, link, style, meta[http-equiv="refresh"], template'
    ).forEach((n) => n.remove());
    // template 里的内容不渲染，但保留也无害；此处一并去掉可减小体积

    const flat = [cloneRoot].concat(Array.from(cloneRoot.querySelectorAll('*')));
    for (const n of flat) {
      for (const attr of Array.from(n.attributes)) {
        const name = attr.name.toLowerCase();
        if (name.startsWith('on') || name === 'integrity' || name === 'crossorigin' ||
            name === 'nonce' || name === 'srcset' || name === 'sizes' ||
            name === 'loading' || name === 'tabindex') {
          n.removeAttribute(attr.name);
        }
      }
    }

    // ---- 固定定位处理 ----
    if (O.unfix) {
      for (let i = 0; i < total; i++) {
        const el = liveEls[i];
        const cl = cloneEls[i];
        if (!el || !cl || !cl.style) continue;
        const pos = getComputedStyle(el).position;
        if (pos === 'fixed' || pos === 'sticky') {
          cl.style.position = 'static';
          cl.style.top = 'auto';
          cl.style.left = 'auto';
          cl.style.right = 'auto';
          cl.style.bottom = 'auto';
        }
      }
    }

    // ---- 头部注入 ----
    const head = cloneRoot.querySelector('head') || (() => {
      const h = doc.createElement('head');
      cloneRoot.insertBefore(h, cloneRoot.firstChild);
      return h;
    })();

    const metaCharset = doc.createElement('meta');
    metaCharset.setAttribute('charset', 'utf-8');
    head.insertBefore(metaCharset, head.firstChild);

    const metaGen = doc.createElement('meta');
    metaGen.setAttribute('name', 'generator');
    metaGen.setAttribute('content', '网页快照采集器 v' + VERSION);
    head.appendChild(metaGen);

    const baseCss = [
      '*,*::before,*::after{animation:none!important;transition:none!important;}',
      'html{scroll-behavior:auto!important;}',
      '[data-snapshot-banner]{box-sizing:border-box;}'
    ].join('\n');

    const styleEl = doc.createElement('style');
    styleEl.setAttribute('data-snapshot-style', '1');
    styleEl.textContent = css + '\n' + baseCss;
    head.appendChild(styleEl);

    const body = cloneRoot.querySelector('body');
    if (body && O.banner) {
      const bar = doc.createElement('div');
      bar.setAttribute('data-snapshot-banner', '1');
      bar.setAttribute('style',
        'font:13px/1.6 -apple-system,"Segoe UI",system-ui,sans-serif;' +
        'background:#0f172a;color:#e2e8f0;padding:8px 14px;position:relative;z-index:2147483647;' +
        'display:flex;gap:12px;flex-wrap:wrap;align-items:center;');
      const t = doc.createElement('strong');
      t.setAttribute('style', 'color:#fff;font-weight:600;');
      t.textContent = '离线快照';
      const info = doc.createElement('span');
      info.setAttribute('style', 'color:#94a3b8;');
      info.textContent = report.capturedAt + ' · ' + (location.host || '本地文件') + ' · ' + clean(report.title, 80);
      bar.appendChild(t);
      bar.appendChild(info);
      body.insertBefore(bar, body.firstChild);
    }

    // ---- 数据清单 ----
    let data = null;
    let signature = '';
    if (O.fields) {
      progress('data', '提取字段清单');
      const bodyText = bodyLive ? clean(bodyLive.innerText, O.maxText) : '';
      const dialogs = O.dialogs === false ? [] : extractDialogs();
      data = {
        meta: Object.assign({
          url: report.url,
          title: report.title,
          capturedAt: report.capturedAt,
          viewport: { width: window.innerWidth, height: window.innerHeight },
          document: { width: docHeight() === 0 ? 0 : document.documentElement.scrollWidth, height: docHeight() },
          generator: '网页快照采集器 v' + VERSION
        }, metaInfo()),
        headings: extractHeadings(),
        fields: extractFields(),
        tables: extractTables(),
        links: extractLinks(),
        dialogs: dialogs,
        images: registry.map((r) => ({
          url: r.url, alt: r.alt, width: r.w, height: r.h, kind: r.kind, localFile: ''
        })),
        videos: videoList.map((v) => ({
          index: v.index, url: v.url, fetchUrl: v.fetchUrl || '', kind: v.kind, blob: !!v.blob,
          poster: v.poster, duration: v.duration, width: v.w, height: v.h,
          source: v.from, size: v.size || 0, localFile: ''
        })),
        jsonLd: extractJsonLd(),
        text: bodyText
      };
      signature = hash32(
        bodyText.slice(0, 50000) + '|' +
        registry.map((r) => r.url).join('|') + '|' +
        dialogs.map((d) => d.text).join('|')
      );
    } else {
      signature = hash32((bodyLive ? bodyLive.innerText : '').slice(0, 50000));
    }
    report.signature = signature;

    // ---- 序列化 ----
    progress('serialize', '生成离线 HTML');
    const html = '<!DOCTYPE html>\n' + cloneRoot.outerHTML;

    report.stats = {
      elements: total,
      images: registry.length,
      imagesOnPage: imgCount,
      backgroundImages: bgCount,
      formFields: formCount,
      videos: videoCount,
      videosFound: videoList.length,
      iframes: iframeCount,
      dialogs: data ? data.dialogs.length : 0,
      cssBytes: css.length,
      htmlBytes: html.length,
      fieldsExtracted: data ? (data.fields.length + data.tables.length + data.headings.length) : 0,
      ms: Math.round(performance.now() - t0)
    };

    return {
      ok: true,
      version: VERSION,
      html,
      rawHtml,
      signature,
      images: registry.map((r) => ({
        url: r.url, token: r.token, alt: r.alt, w: r.w, h: r.h, kind: r.kind
      })),
      videos: videoList.map((v) => ({
        index: v.index, url: v.url, fetchUrl: v.fetchUrl || '', kind: v.kind, blob: !!v.blob,
        poster: v.poster, duration: v.duration, w: v.w, h: v.h, from: v.from, size: v.size || 0
      })),
      data,
      report
    };
  }

  globalThis.__CAP_RESULT__ = run(globalThis.__CAP_OPTS__ || {}).catch((err) => ({
    ok: false,
    error: String((err && err.stack) || err)
  }));
})();
