/**
 * 图片本地缓存
 *
 * 分两个独立仓库，互不挤占：
 * - thumb：列表首图（约 26KB/张），300 张 / 30MB / 30 天
 * - orig ：全屏预览原图（约 2–4MB/张），20 张 / 60MB / 7 天
 *
 * 微信本地用户文件 + 本地缓存文件合计上限 200MB，两档合计最多 90MB。
 * 三个上限（数量 / 体积 / 时间）任意一个触发，就按“最久未使用”删到上限的 80%。
 *
 * 注意：微信的 <image> 自带 HTTP 缓存、wx.downloadFile 的临时文件都没有
 * “留存时长 / 最大数量”参数，过期和上限只能靠这里的索引自己管。
 */

const fs = wx.getFileSystemManager
  ? wx.getFileSystemManager()
  : null;

const CACHE_ROOT = `${wx.env.USER_DATA_PATH}/img-cache-v1`;
const THUMB_INDEX_KEY = 'imgCacheIndexV1';
const ORIG_INDEX_KEY = 'imgOrigCacheIndexV1';

const THUMB_LIMITS = {
  dir: `${CACHE_ROOT}/thumb`,
  indexKey: THUMB_INDEX_KEY,
  maxCount: 300,
  maxBytes: 30 * 1024 * 1024,
  maxAge: 30 * 24 * 60 * 60 * 1000
};

const ORIG_LIMITS = {
  dir: `${CACHE_ROOT}/orig`,
  indexKey: ORIG_INDEX_KEY,
  maxCount: 20,
  maxBytes: 60 * 1024 * 1024,
  maxAge: 7 * 24 * 60 * 60 * 1000
};

const TRIM_RATIO = 0.8;

function now() {
  return Date.now();
}

/** 简单稳定哈希，够用来做文件名 */
function hashUrl(url) {
  let h = 5381;
  for (let i = 0; i < url.length; i += 1) {
    h = ((h << 5) + h + url.charCodeAt(i)) | 0;
  }
  return (h >>> 0).toString(36);
}

function extOf(url) {
  const m = /\.(jpg|jpeg|png|webp)(?:$|\?)/i.exec(url);
  return m ? m[1].toLowerCase().replace('jpeg', 'jpg') : 'jpg';
}

