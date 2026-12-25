/* Service Worker：网络嗅探、任务调度、下载保存 */
'use strict';

const OFFSCREEN_URL = 'offscreen.html';
const TASKS_KEY = 'avd_tasks';
const MAX_URLS_PER_TAB = 200;

/** @type {Map<number, Set<string>>} tabId -> 捕获到的视频 URL */
const tabVideos = new Map();
/** @type {Map<string, object>} taskId -> 任务 */
const tasks = new Map();
let taskSeq = 0;
let offscreenCreating = null;
let idleCloseTimer = null;

/* ---------- 任务持久化（SW 可能被回收） ---------- */

const ready = (async function restoreTasks() {
  try {
    const data = await chrome.storage.session.get(TASKS_KEY);
    const list = data && Array.isArray(data[TASKS_KEY]) ? data[TASKS_KEY] : [];
    list.forEach(function (t) {
      if (t && t.id) {
        tasks.set(t.id, t);
        const n = parseInt(String(t.id).replace(/^t/, ''), 10);
        if (!isNaN(n) && n > taskSeq) taskSeq = n;
      }
    });
  } catch (e) { /* ignore */ }
})();

function persistTasks() {
  try {
    const list = Array.from(tasks.values());
    chrome.storage.session.set({ [TASKS_KEY]: list }).catch(function () {});
  } catch (e) { /* ignore */ }
}

/* ---------- 工具 ---------- */

function notifyTab(tabId, msg) {
  if (!tabId || tabId < 0) return;
  try {
    chrome.tabs.sendMessage(tabId, msg).catch(function () {});
  } catch (e) { /* ignore */ }
}

