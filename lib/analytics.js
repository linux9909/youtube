'use strict';

const { getTimeKeys } = require('./storage');

const MILESTONES = [
  1000, 2500, 5000, 10000, 25000, 50000, 100000, 250000, 500000, 1000000,
  2500000, 5000000, 10000000, 25000000, 50000000, 100000000
];

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function formatMonthLabel(monthKey) {
  const [y, m] = String(monthKey).split('-');
  const idx = Number(m) - 1;
  if (!y || idx < 0 || idx > 11) return monthKey;
  return `${MONTH_NAMES[idx]} ${y}`;
}

function computeNextMilestone(views, avgPerHour) {
  let prevMilestone = 0;
  let nextMilestone = MILESTONES[MILESTONES.length - 1];

  for (const m of MILESTONES) {
    if (views < m) {
      nextMilestone = m;
      break;
    }
    prevMilestone = m;
  }

  if (views >= nextMilestone) {
    const step = 100000000;
    prevMilestone = Math.floor(views / step) * step;
    nextMilestone = prevMilestone + step;
  }

  const span = Math.max(1, nextMilestone - prevMilestone);
  const progressPct = Math.min(
    100,
    Math.max(0, Number((((views - prevMilestone) / span) * 100).toFixed(1)))
  );
  const remainingViews = Math.max(0, nextMilestone - views);
  const estHoursToMilestone =
    avgPerHour > 0 ? Math.ceil(remainingViews / avgPerHour) : null;

  return {
    prevMilestone,
    nextMilestone,
    progressPct,
    remainingViews,
    estHoursToMilestone
  };
}

/**
 * Aggregates daily & hourly records into monthly-wise analytics rows (YYYY-MM).
 */
function buildMonthlyRows(dailyList) {
  const map = new Map();

  for (const d of dailyList) {
    const monthKey = String(d.date || '').slice(0, 7);
    if (!monthKey) continue;

    if (!map.has(monthKey)) {
      map.set(monthKey, {
        month: monthKey,
        monthLabel: formatMonthLabel(monthKey),
        firstViews: d.firstViews,
        previousMonthEndViews: d.previousDayEndViews,
        endViews: d.endViews,
        minViews: d.minViews ?? d.firstViews,
        maxViews: d.maxViews ?? d.endViews,
        monthlyGain: 0,
        daysCount: 0,
        hourlyCount: 0,
        lastUpdatedAt: d.lastUpdatedAt || d.date
      });
    }

    const m = map.get(monthKey);
    m.endViews = d.endViews;
    m.minViews = Math.min(m.minViews, d.minViews ?? d.firstViews);
    m.maxViews = Math.max(m.maxViews, d.maxViews ?? d.endViews);
    m.daysCount += 1;
    m.hourlyCount += d.hourlyCount || 0;
    m.lastUpdatedAt = d.lastUpdatedAt || d.date;
  }

  const sorted = Array.from(map.values()).sort((a, b) => a.month.localeCompare(b.month));
  let prevMonthEnd = null;
  let prevMonthGain = null;

  return sorted.map((m) => {
    m.previousMonthEndViews = prevMonthEnd;
    const baseline = prevMonthEnd !== null ? prevMonthEnd : m.firstViews;
    m.monthlyGain = m.endViews - baseline;
    const monthOverMonthDiff = prevMonthGain !== null ? m.monthlyGain - prevMonthGain : null;
    const monthPct = baseline > 0 ? Number(((m.monthlyGain / baseline) * 100).toFixed(4)) : 0;

    prevMonthEnd = m.endViews;
    prevMonthGain = m.monthlyGain;

    return {
      ...m,
      monthOverMonthDiff,
      monthPct
    };
  });
}

/**
 * Computes rich hourly, daily, and monthly difference analytics from a video's JSON history.
 */
