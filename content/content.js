/* 内容脚本：扫描页面视频、注入右侧悬浮窗、驱动下载 */
(function () {
  'use strict';

  if (window.__AVD_LOADED__) return;
  window.__AVD_LOADED__ = true;

  const P = window.AVDParser;
  if (!P) return;

  const state = {
    videos: [],
    byKey: {},
    listSig: '',
    panelOpen: false,
    fabShown: false
  };

  /** 每个视频的下载状态：key -> { state, progress, stage, error, mode, filename, taskId } */
  const dl = {};
  /** 网络层捕获到的视频 URL */
  const netUrls = new Set();

  let host = null;
  let shadow = null;
  let fab = null;
  let panel = null;
  let list = null;
  let fabCount = null;
  let panelCount = null;

  /* ================= 工具 ================= */

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function toHttps(u) {
    if (!u) return '';
    return u.replace(/^http:\/\//i, 'https://');
  }

  function getAsin() {
    const m = /\/(?:dp|gp\/product|gp\/aw\/d|product-reviews)\/([A-Z0-9]{10})(?:[/?]|$)/i.exec(location.pathname);
    if (m) return m[1].toUpperCase();
    const el2 = document.querySelector('input#ASIN, input[name="ASIN"]');
    if (el2 && el2.value) return String(el2.value).toUpperCase();
    const m2 = /[?&]asin=([A-Z0-9]{10})/i.exec(location.search);
    return m2 ? m2[1].toUpperCase() : '';
  }

  function serializeVideo(v) {
    return {
      key: v.key,
      title: v.title,
      sourceLabel: v.sourceLabel,
      quality: v.quality,
      hls: v.hls || '',
      mp4: v.mp4 || '',
      height: v.height || 0,
      mp4Height: v.mp4Height || 0,
      asin: getAsin()
    };
  }

  /* ================= 页面扫描 ================= */

  function pageSnapshot() {
    const parts = [];
    const scripts = document.scripts;
    for (let i = 0; i < scripts.length; i++) {
      const t = scripts[i].textContent;
      if (t && t.length > 30) parts.push(t);
    }
    document.querySelectorAll('[data-video-items]').forEach(function (node) {
      const raw = node.getAttribute('data-video-items');
      if (raw) parts.push('data-video-items="' + raw.replace(/"/g, '&quot;') + '"');
    });
    return parts.join('\n');
  }

  function sourceOf(node) {
    if (!node || !node.closest) return 'other';
    if (node.closest('[data-hook="review"], [data-hook="review-body"], #reviewsMedley, #cm-cr-dp-review-list, [id^="customer_review"]')) return 'review';
    if (node.closest('#va-related-videos-widget_feature_div, [cel_widget_id*="vse-vw-dp-card"], .vse-video-card, .vse-video-thumbnail, [data-video-asin]')) return 'related';
    if (node.closest('#main-video-container, #video-outer-container, #imageBlock, #ivVideoBlock, #ivVideosTab, #videoCount')) return 'main';
    return 'other';
  }

  function isThumbUrl(u) {
    if (!u || !/^https?:\/\//i.test(u)) return false;
    if (!/\.(jpg|jpeg|png|webp)(?:$|[?#])/i.test(u)) return false;
    if (/play-icon|sprite|transparent-pixel|grey-pixel|pixel\.gif/i.test(u)) return false;
    return /(images-amazon\.com|media-amazon\.com\/images|ssl-images-amazon|cloudfront)/i.test(u);
  }

  function findThumbIn(scope) {
    if (!scope || !scope.querySelectorAll) return '';
    const imgs = scope.querySelectorAll('img');
    let fallback = '';
    for (let i = 0; i < imgs.length; i++) {
      const img = imgs[i];
      const cands = [
        img.getAttribute('data-a-image-source'),
        img.getAttribute('data-src'),
        img.getAttribute('data-lazy-load-src'),
        img.getAttribute('src')
      ];
      for (let j = 0; j < cands.length; j++) {
        let c = cands[j];
        if (!c) continue;
        c = c.replace(/^\/\//, 'https://');
        if (isThumbUrl(c)) return c;
      }
      const ss = img.getAttribute('srcset');
      if (!fallback && ss) {
        const first = ss.split(',')[0].trim().split(/\s+/)[0];
        if (isThumbUrl(first)) fallback = first;
      }
    }
    if (!fallback) {
      const bgs = scope.querySelectorAll('[style*="background-image"]');
      for (let k = 0; k < bgs.length; k++) {
        const m = /url\(["']?(https?:[^"')]+)["']?\)/.exec(bgs[k].getAttribute('style') || '');
        if (m && isThumbUrl(m[1])) { fallback = m[1]; break; }
      }
    }
    return fallback;
  }

  function findDurationIn(scope, node) {
    let el = node;
    for (let i = 0; i < 4 && el && el.getAttribute; i++) {
      const attrs = ['data-video-duration', 'data-duration', 'data-video-length', 'data-length'];
      for (let j = 0; j < attrs.length; j++) {
        const v = el.getAttribute(attrs[j]);
        if (v) {
          const m = /(\d{1,2}:\d{2}(?::\d{2})?)/.exec(v);
          if (m) return m[1];
        }
      }
      el = el.parentElement;
    }
    if (scope && scope.querySelectorAll) {
      const dEls = scope.querySelectorAll('.vse-video-duration, [data-video-duration], [class*="video-duration"]');
      for (let i = 0; i < dEls.length; i++) {
        const dEl = dEls[i];
        const raw = (dEl.getAttribute && dEl.getAttribute('data-video-duration')) || dEl.textContent || '';
        const m = /(\d{1,2}:\d{2}(?::\d{2})?)/.exec(raw);
        if (m) return m[1];
      }
      const txt = scope.textContent || '';
      if (txt.length <= 900) {
        const m2 = /(?:^|\s)(\d{1,2}:\d{2}(?::\d{2})?)(?:\s|$)/.exec(txt);
        if (m2) return m2[1];
      }
    }
    return '';
  }

  function findCard(node) {
    if (node && node.closest) {
      const c = node.closest('li.a-carousel-card, .a-carousel-card, .vse-video-card, .vse-video-thumbnail, .video-block, #main-video-container, #video-outer-container, #ivVideoBlock, [data-video-url], [data-video-asin]');
      if (c) return c;
    }
    let el = node;
    for (let i = 0; i < 3 && el && el !== document.body && el !== document.documentElement; i++) {
      if (el.querySelector && el.querySelector('img')) return el;
      el = el.parentElement;
    }
    return node ? node.parentElement : null;
  }

  function cardInfo(node) {
    const card = findCard(node);
    let thumb = '';
    let duration = '';
    let title = '';
    if (card && card !== document.body && card !== document.documentElement) {
      const imgCount = card.querySelectorAll ? card.querySelectorAll('img').length : 0;
      if (imgCount > 0 && imgCount <= 8) thumb = findThumbIn(card);
      duration = findDurationIn(card, node);
      if (card.querySelector) {
        const tEl = card.querySelector('[data-video-title], .vse-video-title, [class*="video-title"], img[alt]');
        if (tEl) {
          const raw = (tEl.getAttribute && (tEl.getAttribute('data-video-title') || tEl.getAttribute('alt'))) || tEl.textContent || '';
          title = String(raw).trim().slice(0, 120);
        }
      }
    }
    return { thumb: thumb, duration: duration, title: title, source: sourceOf(node) };
  }

  function scanDom() {
    const out = [];
    const seen = new Set();

    function push(url, info, forceSource) {
      url = P.normalizeUrl(url);
      if (!P.isAmazonMedia(url) || seen.has(url)) return;
      seen.add(url);
      const duration = (info && info.duration) || '';
      out.push({
        url: url,
        source: forceSource || (info && info.source) || 'other',
        title: (info && info.title) || '',
        height: 0,
        width: 0,
        duration: duration,
        durationSec: P.parseDurationText(duration),
        thumb: (info && info.thumb) || '',
        author: '',
        reviewLink: '',
        isHls: /\.m3u8(?:$|[?#])/i.test(url)
      });
    }

    function pushNode(node, url) {
      push(url, cardInfo(node));
    }

    // 1) data-video-* 属性
    document.querySelectorAll('[data-video-url], [data-video-mp4], [data-video-hls-url], [data-video-src]').forEach(function (node) {
      ['data-video-url', 'data-video-mp4', 'data-video-hls-url', 'data-video-src'].forEach(function (attr) {
        const v = node.getAttribute(attr);
        if (v && /\.(m3u8|mp4)/i.test(v)) pushNode(node, v);
      });
    });

    // 2) 隐藏域里的视频地址（评论详情页等）
    document.querySelectorAll('input[type="hidden"]').forEach(function (node) {
      const v = node.value || '';
      if (/^https?:\/\/[^\s]+\.(m3u8|mp4)/i.test(v) && /(amazon|cloudfront)/i.test(v)) {
        const card = node.closest && node.closest('[data-hook="review"], .review, [id^="customer_review"]');
        let info = { thumb: '', duration: '', title: '', source: 'review' };
        if (card) {
          const imgCount = card.querySelectorAll('img').length;
          info.thumb = (imgCount > 0 && imgCount <= 8) ? findThumbIn(card) : '';
          info.duration = findDurationIn(card, node);
        }
        push(v, info, 'review');
      }
    });

    // 3) 评论卡片里的 video 标签
    document.querySelectorAll('[data-hook="review"] video, [data-hook="review"] video source, [id^="customer_review"] video, [id^="customer_review"] video source').forEach(function (node) {
      const v = node.currentSrc || node.src || node.getAttribute('src');
      if (v) pushNode(node, v);
    });

    // 4) 页面上的 video / source 标签
    document.querySelectorAll('video, video source').forEach(function (node) {
      const v = node.currentSrc || node.src || node.getAttribute('src');
      if (v && /\.(m3u8|mp4)/i.test(v)) pushNode(node, v);
    });

    return out;
  }

  function collectVideos() {
    let vids = [];
    try {
      vids = P.parseVideosFromHtml(pageSnapshot(), location.href);
    } catch (e) {
      vids = [];
    }
    try {
      vids = vids.concat(scanDom());
    } catch (e) { /* ignore */ }
    if (netUrls.size) {
      netUrls.forEach(function (u) {
        vids.push({
          url: u,
          source: 'net',
          title: '',
          height: 0,
          width: 0,
          duration: '',
          durationSec: 0,
          thumb: '',
          author: '',
          reviewLink: '',
          isHls: /\.m3u8(?:$|[?#])/i.test(u)
        });
      });
    }
    return P.mergeVideos(vids);
  }

  /* ================= 调度 ================= */

  let scanTimer = null;
  let lastScanAt = 0;

  function scheduleScan(delay) {
    if (scanTimer) clearTimeout(scanTimer);
    scanTimer = setTimeout(runScan, delay == null ? 700 : delay);
  }

  function runScan() {
    scanTimer = null;
    if (!started) return;
    const now = Date.now();
    if (now - lastScanAt < 1000) {
      scheduleScan(1000 - (now - lastScanAt));
      return;
    }
    lastScanAt = now;
    let videos;
    try {
      videos = collectVideos();
    } catch (e) {
      return;
    }
    applyVideos(videos);
  }

  function applyVideos(videos) {
    const prevByKey = state.byKey || {};
    const nextVideos = videos || [];
    nextVideos.forEach(function (v) {
      const old = prevByKey[v.key];
      if (!old) return;
      if (!v.duration && old.duration) {
        v.duration = old.duration;
        v.durationSec = old.durationSec || P.parseDurationText(old.duration);
      }
      if (!v.durationSec && old.durationSec) v.durationSec = old.durationSec;
      if (!v.thumb && old.thumb) v.thumb = old.thumb;
      if (old._durQueued) v._durQueued = true;
      if (old._posterQueued) v._posterQueued = true;
    });
    state.videos = nextVideos;
    state.byKey = {};
    state.videos.forEach(function (v) { state.byKey[v.key] = v; });
    updateCounts();

    if (!state.videos.length) {
      fab.hidden = true;
      panel.hidden = true;
      state.panelOpen = false;
      return;
    }

    if (state.panelOpen) {
      panel.hidden = false;
      fab.hidden = true;
      renderList();
      enqueueProbes();
    } else {
      panel.hidden = true;
      fab.hidden = false;
    }
  }

  /* ================= UI ================= */

  const SVG_PLAY = '<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><path d="M8 5.3v13.4c0 .8.9 1.3 1.6.9l10.2-6.7c.6-.4.6-1.3 0-1.7L9.6 4.4C8.9 4 8 4.5 8 5.3z"/></svg>';
  const SVG_REFRESH = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>';
  const SVG_CLOSE = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>';
  const SVG_CHECK = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>';
  const SVG_PLAY_SMALL = '<svg viewBox="0 0 24 24" width="9" height="9" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>';
  const SVG_GEAR = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>';
  const BEAR_SRC = 'data:image/webp;base64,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';

  const CSS = `
:host { all: initial; position: fixed !important; top: 50% !important; right: 14px !important; left: auto !important; bottom: auto !important; margin: 0 !important; padding: 0 !important; border: 0 !important; background: transparent !important; width: auto !important; height: auto !important; overflow: visible !important; transform: translateY(-50%) !important; z-index: 2147483647 !important; display: block !important; pointer-events: none !important; }
* { box-sizing: border-box; }
[hidden] { display: none !important; }
.fab, .panel { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", "PingFang SC", "Helvetica Neue", Arial, sans-serif; -webkit-font-smoothing: antialiased; }
.fab {
  pointer-events: auto; position: relative; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 2px;
  width: 94px; padding: 10px 8px 9px; margin: 0; cursor: pointer;
  border: 1.5px solid #f1e3cc; border-radius: 22px;
  background: linear-gradient(180deg, #fffefb 0%, #fff5e4 100%);
  box-shadow: 0 12px 30px rgba(80,50,10,.20), 0 2px 6px rgba(80,50,10,.10), inset 0 2px 0 #fff;
  transition: transform .16s ease, box-shadow .16s ease;
  animation: avd-pop .34s cubic-bezier(.2,1.4,.4,1) backwards;
}
.fab:hover { transform: translateY(-3px) rotate(-1deg); box-shadow: 0 16px 36px rgba(80,50,10,.26), 0 2px 6px rgba(80,50,10,.12), inset 0 2px 0 #fff; }
.fab:active { transform: translateY(0) scale(.97); }
.fab-bear { width: 68px; height: 68px; object-fit: contain; display: block; pointer-events: none; user-select: none; -webkit-user-drag: none; filter: drop-shadow(0 4px 4px rgba(90,60,20,.15)); transition: transform .2s ease; }
.fab:hover .fab-bear { transform: rotate(-5deg); }
.fab-pill { display: inline-flex; align-items: center; gap: 4px; padding: 3px 9px 3px 7px; margin-top: -2px; border-radius: 999px; background: linear-gradient(135deg, #ffb02e, #ff8a00); color: #2a1a00; font-size: 11px; font-weight: 800; line-height: 16px; box-shadow: 0 2px 8px rgba(255,153,0,.35); font-variant-numeric: tabular-nums; white-space: nowrap; }
.fab-play { display: inline-flex; }
.fab-play svg { width: 9px; height: 9px; display: block; }
.fab-count { font-size: 12px; }
.fab-pill-txt { font-size: 10px; font-weight: 700; opacity: .88; }
.panel {
  pointer-events: auto; position: relative; display: flex; flex-direction: column;
  width: min(404px, 92vw); max-height: 80vh;
  background: linear-gradient(180deg, #fffdf8 0%, #fff7ea 100%);
  color: #2b2118; overflow: hidden;
  border: 1px solid #f0e0c6; border-right: none; border-radius: 18px 0 0 18px;
  box-shadow: 0 20px 52px rgba(70,45,10,.24), 0 3px 10px rgba(70,45,10,.10);
  animation: avd-in .24s cubic-bezier(.2,.8,.3,1) both;
}
.head { display: flex; align-items: center; justify-content: space-between; padding: 12px 10px 11px 14px; border-bottom: 1px solid #f2e6d3; background: linear-gradient(180deg, #fff7e9, #fffdf8); }
.head-title { display: flex; align-items: center; gap: 8px; font-size: 14px; font-weight: 800; color: #3a2a17; letter-spacing: .2px; }
.head-bear { width: 28px; height: 28px; object-fit: contain; display: block; margin: -3px 0; }
.badge { min-width: 22px; height: 22px; padding: 0 7px; border-radius: 999px; background: linear-gradient(135deg, #ffb02e, #ff8a00); color: #2a1a00; font-size: 11.5px; line-height: 22px; text-align: center; font-weight: 800; font-variant-numeric: tabular-nums; box-shadow: 0 2px 6px rgba(255,153,0,.30); }
.head-actions { display: flex; gap: 2px; }
.icon-btn { width: 30px; height: 30px; padding: 0; border-radius: 9px; border: none; background: transparent; color: #9a8a75; cursor: pointer; display: flex; align-items: center; justify-content: center; transition: background .15s ease, color .15s ease, box-shadow .15s ease; }
.icon-btn:hover { background: #fff; color: #5a4529; box-shadow: 0 2px 8px rgba(90,60,20,.10); }
.icon-btn.active { background: #fff; color: #c76a00; box-shadow: 0 2px 8px rgba(90,60,20,.14); }
.icon-btn.spin svg { animation: avd-spin .6s linear; }
.settings { padding: 12px 14px 10px; border-bottom: 1px solid #f2e6d3; background: #fffdf8; display: flex; flex-direction: column; gap: 8px; }
.set-row { display: flex; align-items: center; gap: 10px; font-size: 12px; }
.set-label { flex: 0 0 auto; color: #6b5a45; font-weight: 700; }
.set-input-wrap { flex: 1 1 auto; min-width: 0; display: flex; align-items: center; gap: 2px; height: 32px; padding: 0 9px; border-radius: 10px; border: 1px solid #eadbc4; background: #fff; transition: border-color .15s ease, box-shadow .15s ease; }
.set-input-wrap:focus-within { border-color: #ffb02e; box-shadow: 0 0 0 3px rgba(255,153,0,.14); }
.set-prefix { font-size: 11.5px; color: #a08f78; flex: 0 0 auto; }
.set-input { flex: 1 1 auto; min-width: 0; border: none; outline: none; background: transparent; font: inherit; font-size: 12px; color: #3a2a17; padding: 0; }
.set-input::placeholder { color: #c4b59f; }
.set-hint { font-size: 10.5px; color: #a89274; margin-top: -3px; line-height: 1.4; }
.switch-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; font-size: 12px; color: #6b5a45; font-weight: 700; cursor: pointer; user-select: none; }
.switch { position: relative; width: 34px; height: 20px; flex: 0 0 auto; display: inline-block; }
.switch input { position: absolute; opacity: 0; width: 0; height: 0; }
.switch i { position: absolute; inset: 0; border-radius: 999px; background: #e8dbc6; transition: background .18s ease; }
.switch i::after { content: ''; position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 50%; background: #fff; box-shadow: 0 1px 3px rgba(80,50,10,.25); transition: transform .18s ease; }
.switch input:checked + i { background: linear-gradient(135deg, #ffb02e, #ff9900); }
.switch input:checked + i::after { transform: translateX(14px); }
.set-foot { display: flex; align-items: center; justify-content: space-between; margin-top: 1px; }
.set-status { font-size: 10.5px; color: #2e9e5b; min-height: 14px; }
.list { min-height: 0; overflow-y: auto; padding: 10px; display: flex; flex-direction: column; gap: 8px; scrollbar-width: thin; scrollbar-color: #e6d6bd transparent; }
.list::-webkit-scrollbar { width: 8px; }
.list::-webkit-scrollbar-thumb { background: #e9d9c0; border-radius: 4px; }
.item { display: flex; align-items: center; gap: 10px; padding: 9px; border-radius: 14px; background: #fff; border: 1px solid #f2e5cf; box-shadow: 0 1px 2px rgba(80,50,10,.04); transition: box-shadow .16s ease, transform .16s ease, border-color .16s ease; }
.item:hover { border-color: #f1d8ae; box-shadow: 0 6px 18px rgba(80,50,10,.10); transform: translateY(-1px); }
.thumb { position: relative; flex: 0 0 104px; height: 60px; border-radius: 10px; overflow: hidden; background: linear-gradient(135deg, #f6efe3, #eadfcc); }
.thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
.thumb .ph { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; color: #c9b89f; }
.dur { position: absolute; right: 4px; bottom: 4px; padding: 1px 5px; border-radius: 5px; background: rgba(30,20,8,.72); color: #fff; font-size: 10px; line-height: 14px; font-variant-numeric: tabular-nums; }
.qtag { position: absolute; left: 4px; top: 4px; padding: 1px 5px; border-radius: 5px; background: rgba(255,255,255,.92); color: #b46200; font-size: 10px; line-height: 14px; font-weight: 800; box-shadow: 0 1px 3px rgba(80,50,10,.16); }
.body { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; justify-content: center; gap: 5px; }
.meta { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
.tag { padding: 2px 7px; border-radius: 999px; font-size: 10.5px; line-height: 14px; font-weight: 700; white-space: nowrap; }
.tag-main { background: #fff0d6; color: #b46200; }
.tag-product { background: #e8f2ff; color: #1f6fd0; }
.tag-buyer, .tag-review { background: #e3f7ea; color: #1e8a4c; }
.tag-related { background: #f1e9ff; color: #7a44d6; }
.tag-aplus { background: #ffe9f4; color: #c2418a; }
.tag-other, .tag-net { background: #f1ece4; color: #8a7860; }
.author { font-size: 10.5px; color: #9a8a75; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 110px; }
.formats { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
.chip { padding: 2px 6px; border-radius: 6px; background: #f7efe1; color: #7c6a52; font-size: 10px; line-height: 14px; font-weight: 600; white-space: nowrap; font-variant-numeric: tabular-nums; }
.chip-hls { background: #fff3dd; color: #a85a00; }
.chip-mp4 { background: #eef4ff; color: #3a6fb8; }
.actions { flex: 0 0 auto; display: flex; flex-direction: column; align-items: stretch; gap: 6px; width: 98px; }
.btn { height: 30px; padding: 0 8px; border-radius: 9px; font-size: 11.5px; font-weight: 700; cursor: pointer; border: 1px solid transparent; font-family: inherit; white-space: nowrap; transition: filter .15s ease, background .15s ease, border-color .15s ease, box-shadow .15s ease; }
.btn.primary { background: linear-gradient(135deg, #ffb02e, #ff8f0a); color: #2a1a00; box-shadow: 0 3px 10px rgba(255,145,0,.30); }
.btn.primary:hover { filter: brightness(1.05); box-shadow: 0 5px 14px rgba(255,145,0,.38); }
.btn.ghost { background: #fff; border-color: #ecdcc3; color: #7a6548; }
.btn.ghost:hover { background: #fffaf0; border-color: #f0c98e; color: #8a5a10; }
.btn.danger { background: #fff5f5; border-color: #f5c7c3; color: #c0392b; }
.btn.danger:hover { background: #ffeceb; }
.btn.small { height: 24px; font-size: 10.5px; }
.progress { display: flex; flex-direction: column; gap: 4px; }
.bar { height: 5px; border-radius: 999px; background: #f1e4cf; overflow: hidden; }
.bar i { display: block; height: 100%; width: 0; border-radius: 999px; background: linear-gradient(90deg, #ff9900, #ffc95c); transition: width .2s ease; }
.pstat { font-size: 10.5px; color: #9a8a75; font-variant-numeric: tabular-nums; }
.done { display: flex; align-items: center; gap: 4px; font-size: 10.5px; color: #1e8a4c; }
.done span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.done svg { flex: 0 0 auto; }
.err { font-size: 10.5px; color: #c0392b; word-break: break-word; }
.foot { padding: 8px 14px; border-top: 1px solid #f2e6d3; font-size: 10.5px; color: #a9947a; text-align: center; background: #fffdf8; }
@keyframes avd-in { from { opacity: 0; transform: translateX(26px); } to { opacity: 1; transform: translateX(0); } }
@keyframes avd-pop { from { opacity: 0; transform: translateX(30px) scale(.82); } to { opacity: 1; transform: translateX(0) scale(1); } }
@keyframes avd-spin { from { transform: rotate(0); } to { transform: rotate(360deg); } }
`;

  /* ================= 设置（保存目录 / 保存前询问） ================= */

  const SETTINGS_KEY = 'avd_settings';
  const DEFAULT_SETTINGS = { dir: 'Amazon视频', askWhere: false };
  let settings = { dir: DEFAULT_SETTINGS.dir, askWhere: DEFAULT_SETTINGS.askWhere };
  let settingsEl = null;
  let dirInput = null;
  let askBox = null;
  let setStatus = null;
  let statusTimer = null;

  const WIN_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

  function normalizeDir(raw) {
    return String(raw == null ? '' : raw)
      .replace(/\\/g, '/')
      .split('/')
      .map(function (seg) {
        var x = seg.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '').trim().replace(/[ .]+$/g, '');
        if (!x || x === '.' || x === '..') return '';
        if (WIN_RESERVED_RE.test(x)) x = '_' + x;
        return x;
      })
      .filter(Boolean)
      .join('/')
      .slice(0, 60)
      .replace(/[\/ .]+$/g, '');
  }

  function syncSettingsUI() {
    if (dirInput) dirInput.value = settings.dir || '';
    if (askBox) askBox.checked = !!settings.askWhere;
  }

  function loadSettings() {
    try {
      chrome.storage.local.get(SETTINGS_KEY, function (res) {
        if (chrome.runtime.lastError) return;
        const saved = res && res[SETTINGS_KEY];
        if (saved && typeof saved === 'object') {
          settings = {
            dir: typeof saved.dir === 'string' ? normalizeDir(saved.dir) : DEFAULT_SETTINGS.dir,
            askWhere: saved.askWhere === true
          };
          syncSettingsUI();
        }
      });
    } catch (e) { /* ignore */ }
  }

  function persistSettings() {
    try {
      const payload = {};
      payload[SETTINGS_KEY] = { dir: settings.dir, askWhere: settings.askWhere };
      chrome.storage.local.set(payload, function () { if (chrome.runtime.lastError) { /* ignore */ } });
    } catch (e) { /* ignore */ }
  }

  function flashStatus(text) {
    if (!setStatus) return;
    setStatus.textContent = text || '';
    if (statusTimer) clearTimeout(statusTimer);
    statusTimer = setTimeout(function () {
      statusTimer = null;
      if (setStatus) setStatus.textContent = '';
    }, 2600);
  }

  function buildSettings() {
    settingsEl = el('div', 'settings');
    settingsEl.hidden = true;

    const dirRow = el('div', 'set-row');
    dirRow.appendChild(el('span', 'set-label', '保存目录'));
    const dirWrap = el('span', 'set-input-wrap');
    dirWrap.appendChild(el('span', 'set-prefix', '下载/'));
    dirInput = el('input', 'set-input');
    dirInput.type = 'text';
    dirInput.placeholder = 'Amazon视频';
    dirInput.maxLength = 60;
    dirInput.spellcheck = false;
    dirInput.setAttribute('aria-label', '保存子目录');
    dirWrap.appendChild(dirInput);
    dirRow.appendChild(dirWrap);
    settingsEl.appendChild(dirRow);
    settingsEl.appendChild(el('div', 'set-hint', '相对 Chrome 默认下载目录；留空保存到根目录，支持多级目录（如 Amazon/视频）'));

    const askRow = el('label', 'switch-row');
    askRow.appendChild(el('span', '', '每次下载前询问保存位置'));
    const sw = el('span', 'switch');
    askBox = el('input');
    askBox.type = 'checkbox';
    sw.appendChild(askBox);
    sw.appendChild(el('i'));
    askRow.appendChild(sw);
    settingsEl.appendChild(askRow);

    const setFoot = el('div', 'set-foot');
    setStatus = el('span', 'set-status', '');
    const btnReset = el('button', 'btn ghost small', '恢复默认');
    btnReset.type = 'button';
    setFoot.appendChild(setStatus);
    setFoot.appendChild(btnReset);
    settingsEl.appendChild(setFoot);

    dirInput.addEventListener('change', function () {
      settings.dir = normalizeDir(dirInput.value);
      dirInput.value = settings.dir;
      persistSettings();
      flashStatus(settings.dir ? '已保存：下载/' + settings.dir : '已保存：默认下载目录');
    });
    dirInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') dirInput.blur();
    });
    askBox.addEventListener('change', function () {
      settings.askWhere = !!askBox.checked;
      persistSettings();
      flashStatus(settings.askWhere ? '已开启：下载前询问位置' : '已保存：直接保存');
    });
    btnReset.addEventListener('click', function () {
      settings = { dir: DEFAULT_SETTINGS.dir, askWhere: DEFAULT_SETTINGS.askWhere };
      syncSettingsUI();
      persistSettings();
      flashStatus('已恢复默认');
    });

    syncSettingsUI();
    return settingsEl;
  }

  function createUI() {
    host = document.createElement('div');
    host.id = 'avd-host';
    try { host.setAttribute('popover', 'manual'); } catch (e) { /* ignore */ }
    shadow = host.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = CSS;
    shadow.appendChild(style);

    // FAB
    fab = el('button', 'fab');
    fab.type = 'button';
    fab.title = '本页视频';
    fab.setAttribute('aria-label', '本页视频');
    const bear = el('img', 'fab-bear');
    bear.src = BEAR_SRC;
    bear.alt = '';
    bear.draggable = false;
    const pill = el('span', 'fab-pill');
    const playIco = el('span', 'fab-play');
    playIco.innerHTML = SVG_PLAY_SMALL;
    fabCount = el('b', 'fab-count', '0');
    pill.appendChild(playIco);
    pill.appendChild(fabCount);
    pill.appendChild(el('span', 'fab-pill-txt', '个视频'));
    fab.appendChild(bear);
    fab.appendChild(pill);
    fab.hidden = true;
    fab.addEventListener('click', openPanel);
    shadow.appendChild(fab);

    // Panel
    panel = el('section', 'panel');
    panel.hidden = true;

    const head = el('header', 'head');
    const headTitle = el('div', 'head-title');
    const headBear = el('img', 'head-bear');
    headBear.src = BEAR_SRC;
    headBear.alt = '';
    headTitle.appendChild(headBear);
    headTitle.appendChild(el('span', '', '本页视频'));
    panelCount = el('span', 'badge', '0');
    headTitle.appendChild(panelCount);

    const headActions = el('div', 'head-actions');
    const btnSettings = el('button', 'icon-btn');
    btnSettings.type = 'button';
    btnSettings.title = '下载设置';
    btnSettings.setAttribute('aria-label', '下载设置');
    btnSettings.innerHTML = SVG_GEAR;
    const btnRefresh = el('button', 'icon-btn');
    btnRefresh.type = 'button';
    btnRefresh.title = '重新扫描';
    btnRefresh.innerHTML = SVG_REFRESH;
    btnRefresh.addEventListener('click', function () {
      btnRefresh.classList.add('spin');
      setTimeout(function () { btnRefresh.classList.remove('spin'); }, 650);
      lastScanAt = 0;
      scheduleScan(50);
    });
    const btnClose = el('button', 'icon-btn');
    btnClose.type = 'button';
    btnClose.title = '收起';
    btnClose.innerHTML = SVG_CLOSE;
    btnClose.addEventListener('click', closePanel);
    headActions.appendChild(btnSettings);
    headActions.appendChild(btnRefresh);
    headActions.appendChild(btnClose);
    head.appendChild(headTitle);
    head.appendChild(headActions);

    const settingsPanel = buildSettings();
    btnSettings.addEventListener('click', function () {
      const open = settingsPanel.hidden;
      settingsPanel.hidden = !open;
      btnSettings.classList.toggle('active', open);
    });

    list = el('div', 'list');
    list.addEventListener('click', onListClick);

    const foot = el('footer', 'foot', '分片在本地合并为 MP4，不上传任何数据');

    panel.appendChild(head);
    panel.appendChild(settingsPanel);
    panel.appendChild(list);
    panel.appendChild(foot);
    shadow.appendChild(panel);

    (document.documentElement || document.body).appendChild(host);
    loadSettings();
  }

  function openPanel() {
    if (!state.videos.length) return;
    state.panelOpen = true;
    panel.hidden = false;
    fab.hidden = true;
    renderList();
    enqueueProbes();
  }

  function closePanel() {
    state.panelOpen = false;
    panel.hidden = true;
    fab.hidden = !state.videos.length;
  }

  function updateCounts() {
    const n = state.videos.length;
    if (fabCount) fabCount.textContent = String(n);
    if (panelCount) panelCount.textContent = String(n);
  }

  /* ================= 列表渲染 ================= */

  function makePlaceholder() {
    const ph = el('div', 'ph');
    ph.innerHTML = SVG_PLAY;
    return ph;
  }

  function buildItem(v) {
    const item = el('article', 'item');
    item.dataset.key = v.key;

    // 缩略图
    const thumb = el('div', 'thumb');
    if (v.thumb) {
      const img = el('img');
      img.src = toHttps(v.thumb);
      img.alt = '';
      img.loading = 'lazy';
      img.referrerPolicy = 'no-referrer';
      img.addEventListener('error', function () {
        if (img.parentNode) img.parentNode.removeChild(img);
        thumb.insertBefore(makePlaceholder(), thumb.firstChild);
      });
      thumb.appendChild(img);
    } else {
      thumb.appendChild(makePlaceholder());
    }
    const durEl = el('span', 'dur', v.duration || '');
    if (!v.duration) durEl.hidden = true;
    thumb.appendChild(durEl);
    if (v.quality) thumb.appendChild(el('span', 'qtag', v.quality));

    if (v.title) item.title = v.title;

    // 信息（不显示标题行：亚马逊多数视频没有可抓取的名称）
    const body = el('div', 'body');
    const meta = el('div', 'meta');
    meta.appendChild(el('span', 'tag tag-' + (v.source || 'other'), v.sourceLabel || '视频'));
    if (v.author) {
      const a = el('span', 'author', v.author);
      a.title = v.author;
      meta.appendChild(a);
    }
    body.appendChild(meta);

    // 格式 / 清晰度标签（填补中部空白）
    const formats = el('div', 'formats');
    if (v.hls) {
      const hh = v.hlsHeight || v.height || 0;
      formats.appendChild(el('span', 'chip chip-hls', 'HLS' + (hh ? ' ' + hh + 'p' : ' 合并')));
    }
    if (v.mp4) {
      formats.appendChild(el('span', 'chip chip-mp4', 'MP4 ' + (v.mp4Height || 480) + 'p'));
    }
    if (formats.children.length) body.appendChild(formats);

    // 操作按钮（右侧独立一列）
    const actions = el('div', 'actions');
    let btnHls = null;
    let btnMp4 = null;
    if (v.hls) {
      btnHls = el('button', 'btn primary', '下载 MP4');
      btnHls.type = 'button';
      btnHls.dataset.act = 'hls';
      const hh = v.hlsHeight || v.height || 0;
      btnHls.title = '下载 ' + (hh ? hh + 'p ' : '') + '高清 MP4（HLS 分片本地合并）';
      actions.appendChild(btnHls);
    }
    if (v.mp4) {
      btnMp4 = el('button', v.hls ? 'btn ghost' : 'btn primary', v.hls ? ((v.mp4Height || 480) + 'p 直链') : '下载 MP4');
      btnMp4.type = 'button';
      btnMp4.dataset.act = 'mp4';
      btnMp4.title = '下载 ' + (v.mp4Height || 480) + 'p MP4 直链';
      actions.appendChild(btnMp4);
    }
    const btnCancel = el('button', 'btn danger', '取消');
    btnCancel.type = 'button';
    btnCancel.dataset.act = 'cancel';
    btnCancel.hidden = true;
    actions.appendChild(btnCancel);

    // 进度
    const prog = el('div', 'progress');
    prog.hidden = true;
    const bar = el('div', 'bar');
    const fill = el('i');
    bar.appendChild(fill);
    const pstat = el('div', 'pstat', '准备中');
    prog.appendChild(bar);
    prog.appendChild(pstat);

    // 完成 / 错误
    const done = el('div', 'done');
    done.hidden = true;
    done.innerHTML = SVG_CHECK;
    const doneText = el('span', '');
    done.appendChild(doneText);

    const err = el('div', 'err');
    err.hidden = true;

    body.appendChild(prog);
    body.appendChild(done);
    body.appendChild(err);

    item.appendChild(thumb);
    item.appendChild(body);
    item.appendChild(actions);

    item._parts = {
      actions: actions,
      btnHls: btnHls,
      btnMp4: btnMp4,
      btnCancel: btnCancel,
      prog: prog,
      fill: fill,
      pstat: pstat,
      done: done,
      doneText: doneText,
      err: err,
      dur: durEl
    };
    applyState(item, v);
    return item;
  }

  function applyState(item, v) {
    if (!item || !item._parts || !v) return;
    const st = dl[v.key] || {};
    const p = item._parts;
    const running = st.state === 'running' || st.state === 'saving';

    p.actions.hidden = false;
    if (p.btnHls) p.btnHls.hidden = running;
    if (p.btnMp4) p.btnMp4.hidden = running;
    p.btnCancel.hidden = !running;
    p.prog.hidden = !running;
    p.done.hidden = st.state !== 'done';
    p.err.hidden = st.state !== 'error';

    if (running) {
      const pct = Math.max(0, Math.min(100, st.progress || 0));
      p.fill.style.width = pct + '%';
      if (st.state === 'saving') {
        p.pstat.textContent = '保存中…';
      } else {
        p.pstat.textContent = (st.stage || '下载中') + ' ' + pct + '%';
      }
    }
    if (st.state === 'done') {
      const full = st.filename || '';
      const dir = full.replace(/[^/\\]+$/, '').replace(/\/$/, '');
      p.doneText.textContent = '已保存到 ' + (dir ? '下载/' + dir : '下载');
      p.done.title = full ? '已保存：' + full : '';
    }
    if (st.state === 'error') {
      p.err.textContent = st.error || '下载失败';
    }
  }

  function findItem(key) {
    if (!list) return null;
    for (let i = 0; i < list.children.length; i++) {
      if (list.children[i].dataset.key === key) return list.children[i];
    }
    return null;
  }

  function renderItemState(key) {
    const v = state.byKey[key];
    if (!v) return;
    applyState(findItem(key), v);
  }

  function listSignature() {
    return state.videos.map(function (v) {
      return [
        v.key,
        v.hls ? 'h' : '',
        v.mp4 ? 'm' : '',
        v.source || '',
        v.duration ? 'd' : '',
        v.thumb ? 't' : '',
        v.quality || '',
        v.author || '',
        v.title || ''
      ].join('|');
    }).join(',');
  }

  function renderList() {
    const videos = state.videos;
    const sig = listSignature();
    if (sig === state.listSig) {
      updateCounts();
      return;
    }
    state.listSig = sig;
    list.textContent = '';
    videos.forEach(function (v) {
      list.appendChild(buildItem(v));
    });
    updateCounts();
  }

  /* ================= 封面 / 时长探测 ================= */

  const probeDurQueue = [];
  const probePosterQueue = [];
  let probeDurActive = 0;
  let probePosterActive = 0;

  function enqueueProbes() {
    let count = 0;
    state.videos.forEach(function (v) {
      if (count >= 12) return;
      if (!v.duration && v.hls && !v._durQueued) {
        v._durQueued = true;
        probeDurQueue.push(v);
        count++;
      }
      if (!v.thumb && v.mp4 && !v._posterQueued) {
        v._posterQueued = true;
        probePosterQueue.push(v);
        count++;
      }
    });
    pumpDur();
    pumpPoster();
  }

  function pumpDur() {
    while (probeDurActive < 2 && probeDurQueue.length) {
      const v = probeDurQueue.shift();
      probeDurActive++;
      probeDuration(v).catch(function () {}).then(function () {
        probeDurActive--;
        pumpDur();
      });
    }
  }

  function pumpPoster() {
    while (probePosterActive < 2 && probePosterQueue.length) {
      const v = probePosterQueue.shift();
      probePosterActive++;
      probePoster(v).catch(function () {}).then(function () {
        probePosterActive--;
        pumpPoster();
      });
    }
  }

  function applyProbeDuration(v, dur, sec) {
    const cur = state.byKey[v.key];
    if (!cur || cur.duration) return;
    cur.duration = dur;
    cur.durationSec = sec || P.parseDurationText(dur);
    updateItemDuration(v.key, cur.duration);
    // 同步签名，避免下一次重扫因 d 标记变化而整表重建（会重置滚动位置）
    state.listSig = listSignature();
  }

  function applyProbePoster(v, poster, sec) {
    const cur = state.byKey[v.key];
    if (!cur) return;
    if (poster && !cur.thumb) {
      cur.thumb = poster;
      updateItemThumb(v.key, poster);
    }
    if (sec && !cur.duration) {
      cur.duration = P.formatDuration(sec);
      cur.durationSec = sec;
      updateItemDuration(v.key, cur.duration);
    }
    state.listSig = listSignature();
  }

  async function probeDuration(v) {
    try {
      const r = await fetch(v.hls, { credentials: 'omit' });
      if (!r.ok) return;
      let text = await r.text();
      if (/#EXT-X-STREAM-INF/.test(text)) {
        const lines = text.split(/\r?\n/);
        let best = '';
        let bestBw = -1;
        for (let i = 0; i < lines.length; i++) {
          if (lines[i].indexOf('#EXT-X-STREAM-INF:') !== 0) continue;
          const bw = parseInt((/BANDWIDTH=(\d+)/.exec(lines[i]) || [])[1] || '0', 10);
          let j = i + 1;
          while (j < lines.length && (!lines[j].trim() || lines[j].trim().charAt(0) === '#')) j++;
          if (j < lines.length && bw > bestBw) {
            bestBw = bw;
            try { best = new URL(lines[j].trim(), v.hls).href; } catch (e) { best = lines[j].trim(); }
          }
        }
        if (!best) return;
        const r2 = await fetch(best, { credentials: 'omit' });
        if (!r2.ok) return;
        text = await r2.text();
      }
      let sec = 0;
      const re = /#EXTINF:\s*([\d.]+)/g;
      let m;
      while ((m = re.exec(text))) sec += parseFloat(m[1]) || 0;
      if (sec > 0) applyProbeDuration(v, P.formatDuration(sec), sec);
    } catch (e) { /* ignore */ }
  }

  function probePoster(v) {
    return new Promise(function (resolve) {
      if (!v.mp4) { resolve(); return; }
      const vd = document.createElement('video');
      vd.muted = true;
      vd.playsInline = true;
      vd.preload = 'auto';
      vd.crossOrigin = 'anonymous';
      vd.setAttribute('playsinline', '');
      vd.style.cssText = 'position:fixed;left:-9999px;top:-9999px;width:2px;height:2px;opacity:0;pointer-events:none;';
      let finished = false;
      let timer = null;
      function finish(poster, sec) {
        if (finished) return;
        finished = true;
        if (timer) clearTimeout(timer);
        vd.removeAttribute('src');
        try { vd.load(); } catch (e) { /* ignore */ }
        if (vd.parentNode) vd.parentNode.removeChild(vd);
        if (poster || sec) applyProbePoster(v, poster, sec);
        resolve();
      }
      timer = setTimeout(function () {
        finish('', isFinite(vd.duration) ? vd.duration : 0);
      }, 12000);
      vd.addEventListener('loadedmetadata', function () {
        const dur = isFinite(vd.duration) ? vd.duration : 0;
        if (dur) applyProbePoster(v, '', dur);
        try { vd.currentTime = Math.min(0.15, dur > 0 ? dur / 2 : 0.1); } catch (e) { /* ignore */ }
        setTimeout(function () { finish('', 0); }, 4000);
      });
      vd.addEventListener('seeked', function () {
        if (finished) return;
        let poster = '';
        try {
          const c = document.createElement('canvas');
          c.width = 128;
          c.height = 72;
          const ctx = c.getContext('2d');
          ctx.drawImage(vd, 0, 0, c.width, c.height);
          poster = c.toDataURL('image/jpeg', 0.72);
        } catch (e) { poster = ''; }
        finish(poster, 0);
      });
      vd.addEventListener('error', function () { finish('', 0); });
      (document.documentElement || document.body).appendChild(vd);
      vd.src = v.mp4;
      try { vd.load(); } catch (e) { /* ignore */ }
    });
  }

  function updateItemThumb(key, src) {
    const item = findItem(key);
    if (!item || !src) return;
    const thumb = item.querySelector('.thumb');
    if (!thumb) return;
    let img = thumb.querySelector('img');
    if (!img) {
      img = document.createElement('img');
      img.alt = '';
      img.loading = 'lazy';
      img.referrerPolicy = 'no-referrer';
      img.addEventListener('error', function () {
        if (img.parentNode) img.parentNode.removeChild(img);
      });
      const ph = thumb.querySelector('.ph');
      if (ph) ph.remove();
      thumb.insertBefore(img, thumb.firstChild);
    }
    img.src = src;
  }

  function updateItemDuration(key, text) {
    const item = findItem(key);
    if (!item || !text || !item._parts) return;
    if (item._parts.dur) {
      item._parts.dur.textContent = text;
      item._parts.dur.hidden = false;
    }
  }

  /* ================= 下载交互 ================= */

  function onListClick(e) {
    const target = e.target && e.target.closest ? e.target.closest('button[data-act]') : null;
    if (!target) return;
    const item = target.closest('.item');
    if (!item) return;
    const key = item.dataset.key;
    const v = state.byKey[key];
    if (!v) return;
    const act = target.dataset.act;

    if (act === 'cancel') {
      cancelDownload(key);
      return;
    }
    if (act === 'hls' || act === 'mp4') {
      startDownload(v, act);
    }
  }

  function startDownload(video, mode) {
    const st = dl[video.key] || (dl[video.key] = {});
    if (st.state === 'running' || st.state === 'saving') return;
    if (mode === 'hls' && !video.hls) return;
    if (mode === 'mp4' && !video.mp4) return;

    st.state = 'running';
    st.progress = 0;
    st.stage = '准备中';
    st.mode = mode;
    st.error = '';
    st.filename = '';
    st.taskId = '';
    st.cancelRequested = false;
    renderItemState(video.key);

    chrome.runtime.sendMessage({
      type: 'AVD_DOWNLOAD',
      video: serializeVideo(video),
      mode: mode,
      settings: { dir: settings.dir, askWhere: settings.askWhere }
    }, function (resp) {
      if (chrome.runtime.lastError || !resp || !resp.ok) {
        st.cancelRequested = false;
        if (resp && resp.canceled) {
          st.state = 'idle';
          st.progress = 0;
          st.stage = '';
          st.error = '';
          st.taskId = '';
        } else {
          st.state = 'error';
          st.error = (resp && resp.error) || (chrome.runtime.lastError && chrome.runtime.lastError.message) || '发送失败';
        }
        renderItemState(video.key);
        return;
      }
      st.taskId = resp.taskId || '';
      if (st.cancelRequested && st.taskId) {
        st.cancelRequested = false;
        chrome.runtime.sendMessage({ type: 'AVD_CANCEL', taskId: st.taskId }, function () {
          if (chrome.runtime.lastError) { /* ignore */ }
        });
      }
    });
  }

  function cancelDownload(key) {
    const st = dl[key];
    if (!st) return;
    if (!st.taskId) {
      // 下载请求尚未返回 taskId 时先记下取消意图，回调到达后立即补发取消
      if (st.state === 'running' || st.state === 'saving') st.cancelRequested = true;
      return;
    }
    chrome.runtime.sendMessage({ type: 'AVD_CANCEL', taskId: st.taskId }, function () {
      if (chrome.runtime.lastError) { /* ignore */ }
    });
  }

  /* ================= 消息处理 ================= */

  function onProgress(msg) {
    const key = msg.key;
    if (!key) return;
    const st = dl[key] || (dl[key] = {});
    if (st.state === 'done') return;
    st.state = (msg.state === 'saving') ? 'saving' : 'running';
    st.progress = msg.progress || 0;
    st.stage = msg.stage || '';
    if (msg.taskId) st.taskId = msg.taskId;
    renderItemState(key);
  }

  function onDone(msg) {
    const key = msg.key;
    if (!key) return;
    const st = dl[key] || (dl[key] = {});
    st.state = 'done';
    st.progress = 100;
    st.filename = msg.filename || '';
    st.fallback = !!msg.fallback;
    renderItemState(key);
  }

  function onError(msg) {
    const key = msg.key;
    if (!key) return;
    const st = dl[key] || (dl[key] = {});
    if (msg.canceled) {
      st.state = 'idle';
      st.progress = 0;
      st.stage = '';
      st.error = '';
    } else {
      st.state = 'error';
      st.error = msg.error || '下载失败';
    }
    renderItemState(key);
  }

  chrome.runtime.onMessage.addListener(function (msg) {
    if (!msg || typeof msg !== 'object') return;
    switch (msg.type) {
      case 'AVD_NET_VIDEO':
        if (msg.url && P.isAmazonMedia(msg.url) && !netUrls.has(msg.url)) {
          netUrls.add(msg.url);
          scheduleScan(500);
        }
        break;
      case 'AVD_PROGRESS':
        onProgress(msg);
        break;
      case 'AVD_DONE':
        onDone(msg);
        break;
      case 'AVD_ERROR':
        onError(msg);
        break;
      default:
        break;
    }
  });

  /* ================= 初始化 ================= */

  function isProductPage() {
    const p = location.pathname || '';
    if (/\/(?:dp|gp\/product|gp\/aw\/d|product-reviews|gp\/customer-reviews)\//i.test(p)) return true;
    if (/[?&]asin=[A-Z0-9]{10}/i.test(location.search || '')) return true;
    return false;
  }

  function resetState() {
    netUrls.clear();
    state.videos = [];
    state.byKey = {};
    state.listSig = '';
    Object.keys(dl).forEach(function (k) { delete dl[k]; });
    lastScanAt = 0;
    try {
      chrome.runtime.sendMessage({ type: 'AVD_NET_RESET' }, function () {
        if (chrome.runtime.lastError) { /* ignore */ }
      });
    } catch (e) { /* ignore */ }
  }

  function onNavigate() {
    resetState();
    if (fab) fab.hidden = true;
    if (panel) panel.hidden = true;
    state.panelOpen = false;
    scheduleScan(500);
  }

  let started = false;
  let lastHref = location.pathname + location.search;

  function startScanning() {
    if (started) return;
    started = true;

    // 拉取页面加载早期被嗅探到的视频
    try {
      chrome.runtime.sendMessage({ type: 'AVD_NET_LIST' }, function (resp) {
        if (chrome.runtime.lastError || !resp || !resp.urls) return;
        let changed = false;
        resp.urls.forEach(function (u) {
          if (P.isAmazonMedia(u) && !netUrls.has(u)) {
            netUrls.add(u);
            changed = true;
          }
        });
        if (changed) scheduleScan(200);
      });
    } catch (e) { /* ignore */ }

    scheduleScan(250);
    setTimeout(function () { scheduleScan(0); }, 1200);
    setTimeout(function () { scheduleScan(0); }, 3500);
  }

  function handleLocationChange() {
    // 只用 pathname + search 判定页面切换；页内锚点 #reviews 等 hash 变化不应重扫/收起面板
    const key = location.pathname + location.search;
    if (key === lastHref) return;
    lastHref = key;
    if (isProductPage()) {
      onNavigate();
      if (!started) startScanning();
    } else {
      started = false;
      resetState();
      if (fab) fab.hidden = true;
      if (panel) panel.hidden = true;
      state.panelOpen = false;
    }
  }

  function init() {
    if (document.getElementById('avd-host')) return;
    createUI();
    try { if (host && host.showPopover) host.showPopover(); } catch (e) { /* ignore */ }

    if (isProductPage()) startScanning();

    // DOM 变化（评论区/变体切换异步渲染）
    try {
      const mo = new MutationObserver(function () {
        if (!started) return;
        if (!scanTimer) scheduleScan(1100);
      });
      mo.observe(document.body || document.documentElement, { childList: true, subtree: true });
    } catch (e) { /* ignore */ }

    // SPA 导航 / 变体切换
    setInterval(handleLocationChange, 1500);
    window.addEventListener('popstate', handleLocationChange);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
