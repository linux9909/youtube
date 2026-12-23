(() => {
  'use strict';

  const COOKIE_MAX_AGE = 31536000;
  const COOKIE_CHUNK_SIZE = 2800;
  const COOKIE_MAX_CHUNKS = 3;
  const HISTORY_CACHE_KEY = 'ytw_history_cache';

  const BrowserCookieStore = {
    setCookie(name, value, maxAgeSec = COOKIE_MAX_AGE) {
      const secure = window.location.protocol === 'https:' ? '; Secure' : '';
      document.cookie = `${name}=${encodeURIComponent(value)}; path=/; max-age=${maxAgeSec}; SameSite=Lax${secure}`;
    },
    getCookie(name) {
      const prefix = `${name}=`;
      const parts = document.cookie ? document.cookie.split('; ') : [];
      for (const part of parts) {
        if (part.startsWith(prefix)) {
          try {
            return decodeURIComponent(part.slice(prefix.length));
          } catch {
            return null;
          }
        }
      }
      return null;
    },
    deleteCookie(name) {
      document.cookie = `${name}=; path=/; max-age=0; SameSite=Lax`;
    },
    loadPrefs() {
      try {
        const raw = this.getCookie('ytw_prefs');
        return raw ? JSON.parse(raw) : {};
      } catch {
        return {};
      }
    },
    savePrefs(prefs) {
      try {
        this.setCookie('ytw_prefs', JSON.stringify(prefs));
      } catch {
        // ignore cookie write errors
      }
    },
    saveWatchlist(videos) {
      const compact = (videos || []).map((v) => ({
        id: v.videoId,
        u: v.originalUrl || v.canonicalUrl,
        t: String(v.title || '').slice(0, 60),
        a: String(v.author || '').slice(0, 32),
        iv: v.initialViews || 0,
        lv: v.latestViews || 0,
        hd: v.hourlyDelta || 0,
        dg: v.dailyGain || 0,
        lf: v.lastFetchedAt || ''
      }));

      const json = JSON.stringify(compact);
      let chunkIdx = 0;
      for (let i = 0; i < json.length && chunkIdx < COOKIE_MAX_CHUNKS; i += COOKIE_CHUNK_SIZE) {
        this.setCookie(`ytw_v${chunkIdx}`, json.slice(i, i + COOKIE_CHUNK_SIZE));
        chunkIdx++;
      }
      for (let j = chunkIdx; j < 6; j++) {
        this.deleteCookie(`ytw_v${j}`);
      }

      try {
        localStorage.setItem('ytw_videos_backup', JSON.stringify(videos || []));
      } catch {
        // ignore storage quota
      }
    },
    loadWatchlist() {
      let combined = '';
      for (let i = 0; i < COOKIE_MAX_CHUNKS; i++) {
        const part = this.getCookie(`ytw_v${i}`);
        if (!part) break;
        combined += part;
      }
      if (!combined) return [];
      try {
        const parsed = JSON.parse(combined);
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    },
    saveVideoHistory(videoId, history) {
      if (!videoId || !history) return;
      try {
        const cache = JSON.parse(localStorage.getItem(HISTORY_CACHE_KEY) || '{}');
        cache[videoId] = history;
        localStorage.setItem(HISTORY_CACHE_KEY, JSON.stringify(cache));
      } catch {
        // ignore quota
      }
    },
    removeVideoHistory(videoId) {
      if (!videoId) return;
      try {
        const cache = JSON.parse(localStorage.getItem(HISTORY_CACHE_KEY) || '{}');
        delete cache[videoId];
        localStorage.setItem(HISTORY_CACHE_KEY, JSON.stringify(cache));
      } catch {
        // ignore
      }
    },
    loadBackup() {
      try {
        const videos = JSON.parse(localStorage.getItem('ytw_videos_backup') || '[]');
        const histories = JSON.parse(localStorage.getItem(HISTORY_CACHE_KEY) || '{}');
        return {
          videos: Array.isArray(videos) ? videos : [],
          histories: histories && typeof histories === 'object' ? histories : {}
        };
      } catch {
        return { videos: [], histories: {} };
      }
    }
  };

  const savedPrefs = BrowserCookieStore.loadPrefs();

  const state = {
    videos: [],
    overview: null,
    scheduler: null,
    serverStats: null,
    selectedVideoId: savedPrefs.selectedVideoId || null,
    selectedAnalytics: null,
    selectedRawJson: null,
    chartMode: savedPrefs.chartMode || 'hourly-views',
    analyticsFilter: savedPrefs.analyticsFilter || 'all',
    hourlyLimit: savedPrefs.hourlyLimit || '12',
    hourlyDay: 'all',
    activeTab: 'hourly',
    searchQuery: '',
    mobileTab: 'videos',
    hasSyncedCookies: false,
    hasLoadedOverview: false
  };

  const els = {
    statusSubtitle: document.getElementById('statusSubtitle'),
    syncAllBtn: document.getElementById('syncAllBtn'),
    addVideoForm: document.getElementById('addVideoForm'),
    videoUrlInput: document.getElementById('videoUrlInput'),
    addVideoBtn: document.getElementById('addVideoBtn'),
    storageNotice: document.getElementById('storageNotice'),
    kpiVideosCount: document.getElementById('kpiVideosCount'),
    kpiTotalViews: document.getElementById('kpiTotalViews'),
    kpiHourlyDelta: document.getElementById('kpiHourlyDelta'),
    kpiDailyGain: document.getElementById('kpiDailyGain'),
    fiveMonthsStrip: document.getElementById('fiveMonthsStrip'),
    searchInput: document.getElementById('searchInput'),
    videosGrid: document.getElementById('videosGrid'),
    leaderboardSection: document.getElementById('leaderboardSection'),
    leaderboardBody: document.getElementById('leaderboardBody'),
    fastestLeaderPill: document.getElementById('fastestLeaderPill'),
    inspectorSection: document.getElementById('inspectorSection'),
    backToVideosBtn: document.getElementById('backToVideosBtn'),
    inspectorThumb: document.getElementById('inspectorThumb'),
    inspectorTitle: document.getElementById('inspectorTitle'),
    inspectorAuthor: document.getElementById('inspectorAuthor'),
    inspectorLink: document.getElementById('inspectorLink'),
    inspectorFetchBtn: document.getElementById('inspectorFetchBtn'),
    inspectorDownloadBtn: document.getElementById('inspectorDownloadBtn'),
    velocityTrendPill: document.getElementById('velocityTrendPill'),
    milestoneLabel: document.getElementById('milestoneLabel'),
    milestoneEta: document.getElementById('milestoneEta'),
    milestoneFill: document.getElementById('milestoneFill'),
    milestoneSub: document.getElementById('milestoneSub'),
    inspectorMetrics: document.getElementById('inspectorMetrics'),
    chartContainer: document.getElementById('chartContainer'),
    analyticsFilterSelect: document.getElementById('analyticsFilterSelect'),
    hourlyCountLabel: document.getElementById('hourlyCountLabel'),
    hourlyDaySelect: document.getElementById('hourlyDaySelect'),
    hourlyLimitSelect: document.getElementById('hourlyLimitSelect'),
    hourlyTableBody: document.getElementById('hourlyTableBody'),
    dailyTableBody: document.getElementById('dailyTableBody'),
    monthlyTableBody: document.getElementById('monthlyTableBody'),
    rawJsonViewer: document.getElementById('rawJsonViewer'),
    jsonFileLabel: document.getElementById('jsonFileLabel'),
    copyJsonBtn: document.getElementById('copyJsonBtn'),
    toastContainer: document.getElementById('toastContainer')
  };

  const numFmt = new Intl.NumberFormat('en-US');

  function fmtNum(n) {
    return typeof n === 'number' && Number.isFinite(n) ? numFmt.format(n) : '0';
  }

  function fmtDelta(n) {
    if (typeof n !== 'number' || !Number.isFinite(n)) return '0';
    if (n > 0) return `+${numFmt.format(n)}`;
    return numFmt.format(n);
  }

  function deltaClass(n) {
    if (n > 0) return 'delta-pos';
    if (n < 0) return 'delta-neg';
    return 'delta-zero';
  }

  function fmtDuration(sec) {
    if (!Number.isFinite(sec) || sec <= 0) return '';
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = Math.floor(sec % 60);
    if (h > 0) {
      return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    }
    return `${m}:${String(s).padStart(2, '0')}`;
  }

  function fmtRelative(iso) {
    if (!iso) return 'Never';
    const diffSec = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
    if (diffSec < 15) return 'just now';
    if (diffSec < 60) return `${diffSec}s ago`;
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
    return `${Math.floor(diffSec / 86400)}d ago`;
  }

  function escHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function showToast(message, type = 'info') {
    const toast = document.createElement('div');
    toast.className = `toast ${type}`;
    toast.textContent = message;
    els.toastContainer.appendChild(toast);
    setTimeout(() => toast.remove(), 3800);
  }

  async function copyText(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        // fallback below
      }
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    ta.remove();
    return ok;
  }

  function persistBrowserState() {
    BrowserCookieStore.savePrefs({
      chartMode: state.chartMode,
      analyticsFilter: state.analyticsFilter,
      hourlyLimit: state.hourlyLimit,
      selectedVideoId: state.selectedVideoId
    });
    if (state.hasLoadedOverview && Array.isArray(state.videos)) {
      BrowserCookieStore.saveWatchlist(state.videos);
    }
  }

  function setMobileTab(tabName) {
    state.mobileTab = tabName;
    document.body.dataset.tab = tabName;
    document.querySelectorAll('.itab-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.mobTab === tabName);
    });
    if (tabName === 'analytics' && !els.inspectorSection.hidden) {
      requestAnimationFrame(() => renderChart());
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  async function apiJson(url, options = {}) {
    const res = await fetch(url, {
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
      ...options
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Request failed (${res.status})`);
    }
    return data;
  }

  async function addLinksToServer(rawLinks) {
    const res = await apiJson('/api/videos', {
      method: 'POST',
      body: JSON.stringify({ urls: rawLinks })
    });
    const count = res.added?.length || 0;
    const first = res.added?.[0]?.video;
    showToast(
      count === 1 && first
        ? `Added "${first.title}" • ${fmtNum(first.latestViews)} views`
        : `Added ${count} video(s)`,
      'success'
    );
    if (res.errors?.length) {
      showToast(`Failed ${res.errors.length} link(s): ${res.errors[0].error}`, 'error');
    }
    await loadOverview(false);
    if (first?.videoId) {
      await loadInspector(first.videoId, false);
    }
  }

  async function loadOverview(autoSelectFirst = false) {
    let data = await apiJson('/api/overview');

    if (!state.hasSyncedCookies) {
      state.hasSyncedCookies = true;
      const backup = BrowserCookieStore.loadBackup();
      const serverMap = new Map((data.videos || []).map((v) => [v.videoId, v]));

      // 1. Restore cached hourly JSON histories if server has fewer snapshots or missing videos
      const needsHistoryRestore = Object.entries(backup.histories).some(([id, hist]) => {
        const srvVid = serverMap.get(id);
        const cachedLen = Array.isArray(hist?.hourly) ? hist.hourly.length : 0;
        return cachedLen > 0 && (!srvVid || cachedLen > (srvVid.snapshotsCount || 0));
      });

      let changed = false;
      if (needsHistoryRestore) {
        try {
          const r = await apiJson('/api/restore', {
            method: 'POST',
            body: JSON.stringify(backup)
          });
          if (r.restoredCount > 0) changed = true;
        } catch {
          // ignore restore failure
        }
      }

      // 2. Also restore any cookie-only links not yet on server
      const cookieList = BrowserCookieStore.loadWatchlist();
      const missingLinks = cookieList
        .filter((item) => item && item.id && item.u && !serverMap.has(item.id) && !backup.histories[item.id])
        .map((item) => item.u);

      if (missingLinks.length > 0) {
        try {
          await apiJson('/api/videos', {
            method: 'POST',
            body: JSON.stringify({ urls: missingLinks.join('\n') })
          });
          changed = true;
        } catch {
          // ignore restore failure
        }
      }

      if (changed) {
        data = await apiJson('/api/overview');
      }
    }

    state.hasLoadedOverview = true;
    state.videos = data.videos || [];
    state.overview = data.overview;
    state.scheduler = data.scheduler;
    state.serverStats = data.serverStats;

    renderHeaderAndKpis();
    renderVideosGrid();
    renderLeaderboard();
    persistBrowserState();

    if (state.selectedVideoId && state.videos.some((v) => v.videoId === state.selectedVideoId)) {
      await loadInspector(state.selectedVideoId, false);
    } else if (autoSelectFirst && state.videos.length > 0) {
      await loadInspector(state.videos[0].videoId, false);
    } else if (state.videos.length === 0) {
      state.selectedVideoId = null;
      els.inspectorSection.hidden = true;
    }
  }

  function renderHeaderAndKpis() {
    const ov = state.overview || {};
    const sched = state.scheduler || {};

    els.kpiVideosCount.textContent = fmtNum(ov.videosCount || 0);
    els.kpiTotalViews.textContent = fmtNum(ov.totalViews || 0);

    els.kpiHourlyDelta.textContent = fmtDelta(ov.totalHourlyDelta || 0);
    els.kpiHourlyDelta.className = `kpi-value ${deltaClass(ov.totalHourlyDelta || 0)}`;

    els.kpiDailyGain.textContent = fmtDelta(ov.totalDailyGain || 0);
    els.kpiDailyGain.className = `kpi-value ${deltaClass(ov.totalDailyGain || 0)}`;

    els.searchInput.hidden = state.videos.length <= 2;

    const storageMode = state.serverStats?.storageMode;
    if (els.storageNotice) {
      els.storageNotice.hidden = !storageMode || storageMode.persistent !== false;
    }

    if (sched.lastRunAt) {
      els.statusSubtitle.textContent = `Updated ${fmtRelative(sched.lastRunAt)} • Hourly tracking`;
    } else {
      els.statusSubtitle.textContent = 'Live views & hourly analytics';
    }

    renderFiveMonthsStrip(ov.fiveMonths || []);
  }

  function renderFiveMonthsStrip(months) {
    if (!els.fiveMonthsStrip) return;
    if (!months || months.length === 0) {
      els.fiveMonthsStrip.innerHTML = '';
      return;
    }

    els.fiveMonthsStrip.innerHTML = months
      .map((m) => {
        const badge = m.isCurrent ? '<span class="pill pill-blue">Now</span>' : '';
        const viewsTxt = m.hasData ? fmtNum(m.views) : '—';
        const gainTxt = m.hasData ? fmtDelta(m.gain) : 'No data';
        const gainCls = m.hasData ? deltaClass(m.gain) : 'muted';
        return `
          <button type="button" class="month-tab-card ${m.isCurrent ? 'current' : ''}" data-month="${escHtml(
          m.month
        )}" ${m.hasData ? '' : 'disabled'}>
            <div class="month-tab-head">
              <span>${escHtml(m.monthLabel)}</span>
              ${badge}
            </div>
            <div class="month-tab-views">${viewsTxt}</div>
            <div class="month-tab-gain ${gainCls}">${gainTxt}</div>
          </button>
        `;
      })
      .join('');
  }

  function getFilteredVideos() {
    const q = state.searchQuery.trim().toLowerCase();
    return state.videos.filter((v) => {
      if (!q) return true;
      return (
        v.title.toLowerCase().includes(q) ||
        v.author.toLowerCase().includes(q) ||
        v.videoId.toLowerCase().includes(q)
      );
    });
  }

  function renderVideosGrid() {
    const list = getFilteredVideos();

    if (state.videos.length === 0) {
      els.videosGrid.innerHTML = `
        <div class="empty-state card">
          Paste any YouTube link above to start tracking live views.
        </div>
      `;
      return;
    }

    if (list.length === 0) {
      els.videosGrid.innerHTML = `
        <div class="empty-state card">
          No videos match "${escHtml(state.searchQuery)}".
        </div>
      `;
      return;
    }

    els.videosGrid.innerHTML = list
      .map((v) => {
        const isSelected = v.videoId === state.selectedVideoId;
        const dur = fmtDuration(v.durationSeconds);
        const liveBadge =
          v.liveDiff > 0
            ? `<span class="pill pill-green">${fmtDelta(v.liveDiff)}</span>`
            : `<span class="pill pill-muted">${fmtRelative(v.lastFetchedAt)}</span>`;

        return `
          <article class="card video-card ${isSelected ? 'selected' : ''}" data-video-id="${escHtml(
          v.videoId
        )}">
            <div class="thumb-wrap">
              <img
                src="${escHtml(v.thumbnail || v.fallbackThumbnail)}"
                alt="${escHtml(v.title)}"
                loading="lazy"
                onerror="if(this.src!=='${escHtml(v.fallbackThumbnail)}')this.src='${escHtml(
          v.fallbackThumbnail
        )}'"
              >
              ${v.isLive ? '<span class="live-badge">LIVE</span>' : ''}
              ${dur ? `<span class="duration-badge">${dur}</span>` : ''}
            </div>

            <div class="video-body">
              <h3 class="video-title" title="${escHtml(v.title)}">${escHtml(v.title)}</h3>
              <div class="video-channel">
                <span>${escHtml(v.author)}</span>
                <a class="video-link" href="${escHtml(
                  v.originalUrl || v.canonicalUrl
                )}" target="_blank" rel="noopener noreferrer">YouTube ↗</a>
              </div>

              <div class="views-hero">
                <div>
                  <div class="views-label">Views</div>
                  <div class="views-count">${fmtNum(v.latestViews)}</div>
                </div>
                ${liveBadge}
              </div>

              <div class="stats-row">
                <div class="stat-box">
                  <span>Last Hour</span>
                  <strong class="${deltaClass(v.hourlyDelta)}">${fmtDelta(v.hourlyDelta)}</strong>
                </div>
                <div class="stat-box">
                  <span>Today</span>
                  <strong class="${deltaClass(v.dailyGain)}">${fmtDelta(v.dailyGain)}</strong>
                </div>
              </div>

              <div class="video-actions">
                <button type="button" class="btn btn-primary btn-sm" data-action="fetch">Refresh</button>
                <button type="button" class="btn btn-secondary btn-sm" data-action="inspect">Analytics</button>
                <button type="button" class="btn btn-icon-remove" data-action="delete" aria-label="Remove video">✕</button>
              </div>
            </div>
          </article>
        `;
      })
      .join('');
  }

  function renderLeaderboard() {
    const comp = state.overview?.comparison || [];
    if (comp.length === 0) {
      els.leaderboardSection.hidden = true;
      return;
    }
    els.leaderboardSection.hidden = false;

    const leader = state.overview?.fastestVideo;
    els.fastestLeaderPill.textContent = leader
      ? `Top: ${leader.title.slice(0, 20)} (${fmtDelta(leader.hourlyDelta)})`
      : '—';

    els.leaderboardBody.innerHTML = comp
      .map(
        (item) => `
      <tr class="leader-row" data-video-id="${escHtml(item.videoId)}" style="cursor:pointer;">
        <td>
          <div class="leader-video-cell">
            <img class="leader-thumb" src="${escHtml(item.thumbnail)}" alt="">
            <span><strong>${escHtml(item.title)}</strong></span>
          </div>
        </td>
        <td class="num"><strong>${fmtNum(item.latestViews)}</strong></td>
        <td class="num ${deltaClass(item.hourlyDelta)}">${fmtDelta(item.hourlyDelta)}</td>
        <td class="num ${deltaClass(item.dailyGain)}">${fmtDelta(item.dailyGain)}</td>
        <td class="num">${fmtNum(item.hourlyRate)}/h</td>
      </tr>
    `
      )
      .join('');
  }

  async function loadInspector(videoId, scrollIntoView = true, openTab = null) {
    state.selectedVideoId = videoId;
    if (openTab) setActiveTab(openTab);
    renderVideosGrid();

    const [analytics, rawJson] = await Promise.all([
      apiJson(`/api/videos/${encodeURIComponent(videoId)}/analytics`),
      apiJson(`/api/videos/${encodeURIComponent(videoId)}/json`)
    ]);

    state.selectedAnalytics = analytics;
    state.selectedRawJson = rawJson;
    BrowserCookieStore.saveVideoHistory(videoId, rawJson);
    persistBrowserState();

    renderInspector();

    if (scrollIntoView && window.innerWidth > 768) {
      els.inspectorSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  function populateFilterOptions(monthly) {
    if (!els.analyticsFilterSelect) return;
    const baseOptions = [
      { value: 'all', label: 'All Time' },
      { value: '24h', label: 'Last 24h' },
      { value: '7d', label: 'Last 7 Days' },
      { value: '30d', label: 'Last 30 Days' },
      { value: 'this-month', label: 'This Month' }
    ];
    const monthOpts = [...(monthly || [])]
      .reverse()
      .map((m) => ({ value: `month:${m.month}`, label: m.monthLabel || m.month }));

    const allOpts = [...baseOptions, ...monthOpts];
    els.analyticsFilterSelect.innerHTML = allOpts
      .map((o) => `<option value="${escHtml(o.value)}">${escHtml(o.label)}</option>`)
      .join('');

    const valid = allOpts.some((o) => o.value === state.analyticsFilter);
    if (!valid) state.analyticsFilter = 'all';
    els.analyticsFilterSelect.value = state.analyticsFilter;
  }

  function getFilteredAnalytics(data) {
    const hourly = Array.isArray(data?.hourly) ? data.hourly : [];
    const daily = Array.isArray(data?.daily) ? data.daily : [];
    const monthly = Array.isArray(data?.monthly) ? data.monthly : [];
    const filter = state.analyticsFilter || 'all';

    if (filter === 'all') {
      return { hourly, daily, monthly };
    }

    const now = new Date();
    const pad2 = (n) => String(n).padStart(2, '0');
    const localToday = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;

    if (filter === 'this-month' || filter.startsWith('month:')) {
      const targetMonth =
        filter === 'this-month' ? localToday.slice(0, 7) : filter.slice('month:'.length);
      return {
        hourly: hourly.filter((h) => String(h.dateKey || '').startsWith(targetMonth)),
        daily: daily.filter((d) => String(d.date || '').startsWith(targetMonth)),
        monthly: monthly.filter((m) => m.month === targetMonth)
      };
    }

    const hours = filter === '24h' ? 24 : filter === '7d' ? 24 * 7 : 24 * 30;
    const cutoffMs = Date.now() - hours * 3600000;
    const cutoffDate = new Date(cutoffMs);
    const cutoffDayKey = `${cutoffDate.getFullYear()}-${pad2(cutoffDate.getMonth() + 1)}-${pad2(
      cutoffDate.getDate()
    )}`;
    const cutoffMonthKey = cutoffDayKey.slice(0, 7);

    return {
      hourly: hourly.filter((h) => new Date(h.timestamp).getTime() >= cutoffMs),
      daily: daily.filter((d) => d.date >= cutoffDayKey),
      monthly: monthly.filter((m) => m.month >= cutoffMonthKey)
    };
  }

  function renderInspector() {
    const data = state.selectedAnalytics;
    if (!data || !data.video) {
      els.inspectorSection.hidden = true;
      return;
    }

    const { video, summary, monthly = [] } = data;
    els.inspectorSection.hidden = false;
    populateFilterOptions(monthly);
    const filtered = getFilteredAnalytics(data);

    els.inspectorThumb.src = video.thumbnail || video.fallbackThumbnail;
    els.inspectorTitle.textContent = video.title;
    els.inspectorAuthor.textContent = video.author;
    els.inspectorLink.href = video.originalUrl || video.canonicalUrl;
    els.inspectorDownloadBtn.href = `/api/videos/${encodeURIComponent(
      video.videoId
    )}/json?download=1`;
    els.inspectorDownloadBtn.download = `${video.videoId}-hourly.json`;

    const trend = summary.velocityTrend || 'steady';
    els.velocityTrendPill.textContent =
      trend === 'accelerating'
        ? 'Accelerating ▲'
        : trend === 'slowing'
          ? 'Slowing ▼'
          : 'Steady';
    els.velocityTrendPill.className = `pill ${
      trend === 'accelerating'
        ? 'pill-green'
        : trend === 'slowing'
          ? 'pill-amber'
          : 'pill-blue'
    }`;

    const ms = summary.milestone;
    if (ms) {
      els.milestoneLabel.textContent = `Goal: ${fmtNum(ms.nextMilestone)} views (${ms.progressPct}%)`;
      els.milestoneFill.style.width = `${ms.progressPct}%`;
      let etaTxt = 'Tracking';
      if (ms.estHoursToMilestone !== null) {
        etaTxt =
          ms.estHoursToMilestone >= 48
            ? `~${Math.round(ms.estHoursToMilestone / 24)}d`
            : `~${ms.estHoursToMilestone}h`;
      }
      els.milestoneEta.textContent = etaTxt;
      els.milestoneSub.textContent = `${fmtNum(ms.remainingViews)} views to go`;
    }

    const peakText = summary.peakHour
      ? `${fmtDelta(summary.peakHour.delta)}`
      : '—';
    const bestDayText = summary.bestDay
      ? `${fmtDelta(summary.bestDay.dailyGain)}`
      : '—';

    els.inspectorMetrics.innerHTML = `
      <div class="mini-kpi">
        <span>Views</span>
        <strong>${fmtNum(summary.latestViews)}</strong>
      </div>
      <div class="mini-kpi">
        <span>Last Hour</span>
        <strong class="${deltaClass(summary.lastHourDelta)}">${fmtDelta(summary.lastHourDelta)}</strong>
      </div>
      <div class="mini-kpi">
        <span>Today</span>
        <strong class="${deltaClass(summary.todayGain)}">${fmtDelta(summary.todayGain)}</strong>
      </div>
      <div class="mini-kpi">
        <span>This Month</span>
        <strong class="${deltaClass(summary.thisMonthGain)}">${fmtDelta(
      summary.thisMonthGain
    )}</strong>
      </div>
      <div class="mini-kpi">
        <span>24h Gain</span>
        <strong class="${deltaClass(summary.gain24h)}">${fmtDelta(summary.gain24h)}</strong>
      </div>
      <div class="mini-kpi">
        <span>Avg / hr</span>
        <strong>${fmtNum(summary.avgPerHour)}</strong>
      </div>
      <div class="mini-kpi">
        <span>Est. +24h</span>
        <strong class="${deltaClass(summary.projectedNext24h)}">${fmtDelta(
      summary.projectedNext24h
    )}</strong>
      </div>
      <div class="mini-kpi">
        <span>Peak Hour</span>
        <strong>${escHtml(peakText)}</strong>
      </div>
      <div class="mini-kpi">
        <span>Best Day</span>
        <strong>${escHtml(bestDayText)}</strong>
      </div>
    `;

    renderChart();
    renderHourlyTable(filtered.hourly);
    renderDailyTable(filtered.daily);
    renderMonthlyTable(filtered.monthly);
    els.jsonFileLabel.textContent = `${video.videoId}.json`;
    els.rawJsonViewer.textContent = JSON.stringify(state.selectedRawJson, null, 2);
  }

  function renderChart() {
    const data = state.selectedAnalytics;
    if (!data) return;
    const filtered = getFilteredAnalytics(data);

    const container = els.chartContainer;
    const isMob = window.innerWidth <= 768;
    const width = Math.max(container.clientWidth || (isMob ? 320 : 680), 280);
    const height = isMob ? 185 : 220;
    const pad = { top: 16, right: 12, bottom: 28, left: isMob ? 46 : 58 };
    const plotW = width - pad.left - pad.right;
    const plotH = height - pad.top - pad.bottom;

    let points = [];
    let isBar = false;
    let color = '#0a84ff';

    if (state.chartMode === 'hourly-views') {
      points = filtered.hourly.map((h) => ({
        label: h.hourKey.slice(5),
        value: h.views,
        meta: `${h.hourKey} • ${fmtNum(h.views)} (${fmtDelta(h.deltaFromPrev)})`
      }));
      color = '#0a84ff';
    } else if (state.chartMode === 'hourly-delta') {
      isBar = true;
      const deltaSlice =
        filtered.hourly.length > 48 ? filtered.hourly.slice(-48) : filtered.hourly;
      points = deltaSlice.map((h) => ({
        label: h.hourKey.slice(5),
        value: h.deltaFromPrev,
        meta: `${h.hourKey} • ${fmtDelta(h.deltaFromPrev)}`
      }));
      color = '#30d158';
    } else if (state.chartMode === 'monthly-gain') {
      isBar = true;
      points = filtered.monthly.map((m) => ({
        label: m.monthLabel || m.month,
        value: m.monthlyGain,
        meta: `${m.monthLabel || m.month} • ${fmtDelta(m.monthlyGain)} (${m.daysCount}d)`
      }));
      color = '#bf5af2';
    } else {
      isBar = true;
      points = filtered.daily.map((d) => ({
        label: d.date.slice(5),
        value: d.dailyGain,
        meta: `${d.date} • ${fmtDelta(d.dailyGain)}`
      }));
      color = '#ffd60a';
    }

    if (points.length === 0) {
      container.innerHTML = `<div class="empty-state">No data for this filter.</div>`;
      return;
    }

    const values = points.map((p) => p.value);
    let minVal = Math.min(...values);
    let maxVal = Math.max(...values);

    if (isBar) {
      minVal = Math.min(0, minVal);
      if (maxVal === minVal) maxVal = minVal + 10;
    } else if (maxVal === minVal) {
      minVal = Math.max(0, minVal - 5);
      maxVal = maxVal + 5;
    } else {
      const margin = (maxVal - minVal) * 0.12;
      minVal = Math.max(0, Math.floor(minVal - margin));
      maxVal = Math.ceil(maxVal + margin);
    }

    const scaleX = (i) =>
      points.length === 1 ? pad.left + plotW / 2 : pad.left + (i / (points.length - 1)) * plotW;
    const scaleY = (v) => pad.top + plotH - ((v - minVal) / (maxVal - minVal || 1)) * plotH;

    const gridLines = [];
    for (let g = 0; g <= 3; g++) {
      const frac = g / 3;
      const val = Math.round(minVal + frac * (maxVal - minVal));
      const y = scaleY(val);
      gridLines.push(`
        <line x1="${pad.left}" y1="${y}" x2="${width - pad.right}" y2="${y}" stroke="rgba(255,255,255,0.06)" />
        <text x="${pad.left - 6}" y="${y + 4}" text-anchor="end" fill="#8e98aa" font-size="10">${fmtNum(
        val
      )}</text>
      `);
    }

    let seriesSvg = '';
    const hitTargets = [];

    if (isBar) {
      const barWidth = Math.max(8, Math.min(40, plotW / Math.max(points.length, 1) - 8));
      const step = plotW / Math.max(points.length, 1);
      const zeroY = scaleY(0);

      points.forEach((pt, i) => {
        const cx = points.length === 1 ? pad.left + plotW / 2 : pad.left + step * i + step / 2;
        const valY = scaleY(pt.value);
        const y = pt.value >= 0 ? valY : zeroY;
        const h = Math.max(3, Math.abs(zeroY - valY));
        const fill = pt.value >= 0 ? color : '#ef4444';

        seriesSvg += `<rect x="${cx - barWidth / 2}" y="${y}" width="${barWidth}" height="${h}" rx="4" fill="${fill}" opacity="0.9" />`;
        hitTargets.push({ cx, cy: y, meta: pt.meta });

        if (points.length <= 8 || i % Math.ceil(points.length / 5) === 0 || i === points.length - 1) {
          seriesSvg += `<text x="${cx}" y="${height - 8}" text-anchor="middle" fill="#8e98aa" font-size="10">${escHtml(
            pt.label
          )}</text>`;
        }
      });
    } else {
      const coords = points.map((pt, i) => ({ x: scaleX(i), y: scaleY(pt.value), pt }));
      const pathD = coords.map((c, idx) => `${idx === 0 ? 'M' : 'L'} ${c.x} ${c.y}`).join(' ');
      const areaD = `${pathD} L ${coords[coords.length - 1].x} ${pad.top + plotH} L ${
        coords[0].x
      } ${pad.top + plotH} Z`;

      seriesSvg += `
        <defs>
          <linearGradient id="areaGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="${color}" stop-opacity="0.3" />
            <stop offset="100%" stop-color="${color}" stop-opacity="0" />
          </linearGradient>
        </defs>
        <path d="${areaD}" fill="url(#areaGrad)" />
        <path d="${pathD}" fill="none" stroke="${color}" stroke-width="2.4" stroke-linejoin="round" />
      `;

      const showDots = coords.length <= 28;
      coords.forEach((c, i) => {
        if (showDots) {
          seriesSvg += `<circle cx="${c.x}" cy="${c.y}" r="3.5" fill="#080a0f" stroke="${color}" stroke-width="2" />`;
        }
        hitTargets.push({ cx: c.x, cy: c.y, meta: c.pt.meta });
        if (points.length <= 7 || i % Math.ceil(points.length / 5) === 0 || i === points.length - 1) {
          seriesSvg += `<text x="${c.x}" y="${height - 8}" text-anchor="middle" fill="#8e98aa" font-size="10">${escHtml(
            c.pt.label
          )}</text>`;
        }
      });
    }

    const hitsSvg = hitTargets
      .map(
        (h, idx) =>
          `<circle class="chart-hit" data-idx="${idx}" cx="${h.cx}" cy="${h.cy}" r="18" fill="transparent" style="cursor:pointer" />`
      )
      .join('');

    container.innerHTML = `
      <svg viewBox="0 0 ${width} ${height}" width="100%" height="${height}" role="img" aria-label="Views chart">
        ${gridLines.join('')}
        ${seriesSvg}
        ${hitsSvg}
      </svg>
      <div class="chart-tooltip" id="chartTooltip" hidden></div>
    `;

    const tooltip = document.getElementById('chartTooltip');
    const showTip = (node) => {
      const idx = Number(node.getAttribute('data-idx'));
      const item = hitTargets[idx];
      if (!item) return;
      tooltip.textContent = item.meta;
      tooltip.hidden = false;
      const left = Math.min(width - 190, Math.max(8, item.cx - 75));
      const top = Math.max(4, item.cy - 32);
      tooltip.style.left = `${left}px`;
      tooltip.style.top = `${top}px`;
    };

    container.querySelectorAll('.chart-hit').forEach((node) => {
      node.addEventListener('mouseenter', () => showTip(node));
      node.addEventListener('click', () => showTip(node));
      node.addEventListener('mouseleave', () => {
        tooltip.hidden = true;
      });
    });
  }

  function populateHourlyDayOptions(hourly) {
    if (!els.hourlyDaySelect) return;
    const days = Array.from(new Set((hourly || []).map((h) => h.dateKey).filter(Boolean))).sort().reverse();
    const opts = [
      '<option value="all">All Days</option>',
      ...days.map((d) => `<option value="${escHtml(d)}">${escHtml(d)}</option>`)
    ];
    els.hourlyDaySelect.innerHTML = opts.join('');
    if (state.hourlyDay !== 'all' && !days.includes(state.hourlyDay)) {
      state.hourlyDay = 'all';
    }
    els.hourlyDaySelect.value = state.hourlyDay;
  }

  function renderHourlyTable(hourly) {
    populateHourlyDayOptions(hourly);

    if (!hourly || hourly.length === 0) {
      if (els.hourlyCountLabel) els.hourlyCountLabel.textContent = '0 hours';
      els.hourlyTableBody.innerHTML =
        '<tr><td colspan="5" class="muted">No hourly snapshots yet.</td></tr>';
      return;
    }

    let rows = [...hourly].reverse();
    if (state.hourlyDay !== 'all') {
      rows = rows.filter((h) => h.dateKey === state.hourlyDay);
    }

    if (state.hourlyLimit === 'changed') {
      rows = rows.filter((h) => h.deltaFromPrev !== 0);
    } else if (state.hourlyLimit !== 'all') {
      const limit = Number(state.hourlyLimit) || 12;
      rows = rows.slice(0, limit);
    }

    if (els.hourlyCountLabel) {
      els.hourlyCountLabel.textContent = `Showing ${rows.length} of ${hourly.length} hours`;
    }

    if (rows.length === 0) {
      els.hourlyTableBody.innerHTML =
        '<tr><td colspan="5" class="muted">No matching hourly rows for this filter.</td></tr>';
      return;
    }

    els.hourlyTableBody.innerHTML = rows
      .map(
        (h) => `
      <tr>
        <td class="num">${escHtml(h.hourKey.slice(5))}</td>
        <td class="num"><strong>${fmtNum(h.views)}</strong></td>
        <td class="num ${deltaClass(h.deltaFromPrev)}">${fmtDelta(h.deltaFromPrev)}</td>
        <td class="num ${deltaClass(h.pctChange)}">${h.pctChange > 0 ? '+' : ''}${h.pctChange}%</td>
        <td class="num">${fmtNum(h.ratePerHour)}</td>
      </tr>
    `
      )
      .join('');
  }

  function renderDailyTable(daily) {
    if (!daily || daily.length === 0) {
      els.dailyTableBody.innerHTML = '<tr><td colspan="5" class="muted">No daily summaries yet.</td></tr>';
      return;
    }

    const rows = [...daily].reverse();
    els.dailyTableBody.innerHTML = rows
      .map(
        (d) => `
      <tr>
        <td class="num"><strong>${escHtml(d.date)}</strong></td>
        <td class="num">${fmtNum(d.endViews)}</td>
        <td class="num ${deltaClass(d.dailyGain)}"><strong>${fmtDelta(d.dailyGain)}</strong></td>
        <td class="num ${deltaClass(d.dayOverDayDiff)}">${
          d.dayOverDayDiff === null ? '—' : fmtDelta(d.dayOverDayDiff)
        }</td>
        <td class="num">${fmtNum(d.hourlyCount)}</td>
      </tr>
    `
      )
      .join('');
  }

  function renderMonthlyTable(monthly) {
    if (!els.monthlyTableBody) return;
    if (!monthly || monthly.length === 0) {
      els.monthlyTableBody.innerHTML =
        '<tr><td colspan="5" class="muted">No monthly data for this filter.</td></tr>';
      return;
    }

    const rows = [...monthly].reverse();
    els.monthlyTableBody.innerHTML = rows
      .map(
        (m) => `
      <tr>
        <td><strong>${escHtml(m.monthLabel || m.month)}</strong></td>
        <td class="num">${fmtNum(m.endViews)}</td>
        <td class="num ${deltaClass(m.monthlyGain)}"><strong>${fmtDelta(m.monthlyGain)}</strong></td>
        <td class="num ${deltaClass(m.monthOverMonthDiff)}">${
          m.monthOverMonthDiff === null ? '—' : fmtDelta(m.monthOverMonthDiff)
        }</td>
        <td class="num">${fmtNum(m.daysCount)}</td>
      </tr>
    `
      )
      .join('');
  }

  function setActiveTab(tabName) {
    state.activeTab = tabName;
    document.querySelectorAll('.tab-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.tab === tabName);
    });
    document.getElementById('tabHourly').classList.toggle('active', tabName === 'hourly');
    document.getElementById('tabDaily').classList.toggle('active', tabName === 'daily');
    document.getElementById('tabMonthly').classList.toggle('active', tabName === 'monthly');
    document.getElementById('tabJson').classList.toggle('active', tabName === 'json');
  }

  // Event Listeners
  document.querySelectorAll('.itab-btn').forEach((btn) => {
    btn.addEventListener('click', () => setMobileTab(btn.dataset.mobTab));
  });

  els.backToVideosBtn.addEventListener('click', () => setMobileTab('videos'));

  els.addVideoForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const raw = els.videoUrlInput.value.trim();
    if (!raw) return;

    els.addVideoBtn.disabled = true;
    els.addVideoBtn.textContent = '...';

    try {
      await addLinksToServer(raw);
      els.videoUrlInput.value = '';
      els.videoUrlInput.blur();
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      els.addVideoBtn.disabled = false;
      els.addVideoBtn.textContent = 'Add';
    }
  });

  els.syncAllBtn.addEventListener('click', async () => {
    els.syncAllBtn.disabled = true;
    els.syncAllBtn.textContent = 'Syncing...';
    try {
      const res = await apiJson('/api/fetch-all', { method: 'POST' });
      if (res.skipped) {
        showToast(res.reason, 'info');
      } else {
        const totalDiff = (res.results || []).reduce((acc, r) => acc + (r.liveDiff || 0), 0);
        showToast(
          `Synced ${res.summary.succeeded}/${res.summary.total} (${fmtDelta(totalDiff)})`,
          'success'
        );
      }
      await loadOverview(false);
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      els.syncAllBtn.disabled = false;
      els.syncAllBtn.textContent = 'Refresh All';
    }
  });

  els.videosGrid.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-action]');
    const card = e.target.closest('.video-card');
    if (!btn || !card) return;

    const videoId = card.dataset.videoId;
    const action = btn.dataset.action;

    if (action === 'inspect') {
      await loadInspector(videoId, true, 'hourly');
      if (window.innerWidth <= 768) setMobileTab('analytics');
    } else if (action === 'fetch') {
      const prevText = btn.textContent;
      btn.disabled = true;
      btn.textContent = '...';
      try {
        const res = await apiJson(`/api/videos/${encodeURIComponent(videoId)}/fetch`, {
          method: 'POST'
        });
        showToast(
          `${res.video.title}: ${fmtNum(res.video.latestViews)} (${fmtDelta(res.liveDiff)})`,
          'success'
        );
        await loadOverview(false);
        if (state.selectedVideoId === videoId) {
          state.selectedAnalytics = res.analytics;
          await loadInspector(videoId, false);
        }
      } catch (err) {
        showToast(err.message, 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = prevText;
      }
    } else if (action === 'delete') {
      const video = state.videos.find((v) => v.videoId === videoId);
      if (!confirm(`Remove "${video?.title || videoId}"?`)) return;
      try {
        await apiJson(`/api/videos/${encodeURIComponent(videoId)}`, { method: 'DELETE' });
        BrowserCookieStore.removeVideoHistory(videoId);
        showToast(`Removed ${video?.title || videoId}`, 'info');
        if (state.selectedVideoId === videoId) state.selectedVideoId = null;
        await loadOverview(true);
      } catch (err) {
        showToast(err.message, 'error');
      }
    }
  });

  els.leaderboardBody.addEventListener('click', async (e) => {
    const row = e.target.closest('tr[data-video-id]');
    if (!row) return;
    await loadInspector(row.dataset.videoId, true, 'hourly');
  });

  els.inspectorFetchBtn.addEventListener('click', async () => {
    if (!state.selectedVideoId) return;
    els.inspectorFetchBtn.disabled = true;
    els.inspectorFetchBtn.textContent = '...';
    try {
      const res = await apiJson(
        `/api/videos/${encodeURIComponent(state.selectedVideoId)}/fetch`,
        { method: 'POST' }
      );
      showToast(
        `${res.video.title}: ${fmtNum(res.video.latestViews)} (${fmtDelta(res.liveDiff)})`,
        'success'
      );
      await loadOverview(false);
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      els.inspectorFetchBtn.disabled = false;
      els.inspectorFetchBtn.textContent = 'Refresh';
    }
  });

  if (els.analyticsFilterSelect) {
    els.analyticsFilterSelect.addEventListener('change', (e) => {
      state.analyticsFilter = e.target.value;
      persistBrowserState();
      renderInspector();
    });
  }

  if (els.hourlyDaySelect) {
    els.hourlyDaySelect.addEventListener('change', (e) => {
      state.hourlyDay = e.target.value;
      if (state.selectedAnalytics) {
        const filtered = getFilteredAnalytics(state.selectedAnalytics);
        renderHourlyTable(filtered.hourly);
      }
    });
  }

  if (els.hourlyLimitSelect) {
    els.hourlyLimitSelect.value = state.hourlyLimit;
    els.hourlyLimitSelect.addEventListener('change', (e) => {
      state.hourlyLimit = e.target.value;
      persistBrowserState();
      if (state.selectedAnalytics) {
        const filtered = getFilteredAnalytics(state.selectedAnalytics);
        renderHourlyTable(filtered.hourly);
      }
    });
  }

  document.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.chartMode === state.chartMode);
    btn.addEventListener('click', () => {
      state.chartMode = btn.dataset.chartMode;
      document.querySelectorAll('.seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
      persistBrowserState();
      renderChart();
    });
  });

  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => setActiveTab(btn.dataset.tab));
  });

  els.copyJsonBtn.addEventListener('click', async () => {
    const ok = await copyText(els.rawJsonViewer.textContent);
    showToast(ok ? 'Copied JSON' : 'Copy failed', ok ? 'success' : 'error');
  });

  els.searchInput.addEventListener('input', (e) => {
    state.searchQuery = e.target.value;
    renderVideosGrid();
  });

  if (els.fiveMonthsStrip) {
    els.fiveMonthsStrip.addEventListener('click', async (e) => {
      const card = e.target.closest('button[data-month]');
      if (!card || card.disabled) return;
      state.analyticsFilter = `month:${card.dataset.month}`;
      state.chartMode = 'monthly-gain';
      document
        .querySelectorAll('.seg-btn')
        .forEach((b) => b.classList.toggle('active', b.dataset.chartMode === 'monthly-gain'));
      setActiveTab('monthly');
      persistBrowserState();

      if (!state.selectedVideoId && state.videos.length > 0) {
        await loadInspector(state.videos[0].videoId, true, 'monthly');
      } else {
        renderInspector();
        if (window.innerWidth > 768 && !els.inspectorSection.hidden) {
          els.inspectorSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      }
      if (window.innerWidth <= 768) setMobileTab('analytics');
    });
  }

  window.addEventListener('resize', () => {
    if (!els.inspectorSection.hidden) renderChart();
  });

  (async () => {
    try {
      const params = new URLSearchParams(window.location.search);
      const addParam = params.get('add') || params.get('url') || params.get('text');
      if (addParam) {
        window.history.replaceState({}, '', window.location.pathname);
        await addLinksToServer(addParam);
      } else {
        await loadOverview(true);
      }
    } catch (err) {
      showToast(err.message, 'error');
    }
  })();

  setInterval(() => {
    loadOverview(false).catch(() => {});
  }, 60000);
})();