function buildVideoAnalytics(video, history) {
  const hourly = Array.isArray(history?.hourly) ? history.hourly : [];
  const dailyMap = history?.daily || {};
  const dailyList = Object.values(dailyMap).sort((a, b) => a.date.localeCompare(b.date));

  const { dateKey: todayKey } = getTimeKeys(new Date());
  const thisMonthKey = todayKey.slice(0, 7);
  const todaySummary = dailyMap[todayKey] || null;
  const yesterdaySummary =
    dailyList.length >= 2 && dailyList[dailyList.length - 1].date === todayKey
      ? dailyList[dailyList.length - 2]
      : dailyList.length >= 1 && dailyList[dailyList.length - 1].date !== todayKey
        ? dailyList[dailyList.length - 1]
        : null;

  const first = hourly[0] || null;
  const latest = hourly[hourly.length - 1] || null;
  const prev = hourly.length >= 2 ? hourly[hourly.length - 2] : null;

  const latestViews = latest?.views ?? video?.latestViews ?? 0;
  const initialViews = first?.views ?? video?.initialViews ?? 0;
  const totalGain = first && latest ? latest.views - first.views : 0;
  const totalPct =
    first && first.views > 0 ? Number(((totalGain / first.views) * 100).toFixed(4)) : 0;

  let avgPerHour = 0;
  if (first && latest && hourly.length >= 2) {
    const elapsedHours = Math.max(
      1,
      (new Date(latest.timestamp) - new Date(first.timestamp)) / 3600000
    );
    avgPerHour = Number((totalGain / elapsedHours).toFixed(2));
  }

  const lastHourDelta = prev ? latest.views - prev.views : 0;
  const lastHourRate = latest?.ratePerHour ?? lastHourDelta;

  let velocityTrend = 'steady';
  if (hourly.length >= 2 && avgPerHour > 0) {
    if (lastHourRate >= avgPerHour * 1.15) velocityTrend = 'accelerating';
    else if (lastHourRate <= avgPerHour * 0.85) velocityTrend = 'slowing';
  }

  // Last 24h gain
  const cutoff24h = Date.now() - 24 * 3600000;
  const recent24h = hourly.filter((h) => new Date(h.timestamp).getTime() >= cutoff24h);
  let gain24h = 0;
  if (recent24h.length >= 2) {
    gain24h = recent24h[recent24h.length - 1].views - recent24h[0].views;
  } else if (todaySummary) {
    gain24h = todaySummary.dailyGain;
  }

  // Peak & quietest hourly gain
  let peakHour = null;
  let quietestHour = null;
  for (const h of hourly) {
    if (h.hoursSincePrev > 0) {
      if (!peakHour || h.deltaFromPrev > peakHour.delta) {
        peakHour = { hourKey: h.hourKey, delta: h.deltaFromPrev, views: h.views };
      }
      if (!quietestHour || h.deltaFromPrev < quietestHour.delta) {
        quietestHour = { hourKey: h.hourKey, delta: h.deltaFromPrev, views: h.views };
      }
    }
  }

  // Best day
  let bestDay = null;
  for (const d of dailyList) {
    if (!bestDay || d.dailyGain > bestDay.dailyGain) {
      bestDay = { date: d.date, dailyGain: d.dailyGain, endViews: d.endViews };
    }
  }

  const hourlyRows = hourly.map((h, idx) => {
    const prevViews = idx > 0 ? hourly[idx - 1].views : h.views;
    const pctChange =
      idx > 0 && prevViews > 0 ? Number(((h.deltaFromPrev / prevViews) * 100).toFixed(4)) : 0;
    return {
      ...h,
      previousViews: prevViews,
      pctChange
    };
  });

  const dailyRows = dailyList.map((d, idx) => {
    const prevDay = idx > 0 ? dailyList[idx - 1] : null;
    const dayOverDayDiff = prevDay ? d.dailyGain - prevDay.dailyGain : null;
    const dayPct =
      d.firstViews > 0 ? Number(((d.dailyGain / d.firstViews) * 100).toFixed(4)) : 0;
    return {
      ...d,
      dayOverDayDiff,
      dayPct
    };
  });

  const monthlyRows = buildMonthlyRows(dailyList);
  const thisMonthSummary = monthlyRows.find((m) => m.month === thisMonthKey) || null;
  const lastMonthSummary =
    monthlyRows.length >= 2 && monthlyRows[monthlyRows.length - 1].month === thisMonthKey
      ? monthlyRows[monthlyRows.length - 2]
      : monthlyRows.length >= 1 && monthlyRows[monthlyRows.length - 1].month !== thisMonthKey
        ? monthlyRows[monthlyRows.length - 1]
        : null;

  let bestMonth = null;
  for (const m of monthlyRows) {
    if (!bestMonth || m.monthlyGain > bestMonth.monthlyGain) {
      bestMonth = { month: m.month, monthLabel: m.monthLabel, monthlyGain: m.monthlyGain };
    }
  }

  return {
    video,
    summary: {
      latestViews,
      initialViews,
      lastHourDelta,
      lastHourPct:
        prev && prev.views > 0
          ? Number((((latest.views - prev.views) / prev.views) * 100).toFixed(4))
          : 0,
      todayGain: todaySummary?.dailyGain ?? 0,
      yesterdayGain: yesterdaySummary?.dailyGain ?? null,
      dayOverDayDiff:
        todaySummary && yesterdaySummary
          ? todaySummary.dailyGain - yesterdaySummary.dailyGain
          : null,
      thisMonthGain: thisMonthSummary?.monthlyGain ?? totalGain,
      lastMonthGain: lastMonthSummary?.monthlyGain ?? null,
      monthOverMonthDiff: thisMonthSummary?.monthOverMonthDiff ?? null,
      gain24h,
      totalGain,
      totalPct,
      avgPerHour,
      velocityTrend,
      projectedNext24h: Math.round(avgPerHour * 24),
      projectedNext7d: Math.round(avgPerHour * 24 * 7),
      peakHour,
      quietestHour,
      bestDay,
      bestMonth,
      milestone: computeNextMilestone(latestViews, avgPerHour),
      hourlySnapshots: hourly.length,
      daysTracked: dailyList.length,
      monthsTracked: monthlyRows.length
    },
    hourly: hourlyRows,
    daily: dailyRows,
    monthly: monthlyRows
  };
}

