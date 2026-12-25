/* Amazon 视频解析器（纯函数，无 DOM 依赖，可在 Node 中直接测试） */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.AVDParser = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var SOURCE_LABEL = {
    main: '主图视频',
    product: '商品视频',
    related: '关联/达人视频',
    buyer: '买家视频',
    aplus: 'A+ 页面视频',
    review: '评论视频',
    other: '页面视频',
    net: '播放器加载'
  };

  var SOURCE_RANK = {
    main: 100,
    product: 80,
    review: 70,
    buyer: 68,
    related: 60,
    aplus: 50,
    other: 30,
    net: 10
  };

  var MEDIA_HOST_RE = /(?:^|\.)(media-amazon\.com|images-amazon\.com|ssl-images-amazon\.com|cloudfront\.net)$/i;
  var VIDEO_EXT_RE = /\.(m3u8|mp4)(?:$|[?#&])/i;

  function decodeEntities(s) {
    if (!s) return '';
    return String(s)
      .replace(/&quot;/g, '"')
      .replace(/&#34;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&#39;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&');
  }

  function normalizeUrl(u) {
    if (!u) return '';
    var s = String(u).trim();
    s = decodeEntities(s);
    s = s.replace(/\\u002[fF]/g, '/').replace(/\\u0026/gi, '&').replace(/\\\//g, '/');
    s = s.replace(/\\-/g, '-').replace(/\\"/g, '"').replace(/\\'/g, "'");
    if (s.indexOf('//') === 0) s = 'https:' + s;
    return s;
  }

  function isVideoUrl(u) {
    if (!u) return false;
    if (!VIDEO_EXT_RE.test(u)) return false;
    if (/\/images\/I\//i.test(u) && !/\.(m3u8|mp4)/i.test(u)) return false;
    if (/\.ts(?:$|[?#])/i.test(u)) return false;
    return true;
  }

  function isAcceptableHost(u) {
    try {
      var host = new URL(u, 'https://www.amazon.com').hostname;
      if (MEDIA_HOST_RE.test(host)) return true;
      if (/(^|\.)amazon\.[a-z.]+$/i.test(host) && /\.(m3u8|mp4)/i.test(u)) return true;
      return false;
    } catch (e) {
      return false;
    }
  }

  function isAmazonMedia(u) {
    if (!u || !isVideoUrl(u) || !isAcceptableHost(u)) return false;
    if (/\/images\/I\//i.test(u.split('?')[0])) return false;
    if (/videopreview|gandalf_preview|preview\.jobtemplate|THUMBNAIL/i.test(u)) return false;
    return true;
  }

  /* ---------- JSON 提取工具 ---------- */

  function extractBalanced(str, start) {
    var depth = 0, inStr = false, esc = false;
    for (var i = start; i < str.length; i++) {
      var c = str.charAt(i);
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
      } else {
        if (c === '"') inStr = true;
        else if (c === '[' || c === '{') depth++;
        else if (c === ']' || c === '}') {
          depth--;
          if (depth === 0) return str.slice(start, i + 1);
        }
      }
    }
    return null;
  }

  function tryParseJson(s) {
    try { return JSON.parse(s); } catch (e) { return null; }
  }

  /* 在 JS 单引号字符串中找真正的结束位置：跳过反斜杠转义，避免标题里的 \' 被误当结尾 */
  function findJsStringEnd(html, start) {
    for (var i = start; i < html.length - 1; i++) {
      var c = html.charAt(i);
      if (c === '\\') { i++; continue; }
      if (c === "'" && html.charAt(i + 1) === ')') return i;
    }
    return -1;
  }

  /* ---------- 来源 1：主图区 videos（ImageBlockATF） ---------- */

  function parseImageBlockVideos(html) {
    var out = [];
    var arrays = [];

    // 形态 A：'videos': A.$.parseJSON('[...]')
    var markerA = "'videos': A.$.parseJSON('";
    var ia = html.indexOf(markerA);
    if (ia >= 0) {
      var start = ia + markerA.length;
      var end = findJsStringEnd(html, start);
      if (end > start) {
        var raw = html.slice(start, end).replace(/\\'/g, "'");
        var arrA = tryParseJson(raw);
        if (Array.isArray(arrA)) arrays.push(arrA);
      }
    }

    // 形态 B："videos":[{...}]（可能有多处，取含 url 的数组）
    var markerB = '"videos":[';
    var pos = 0;
    while (true) {
      var ib = html.indexOf(markerB, pos);
      if (ib < 0) break;
      var balanced = extractBalanced(html, ib + '"videos":'.length);
      if (balanced) {
        var parsed = tryParseJson(balanced);
        if (Array.isArray(parsed) && parsed.length && parsed.some(function (x) { return x && (x.url || x.videoUrl); })) {
          arrays.push(parsed);
        }
      }
      pos = ib + markerB.length;
    }

    arrays.forEach(function (arr) {
    arr.forEach(function (it) {
      if (!it || typeof it !== 'object') return;
      var url = normalizeUrl(it.url || it.videoUrl || it.videoURL || '');
      if (!isAmazonMedia(url)) return;
      var isHls = /\.m3u8(?:$|[?#])/i.test(url);
      var title = String(it.title || it.altText || '').trim();
      var height = parseInt(it.videoHeight, 10) || guessHeightFromUrl(url) || 0;
      var width = parseInt(it.videoWidth, 10) || 0;
      var dur = it.durationTimestamp || formatDuration(parseFloat(it.durationSeconds) || 0);
      out.push({
        url: url,
        title: title,
        source: 'main',
        height: height,
        width: width,
        duration: dur || '',
        durationSec: parseFloat(it.durationSeconds) || parseDurationText(dur),
        thumb: normalizeUrl(it.slateUrl || it.thumb || it.videoImageUrl || ''),
        author: '',
        reviewLink: '',
        isHls: isHls
      });
    });
    });
    return out;
  }

  /* ---------- 来源 2：data-video-items（沉浸式视频列表，含达人/买家视频） ---------- */

  function parseVideoItems(html) {
    var out = [];
    var re = /data-video-items="([^"]*)"/g;
    var m;
    while ((m = re.exec(html))) {
      var raw = decodeEntities(m[1]);
      var arr = tryParseJson(raw);
      if (!Array.isArray(arr)) continue;
      arr.forEach(function (it) {
        if (!it || typeof it !== 'object') return;
        var url = normalizeUrl(it.videoURL || it.videoUrl || '');
        if (!isAmazonMedia(url)) return;
        var ct = String(it.creatorType || '').toLowerCase();
        var source;
        if (ct === 'customer') source = 'buyer';
        else if (ct === 'influencer') source = 'related';
        else if (ct === 'vendor' || ct === 'merchant' || ct === 'seller') source = 'product';
        else if (ct === 'amazon') source = 'related';
        else source = 'related';

        var dur = it.formattedDuration || formatDuration(parseFloat(it.durationSeconds) || 0);
        out.push({
          url: url,
          title: String(it.title || it.publicName || '').trim(),
          source: source,
          height: guessHeightFromUrl(url),
          width: 0,
          duration: dur || '',
          durationSec: parseFloat(it.durationSeconds) || parseDurationText(dur),
          thumb: normalizeUrl(it.videoImageUrl || it.hiResVideoImageUrl || it.secondaryImgUrl || ''),
          author: String(it.publicName || it.vendorName || '').trim(),
          reviewLink: normalizeUrl(it.fullReviewLink || ''),
          isHls: /\.m3u8(?:$|[?#])/i.test(url),
          creatorType: it.creatorType || '',
          relatedAsins: String(it.relatedProductsAsins || '')
        });
      });
    }
    return out;
  }

  /* ---------- 来源 3：A+ 页面视频（aplus-video-init） ---------- */

  function parseAplusVideos(html) {
    var out = [];
    var seen = {};
    var re = /AplusVideoInit-([\w-]+)[\s\S]{0,600}?initVideo\(\{([\s\S]{0,2000}?)\}\)/g;
    var m;
    while ((m = re.exec(html))) {
      var body = m[2];
      var um = /videoUrl\s*:\s*"([^"]+)"/.exec(body);
      if (!um) continue;
      var url = normalizeUrl(um[1]);
      if (!isAmazonMedia(url) || seen[url]) continue;
      seen[url] = true;
      var pm = /parentId\s*:\s*"([^"]+)"/.exec(body);
      out.push({
        url: url,
        title: '',
        source: 'aplus',
        height: guessHeightFromUrl(url),
        width: 0,
        duration: '',
        durationSec: 0,
        thumb: '',
        author: '',
        reviewLink: '',
        isHls: /\.m3u8(?:$|[?#])/i.test(url),
        parentId: pm ? pm[1] : m[1]
      });
    }
    return out;
  }

  /* ---------- 来源 4：全文兜底扫描（含邻近字段提取） ---------- */

  function isImageUrl(u) {
    if (!u || !/\.(jpg|jpeg|png|webp)(?:$|[?#])/i.test(u)) return false;
    if (/play-icon|sprite|transparent-pixel|grey-pixel/i.test(u)) return false;
    return /(images-amazon\.com|media-amazon\.com\/images|ssl-images-amazon|cloudfront)/i.test(u);
  }

  function extractThumbFromText(text) {
    var tm = /"(?:slateUrl|thumb|thumbnail|videoImageUrl|hiResVideoImageUrl|videoImageUrlUnchanged|secondaryImgUrl|secondaryHighResImgUrl|poster|imageUrl)"\s*:\s*"([^"]+)"/.exec(text);
    if (tm) {
      var u = normalizeUrl(tm[1]);
      if (isImageUrl(u)) return u;
    }
    var im = /https?:\/\/[^\s"'<>\\]+?\.(?:jpg|jpeg|png|webp)(?:\?[^\s"'<>\\]*)?/i.exec(text);
    if (im) {
      var u2 = normalizeUrl(im[0]);
      if (isImageUrl(u2)) return u2;
    }
    return '';
  }

  function extractDurationFromText(text) {
    var tm = /"(?:durationTimestamp|formattedDuration|durationText|duration)"\s*:\s*"(\d{1,2}:\d{2}(?::\d{2})?)"/.exec(text);
    if (tm) return { text: tm[1], sec: parseDurationText(tm[1]) };
    var sm = /"(?:durationSeconds|durationInSeconds|lengthSeconds|lengthInSeconds|durationMs)"\s*:\s*(\d+(?:\.\d+)?)/.exec(text);
    if (sm) {
      var sec = parseFloat(sm[1]);
      if (/durationMs/i.test(sm[0])) sec = sec / 1000;
      if (sec > 0 && sec < 36000) return { text: formatDuration(sec), sec: sec };
    }
    var tx = /(?:^|[\s>"'(=])(\d{1,2}:\d{2}(?::\d{2})?)(?=$|[\s<"'),}])/.exec(text);
    if (tx) {
      var sec2 = parseDurationText(tx[1]);
      if (sec2 > 0) return { text: tx[1], sec: sec2 };
    }
    return null;
  }

  function extractTitleFromText(text) {
    var tm = /"(?:title|videoTitle|productTitle)"\s*:\s*"((?:[^"\\]|\\.){2,140})"/.exec(text);
    if (!tm) return '';
    var t = decodeEntities(tm[1].replace(/\\"/g, '"').replace(/\\u0026/gi, '&')).trim();
    if (!t || /^https?:/i.test(t)) return '';
    return t;
  }

  /* 找到包含指定位置的最近一个花括号对象（限制扫描长度，防止大页面开销） */
  function enclosingJsonObject(text, idx) {
    var searchFrom = idx;
    var tries = 0;
    while (tries < 6) {
      tries++;
      var start = text.lastIndexOf('{', searchFrom);
      if (start < 0 || idx - start > 1200) return '';
      var depth = 0, inStr = false, esc = false;
      var limit = Math.min(text.length, start + 5000);
      for (var i = start; i < limit; i++) {
        var c = text.charAt(i);
        if (inStr) {
          if (esc) esc = false;
          else if (c === '\\') esc = true;
          else if (c === '"') inStr = false;
        } else {
          if (c === '"') inStr = true;
          else if (c === '{') depth++;
          else if (c === '}') {
            depth--;
            if (depth === 0) return i > idx ? text.slice(start, i + 1) : '';
          }
        }
      }
      searchFrom = start - 1;
      if (searchFrom < 0) break;
    }
    return '';
  }

  /* 在 HTML 中定位视频 URL，并提取其邻近的封面 / 时长 / 标题 / 高度字段 */
  function pickNearbyFields(text, url) {
    var res = { thumb: '', duration: '', durationSec: 0, title: '', height: 0 };
    var idx = text.indexOf(url);
    if (idx < 0) return res;
    // 优先在同一个 JSON 对象内提取，避免拿到上一条视频的字段
    var scoped = enclosingJsonObject(text, idx);
    if (scoped && scoped.indexOf(url) >= 0) {
      text = scoped;
      idx = text.indexOf(url);
    }
    var spans = [600, 1800];
    for (var s = 0; s < spans.length; s++) {
      var span = spans[s];
      var win = text.slice(Math.max(0, idx - span), Math.min(text.length, idx + url.length + span));
      var noUrl = win.split(url).join(' ');
      if (!res.thumb) res.thumb = extractThumbFromText(noUrl);
      if (!res.duration) {
        var d = extractDurationFromText(noUrl);
        if (d) { res.duration = d.text; res.durationSec = d.sec; }
      }
      if (!res.title) res.title = extractTitleFromText(noUrl);
      if (!res.height) {
        var hm = /"(?:videoHeight|height)"\s*:\s*"?(\d{3,4})"?/.exec(noUrl);
        if (hm) res.height = parseInt(hm[1], 10) || 0;
      }
      if (res.thumb && res.duration && res.title) break;
    }
    return res;
  }

  function parseLooseUrls(html) {
    var out = [];
    var seen = {};
    var clean = html.replace(/&quot;|&#34;/g, '"').replace(/\\"/g, '"');
    var re = /https?:\/\/[^\s"'<>\\]+?\.(?:m3u8|mp4)(?![.\w])(?:\?[^\s"'<>\\]*)?/gi;
    var m;
    while ((m = re.exec(clean))) {
      var url = normalizeUrl(m[0].replace(/[),;]+$/, ''));
      if (!isAmazonMedia(url) || seen[url]) continue;
      seen[url] = true;
      var near = pickNearbyFields(clean, url);
      out.push({
        url: url,
        title: near.title || '',
        source: 'other',
        height: near.height || guessHeightFromUrl(url),
        width: 0,
        duration: near.duration || '',
        durationSec: near.durationSec || 0,
        thumb: near.thumb || '',
        author: '',
        reviewLink: '',
        isHls: /\.m3u8(?:$|[?#])/i.test(url)
      });
    }
    return out;
  }

  /* ---------- 工具 ---------- */

  function guessHeightFromUrl(url) {
    if (!url) return 0;
    var m = /hls(\d{3,4})/i.exec(url);
    if (m) return parseInt(m[1], 10);
    var m2 = /\.mp4\.(\d{3,4})\.mp4/i.exec(url);
    if (m2) return parseInt(m2[1], 10);
    return 0;
  }

  function videoKey(url) {
    if (!url) return '';
    var m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(url);
    if (m) return m[1].toLowerCase();
    var u = url.split('?')[0];
    u = u.replace(/\/default\.(?:vertical\.)?jobtemplate.*$/i, '');
    u = u.replace(/\.(m3u8|mp4)$/i, '');
    return u.toLowerCase();
  }

  function formatDuration(sec) {
    sec = Math.round(Number(sec) || 0);
    if (!isFinite(sec) || sec <= 0) return '';
    var h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    var mm = (h ? String(m).padStart(2, '0') : String(m));
    return (h ? h + ':' : '') + mm + ':' + String(s).padStart(2, '0');
  }

  function parseDurationText(t) {
    if (!t) return 0;
    var parts = String(t).split(':').map(function (x) { return parseInt(x, 10) || 0; });
    var sec = 0;
    parts.forEach(function (p) { sec = sec * 60 + p; });
    return sec;
  }

  function mergeVideos(list) {
    var map = {};
    var order = [];
    (list || []).forEach(function (v) {
      if (!v || !v.url || !isAmazonMedia(v.url)) return;
      var key = videoKey(v.url);
      if (!key) return;
      var e = map[key];
      var isHls = /\.m3u8(?:$|[?#])/i.test(v.url);
      if (!e) {
        e = map[key] = {
          key: key,
          hls: '',
          hlsHeight: 0,
          mp4: '',
          mp4Height: 0,
          title: '',
          source: v.source || 'other',
          sources: [],
          height: 0,
          width: 0,
          duration: '',
          durationSec: 0,
          thumb: '',
          author: '',
          reviewLink: '',
          parentId: '',
          order: order.length
        };
        order.push(e);
      }
      if (isHls) {
        if (!e.hls || (v.height || 0) > e.hlsHeight) {
          e.hls = v.url;
          e.hlsHeight = v.height || 0;
        }
      } else {
        if (!e.mp4 || (v.height || 0) > e.mp4Height) {
          e.mp4 = v.url;
          e.mp4Height = v.height || 0;
        }
      }
      if (v.source && e.sources.indexOf(v.source) === -1) e.sources.push(v.source);
      var rankV = SOURCE_RANK[v.source] || 0;
      var rankE = SOURCE_RANK[e.source] || 0;
      if (rankV > rankE) e.source = v.source;

      if (v.title && (!e.title || rankV > rankE)) e.title = v.title;
      if (!e.title && v.title) e.title = v.title;

      var h = v.height || 0;
      if (h > (e.height || 0)) e.height = h;
      if ((v.width || 0) > (e.width || 0)) e.width = v.width;
      if (v.duration && !e.duration) e.duration = v.duration;
      if (v.durationSec && !e.durationSec) e.durationSec = v.durationSec;
      if (v.thumb && !e.thumb) e.thumb = v.thumb;
      if (v.author && !e.author) e.author = v.author;
      if (v.reviewLink && !e.reviewLink) e.reviewLink = v.reviewLink;
      if (v.parentId && !e.parentId) e.parentId = v.parentId;
    });

    var out = order.slice();
    out.forEach(function (e) {
      if (!e.duration && e.durationSec) e.duration = formatDuration(e.durationSec);
      var bestHls = e.hlsHeight || guessHeightFromUrl(e.hls) || 0;
      var bestMp4 = e.mp4Height || guessHeightFromUrl(e.mp4) || 0;
      e.mp4Height = bestMp4;
      if (e.hls) {
        // HLS 存在时以 HLS 高度为准；未知时不拿 480p 直链的高度冒充
        e.height = bestHls;
      } else {
        e.height = Math.max(e.height || 0, bestMp4);
      }
      e.quality = e.height ? e.height + 'p' : (e.hls ? '高清' : (e.mp4 ? '标清' : ''));
      e.sourceLabel = SOURCE_LABEL[e.source] || SOURCE_LABEL.other;
      e.title = (e.title || '').trim();
      e.hasHls = !!e.hls;
      e.hasMp4 = !!e.mp4;
    });

    out.sort(function (a, b) {
      var ra = SOURCE_RANK[a.source] || 0, rb = SOURCE_RANK[b.source] || 0;
      if (rb !== ra) return rb - ra;
      return a.order - b.order;
    });
    return out;
  }

  function defaultTitle(e) {
    var label = SOURCE_LABEL[e.source] || '视频';
    return label + ' ' + (e.order + 1);
  }

  function parseVideosFromHtml(html, pageUrl) {
    html = html || '';
    var list = [];
    list = list.concat(parseImageBlockVideos(html));
    list = list.concat(parseVideoItems(html));
    list = list.concat(parseAplusVideos(html));
    list = list.concat(parseLooseUrls(html));
    var merged = mergeVideos(list);
    var counters = {};
    merged.forEach(function (v) {
      if (!v.title) {
        counters[v.source] = (counters[v.source] || 0) + 1;
        v.title = (SOURCE_LABEL[v.source] || '视频') + ' ' + counters[v.source];
      }
    });
    return merged;
  }

  return {
    SOURCE_LABEL: SOURCE_LABEL,
    SOURCE_RANK: SOURCE_RANK,
    parseVideosFromHtml: parseVideosFromHtml,
    mergeVideos: mergeVideos,
    parseImageBlockVideos: parseImageBlockVideos,
    parseVideoItems: parseVideoItems,
    parseAplusVideos: parseAplusVideos,
    parseLooseUrls: parseLooseUrls,
    pickNearbyFields: pickNearbyFields,
    isImageUrl: isImageUrl,
    videoKey: videoKey,
    guessHeightFromUrl: guessHeightFromUrl,
    normalizeUrl: normalizeUrl,
    isAmazonMedia: isAmazonMedia,
    formatDuration: formatDuration,
    parseDurationText: parseDurationText
  };
});
