'use strict';

const { getAllVideos, recordSnapshot } = require('./storage');
const { fetchVideoLive } = require('./youtube');

const CONCURRENCY = 3;

async function collectAllVideos(source = 'manual-sync') {
  const startedAt = Date.now();
  const videos = await getAllVideos();
  const results = new Array(videos.length);
  let succeeded = 0;
  let failed = 0;
  let nextIdx = 0;

  async function worker() {
    while (nextIdx < videos.length) {
      const idx = nextIdx++;
      const video = videos[idx];
      try {
        const live = await fetchVideoLive(video.videoId);
        const { liveDiff } = await recordSnapshot(live, video.originalUrl, source);
        succeeded++;
        results[idx] = {
          videoId: video.videoId,
          title: live.title,
          views: live.views,
          liveDiff,
          ok: true
        };
      } catch (err) {
        failed++;
        results[idx] = {
          videoId: video.videoId,
          title: video.title,
          error: err.message,
          ok: false
        };
      }
    }
  }

  const workers = Array.from({ length: Math.min(CONCURRENCY, videos.length) }, () => worker());
  await Promise.all(workers);

  const ranAt = new Date().toISOString();
  return {
    skipped: false,
    durationMs: Date.now() - startedAt,
    summary: {
      source,
      total: videos.length,
      succeeded,
      failed,
      ranAt
    },
    results
  };
}

module.exports = { collectAllVideos };
