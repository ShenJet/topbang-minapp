/**
 * 列表首图本地缓存
 *
 * 背景：车源列表每次进页面都要从 COS 拉几十张首图，虽然有 HTTP 缓存，
 * 但换网络/清缓存后仍会重复下载。这里把缩略图落到小程序本地文件系统，
 * 下次直接读本地路径，既不占下载流量，也不依赖网络。
 *
 * 策略（只缓存列表缩略图 thumb，约 20–40KB/张）：
 * - 最多 300 个文件
 * - 最多 30MB
 * - 30 天未访问自动清理
 * 三个上限任意一个触发，就按“最久未使用”删到上限的 80%。
 *
 * 注意：微信的 <image> 自带 HTTP 缓存和 wx.downloadFile 的临时文件都没有
 * “留存时长/数量”参数，缓存过期只能靠这里的索引自己管。
 */

const fs = wx.getFileSystemManager
  ? wx.getFileSystemManager()
  : null;

const CACHE_DIR = `${wx.env.USER_DATA_PATH}/img-cache-v1`;
const INDEX_KEY = 'imgCacheIndexV1';

const MAX_COUNT = 300;
const MAX_BYTES = 30 * 1024 * 1024;
const MAX_AGE = 30 * 24 * 60 * 60 * 1000;
const TRIM_RATIO = 0.8;

let index = null; // { [url]: { file, size, at, last } }
let dirty = false;
let flushTimer = null;
const pending = {};

function now() {
  return Date.now();
}

function ensureDir() {
  if (!fs) return false;
  try {
    fs.accessSync(CACHE_DIR);
  } catch (err) {
    try {
      fs.mkdirSync(CACHE_DIR, true);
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
    stored = wx.getStorageSync(INDEX_KEY);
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
    wx.setStorageSync(INDEX_KEY, index);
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

function countEntries() {
  return Object.keys(index.items).length;
}

function totalBytes() {
  return Object.keys(index.items).reduce((sum, k) => sum + (index.items[k].size || 0), 0);
}

/** 按时间/数量/体积清理，启动和每次新增后调用 */
function trim() {
  if (!ensureDir()) return;
  loadIndex();
  const t = now();
  Object.keys(index.items).forEach((url) => {
    if (t - (index.items[url].last || 0) > MAX_AGE) removeEntry(url);
  });

  const keys = Object.keys(index.items);
  let count = keys.length;
  let bytes = totalBytes();
  if (count <= MAX_COUNT && bytes <= MAX_BYTES) {
    if (dirty) scheduleFlush();
    return;
  }

  keys
    .sort((a, b) => (index.items[a].last || 0) - (index.items[b].last || 0))
    .forEach((url) => {
      if (count <= MAX_COUNT * TRIM_RATIO && bytes <= MAX_BYTES * TRIM_RATIO) return;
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
  if (now() - (item.last || 0) > MAX_AGE) {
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

  const file = `${CACHE_DIR}/${hashUrl(src)}.${extOf(src)}`;
  try {
    fs.copyFileSync(tempPath, file);
  } catch (err) {
    console.warn('[image-cache] 复制文件失败', err);
    return '';
  }
  index.items[src] = { file, size, at: now(), last: now() };
  dirty = true;
  scheduleFlush();
  trim();
  return file;
}

/**
 * 后台预热：把远端图片落到本地。
 * 用 wx.getImageInfo 拿临时文件；调用方不需要等结果。
 */
function prefetch(src) {
  if (!src || !/^https?:\/\//i.test(src) || !fs) return Promise.resolve('');
  const hit = get(src);
  if (hit) return Promise.resolve(hit);
  if (pending[src]) return pending[src];

  pending[src] = new Promise((resolve) => {
    wx.getImageInfo({
      src,
      success(res) {
        const local = writeFromTemp(src, res.path);
        resolve(local);
      },
      fail(err) {
        console.warn('[image-cache] 预热失败', src, err && err.errMsg);
        resolve('');
      },
      complete() {
        delete pending[src];
      }
    });
  });
  return pending[src];
}

/** 启动时调用：创建目录 + 清一次过期/超量 */
function init() {
  if (!fs) return;
  ensureDir();
  loadIndex();
  trim();
  flush();
}

module.exports = {
  init,
  get,
  prefetch,
  trim,
  stats() {
    loadIndex();
    return {
      count: countEntries(),
      bytes: totalBytes(),
      maxCount: MAX_COUNT,
      maxBytes: MAX_BYTES,
      maxAgeDays: MAX_AGE / 86400000
    };
  }
};
