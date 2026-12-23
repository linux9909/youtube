'use strict';

const os = require('node:os');

const { resolveShortLinks, extractVideoId, fetchVideoLive } = require('./youtube');
const {
  getStorageMode,
  hasVideosFile,
  getAllVideos,
  getVideoHistory,
  recordSnapshot,
  restoreFromBackup,
  removeVideo,
  getStorageFootprint,
  exportAllData
} = require('./storage');
const { buildVideoAnalytics, buildOverviewMetrics } = require('./analytics');
const { collectAllVideos } = require('./collector');

const SEED_URLS = [
  'https://youtu.be/vBk5QPlcLzs?si=qohasTVsgtGNSN2k',
  'https://youtu.be/vvHv9vL9ocg?si=YprDm1cRmUB-Rzqy'
];

let seedPromise = null;

function getLanUrls(port = 3000) {
  if (process.env.VERCEL || process.env.VERCEL_ENV) return [];
  const urls = [];
  const ifaces = os.networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    for (const info of entries || []) {
      if (info.family === 'IPv4' && !info.internal) {
        urls.push(`http://${info.address}:${port}`);
      }
    }
  }
  return urls;
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(body);
}

function sendError(res, statusCode, message) {
  sendJson(res, statusCode, { error: message });
}

async function readJsonBody(req, maxBytes = 256 * 1024) {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
      return req.body;
    }
    if (typeof req.body === 'string') {
      return req.body ? JSON.parse(req.body) : {};
    }
  }

  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

async function seedInitialVideosIfNeeded() {
  if (await hasVideosFile()) return;
  for (const url of SEED_URLS) {
    const videoId = extractVideoId(url);
    if (!videoId) continue;
    try {
      const live = await fetchVideoLive(videoId);
      await recordSnapshot(live, url, 'initial-seed');
    } catch (err) {
      console.warn(`[seed] Could not fetch ${videoId}: ${err.message}`);
    }
  }
}

function ensureSeeded() {
  if (!seedPromise) {
    seedPromise = seedInitialVideosIfNeeded().catch((err) => {
      seedPromise = null;
      throw err;
    });
  }
  return seedPromise;
}

