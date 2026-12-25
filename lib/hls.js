/* HLS (m3u8) 解析与本地合并：下载分片 -> 转封装为 MP4（mux.js）或回退为 TS */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.AVDHls = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function abs(base, rel) {
    try { return new URL(rel, base).href; } catch (e) { return rel; }
  }

  function parseAttrs(str) {
    var out = {};
    var re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
    var m;
    while ((m = re.exec(str))) {
      var v = m[2];
      if (v.charAt(0) === '"') v = v.slice(1, -1);
      out[m[1]] = v;
    }
    return out;
  }

  /* 解析 master playlist，返回变体列表 */
  function parseMaster(text, baseUrl) {
    var lines = String(text).split(/\r?\n/);
    var variants = [];
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].trim();
      if (line.indexOf('#EXT-X-STREAM-INF:') !== 0) continue;
      var attrs = parseAttrs(line.slice('#EXT-X-STREAM-INF:'.length));
      var j = i + 1;
      while (j < lines.length && (!lines[j].trim() || lines[j].trim().charAt(0) === '#')) j++;
      if (j >= lines.length) break;
      var url = abs(baseUrl, lines[j].trim());
      var res = attrs.RESOLUTION || '';
      var rm = /^(\d+)x(\d+)$/.exec(res);
      variants.push({
        url: url,
        bandwidth: parseInt(attrs.BANDWIDTH, 10) || 0,
        averageBandwidth: parseInt(attrs['AVERAGE-BANDWIDTH'], 10) || 0,
        width: rm ? parseInt(rm[1], 10) : 0,
        height: rm ? parseInt(rm[2], 10) : 0,
        codecs: attrs.CODECS || '',
        frameRate: parseFloat(attrs['FRAME-RATE']) || 0
      });
      i = j;
    }
    return variants;
  }

  /* 选最高清晰度：优先分辨率高度，其次带宽 */
  function pickBest(variants) {
    if (!variants || !variants.length) return null;
    return variants.slice().sort(function (a, b) {
      if (b.height !== a.height) return b.height - a.height;
      return b.bandwidth - a.bandwidth;
    })[0];
  }

  /* ---------- MP4 时长修复 ----------
   * mux.js 生成的 fMP4 init 段把 mvhd/tkhd/mdhd 的 duration 写成 0xFFFFFFFF（未知），
   * 部分播放器（Windows 媒体播放器、剪映、部分手机播放器）会显示成几十小时且后续无法加载。
   * 这里解析所有 moof/traf 的 tfdt + trun 样本时长，算出真实时长并回写到 init 段。 */

  function readU32(buf, o) {
    return ((buf[o] << 24) | (buf[o + 1] << 16) | (buf[o + 2] << 8) | buf[o + 3]) >>> 0;
  }

  function readU64(buf, o) {
    return readU32(buf, o) * 4294967296 + readU32(buf, o + 4);
  }

  function writeU32(buf, o, v) {
    buf[o] = (v >>> 24) & 255;
    buf[o + 1] = (v >>> 16) & 255;
    buf[o + 2] = (v >>> 8) & 255;
    buf[o + 3] = v & 255;
  }

  function fourcc(buf, o) {
    return String.fromCharCode(buf[o], buf[o + 1], buf[o + 2], buf[o + 3]);
  }

  function eachBox(buf, start, end, cb) {
    var o = start;
    while (o + 8 <= end) {
      var size = readU32(buf, o);
      var type = fourcc(buf, o + 4);
      var hdr = 8;
      if (size === 1) { size = readU64(buf, o + 8); hdr = 16; }
      if (size === 0) size = end - o;
      if (size < hdr) break;
      if (cb(type, o, o + hdr, o + size) === false) break;
      o += size;
    }
  }

  function writeDurationField(buf, dataStart, version, offV0, offV1, value) {
    value = Math.max(0, Math.min(Math.round(value), 0xFFFFFFFE));
    if (version === 1) {
      writeU32(buf, dataStart + offV1, Math.floor(value / 4294967296));
      writeU32(buf, dataStart + offV1 + 4, value % 4294967296);
    } else {
      writeU32(buf, dataStart + offV0, value % 4294967296);
    }
  }

  function parseTrackEnds(parts) {
    var ends = {};
    for (var p = 1; p < parts.length; p++) {
      var buf = parts[p];
      eachBox(buf, 0, buf.length, function (type, boxStart, dataStart, boxEnd) {
        if (type !== 'moof') return;
        eachBox(buf, dataStart, boxEnd, function (t2, s2, d2, e2) {
          if (t2 !== 'traf') return;
          var trackId = 0, baseDts = 0, defaultDur = 0;
          var truns = [];
          eachBox(buf, d2, e2, function (t3, s3, d3, e3) {
            if (t3 === 'tfhd') {
              var flags = (buf[d3 + 1] << 16) | (buf[d3 + 2] << 8) | buf[d3 + 3];
              trackId = readU32(buf, d3 + 4);
              var off = d3 + 8;
              if (flags & 0x01) off += 8;
              if (flags & 0x02) off += 4;
              if (flags & 0x08) { defaultDur = readU32(buf, off); off += 4; }
              if (flags & 0x10) off += 4;
              if (flags & 0x20) off += 4;
            } else if (t3 === 'tfdt') {
              baseDts = buf[d3] === 1 ? readU64(buf, d3 + 4) : readU32(buf, d3 + 4);
            } else if (t3 === 'trun') {
              truns.push([d3, e3]);
            }
          });
          var cur = baseDts;
          for (var ti = 0; ti < truns.length; ti++) {
            var td = truns[ti][0];
            var tflags = (buf[td + 1] << 16) | (buf[td + 2] << 8) | buf[td + 3];
            var count = readU32(buf, td + 4);
            var toff = td + 8;
            if (tflags & 0x01) toff += 4;
            if (tflags & 0x04) toff += 4;
            for (var i = 0; i < count; i++) {
              var dur = defaultDur;
              if (tflags & 0x100) { dur = readU32(buf, toff); toff += 4; }
              if (tflags & 0x200) toff += 4;
              if (tflags & 0x400) toff += 4;
              if (tflags & 0x800) toff += 4;
              cur += dur;
            }
          }
          if (trackId) {
            if (!(trackId in ends) || cur > ends[trackId]) ends[trackId] = cur;
          }
        });
      });
    }
    return ends;
  }

  function fixDuration(parts, fallbackSec) {
    if (!parts || parts.length < 2) return false;
    var init = parts[0];
    if (!init || !init.length) return false;
    var ends = parseTrackEnds(parts);
    var moov = null;
    eachBox(init, 0, init.length, function (type, s, d, e) {
      if (type === 'moov') moov = { d: d, e: e };
    });
    if (!moov) return false;

    var mvhd = null;
    var mvhdTs = 90000;
    var traks = [];
    var mehd = null;
    eachBox(init, moov.d, moov.e, function (type, s, d, e) {
      if (type === 'mvhd') {
        var ver = init[d];
        mvhd = { d: d, ver: ver };
        mvhdTs = ver === 1 ? readU32(init, d + 20) : readU32(init, d + 12);
      } else if (type === 'trak') {
        var info = {};
        eachBox(init, d, e, function (t2, s2, d2, e2) {
          if (t2 === 'tkhd') {
            info.tkhdD = d2;
            info.tkhdVer = init[d2];
            info.trackId = info.tkhdVer === 1 ? readU32(init, d2 + 20) : readU32(init, d2 + 12);
          } else if (t2 === 'mdia') {
            eachBox(init, d2, e2, function (t3, s3, d3, e3) {
              if (t3 === 'mdhd') {
                info.mdhdD = d3;
                info.mdhdVer = init[d3];
                info.timescale = info.mdhdVer === 1 ? readU32(init, d3 + 20) : readU32(init, d3 + 12);
              }
            });
          }
        });
        traks.push(info);
      } else if (type === 'mvex') {
        eachBox(init, d, e, function (t2, s2, d2, e2) {
          if (t2 === 'mehd') mehd = { d: d2, ver: init[d2] };
        });
      }
    });
    if (!mvhd) return false;

    var movieDur = 0;
    var any = false;
    for (var i = 0; i < traks.length; i++) {
      var tr = traks[i];
      var end = ends[tr.trackId];
      if (end == null) continue;
      any = true;
      if (tr.mdhdD != null) writeDurationField(init, tr.mdhdD, tr.mdhdVer, 16, 24, end);
      if (tr.tkhdD != null) writeDurationField(init, tr.tkhdD, tr.tkhdVer, 20, 28, end);
      var ts = tr.timescale || 90000;
      var scaled = (end / ts) * mvhdTs;
      if (scaled > movieDur) movieDur = scaled;
    }
    if (!any || movieDur <= 0) {
      if (fallbackSec > 0) movieDur = fallbackSec * mvhdTs;
      else return false;
    }
    writeDurationField(init, mvhd.d, mvhd.ver, 16, 24, movieDur);
    if (mehd) writeDurationField(init, mehd.d, mehd.ver, 4, 4, movieDur);
    return true;
  }

  /* 解析媒体播放列表 */
  function parseMedia(text, baseUrl) {
    var lines = String(text).split(/\r?\n/);
    var segments = [];
    var mapUrl = '';
    var mapRange = null;
    var key = null;
    var mediaSequence = 0;
    var pendingDuration = 0;
    var pendingKey = null;
    var pendingMap = '';
    var pendingMapRange = null;
    var pendingRange = null;
    var rangeEndByUrl = {};
    var duration = 0;

    function parseRangeSpec(spec) {
      var bm = /^(\d+)(?:@(\d+))?$/.exec(String(spec || '').trim());
      if (!bm) return null;
      return { length: parseInt(bm[1], 10), offset: bm[2] !== undefined ? parseInt(bm[2], 10) : null };
    }

    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].trim();
      if (!line) continue;
      if (line.indexOf('#EXT-X-MEDIA-SEQUENCE:') === 0) {
        mediaSequence = parseInt(line.split(':')[1], 10) || 0;
      } else if (line.indexOf('#EXT-X-KEY:') === 0) {
        var ka = parseAttrs(line.slice('#EXT-X-KEY:'.length));
        if (ka.METHOD && ka.METHOD !== 'NONE') {
          pendingKey = {
            method: ka.METHOD,
            uri: ka.URI ? abs(baseUrl, ka.URI) : '',
            iv: ka.IV || ''
          };
          if (!key) key = pendingKey;
        } else {
          pendingKey = null;
        }
      } else if (line.indexOf('#EXT-X-MAP:') === 0) {
        var ma = parseAttrs(line.slice('#EXT-X-MAP:'.length));
        if (ma.URI) {
          pendingMap = abs(baseUrl, ma.URI);
          pendingMapRange = ma.BYTERANGE ? parseRangeSpec(ma.BYTERANGE) : null;
          if (pendingMapRange && pendingMapRange.offset == null) pendingMapRange.offset = 0;
          if (!mapUrl) { mapUrl = pendingMap; mapRange = pendingMapRange; }
        }
      } else if (line.indexOf('#EXT-X-BYTERANGE:') === 0) {
        pendingRange = parseRangeSpec(line.slice('#EXT-X-BYTERANGE:'.length));
      } else if (line.indexOf('#EXTINF:') === 0) {
        var d = parseFloat(line.slice('#EXTINF:'.length));
        pendingDuration = isNaN(d) ? 0 : d;
      } else if (line.charAt(0) !== '#') {
        var seq = mediaSequence + segments.length;
        var segUrl = abs(baseUrl, line);
        var range = null;
        if (pendingRange) {
          var rOff = pendingRange.offset;
          if (rOff == null) rOff = rangeEndByUrl[segUrl] || 0;
          range = { offset: rOff, length: pendingRange.length };
          rangeEndByUrl[segUrl] = rOff + pendingRange.length;
          pendingRange = null;
        }
        segments.push({
          url: segUrl,
          duration: pendingDuration,
          seq: seq,
          key: pendingKey,
          map: pendingMap,
          mapRange: pendingMapRange,
          range: range
        });
        duration += pendingDuration;
        pendingDuration = 0;
      }
    }

    return {
      segments: segments,
      mapUrl: mapUrl,
      mapRange: mapRange,
      key: key,
      encrypted: !!key,
      isFmp4: !!mapUrl || segments.some(function (s) { return /\.m4s(\?|$)/i.test(s.url); }),
      duration: duration
    };
  }

  /* ---------- 网络工具 ---------- */

  function sleep(ms) {
    return new Promise(function (r) { setTimeout(r, ms); });
  }

  function throwIfAborted(signal) {
    if (signal && signal.aborted) {
      var e = new Error('已取消');
      e.name = 'AbortError';
      throw e;
    }
  }

  async function mapLimit(items, limit, fn, onOne) {
    var results = new Array(items.length);
    var next = 0;
    async function worker() {
      while (true) {
        var i = next++;
        if (i >= items.length) return;
        results[i] = await fn(items[i], i);
        if (onOne) onOne(i + 1, items.length);
      }
    }
    var workers = [];
    for (var w = 0; w < Math.min(Math.max(1, limit), items.length); w++) workers.push(worker());
    await Promise.all(workers);
    return results;
  }

  async function fetchBytes(fetchImpl, url, signal, retries, opts) {
    retries = retries == null ? 2 : retries;
    var lastErr = null;
    for (var attempt = 0; attempt <= retries; attempt++) {
      throwIfAborted(signal);
      try {
        var init = { signal: signal, credentials: 'omit' };
        if (opts && opts.headers) init.headers = opts.headers;
        var res = await fetchImpl(url, init);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        var buf = await res.arrayBuffer();
        var bytes = new Uint8Array(buf);
        // 服务端忽略 Range 返回 200 全量时，本地按范围截取
        if (opts && opts.range && res.status === 200 && bytes.length >= opts.range.offset + opts.range.length) {
          bytes = bytes.slice(opts.range.offset, opts.range.offset + opts.range.length);
        }
        return bytes;
      } catch (e) {
        if (e && e.name === 'AbortError') throw e;
        lastErr = e;
        if (attempt < retries) await sleep(300 * (attempt + 1));
      }
    }
    throw lastErr || new Error('下载失败');
  }

  function fetchSegment(fetchImpl, seg, signal, retries) {
    if (!seg || !seg.range) return fetchBytes(fetchImpl, seg.url, signal, retries);
    var headers = { Range: 'bytes=' + seg.range.offset + '-' + (seg.range.offset + seg.range.length - 1) };
    return fetchBytes(fetchImpl, seg.url, signal, retries, { headers: headers, range: seg.range });
  }

  async function fetchText(fetchImpl, url, signal) {
    throwIfAborted(signal);
    var res = await fetchImpl(url, { signal: signal, credentials: 'omit' });
    if (!res.ok) throw new Error('HTTP ' + res.status + ' @ ' + url);
    return await res.text();
  }

  /* ---------- AES-128 解密 ---------- */

  function hexToBytes(hex) {
    var h = hex.replace(/^0x/i, '');
    var out = new Uint8Array(h.length / 2);
    for (var i = 0; i < out.length; i++) out[i] = parseInt(h.substr(i * 2, 2), 16);
    return out;
  }

  function seqToIv(seq) {
    var iv = new Uint8Array(16);
    var n = seq;
    for (var i = 15; i >= 0; i--) {
      iv[i] = n & 0xff;
      n = Math.floor(n / 256);
    }
    return iv;
  }

  async function decryptAes128(data, keyBytes, ivBytes) {
    var key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, ['decrypt']);
    var plain = await crypto.subtle.decrypt({ name: 'AES-CBC', iv: ivBytes }, key, data);
    return new Uint8Array(plain);
  }

  /* ---------- 主流程 ---------- */

  /**
   * 下载 m3u8 并合并为可保存的二进制。
   * opts: { m3u8Url, fetchImpl, onProgress, signal, muxjs, concurrency }
   * 返回: { parts: Uint8Array[], mime, ext, meta }
   */
  async function downloadAndMerge(opts) {
    var fetchImpl = opts.fetchImpl || (typeof fetch !== 'undefined' ? fetch.bind(globalThis) : null);
    if (!fetchImpl) throw new Error('缺少 fetch 实现');
    var signal = opts.signal;
    var muxjs = opts.muxjs;
    var concurrency = Math.max(1, opts.concurrency || 4);
    var onProgress = opts.onProgress || function () {};

    onProgress({ phase: 'playlist', ratio: 0.01 });

    var text = await fetchText(fetchImpl, opts.m3u8Url, signal);
    var mediaUrl = opts.m3u8Url;
    var mediaText = text;
    var variant = null;

    if (/#EXT-X-STREAM-INF/.test(text)) {
      var variants = parseMaster(text, opts.m3u8Url);
      variant = pickBest(variants);
      if (!variant) throw new Error('播放列表中没有可用的清晰度');
      mediaUrl = variant.url;
      mediaText = await fetchText(fetchImpl, mediaUrl, signal);
    }

    var media = parseMedia(mediaText, mediaUrl);
    if (!media.segments.length) throw new Error('播放列表中没有视频分片');
    if (media.encrypted && media.key.method !== 'AES-128') {
      throw new Error('不支持的加密方式: ' + media.key.method);
    }

    var total = media.segments.length;
    var keyCache = {};
    async function getKeyBytes(k) {
      if (!keyCache[k.uri]) keyCache[k.uri] = await fetchBytes(fetchImpl, k.uri, signal);
      return keyCache[k.uri];
    }
    async function decryptIfNeeded(buf, seg) {
      if (!seg.key) return buf;
      var kb = await getKeyBytes(seg.key);
      var iv = seg.key.iv ? hexToBytes(seg.key.iv) : seqToIv(seg.seq);
      return await decryptAes128(buf, kb, iv);
    }

    /* ---- fMP4 (CMAF) 分片：直接拼接 ---- */
    if (media.isFmp4) {
      var parts = [];
      if (media.mapUrl) parts.push(await fetchSegment(fetchImpl, { url: media.mapUrl, range: media.mapRange }, signal));
      var segBytes = await mapLimit(media.segments, concurrency, async function (seg) {
        var buf = await fetchSegment(fetchImpl, seg, signal);
        return await decryptIfNeeded(buf, seg);
      }, function (done, totalN) {
        onProgress({ phase: 'segments', loaded: done, total: totalN, ratio: 0.05 + 0.9 * done / totalN });
      });
      for (var i2 = 0; i2 < segBytes.length; i2++) parts.push(segBytes[i2]);
      try { fixDuration(parts, media.duration); } catch (eFix1) { /* ignore */ }
      return {
        parts: parts,
        mime: 'video/mp4',
        ext: 'mp4',
        meta: { height: variant ? variant.height : 0, bandwidth: variant ? variant.bandwidth : 0, segments: total, duration: media.duration, fallback: false }
      };
    }

    /* ---- TS 分片：下载 + mux.js 转封装为 fMP4 ---- */
    if (!muxjs || !muxjs.mp4 || !muxjs.mp4.Transmuxer) {
      throw new Error('缺少 mux.js 转封装库');
    }

    var tsParts = [];
    var initSegment = null;
    var fallback = false;
    var base = 0;

    var pending = new Array(total).fill(null);
    var next = 0;
    var started = 0;
    function startMore() {
      while (started < total && started - next < concurrency) {
        (function (idx) {
          var pr = (async function () {
            var buf = await fetchSegment(fetchImpl, media.segments[idx], signal);
            return await decryptIfNeeded(buf, media.segments[idx]);
          })();
          pr.catch(function () { /* 避免未消费的 rejection 噪音 */ });
          pending[idx] = pr;
        })(started);
        started++;
      }
    }

    for (var i = 0; i < total; i++) {
      startMore();
      var buf = await pending[i];
      next = i + 1;

      if (!fallback) {
        try {
          var events = [];
          var transmuxer = new muxjs.mp4.Transmuxer({
            baseMediaDecodeTime: Math.round(base * 90000),
            remux: true
          });
          transmuxer.on('data', function (seg) { events.push(seg); });
          transmuxer.push(buf);
          transmuxer.flush();
          var got = false;
          for (var e = 0; e < events.length; e++) {
            var ev = events[e];
            if (ev.initSegment && ev.initSegment.byteLength && !initSegment) {
              initSegment = ev.initSegment;
            }
            if (ev.data && ev.data.byteLength) {
              tsParts.push(ev.data);
              got = true;
            }
          }
          if (!got || !initSegment) fallback = true;
        } catch (err) {
          fallback = true;
        }
      }
      if (fallback) {
        // 当前片与预取中的后续片保留给回退路径复用，避免重复下载
        pending[i] = Promise.resolve(buf);
      } else {
        pending[i] = null;
      }
      base += media.segments[i].duration || 0;
      onProgress({ phase: 'segments', loaded: i + 1, total: total, ratio: 0.05 + 0.85 * (i + 1) / total });
      if (fallback) break;
    }

    if (!fallback && initSegment && tsParts.length) {
      onProgress({ phase: 'merge', ratio: 0.95 });
      var mergedParts = [initSegment].concat(tsParts);
      try { fixDuration(mergedParts, base || media.duration); } catch (eFix2) { /* ignore */ }
      return {
        parts: mergedParts,
        mime: 'video/mp4',
        ext: 'mp4',
        meta: { height: variant ? variant.height : 0, bandwidth: variant ? variant.bandwidth : 0, segments: total, duration: media.duration, fallback: false }
      };
    }

    /* ---- 回退：原始 TS 分片拼接（HE-AAC / 转封装失败时） ---- */
    onProgress({ phase: 'fallback', ratio: 0.5 });
    var rawParts = await mapLimit(media.segments, concurrency, async function (seg, idx) {
      var reuse = pending[idx];
      if (reuse) {
        try {
          return await reuse;
        } finally {
          pending[idx] = null;
        }
      }
      var b = await fetchSegment(fetchImpl, seg, signal);
      return await decryptIfNeeded(b, seg);
    }, function (done, totalN) {
      onProgress({ phase: 'fallback', loaded: done, total: totalN, ratio: 0.5 + 0.45 * done / totalN });
    });
    return {
      parts: rawParts,
      mime: 'video/mp2t',
      ext: 'ts',
      meta: { height: variant ? variant.height : 0, bandwidth: variant ? variant.bandwidth : 0, segments: total, duration: media.duration, fallback: true }
    };
  }

  return {
    parseMaster: parseMaster,
    parseMedia: parseMedia,
    pickBest: pickBest,
    fixDuration: fixDuration,
    downloadAndMerge: downloadAndMerge
  };
});