function getLastNMonthKeys(count = 5, refDate = new Date()) {
  const keys = [];
  const y = refDate.getFullYear();
  const m = refDate.getMonth();
  for (let offset = count - 1; offset >= 0; offset--) {
    const d = new Date(y, m - offset, 1);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    keys.push(key);
  }
  return keys;
}

function buildFiveMonthSummary(videos, histories = {}, refDate = new Date()) {
  const monthKeys = getLastNMonthKeys(5, refDate);
  const currentMonthKey = monthKeys[monthKeys.length - 1];

  const perVideoMonths = new Map();
  for (const v of videos) {
    const hist = histories[v.videoId];
    const dailyList = hist?.daily
      ? Object.values(hist.daily).sort((a, b) => a.date.localeCompare(b.date))
      : [];
    const monthlyList = buildMonthlyRows(dailyList);
    const byMonth = new Map(monthlyList.map((row) => [row.month, row]));
    perVideoMonths.set(v.videoId, byMonth);
  }

  return monthKeys.map((monthKey) => {
    let totalViews = 0;
    let totalGain = 0;
    let activeVideos = 0;

    for (const v of videos) {
      const byMonth = perVideoMonths.get(v.videoId);
      const entry = byMonth ? byMonth.get(monthKey) : null;
      if (entry) {
        totalViews += entry.endViews || 0;
        totalGain += entry.monthlyGain || 0;
        activeVideos += 1;
      } else if (monthKey === currentMonthKey && !histories[v.videoId]) {
        totalViews += v.latestViews || 0;
        totalGain += v.totalTrackedGain || 0;
        activeVideos += 1;
      }
    }

    return {
      month: monthKey,
      monthLabel: formatMonthLabel(monthKey),
      shortLabel: MONTH_NAMES[Number(monthKey.split('-')[1]) - 1] || monthKey,
      isCurrent: monthKey === currentMonthKey,
      hasData: activeVideos > 0,
      views: totalViews,
      gain: totalGain,
      videosCount: activeVideos
    };
  });
}

/**
 * Computes combined portfolio metrics & cross-video comparison leaderboard.
 */
function buildOverviewMetrics(videos, histories = {}) {
  let totalViews = 0;
  let totalHourlyDelta = 0;
  let totalDailyGain = 0;
  let totalTrackedGain = 0;
  let fastestVideo = null;

  for (const v of videos) {
    totalViews += v.latestViews || 0;
    totalHourlyDelta += v.hourlyDelta || 0;
    totalDailyGain += v.dailyGain || 0;
    totalTrackedGain += v.totalTrackedGain || 0;

    if (
      !fastestVideo ||
      (v.hourlyDelta || 0) > (fastestVideo.hourlyDelta || 0) ||
      ((v.hourlyDelta || 0) === (fastestVideo.hourlyDelta || 0) &&
        (v.latestViews || 0) > (fastestVideo.latestViews || 0))
    ) {
      fastestVideo = {
        videoId: v.videoId,
        title: v.title,
        hourlyDelta: v.hourlyDelta || 0,
        dailyGain: v.dailyGain || 0
      };
    }
  }

  const comparison = [...videos]
    .map((v) => {
      const sharePct =
        totalViews > 0 ? Number((((v.latestViews || 0) / totalViews) * 100).toFixed(1)) : 0;
      const growthPct =
        v.initialViews > 0
          ? Number((((v.totalTrackedGain || 0) / v.initialViews) * 100).toFixed(3))
          : 0;
      return {
        videoId: v.videoId,
        title: v.title,
        author: v.author,
        thumbnail: v.thumbnail || v.fallbackThumbnail,
        latestViews: v.latestViews || 0,
        hourlyDelta: v.hourlyDelta || 0,
        dailyGain: v.dailyGain || 0,
        totalTrackedGain: v.totalTrackedGain || 0,
        hourlyRate: v.hourlyRate || 0,
        sharePct,
        growthPct
      };
    })
    .sort((a, b) => b.hourlyDelta - a.hourlyDelta || b.latestViews - a.latestViews);

  return {
    videosCount: videos.length,
    totalViews,
    totalHourlyDelta,
    totalDailyGain,
    totalTrackedGain,
    fastestVideo,
    fiveMonths: buildFiveMonthSummary(videos, histories),
    comparison
  };
}

module.exports = {
  buildVideoAnalytics,
  buildOverviewMetrics
};
