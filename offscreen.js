/* Offscreen 文档：执行 HLS 下载与本地转封装，生成 Blob URL 交给 Service Worker 保存 */
'use strict';

/** @type {Map<string, AbortController>} */
const activeJobs = new Map();

chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.target !== 'offscreen') return;

  if (msg.type === 'AVD_JOB') {
    runJob(msg.job);
    sendResponse({ ok: true });
    return;
  }

  if (msg.type === 'AVD_CANCEL') {
    const ctrl = activeJobs.get(msg.id);
    if (ctrl) ctrl.abort();
    sendResponse({ ok: true });
    return;
  }

  if (msg.type === 'AVD_REVOKE') {
    try { URL.revokeObjectURL(msg.url); } catch (e) { /* ignore */ }
    sendResponse({ ok: true });
    return;
  }
});

const STAGE_TEXT = {
  playlist: '解析播放列表',
  segments: '下载分片',
  merge: '合并封装',
  fallback: '下载原始分片'
};

async function runJob(job) {
  if (!job || !job.id || !job.m3u8Url) return;
  const ctrl = new AbortController();
  activeJobs.set(job.id, ctrl);

  let lastSent = 0;
  let lastRatio = -1;

  function sendProgress(progress, stage) {
    chrome.runtime.sendMessage({
      type: 'AVD_JOB_PROGRESS',
      id: job.id,
      progress: progress,
      stage: stage
    }).catch(function () {});
  }

  try {
    const result = await window.AVDHls.downloadAndMerge({
      m3u8Url: job.m3u8Url,
      signal: ctrl.signal,
      muxjs: window.muxjs,
      concurrency: 4,
      onProgress: function (p) {
        const ratio = Math.max(0, Math.min(1, p.ratio || 0));
        const now = Date.now();
        if (ratio < 1 && now - lastSent < 150 && ratio - lastRatio < 0.05) return;
        lastSent = now;
        lastRatio = ratio;
        sendProgress(Math.round(ratio * 100), STAGE_TEXT[p.phase] || p.phase || '');
      }
    });

    const blob = new Blob(result.parts, { type: result.mime });
    const blobUrl = URL.createObjectURL(blob);
    chrome.runtime.sendMessage({
      type: 'AVD_JOB_DONE',
      id: job.id,
      blobUrl: blobUrl,
      size: blob.size,
      ext: result.ext,
      mime: result.mime,
      meta: result.meta || {}
    }).catch(function () {});
  } catch (err) {
    const aborted = !!(err && err.name === 'AbortError');
    chrome.runtime.sendMessage({
      type: 'AVD_JOB_ERROR',
      id: job.id,
      error: (err && err.message) || String(err),
      aborted: aborted
    }).catch(function () {});
  } finally {
    activeJobs.delete(job.id);
  }
}