async function handleApiRequest(req, res, { scheduler = null, port = 3000 } = {}) {
  await ensureSeeded();

  const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = urlObj.pathname;
  const method = req.method;

  // GET /api/overview
  if (method === 'GET' && pathname === '/api/overview') {
    const [videos, footprint] = await Promise.all([getAllVideos(), getStorageFootprint()]);
    const historyPairs = await Promise.all(
      videos.map(async (v) => [v.videoId, await getVideoHistory(v.videoId)])
    );
    const histories = Object.fromEntries(historyPairs);
    const mem = process.memoryUsage();
    const storageMode = getStorageMode();

    const latestFetched = videos.reduce((acc, v) => {
      if (!v.lastFetchedAt) return acc;
      return !acc || v.lastFetchedAt > acc ? v.lastFetchedAt : acc;
    }, null);

    const schedulerStatus = scheduler
      ? scheduler.getStatus()
      : {
          mode: 'vercel-serverless',
          intervalMinutes: 60,
          isRunning: false,
          lastRunAt: latestFetched,
          nextRunAt: null
        };

    const reqProto = req.headers['x-forwarded-proto'] || 'http';
    const hostHeader = req.headers['x-forwarded-host'] || req.headers.host || `127.0.0.1:${port}`;
    const publicUrl = `${reqProto}://${hostHeader}`;

    return sendJson(res, 200, {
      overview: buildOverviewMetrics(videos, histories),
      videos,
      scheduler: schedulerStatus,
      serverStats: {
        rssMB: Number((mem.rss / (1024 * 1024)).toFixed(1)),
        heapUsedMB: Number((mem.heapUsed / (1024 * 1024)).toFixed(1)),
        uptimeSec: Math.round(process.uptime()),
        storageBytes: footprint.totalBytes,
        storageFiles: footprint.fileCount,
        storageMode,
        localUrl: publicUrl,
        lanUrls: getLanUrls(port)
      }
    });
  }

  // POST /api/videos
  if (method === 'POST' && pathname === '/api/videos') {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      return sendError(res, 400, err.message);
    }

    const rawInput = body.url || body.urls || '';
    const parsedList = await resolveShortLinks(String(rawInput));
    if (parsedList.length === 0) {
      return sendError(
        res,
        400,
        'No valid YouTube video URL or video ID found. Paste a link like https://youtu.be/...'
      );
    }

    const added = [];
    const errors = [];

    for (const item of parsedList) {
      try {
        const live = await fetchVideoLive(item.videoId);
        const { video, liveDiff } = await recordSnapshot(live, item.originalUrl, 'add-live');
        added.push({ video, liveDiff });
      } catch (err) {
        errors.push({ videoId: item.videoId, url: item.originalUrl, error: err.message });
      }
    }

    if (added.length === 0) {
      return sendJson(res, 422, {
        error: errors[0]?.error || 'Failed to fetch video data from YouTube',
        errors
      });
    }

    return sendJson(res, 201, { added, errors });
  }

  // POST /api/fetch-all
  if (method === 'POST' && pathname === '/api/fetch-all') {
    const result = scheduler
      ? await scheduler.runCollectionCycle('manual-sync-all')
      : await collectAllVideos('manual-sync-all');
    return sendJson(res, 200, result);
  }

  // POST /api/restore (merges cached browser hourly JSON back into server storage)
  if (method === 'POST' && pathname === '/api/restore') {
    let body;
    try {
      body = await readJsonBody(req, 2 * 1024 * 1024);
    } catch (err) {
      return sendError(res, 400, err.message);
    }
    const result = await restoreFromBackup(body);
    return sendJson(res, 200, { ok: true, ...result });
  }

  // GET or POST /api/cron (for Vercel Cron Jobs / external hourly triggers)
  if ((method === 'GET' || method === 'POST') && pathname === '/api/cron') {
    if (process.env.CRON_SECRET) {
      const auth = req.headers.authorization || '';
      if (auth !== `Bearer ${process.env.CRON_SECRET}`) {
        return sendError(res, 401, 'Unauthorized cron invocation');
      }
    }
    const result = scheduler
      ? await scheduler.runCollectionCycle('cron')
      : await collectAllVideos('vercel-cron');
    return sendJson(res, 200, {
      ok: true,
      storageMode: getStorageMode(),
      ...result
    });
  }

  // GET /api/export
  if (method === 'GET' && pathname === '/api/export') {
    const bundle = await exportAllData();
    const headers =
      urlObj.searchParams.get('download') === '1'
        ? { 'Content-Disposition': 'attachment; filename="youtube-watcher-export.json"' }
        : {};
    return sendJson(res, 200, bundle, headers);
  }

  // Video-specific routes: /api/videos/:id/...
  const match = pathname.match(/^\/api\/videos\/([^/]+)(?:\/(fetch|analytics|json))?$/);
  if (match) {
    const videoId = extractVideoId(decodeURIComponent(match[1])) || decodeURIComponent(match[1]);
    const action = match[2] || null;

    if (method === 'POST' && action === 'fetch') {
      const videos = await getAllVideos();
      const existing = videos.find((v) => v.videoId === videoId);
      try {
        const live = await fetchVideoLive(videoId);
        const { video, history, liveDiff } = await recordSnapshot(
          live,
          existing?.originalUrl,
          'manual-live'
        );
        return sendJson(res, 200, {
          video,
          liveDiff,
          analytics: buildVideoAnalytics(video, history)
        });
      } catch (err) {
        return sendError(res, 502, err.message);
      }
    }

    if (method === 'GET' && action === 'analytics') {
      const [videos, history] = await Promise.all([getAllVideos(), getVideoHistory(videoId)]);
      const video = videos.find((v) => v.videoId === videoId);
      if (!video || !history) {
        return sendError(res, 404, `Video ${videoId} not found`);
      }
      return sendJson(res, 200, buildVideoAnalytics(video, history));
    }

    if (method === 'GET' && action === 'json') {
      const history = await getVideoHistory(videoId);
      if (!history) {
        return sendError(res, 404, `JSON history for ${videoId} not found`);
      }
      const headers =
        urlObj.searchParams.get('download') === '1'
          ? { 'Content-Disposition': `attachment; filename="${videoId}-hourly.json"` }
          : {};
      return sendJson(res, 200, history, headers);
    }

    if (method === 'DELETE' && !action) {
      const removed = await removeVideo(videoId, true);
      if (!removed) {
        return sendError(res, 404, `Video ${videoId} not found`);
      }
      return sendJson(res, 200, { removed: true, videoId });
    }
  }

  return sendError(res, 404, 'API route not found');
}

module.exports = {
  getLanUrls,
  sendError,
  ensureSeeded,
  handleApiRequest
};