function createStore(limits, fetcher) {
  const {
    dir, indexKey, maxCount, maxBytes, maxAge
  } = limits;

  let index = null; // { [url]: { file, size, at, last } }
  let dirty = false;
  let flushTimer = null;
  const pending = {};

  function ensureDir() {
    if (!fs) return false;
    try {
      fs.accessSync(dir);
    } catch (err) {
      try {
        // 小程序 API 是 mkdirSync(dirPath, recursive)；Node 环境只认 options 对象
        try {
          fs.mkdirSync(dir, true);
        } catch (inner) {
          fs.mkdirSync(dir, { recursive: true });
        }
      } catch (e) {
        console.warn('[image-cache] 创建缓存目录失败', e);
        return false;
      }
    }
    return true;
  }

  function loadIndex() {
    if (index) return index;
    let stored = null;
    try {
      stored = wx.getStorageSync(indexKey);
    } catch (err) {
      stored = null;
    }
    index = stored && typeof stored === 'object' && stored.items ? stored : { items: {} };
    if (!index.items) index.items = {};
    return index;
  }

  function flush() {
    if (!dirty || !index) return;
    dirty = false;
    try {
      wx.setStorageSync(indexKey, index);
    } catch (err) {
      console.warn('[image-cache] 写入索引失败', err);
    }
  }

  function scheduleFlush() {
    dirty = true;
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flush();
    }, 1200);
  }

  function removeEntry(url) {
    const item = index && index.items[url];
    if (!item) return;
    try {
      fs.unlinkSync(item.file);
    } catch (err) {
      // 文件可能已被系统清理，忽略
    }
    delete index.items[url];
    dirty = true;
  }

  function totalBytes() {
    return Object.keys(index.items).reduce((sum, k) => sum + (index.items[k].size || 0), 0);
  }

  function trim() {
    if (!ensureDir()) return;
    loadIndex();
    const t = now();
    Object.keys(index.items).forEach((url) => {
      if (t - (index.items[url].last || 0) > maxAge) removeEntry(url);
    });

    const keys = Object.keys(index.items);
    let count = keys.length;
    let bytes = totalBytes();
    if (count <= maxCount && bytes <= maxBytes) {
      if (dirty) scheduleFlush();
      return;
    }

    keys
      .sort((a, b) => (index.items[a].last || 0) - (index.items[b].last || 0))
      .forEach((url) => {
        if (count <= maxCount * TRIM_RATIO && bytes <= maxBytes * TRIM_RATIO) return;
        const size = index.items[url].size || 0;
        removeEntry(url);
        count -= 1;
        bytes -= size;
      });
    scheduleFlush();
  }

  /** 读缓存：命中返回本地绝对路径，未命中返回空串 */
  function get(src) {
    if (!src || !/^https?:\/\//i.test(src) || !fs) return '';
    loadIndex();
    const item = index.items[src];
    if (!item) return '';
    if (now() - (item.last || 0) > maxAge) {
      removeEntry(src);
      scheduleFlush();
      return '';
    }
    try {
      fs.accessSync(item.file);
    } catch (err) {
      removeEntry(src);
      scheduleFlush();
      return '';
    }
    item.last = now();
    scheduleFlush();
    return item.file;
  }

  function writeFromTemp(src, tempPath) {
    if (!ensureDir()) return '';
    loadIndex();
    let size = 0;
    try {
      size = (fs.statSync(tempPath) || {}).size || 0;
    } catch (err) {
      size = 0;
    }
    if (!size) return '';

    const file = `${dir}/${hashUrl(src)}.${extOf(src)}`;
    try {
      fs.copyFileSync(tempPath, file);
    } catch (err) {
      console.warn('[image-cache] 复制文件失败', err);
      return '';
    }
    index.items[src] = {
      file, size, at: now(), last: now()
    };
    dirty = true;
    scheduleFlush();
    trim();
    return file;
  }

  /** 后台预热：把远端图片落到本地文件，返回本地路径（失败为空串） */
  function prefetch(src) {
    if (!src || !/^https?:\/\//i.test(src) || !fs) return Promise.resolve('');
    const hit = get(src);
    if (hit) return Promise.resolve(hit);
    if (pending[src]) return pending[src];

    pending[src] = new Promise((resolve) => {
      fetcher(
        src,
        (tempPath) => resolve(writeFromTemp(src, tempPath)),
        (err) => {
          console.warn('[image-cache] 预热失败', src, err && (err.errMsg || err.message));
          resolve('');
        }
      );
    }).then((local) => {
      delete pending[src];
      return local;
    });
    return pending[src];
  }

  function init() {
    if (!fs) return;
    ensureDir();
    loadIndex();
    trim();
    flush();
  }

  function stats() {
    loadIndex();
    return {
      count: Object.keys(index.items).length,
      bytes: totalBytes(),
      maxCount,
      maxBytes,
      maxAgeDays: maxAge / 86400000
    };
  }

  return {
    init, get, prefetch, trim, stats
  };
}

/* ---------- 列表首图：小图，用 getImageInfo 取临时文件 ---------- */
const thumbStore = createStore(THUMB_LIMITS, (src, onOk, onFail) => {
  wx.getImageInfo({
    src,
    success: (res) => onOk(res.path),
    fail: onFail
  });
});

/* ---------- 全屏预览：原图，用 downloadFile 直接拉原文件 ---------- */
const origStore = createStore(ORIG_LIMITS, (src, onOk, onFail) => {
  wx.downloadFile({
    url: src,
    success: (res) => {
      if (res.statusCode === 200 && res.tempFilePath) onOk(res.tempFilePath);
      else onFail({ errMsg: `downloadFile status ${res.statusCode}` });
    },
    fail: onFail
  });
});

module.exports = {
  init() {
    thumbStore.init();
    origStore.init();
  },
  get: thumbStore.get,
  prefetch: thumbStore.prefetch,
  trim: thumbStore.trim,
  stats: thumbStore.stats,
  // 原图预览缓存
  getOriginal: origStore.get,
  prefetchOriginal: origStore.prefetch,
  trimOriginal: origStore.trim,
  statsOriginal: origStore.stats
};
