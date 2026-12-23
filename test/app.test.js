'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');

const {
  extractVideoId,
  parseBulkInputs,
  parseHumanViewCount,
  fetchViaInnertubeAndOembed,
  fetchVideoLive
} = require('../lib/youtube');
const {
  recordSnapshot,
  restoreFromBackup,
  getVideoHistory,
  removeVideo,
  DATA_DIR
} = require('../lib/storage');
const { encodeRespCommand, parseRespReply } = require('../lib/redisTcp');
const { buildVideoAnalytics, buildOverviewMetrics } = require('../lib/analytics');

test('extractVideoId supports all YouTube & mobile share link formats', () => {
  assert.equal(
    extractVideoId('https://youtu.be/vBk5QPlcLzs?si=qohasTVsgtGNSN2k'),
    'vBk5QPlcLzs'
  );
  assert.equal(extractVideoId('https://youtu.be/vBk5QPlcLzs/'), 'vBk5QPlcLzs');
  assert.equal(
    extractVideoId('https://youtu.be/vvHv9vL9ocg?si=YprDm1cRmUB-Rzqy'),
    'vvHv9vL9ocg'
  );
  assert.equal(extractVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=12s'), 'dQw4w9WgXcQ');
  assert.equal(extractVideoId('https://m.youtube.com/watch?v=vBk5QPlcLzs&pp=yg'), 'vBk5QPlcLzs');
  assert.equal(extractVideoId('https://music.youtube.com/watch?v=vBk5QPlcLzs&si=123'), 'vBk5QPlcLzs');
  assert.equal(extractVideoId('https://youtube.com/shorts/abcdefghijk?si=123&feature=share'), 'abcdefghijk');
  assert.equal(extractVideoId('https://www.youtube.com/live/vBk5QPlcLzs?si=abc'), 'vBk5QPlcLzs');
  assert.equal(extractVideoId('https://www.youtube.com/watch/vBk5QPlcLzs'), 'vBk5QPlcLzs');
  assert.equal(
    extractVideoId('https://www.youtube.com/attribution_link?a=abc&u=%2Fwatch%3Fv%3DvBk5QPlcLzs%26feature%3Dshare'),
    'vBk5QPlcLzs'
  );
  assert.equal(
    extractVideoId('Check out this video! "https://youtu.be/vBk5QPlcLzs?si=qohasTVsgtGNSN2k"'),
    'vBk5QPlcLzs'
  );
  assert.equal(extractVideoId('https://youtu.be/67knwABCDEF'), '67knwABCDEF');
  assert.equal(extractVideoId('https://m.youtu.be/67knwABCDEF?si=xyz'), '67knwABCDEF');
  assert.equal(extractVideoId('vBk5QPlcLzs'), 'vBk5QPlcLzs');
  assert.equal(extractVideoId('https://example.com/not-youtube'), null);
});

test('parseBulkInputs handles share text, quotes, and deduplicates multiple URLs', () => {
  const parsed = parseBulkInputs(
    'Watch this: "https://youtu.be/vBk5QPlcLzs?si=1", (https://m.youtube.com/shorts/vvHv9vL9ocg?feature=share)\nhttps://www.youtube.com/watch?v=vBk5QPlcLzs'
  );
  assert.equal(parsed.length, 2);
  assert.deepEqual(
    parsed.map((p) => p.videoId),
    ['vBk5QPlcLzs', 'vvHv9vL9ocg']
  );
});

test('storage records hourly buckets and matches daily totals across days', async () => {
  const testId = 'testVid0001';
  await removeVideo(testId, true);

  try {
    // Day 1, Hour 10
    await recordSnapshot(
      {
        videoId: testId,
        canonicalUrl: `https://www.youtube.com/watch?v=${testId}`,
        title: 'Test Video',
        author: 'Test Channel',
        views: 1000,
        thumbnail: 'https://i.ytimg.com/vi/testVid0001/hqdefault.jpg',
        fallbackThumbnail: 'https://i.ytimg.com/vi/testVid0001/hqdefault.jpg',
        durationSeconds: 120,
        publishedAt: '2026-12-12T00:00:00Z',
        isLive: false,
        fetchedAt: new Date(2026, 11, 12, 10, 15, 0).toISOString()
      },
      `https://youtu.be/${testId}`,
      'test'
    );

    // Day 1, Hour 11 (+50)
    await recordSnapshot(
      {
        videoId: testId,
        canonicalUrl: `https://www.youtube.com/watch?v=${testId}`,
        title: 'Test Video',
        author: 'Test Channel',
        views: 1050,
        thumbnail: 'https://i.ytimg.com/vi/testVid0001/hqdefault.jpg',
        fallbackThumbnail: 'https://i.ytimg.com/vi/testVid0001/hqdefault.jpg',
        durationSeconds: 120,
        publishedAt: '2026-12-12T00:00:00Z',
        isLive: false,
        fetchedAt: new Date(2026, 11, 12, 11, 5, 0).toISOString()
      },
      null,
      'test'
    );

    // Day 2, Hour 00 (+30 from Day 1 end)
    const res = await recordSnapshot(
      {
        videoId: testId,
        canonicalUrl: `https://www.youtube.com/watch?v=${testId}`,
        title: 'Test Video',
        author: 'Test Channel',
        views: 1080,
        thumbnail: 'https://i.ytimg.com/vi/testVid0001/hqdefault.jpg',
        fallbackThumbnail: 'https://i.ytimg.com/vi/testVid0001/hqdefault.jpg',
        durationSeconds: 120,
        publishedAt: '2026-12-12T00:00:00Z',
        isLive: false,
        fetchedAt: new Date(2026, 11, 13, 0, 5, 0).toISOString()
      },
      null,
      'test'
    );

    const history = await getVideoHistory(testId);
    assert.equal(history.hourly.length, 3);
    assert.equal(history.hourly[1].deltaFromPrev, 50);
    assert.equal(history.hourly[2].deltaFromPrev, 30);

    assert.equal(history.daily['2026-12-12'].dailyGain, 50);
    assert.equal(history.daily['2026-12-13'].previousDayEndViews, 1050);
    assert.equal(history.daily['2026-12-13'].dailyGain, 30);

    const analytics = buildVideoAnalytics(res.video, history);
    assert.equal(analytics.summary.totalGain, 80);
    assert.equal(analytics.summary.lastHourDelta, 30);
    assert.equal(analytics.summary.bestDay.date, '2026-12-12');
    assert.equal(analytics.summary.milestone.nextMilestone, 2500);
    assert.ok(['accelerating', 'steady', 'slowing'].includes(analytics.summary.velocityTrend));

    const ov = buildOverviewMetrics([res.video], {
      [testId]: {
        daily: {
          '2026-11-30': { date: '2026-11-30', firstViews: 400, previousDayEndViews: null, endViews: 500, dailyGain: 100, hourlyCount: 1 },
          '2026-12-01': { date: '2026-12-01', firstViews: 800, previousDayEndViews: 500, endViews: 800, dailyGain: 300, hourlyCount: 1 }
        }
      }
    });
    assert.equal(ov.comparison.length, 1);
    assert.equal(ov.fastestVideo.videoId, testId);
    assert.equal(ov.fiveMonths.length, 5);
    assert.equal(ov.fiveMonths[4].isCurrent, true);
    assert.equal(ov.fiveMonths[4].views, 800);
    assert.equal(ov.fiveMonths[4].gain, 300);
    assert.equal(ov.fiveMonths[3].views, 500);
    assert.equal(ov.fiveMonths[3].gain, 100);

    // Verify monthly-wise aggregation across two months
    const multiMonth = buildVideoAnalytics(res.video, {
      hourly: [
        { hourKey: '2026-11-30T10:00', dateKey: '2026-11-30', timestamp: '2026-11-30T10:00:00Z', views: 500, deltaFromPrev: 0, hoursSincePrev: 0 },
        { hourKey: '2026-12-01T10:00', dateKey: '2026-12-01', timestamp: '2026-12-01T10:00:00Z', views: 800, deltaFromPrev: 300, hoursSincePrev: 24 }
      ],
      daily: {
        '2026-11-30': { date: '2026-11-30', firstViews: 400, previousDayEndViews: null, endViews: 500, dailyGain: 100, hourlyCount: 1 },
        '2026-12-01': { date: '2026-12-01', firstViews: 800, previousDayEndViews: 500, endViews: 800, dailyGain: 300, hourlyCount: 1 }
      }
    });
    assert.equal(multiMonth.monthly.length, 2);
    assert.equal(multiMonth.monthly[0].month, '2026-11');
    assert.equal(multiMonth.monthly[0].monthlyGain, 100);
    assert.equal(multiMonth.monthly[1].month, '2026-12');
    assert.equal(multiMonth.monthly[1].monthlyGain, 300);
    assert.equal(multiMonth.monthly[1].monthOverMonthDiff, 200);
    assert.equal(multiMonth.summary.bestMonth.month, '2026-12');
  } finally {
    await removeVideo(testId, true);
    // Clean empty videos.json created solely by this test if no real videos exist
    const videosFile = path.join(DATA_DIR, 'videos.json');
    try {
      const content = JSON.parse(await fs.readFile(videosFile, 'utf8'));
      if (Array.isArray(content.videos) && content.videos.length === 0) {
        await fs.rm(videosFile, { force: true });
      }
    } catch {
      // ignore
    }
  }
});

test('live fetch extracts real YouTube metadata for user sample links', async () => {
  const [v1, v2] = await Promise.all([
    fetchVideoLive('vBk5QPlcLzs'),
    fetchVideoLive('vvHv9vL9ocg')
  ]);
  assert.equal(v1.videoId, 'vBk5QPlcLzs');
  assert.ok(v1.views > 0);
  assert.ok(v1.title.length > 0);

  assert.equal(v2.videoId, 'vvHv9vL9ocg');
  assert.ok(v2.views > 0);
  assert.ok(v2.title.length > 0);
});

test('parseHumanViewCount and Innertube fallback work cleanly', async () => {
  assert.equal(parseHumanViewCount('3,198 views'), 3198);
  assert.equal(parseHumanViewCount('No views'), 0);
  assert.equal(parseHumanViewCount('1.2K views'), 1200);

  const fallbackData = await fetchViaInnertubeAndOembed('vBk5QPlcLzs', {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
  });
  assert.ok(fallbackData && fallbackData.views > 0);
  assert.ok(fallbackData.title.length > 0);
});

test('restoreFromBackup merges older hourly JSON snapshots and RESP encoder/parser works', async () => {
  const cmd = encodeRespCommand(['SET', 'ytw:test', '{"ok":true}']);
  assert.ok(cmd.toString('utf8').startsWith('*3\r\n$3\r\nSET\r\n'));
  const parsedBulk = parseRespReply(Buffer.from('$5\r\nhello\r\n'));
  assert.equal(parsedBulk.value, 'hello');

  const testId = 'testRest001';
  await removeVideo(testId, true);
  try {
    await recordSnapshot(
      {
        videoId: testId,
        canonicalUrl: `https://www.youtube.com/watch?v=${testId}`,
        title: 'Restore Test',
        author: 'Channel',
        views: 500,
        thumbnail: 'https://i.ytimg.com/vi/testRest001/hqdefault.jpg',
        fallbackThumbnail: 'https://i.ytimg.com/vi/testRest001/hqdefault.jpg',
        durationSeconds: 60,
        publishedAt: null,
        isLive: false,
        fetchedAt: new Date(2026, 11, 13, 14, 0, 0).toISOString()
      },
      `https://youtu.be/${testId}`,
      'test'
    );

    const res = await restoreFromBackup({
      videos: [{ videoId: testId, title: 'Restore Test', author: 'Channel' }],
      histories: {
        [testId]: {
          videoId: testId,
          hourly: [
            {
              hourKey: '2026-12-13T12:00',
              dateKey: '2026-12-13',
              timestamp: new Date(2026, 11, 13, 12, 0, 0).toISOString(),
              updatedAt: new Date(2026, 11, 13, 12, 0, 0).toISOString(),
              views: 420
            }
          ]
        }
      }
    });

    assert.equal(res.restoredCount, 1);
    const merged = await getVideoHistory(testId);
    assert.equal(merged.hourly.length, 2);
    assert.equal(merged.hourly[0].views, 420);
    assert.equal(merged.hourly[1].views, 500);
    assert.equal(merged.hourly[1].deltaFromPrev, 80);
  } finally {
    await removeVideo(testId, true);
  }
});