function isVideoCandidate(url) {
  if (!url) return false;
  if (!/\.(m3u8|mp4)(?:$|[?#])/i.test(url)) return false;
  if (/\.ts(?:$|[?#])/i.test(url)) return false;
  if (/videopreview|gandalf_preview|preview\.jobtemplate|THUMBNAIL/i.test(url)) return false;
  if (/\/images\/I\//i.test(url)) return false;
  return true;
}

function sanitizeName(s) {
  return String(s || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^\.+|\.+$/g, '')
    .trim()
    .slice(0, 80);
}

const DEFAULT_DIR = 'Amazon视频';
const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

function sanitizeDir(s) {
  if (s === undefined || s === null) return DEFAULT_DIR;
  return String(s)
    .replace(/\\/g, '/')
    .split('/')
    .map(function (seg) {
      var x = seg.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '').trim().replace(/[ .]+$/g, '');
      if (!x || x === '.' || x === '..') return '';
      if (WINDOWS_RESERVED_RE.test(x)) x = '_' + x;
      return x;
    })
    .filter(Boolean)
    .join('/')
    .slice(0, 60)
    .replace(/[\/ .]+$/g, '');
}

function buildFilename(task, ext, meta) {
  const dir = sanitizeDir(task.dir);
  const asin = sanitizeName(task.asin || 'amazon');
  const label = sanitizeName(task.sourceLabel || '视频');
  const title = sanitizeName(task.title || 'video');
  let q = '';
  if (meta && meta.height) q = meta.height + 'p';
  else if (task.quality) q = task.quality;
  else q = '高清';
  return (dir ? dir + '/' : '') + asin + '_' + label + '_' + title + '_' + q + '.' + ext;
}

function isCancelError(err) {
  return /cancel/i.test(String((err && err.message) || err || ''));
}

function sleep(ms) {
  return new Promise(function (r) { setTimeout(r, ms); });
}

/* ---------- offscreen 文档 ---------- */

async function ensureOffscreen() {
  try {
    if (chrome.offscreen && chrome.offscreen.hasDocument) {
      if (await chrome.offscreen.hasDocument()) return;
    }
  } catch (e) { /* ignore */ }
  if (offscreenCreating) { await offscreenCreating; return; }
  offscreenCreating = chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ['BLOBS', 'WORKERS'],
    justification: '在本地下载并合并 HLS 视频分片，生成可保存的 MP4 文件'
  }).catch(function (err) {
    const s = String(err && err.message || err);
    if (!/single offscreen|Only a single/i.test(s)) throw err;
  }).finally(function () { offscreenCreating = null; });
  await offscreenCreating;
}

function scheduleOffscreenClose() {
  if (idleCloseTimer) clearTimeout(idleCloseTimer);
  idleCloseTimer = setTimeout(async function () {
    idleCloseTimer = null;
    if (tasks.size > 0) return;
    try {
      if (chrome.offscreen && chrome.offscreen.hasDocument && await chrome.offscreen.hasDocument()) {
        await chrome.offscreen.closeDocument();
      }
    } catch (e) { /* ignore */ }
  }, 60000);
}

function revokeBlob(url) {
  if (!url) return;
  chrome.runtime.sendMessage({ target: 'offscreen', type: 'AVD_REVOKE', url: url }).catch(function () {});
}

/* ---------- 网络嗅探 ---------- */

chrome.webRequest.onBeforeRequest.addListener(function (details) {
  if (details.tabId < 0) return;
  if (!isVideoCandidate(details.url)) return;
  let set = tabVideos.get(details.tabId);
  if (!set) {
    set = new Set();
    tabVideos.set(details.tabId, set);
  }
  if (set.has(details.url)) return;
  if (set.size >= MAX_URLS_PER_TAB) return;
  set.add(details.url);
  notifyTab(details.tabId, { type: 'AVD_NET_VIDEO', url: details.url });
}, {
  urls: ['*://*.media-amazon.com/*', '*://*.images-amazon.com/*', '*://*.cloudfront.net/*']
});

chrome.tabs.onRemoved.addListener(function (tabId) {
  tabVideos.delete(tabId);
});

// 同一标签页导航到别的商品页时，清掉上一页嗅探到的 URL，避免串到新页面列表
try {
  chrome.tabs.onUpdated.addListener(function (tabId, changeInfo) {
    if (changeInfo && changeInfo.status === 'loading') {
      tabVideos.delete(tabId);
    }
  });
} catch (e) { /* ignore */ }

/* ---------- 下载任务 ---------- */

async function startDownload(tabId, video, mode, settings) {
  if (!video || !video.key) return { ok: false, error: '视频信息不完整' };
  const dir = sanitizeDir(settings && settings.dir);
  const askWhere = !!(settings && settings.askWhere);
  const isHls = mode === 'hls';
  if (isHls && !video.hls) return { ok: false, error: '该视频没有 HLS 地址' };
  if (!isHls && !video.mp4) return { ok: false, error: '该视频没有 MP4 直链' };

  const id = 't' + (++taskSeq) + '_' + Date.now();
  const task = {
    id: id,
    tabId: tabId,
    videoKey: video.key,
    title: video.title || 'video',
    sourceLabel: video.sourceLabel || '视频',
    asin: video.asin || '',
    quality: video.quality || '',
    mode: isHls ? 'hls' : 'mp4',
    dir: dir,
    askWhere: askWhere,
    state: 'pending',
    progress: 0,
    stage: '准备中',
    filename: '',
    downloadId: 0,
    blobUrl: '',
    ext: '',
    fallback: false,
    error: '',
    createdAt: Date.now()
  };
  tasks.set(id, task);
  persistTasks();

  if (!isHls) {
    const filename = buildFilename(task, 'mp4', { height: video.mp4Height || 480 });
    let downloadId = 0;
    let finalName = filename;
    try {
      downloadId = await chrome.downloads.download({
        url: video.mp4,
        filename: filename,
        saveAs: askWhere,
        conflictAction: 'uniquify'
      });
    } catch (err) {
      if (isCancelError(err)) {
        tasks.delete(id);
        persistTasks();
        return { ok: false, canceled: true, error: '' };
      }
      // 自定义目录被系统拒绝（保留名/超长等）时退回下载根目录重试
      try {
        const rootTask = Object.assign({}, task, { dir: '' });
        const rootName = buildFilename(rootTask, 'mp4', { height: video.mp4Height || 480 });
        downloadId = await chrome.downloads.download({
          url: video.mp4,
          filename: rootName,
          saveAs: askWhere,
          conflictAction: 'uniquify'
        });
        finalName = rootName;
      } catch (err2) {
        tasks.delete(id);
        persistTasks();
        if (isCancelError(err2)) return { ok: false, canceled: true, error: '' };
        return { ok: false, error: '无法创建下载：' + (err2 && err2.message || err2) };
      }
    }
    task.downloadId = downloadId;
    task.filename = finalName;
    task.state = 'downloading';
    persistTasks();
    notifyTab(tabId, { type: 'AVD_PROGRESS', taskId: id, key: task.videoKey, state: 'downloading', progress: 0, stage: '直链下载中' });
    return { ok: true, taskId: id };
  }

  try {
    await ensureOffscreen();
  } catch (err) {
    tasks.delete(id);
    persistTasks();
    return { ok: false, error: '无法启动后台合并：' + (err && err.message || err) };
  }
  notifyTab(tabId, { type: 'AVD_PROGRESS', taskId: id, key: task.videoKey, state: 'downloading', progress: 0, stage: '解析播放列表' });
  chrome.runtime.sendMessage({
    target: 'offscreen',
    type: 'AVD_JOB',
    job: { id: id, m3u8Url: video.hls }
  }).catch(function (err) {
    task.state = 'error';
    task.error = '后台任务发送失败';
    notifyTab(tabId, { type: 'AVD_ERROR', taskId: id, key: task.videoKey, error: task.error });
    tasks.delete(id);
    persistTasks();
    scheduleOffscreenClose();
  });
  return { ok: true, taskId: id };
}

async function handleJobDone(msg) {
  const task = tasks.get(msg.id);
  if (!task) {
    revokeBlob(msg.blobUrl);
    return;
  }
  task.blobUrl = msg.blobUrl;
  task.ext = msg.ext || 'mp4';
  task.fallback = !!(msg.meta && msg.meta.fallback);
  task.state = 'saving';
  task.progress = 100;
  task.stage = '保存中';

  const filename = buildFilename(task, task.ext, msg.meta);
  let downloadId = 0;
  try {
    downloadId = await chrome.downloads.download({
      url: msg.blobUrl,
      filename: filename,
      saveAs: !!task.askWhere,
      conflictAction: 'uniquify'
    });
  } catch (err) {
    if (isCancelError(err)) {
      notifyTab(task.tabId, { type: 'AVD_ERROR', taskId: task.id, key: task.videoKey, error: '已取消', canceled: true });
      revokeBlob(msg.blobUrl);
      tasks.delete(task.id);
      persistTasks();
      return;
    }
    // 自定义目录或文件名被系统拒绝时，退回下载根目录并使用简短文件名
    try {
      const fallbackName = sanitizeName(task.asin || 'amazon') + '_' + task.id + '.' + task.ext;
      downloadId = await chrome.downloads.download({
        url: msg.blobUrl,
        filename: fallbackName,
        saveAs: !!task.askWhere,
        conflictAction: 'uniquify'
      });
      task.filename = fallbackName;
    } catch (err2) {
      revokeBlob(msg.blobUrl);
      tasks.delete(task.id);
      persistTasks();
      if (isCancelError(err2)) {
        notifyTab(task.tabId, { type: 'AVD_ERROR', taskId: task.id, key: task.videoKey, error: '已取消', canceled: true });
        return;
      }
      task.state = 'error';
      task.error = '保存失败：' + (err2 && err2.message || err2);
      notifyTab(task.tabId, { type: 'AVD_ERROR', taskId: task.id, key: task.videoKey, error: task.error });
      return;
    }
  }
  task.downloadId = downloadId;
  if (!task.filename) task.filename = filename;
  persistTasks();
  notifyTab(task.tabId, { type: 'AVD_PROGRESS', taskId: task.id, key: task.videoKey, state: 'saving', progress: 100, stage: '保存中' });
}

/* ---------- 消息路由 ---------- */

chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.target === 'offscreen') return; // 发给 offscreen 文档的消息

  const type = msg.type;

  if (type === 'AVD_NET_RESET') {
    const tabId = sender.tab && sender.tab.id;
    if (tabId != null) tabVideos.delete(tabId);
    sendResponse({ ok: true });
    return;
  }

  if (type === 'AVD_NET_LIST') {
    const tabId = sender.tab && sender.tab.id;
    const set = tabVideos.get(tabId);
    sendResponse({ urls: set ? Array.from(set) : [] });
    return;
  }

  if (type === 'AVD_DOWNLOAD') {
    const tabId = sender.tab && sender.tab.id;
    startDownload(tabId, msg.video, msg.mode || 'hls', msg.settings).then(function (res) {
      sendResponse(res);
    }).catch(function (err) {
      sendResponse({ ok: false, error: String(err && err.message || err) });
    });
    return true;
  }

  if (type === 'AVD_CANCEL') {
    ready.then(function () {
      const task = tasks.get(msg.taskId);
      if (!task) { sendResponse({ ok: false }); return; }
      if (task.blobUrl) revokeBlob(task.blobUrl);
      if (task.downloadId) {
        chrome.downloads.cancel(task.downloadId).catch(function () {});
      } else {
        chrome.runtime.sendMessage({ target: 'offscreen', type: 'AVD_CANCEL', id: task.id }).catch(function () {});
      }
      tasks.delete(task.id);
      persistTasks();
      notifyTab(task.tabId, { type: 'AVD_ERROR', taskId: task.id, key: task.videoKey, error: '已取消', canceled: true });
      sendResponse({ ok: true });
    });
    return true;
  }

  if (type === 'AVD_JOB_PROGRESS') {
    const task = tasks.get(msg.id);
    if (!task) return;
    task.progress = Math.max(0, Math.min(100, msg.progress || 0));
    task.stage = msg.stage || '';
    if (task.state !== 'saving' && task.state !== 'merging') {
      task.state = msg.stage === 'merge' ? 'merging' : 'downloading';
    }
    notifyTab(task.tabId, {
      type: 'AVD_PROGRESS',
      taskId: task.id,
      key: task.videoKey,
      state: task.state,
      progress: task.progress,
      stage: task.stage
    });
    return;
  }

  if (type === 'AVD_JOB_DONE') {
    ready.then(function () { handleJobDone(msg); });
    return;
  }

  if (type === 'AVD_JOB_ERROR') {
    ready.then(function () {
      const task = tasks.get(msg.id);
      if (!task) return;
      task.state = msg.aborted ? 'canceled' : 'error';
      task.error = msg.error || '处理失败';
      notifyTab(task.tabId, {
        type: 'AVD_ERROR',
        taskId: task.id,
        key: task.videoKey,
        error: task.error,
        canceled: !!msg.aborted
      });
      tasks.delete(task.id);
      persistTasks();
      scheduleOffscreenClose();
    });
    return;
  }
});

/* ---------- 下载状态监听 ---------- */

chrome.downloads.onChanged.addListener(function (delta) {
  if (!delta || !delta.state) return;
  const cur = delta.state.current;
  if (cur !== 'complete' && cur !== 'interrupted') return;
  ready.then(function () {
    let task = null;
    tasks.forEach(function (t) {
      if (t.downloadId && t.downloadId === delta.id) task = t;
    });
    if (!task) return;

    if (cur === 'complete') {
      task.state = 'done';
      task.progress = 100;
      notifyTab(task.tabId, {
        type: 'AVD_DONE',
        taskId: task.id,
        key: task.videoKey,
        filename: task.filename,
        fallback: task.fallback
      });
    } else {
      task.state = 'error';
      task.error = '下载被中断';
      notifyTab(task.tabId, {
        type: 'AVD_ERROR',
        taskId: task.id,
        key: task.videoKey,
        error: task.error
      });
    }
    if (task.blobUrl) revokeBlob(task.blobUrl);
    tasks.delete(task.id);
    persistTasks();
    scheduleOffscreenClose();
  });
});

chrome.runtime.onInstalled.addListener(function () {
  scheduleOffscreenClose();
});
