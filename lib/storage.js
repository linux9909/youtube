'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { redisTcpCommand } = require('./redisTcp');

const IS_VERCEL = Boolean(process.env.VERCEL || process.env.VERCEL_ENV);
const LOCAL_DATA_DIR = path.join(__dirname, '..', 'data');
const TMP_DATA_DIR = path.join('/tmp', 'youtube-watcher-data');

function findPrefixedEnv(suffixes) {
  for (const suffix of suffixes) {
    if (process.env[suffix]) return process.env[suffix];
  }
  for (const [key, val] of Object.entries(process.env)) {
    if (!val) continue;
    for (const suffix of suffixes) {
      if (key.endsWith(`_${suffix}`)) return val;
    }
  }
  return '';
}

const KV_URL = findPrefixedEnv(['KV_REST_API_URL', 'UPSTASH_REDIS_REST_URL']);
const KV_TOKEN = findPrefixedEnv(['KV_REST_API_TOKEN', 'UPSTASH_REDIS_REST_TOKEN']);
const HAS_KV_REST = Boolean(KV_URL && KV_TOKEN);

const REDIS_TCP_URL = findPrefixedEnv(['REDIS_URL', 'KV_URL']);
const HAS_REDIS_TCP = Boolean(
  !HAS_KV_REST && /^rediss?:\/\//i.test(REDIS_TCP_URL)
);

const BLOB_TOKEN = findPrefixedEnv(['BLOB_READ_WRITE_TOKEN']);
const HAS_BLOB = Boolean(!HAS_KV_REST && !HAS_REDIS_TCP && BLOB_TOKEN);

const DATA_DIR = IS_VERCEL ? TMP_DATA_DIR : LOCAL_DATA_DIR;
const HISTORY_DIR = path.join(DATA_DIR, 'history');
const VIDEOS_FILE = path.join(DATA_DIR, 'videos.json');

const KV_VIDEOS_KEY = 'ytw:videos';
const kvHistoryKey = (videoId) => `ytw:history:${videoId}`;

const BLOB_PREFIX = 'youtube-watcher';
const BLOB_VIDEOS_PATH = `${BLOB_PREFIX}/videos.json`;
const blobHistoryPath = (videoId) => `${BLOB_PREFIX}/history/${videoId}.json`;

// Write-through warm cache for Vercel Blob (avoids edge CDN propagation delay on warm lambdas)
const blobMemoryCache = new Map();

// Lightweight in-process promise queue to serialize writes cleanly
let writeQueue = Promise.resolve();
function enqueueWrite(task) {
  const run = writeQueue.then(task, task);
  writeQueue = run.catch(() => {});
  return run;
}

function getStorageMode() {
  if (HAS_KV_REST) {
    return {
      mode: 'vercel-kv',
      persistent: true,
      label: 'Vercel KV / Upstash Redis (Persistent)'
    };
  }
  if (HAS_REDIS_TCP) {
    return {
      mode: 'vercel-redis',
      persistent: true,
      label: 'Redis Cloud Storage (Persistent)'
    };
  }
  if (HAS_BLOB) {
    return {
      mode: 'vercel-blob',
      persistent: true,
      label: 'Vercel Blob JSON Storage (Persistent)'
    };
  }
  if (IS_VERCEL) {
    return {
      mode: 'vercel-tmp',
      persistent: false,
      label: 'Temporary /tmp (Connect Vercel Blob or Redis in Vercel Storage)'
    };
  }
  return {
    mode: 'local-disk',
    persistent: true,
    label: 'Local JSON (data/history/*.json)'
  };
}

async function kvRestCommand(args) {
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(KV_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${KV_TOKEN}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(args),
        signal: AbortSignal.timeout(10000)
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        const err = new Error(`KV REST HTTP ${res.status}: ${errText || res.statusText}`);
        if (res.status >= 500 && attempt === 0) {
          lastErr = err;
          await new Promise((r) => setTimeout(r, 300));
          continue;
        }
        throw err;
      }
      const data = await res.json();
      if (data.error) {
        throw new Error(`KV Error: ${data.error}`);
      }
      return data.result;
    } catch (err) {
      lastErr = err;
      if (attempt === 0 && !String(err.message).startsWith('KV Error:')) {
        await new Promise((r) => setTimeout(r, 300));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

async function blobList(prefix = BLOB_PREFIX) {
  const res = await fetch(
    `https://blob.vercel-storage.com/?prefix=${encodeURIComponent(prefix)}&limit=500`,
    {
      headers: {
        Authorization: `Bearer ${BLOB_TOKEN}`,
        'x-api-version': '13'
      },
      cache: 'no-store',
      signal: AbortSignal.timeout(10000)
    }
  );
  if (!res.ok) {
    throw new Error(`Vercel Blob list HTTP ${res.status}`);
  }
  const data = await res.json();
  return Array.isArray(data.blobs) ? data.blobs : [];
}

async function blobReadJson(pathname, fallback) {
  if (blobMemoryCache.has(pathname)) {
    return structuredClone(blobMemoryCache.get(pathname));
  }

  const blobs = await blobList(pathname);
  const match = blobs.find((b) => b.pathname === pathname);
  if (!match) return fallback;

  const sep = match.url.includes('?') ? '&' : '?';
  const res = await fetch(`${match.url}${sep}t=${Date.now()}`, {
    cache: 'no-store',
    signal: AbortSignal.timeout(10000)
  });
  if (!res.ok) return fallback;
  const json = await res.json();
  blobMemoryCache.set(pathname, json);
  return structuredClone(json);
}

async function blobWriteJson(pathname, data) {
  const res = await fetch(`https://blob.vercel-storage.com/${pathname}`, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${BLOB_TOKEN}`,
      'x-api-version': '13',
      'x-content-type': 'application/json',
      'x-add-random-suffix': '0',
      'x-allow-overwrite': '1',
      'x-cache-control-max-age': '0'
    },
    body: JSON.stringify(data, null, 2),
    signal: AbortSignal.timeout(10000)
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Vercel Blob write HTTP ${res.status}: ${errText || res.statusText}`);
  }
  blobMemoryCache.set(pathname, structuredClone(data));
}

async function blobDelete(pathname) {
  blobMemoryCache.delete(pathname);
  const blobs = await blobList(pathname);
  const urls = blobs.filter((b) => b.pathname === pathname).map((b) => b.url);
  if (urls.length === 0) return;

  await fetch('https://blob.vercel-storage.com/delete', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${BLOB_TOKEN}`,
      'x-api-version': '13',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ urls }),
    signal: AbortSignal.timeout(10000)
  });
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function getTimeKeys(date = new Date()) {
  const year = date.getFullYear();
  const month = pad2(date.getMonth() + 1);
  const day = pad2(date.getDate());
  const hour = pad2(date.getHours());
  const dateKey = `${year}-${month}-${day}`;
  const hourKey = `${dateKey}T${hour}:00`;
  return { dateKey, hourKey, iso: date.toISOString() };
}

async function ensureDirs() {
  if (HAS_KV_REST || HAS_REDIS_TCP || HAS_BLOB) return;
  await fs.mkdir(HISTORY_DIR, { recursive: true });
}

async function readJsonSafe(filePath, fallback, remoteKey = null, blobPath = null) {
  if (HAS_KV_REST && remoteKey) {
    const raw = await kvRestCommand(['GET', remoteKey]);
    if (!raw) return fallback;
    return typeof raw === 'string' ? JSON.parse(raw) : raw;
  }
  if (HAS_REDIS_TCP && remoteKey) {
    const raw = await redisTcpCommand(REDIS_TCP_URL, ['GET', remoteKey]);
    if (!raw) return fallback;
    return typeof raw === 'string' ? JSON.parse(raw) : raw;
  }
  if (HAS_BLOB && blobPath) {
    return blobReadJson(blobPath, fallback);
  }

  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw err;
  }
}

async function writeJsonAtomic(filePath, data, remoteKey = null, blobPath = null) {
  if (HAS_KV_REST && remoteKey) {
    await kvRestCommand(['SET', remoteKey, JSON.stringify(data)]);
    return;
  }
  if (HAS_REDIS_TCP && remoteKey) {
    await redisTcpCommand(REDIS_TCP_URL, ['SET', remoteKey, JSON.stringify(data)]);
    return;
  }
  if (HAS_BLOB && blobPath) {
    await blobWriteJson(blobPath, data);
    return;
  }

  await ensureDirs();
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  await fs.rename(tmpPath, filePath);
}

async function hasVideosFile() {
  if (HAS_KV_REST) {
    const raw = await kvRestCommand(['GET', KV_VIDEOS_KEY]);
    return raw !== null && raw !== undefined;
  }
  if (HAS_REDIS_TCP) {
    const raw = await redisTcpCommand(REDIS_TCP_URL, ['GET', KV_VIDEOS_KEY]);
    return raw !== null && raw !== undefined;
  }
  if (HAS_BLOB) {
    if (blobMemoryCache.has(BLOB_VIDEOS_PATH)) return true;
    const blobs = await blobList(BLOB_VIDEOS_PATH);
    return blobs.some((b) => b.pathname === BLOB_VIDEOS_PATH);
  }

  try {
    await fs.access(VIDEOS_FILE);
    return true;
  } catch {
    return false;
  }
}

async function getAllVideos() {
  const store = await readJsonSafe(VIDEOS_FILE, { videos: [] }, KV_VIDEOS_KEY, BLOB_VIDEOS_PATH);
  return Array.isArray(store.videos) ? store.videos : [];
}

async function getVideoHistory(videoId) {
  const filePath = path.join(HISTORY_DIR, `${videoId}.json`);
  return readJsonSafe(filePath, null, kvHistoryKey(videoId), blobHistoryPath(videoId));
}

function computeDailyMap(hourly) {
  const daily = {};
  let prevDayEndViews = null;

  for (const entry of hourly) {
    const dKey = entry.dateKey;
    if (!daily[dKey]) {
      daily[dKey] = {
        date: dKey,
        firstViews: entry.views,
        previousDayEndViews: prevDayEndViews,
        endViews: entry.views,
        minViews: entry.views,
        maxViews: entry.views,
        dailyGain: 0,
        hourlyCount: 0,
        lastUpdatedAt: entry.updatedAt || entry.timestamp
      };
    }

    const day = daily[dKey];
    day.endViews = entry.views;
    day.minViews = Math.min(day.minViews, entry.views);
    day.maxViews = Math.max(day.maxViews, entry.views);
    day.hourlyCount += 1;
    day.lastUpdatedAt = entry.updatedAt || entry.timestamp;

    const baseline = day.previousDayEndViews !== null ? day.previousDayEndViews : day.firstViews;
    day.dailyGain = day.endViews - baseline;
  }

  const sortedDates = Object.keys(daily).sort();
  let runningPrevEnd = null;
  for (const dKey of sortedDates) {
    const day = daily[dKey];
    day.previousDayEndViews = runningPrevEnd;
    const baseline = runningPrevEnd !== null ? runningPrevEnd : day.firstViews;
    day.dailyGain = day.endViews - baseline;
    runningPrevEnd = day.endViews;
  }

  return daily;
}

function rebuildHourlyDeltas(hourly) {
  const sorted = [...hourly].sort((a, b) => a.hourKey.localeCompare(b.hourKey));
  for (let i = 0; i < sorted.length; i++) {
    const cur = sorted[i];
    const prev = i > 0 ? sorted[i - 1] : null;
    cur.deltaFromPrev = prev ? cur.views - prev.views : 0;
    cur.hoursSincePrev = prev
      ? Math.max(1, Math.round((new Date(cur.timestamp) - new Date(prev.timestamp)) / 3600000))
      : 0;
    cur.ratePerHour =
      cur.hoursSincePrev > 0 ? Number((cur.deltaFromPrev / cur.hoursSincePrev).toFixed(2)) : 0;
  }
  return sorted;
}

function buildSummaryRecord(liveData, history, existing, originalUrl, liveDiff) {
  const hourly = history.hourly || [];
  const latestHour = hourly[hourly.length - 1];
  const { dateKey } = getTimeKeys(new Date(latestHour?.updatedAt || liveData.lastFetchedAt || Date.now()));
  const todaySummary = history.daily?.[dateKey];
  const initialViews = hourly[0]?.views ?? liveData.views;
  const currentViews = liveData.views ?? latestHour?.views ?? 0;

  return {
    videoId: liveData.videoId,
    originalUrl: originalUrl || existing?.originalUrl || liveData.canonicalUrl,
    canonicalUrl: liveData.canonicalUrl,
    title: liveData.title,
    author: liveData.author,
    thumbnail: liveData.thumbnail,
    fallbackThumbnail: liveData.fallbackThumbnail,
    durationSeconds: liveData.durationSeconds,
    publishedAt: liveData.publishedAt,
    isLive: liveData.isLive,
    addedAt: existing?.addedAt || history.createdAt || new Date().toISOString(),
    lastFetchedAt: liveData.fetchedAt || latestHour?.updatedAt || new Date().toISOString(),
    initialViews,
    previousFetchViews: existing?.latestViews ?? currentViews,
    latestViews: currentViews,
    liveDiff,
    hourlyDelta: latestHour?.deltaFromPrev ?? 0,
    hourlyRate: latestHour?.ratePerHour ?? 0,
    dailyGain: todaySummary?.dailyGain ?? 0,
    totalTrackedGain: currentViews - initialViews,
    snapshotsCount: hourly.length,
    daysTracked: Object.keys(history.daily || {}).length
  };
}

function recordSnapshot(liveData, originalUrl = null, source = 'manual') {
  return enqueueWrite(async () => {
    await ensureDirs();

    const now = liveData.fetchedAt ? new Date(liveData.fetchedAt) : new Date();
    const { dateKey, hourKey, iso } = getTimeKeys(now);
    const historyPath = path.join(HISTORY_DIR, `${liveData.videoId}.json`);
    const histKey = kvHistoryKey(liveData.videoId);
    const histBlob = blobHistoryPath(liveData.videoId);

    let history = await readJsonSafe(historyPath, null, histKey, histBlob);
    if (!history) {
      history = {
        videoId: liveData.videoId,
        title: liveData.title,
        author: liveData.author,
        canonicalUrl: liveData.canonicalUrl,
        originalUrl: originalUrl || liveData.canonicalUrl,
        createdAt: iso,
        updatedAt: iso,
        hourly: [],
        daily: {}
      };
    } else {
      history.title = liveData.title;
      history.author = liveData.author;
      history.canonicalUrl = liveData.canonicalUrl;
      if (originalUrl && !history.originalUrl) {
        history.originalUrl = originalUrl;
      }
      history.updatedAt = iso;
    }

    const hourly = Array.isArray(history.hourly) ? history.hourly : [];
    const lastEntry = hourly[hourly.length - 1] || null;
    const previousStoredViews = lastEntry ? lastEntry.views : null;

    if (lastEntry && lastEntry.hourKey === hourKey) {
      const prevHourEntry = hourly.length >= 2 ? hourly[hourly.length - 2] : null;
      const deltaFromPrev = prevHourEntry ? liveData.views - prevHourEntry.views : 0;
      const hoursSincePrev = prevHourEntry
        ? Math.max(1, Math.round((new Date(iso) - new Date(prevHourEntry.timestamp)) / 3600000))
        : 0;

      lastEntry.views = liveData.views;
      lastEntry.updatedAt = iso;
      lastEntry.minViews = Math.min(lastEntry.minViews ?? liveData.views, liveData.views);
      lastEntry.maxViews = Math.max(lastEntry.maxViews ?? liveData.views, liveData.views);
      lastEntry.deltaFromPrev = deltaFromPrev;
      lastEntry.hoursSincePrev = hoursSincePrev;
      lastEntry.ratePerHour =
        hoursSincePrev > 0 ? Number((deltaFromPrev / hoursSincePrev).toFixed(2)) : 0;
      lastEntry.fetchesInHour = (lastEntry.fetchesInHour || 1) + 1;
      lastEntry.lastSource = source;
    } else {
      const deltaFromPrev = lastEntry ? liveData.views - lastEntry.views : 0;
      const hoursSincePrev = lastEntry
        ? Math.max(1, Math.round((new Date(iso) - new Date(lastEntry.timestamp)) / 3600000))
        : 0;

      hourly.push({
        hourKey,
        dateKey,
        timestamp: iso,
        updatedAt: iso,
        views: liveData.views,
        minViews: liveData.views,
        maxViews: liveData.views,
        deltaFromPrev,
        hoursSincePrev,
        ratePerHour:
          hoursSincePrev > 0 ? Number((deltaFromPrev / hoursSincePrev).toFixed(2)) : 0,
        fetchesInHour: 1,
        lastSource: source
      });
    }

    history.hourly = hourly;
    history.daily = computeDailyMap(hourly);
    await writeJsonAtomic(historyPath, history, histKey, histBlob);

    const store = await readJsonSafe(
      VIDEOS_FILE,
      { videos: [] },
      KV_VIDEOS_KEY,
      BLOB_VIDEOS_PATH
    );
    const videos = Array.isArray(store.videos) ? store.videos : [];
    const idx = videos.findIndex((v) => v.videoId === liveData.videoId);
    const existing = idx !== -1 ? videos[idx] : null;
    const liveDiff =
      existing && typeof existing.latestViews === 'number'
        ? liveData.views - existing.latestViews
        : previousStoredViews !== null
          ? liveData.views - previousStoredViews
          : 0;

    const record = buildSummaryRecord(liveData, history, existing, originalUrl, liveDiff);
    if (idx !== -1) {
      videos[idx] = record;
    } else {
      videos.unshift(record);
    }

    await writeJsonAtomic(
      VIDEOS_FILE,
      { updatedAt: iso, videos },
      KV_VIDEOS_KEY,
      BLOB_VIDEOS_PATH
    );
    return { video: record, history, liveDiff };
  });
}

/**
 * Merges backed-up hourly JSON history from the browser without losing existing server snapshots.
 */
function restoreFromBackup(backup = {}) {
  return enqueueWrite(async () => {
    await ensureDirs();

    const backupVideos = Array.isArray(backup.videos) ? backup.videos : [];
    const backupHistories = backup.histories && typeof backup.histories === 'object' ? backup.histories : {};

    const store = await readJsonSafe(
      VIDEOS_FILE,
      { videos: [] },
      KV_VIDEOS_KEY,
      BLOB_VIDEOS_PATH
    );
    const videos = Array.isArray(store.videos) ? store.videos : [];
    let restoredCount = 0;

    for (const [videoId, bHistory] of Object.entries(backupHistories)) {
      if (!videoId || !Array.isArray(bHistory?.hourly) || bHistory.hourly.length === 0) continue;

      const historyPath = path.join(HISTORY_DIR, `${videoId}.json`);
      const histKey = kvHistoryKey(videoId);
      const histBlob = blobHistoryPath(videoId);
      const existingHistory = await readJsonSafe(historyPath, null, histKey, histBlob);

      const byHour = new Map();
      for (const h of bHistory.hourly) {
        if (h?.hourKey && Number.isFinite(h.views)) byHour.set(h.hourKey, h);
      }
      if (existingHistory && Array.isArray(existingHistory.hourly)) {
        for (const h of existingHistory.hourly) {
          if (h?.hourKey && Number.isFinite(h.views)) byHour.set(h.hourKey, h);
        }
      }

      const mergedHourly = rebuildHourlyDeltas(Array.from(byHour.values()));
      const mergedDaily = computeDailyMap(mergedHourly);

      if (
        existingHistory &&
        Array.isArray(existingHistory.hourly) &&
        mergedHourly.length <= existingHistory.hourly.length
      ) {
        continue;
      }

      const bVideo = backupVideos.find((v) => v.videoId === videoId) || {};
      const mergedHistory = {
        videoId,
        title: existingHistory?.title || bHistory.title || bVideo.title || `Video ${videoId}`,
        author: existingHistory?.author || bHistory.author || bVideo.author || 'Unknown Channel',
        canonicalUrl:
          existingHistory?.canonicalUrl ||
          bHistory.canonicalUrl ||
          `https://www.youtube.com/watch?v=${videoId}`,
        originalUrl:
          existingHistory?.originalUrl ||
          bHistory.originalUrl ||
          bVideo.originalUrl ||
          `https://www.youtube.com/watch?v=${videoId}`,
        createdAt: existingHistory?.createdAt || bHistory.createdAt || mergedHourly[0].timestamp,
        updatedAt: mergedHourly[mergedHourly.length - 1].updatedAt || new Date().toISOString(),
        hourly: mergedHourly,
        daily: mergedDaily
      };

      await writeJsonAtomic(historyPath, mergedHistory, histKey, histBlob);

      const idx = videos.findIndex((v) => v.videoId === videoId);
      const existingVid = idx !== -1 ? videos[idx] : null;
      const latestPt = mergedHourly[mergedHourly.length - 1];
      const liveLike = {
        videoId,
        canonicalUrl: mergedHistory.canonicalUrl,
        title: mergedHistory.title,
        author: mergedHistory.author,
        views: existingVid?.latestViews ?? latestPt.views,
        thumbnail:
          existingVid?.thumbnail ||
          bVideo.thumbnail ||
          `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
        fallbackThumbnail: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
        durationSeconds: existingVid?.durationSeconds ?? bVideo.durationSeconds ?? null,
        publishedAt: existingVid?.publishedAt ?? bVideo.publishedAt ?? null,
        isLive: Boolean(existingVid?.isLive ?? bVideo.isLive),
        fetchedAt: existingVid?.lastFetchedAt || latestPt.updatedAt
      };
      const updatedRecord = buildSummaryRecord(
        liveLike,
        mergedHistory,
        existingVid || bVideo,
        mergedHistory.originalUrl,
        existingVid?.liveDiff ?? 0
      );
      if (idx !== -1) videos[idx] = updatedRecord;
      else videos.push(updatedRecord);
      restoredCount++;
    }

    if (restoredCount > 0) {
      await writeJsonAtomic(
        VIDEOS_FILE,
        { updatedAt: new Date().toISOString(), videos },
        KV_VIDEOS_KEY,
        BLOB_VIDEOS_PATH
      );
    }

    return { restoredCount };
  });
}

function removeVideo(videoId, deleteHistory = true) {
  return enqueueWrite(async () => {
    const store = await readJsonSafe(
      VIDEOS_FILE,
      { videos: [] },
      KV_VIDEOS_KEY,
      BLOB_VIDEOS_PATH
    );
    const videos = Array.isArray(store.videos) ? store.videos : [];
    const filtered = videos.filter((v) => v.videoId !== videoId);
    const removed = filtered.length !== videos.length;

    if (removed) {
      await writeJsonAtomic(
        VIDEOS_FILE,
        { updatedAt: new Date().toISOString(), videos: filtered },
        KV_VIDEOS_KEY,
        BLOB_VIDEOS_PATH
      );
    }

    if (deleteHistory) {
      if (HAS_KV_REST) {
        await kvRestCommand(['DEL', kvHistoryKey(videoId)]);
      } else if (HAS_REDIS_TCP) {
        await redisTcpCommand(REDIS_TCP_URL, ['DEL', kvHistoryKey(videoId)]);
      } else if (HAS_BLOB) {
        await blobDelete(blobHistoryPath(videoId));
      } else {
        const historyPath = path.join(HISTORY_DIR, `${videoId}.json`);
        await fs.rm(historyPath, { force: true });
      }
    }

    return removed;
  });
}

async function getStorageFootprint() {
  if (HAS_KV_REST || HAS_REDIS_TCP || HAS_BLOB) {
    const videos = await getAllVideos();
    let totalBytes = Buffer.byteLength(JSON.stringify(videos), 'utf8');
    for (const v of videos) {
      const h = await getVideoHistory(v.videoId);
      if (h) totalBytes += Buffer.byteLength(JSON.stringify(h), 'utf8');
    }
    return { totalBytes, fileCount: videos.length + 1 };
  }

  let totalBytes = 0;
  let fileCount = 0;

  try {
    const vStat = await fs.stat(VIDEOS_FILE);
    totalBytes += vStat.size;
    fileCount += 1;
  } catch {
    // ignore if missing
  }

  try {
    const entries = await fs.readdir(HISTORY_DIR);
    for (const name of entries) {
      if (!name.endsWith('.json')) continue;
      const st = await fs.stat(path.join(HISTORY_DIR, name));
      totalBytes += st.size;
      fileCount += 1;
    }
  } catch {
    // ignore if missing
  }

  return { totalBytes, fileCount };
}

async function exportAllData() {
  const videos = await getAllVideos();
  const histories = {};
  for (const v of videos) {
    histories[v.videoId] = await getVideoHistory(v.videoId);
  }
  return {
    exportedAt: new Date().toISOString(),
    storageMode: getStorageMode(),
    videosCount: videos.length,
    videos,
    histories
  };
}

module.exports = {
  DATA_DIR,
  HISTORY_DIR,
  getStorageMode,
  getTimeKeys,
  hasVideosFile,
  getAllVideos,
  getVideoHistory,
  recordSnapshot,
  restoreFromBackup,
  removeVideo,
  getStorageFootprint,
  exportAllData
};
