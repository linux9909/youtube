'use strict';

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const SHORTENER_HOSTS = new Set([
  'youtube.app.goo.gl',
  'goo.gl',
  'yt.be',
  'bit.ly',
  'tinyurl.com',
  't.co',
  'ow.ly',
  'buff.ly',
  'rb.gy'
]);

const CONSENT_COOKIE = 'CONSENT=YES+cb; SOCS=CAESEwgDEgk0ODE3Nzk3MjQaAmVuIAEaBgiA_LyaBg';
const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';

function stripInvisible(str) {
  return String(str || '').replace(/[\u200B-\u200F\uFEFF\u00A0]/g, ' ');
}

function cleanToken(str) {
  return stripInvisible(str)
    .trim()
    .replace(/^["'`“‘(<\[{]+/, '')
    .replace(/["'`”’>\]}),.;!?]+$/, '');
}

/**
 * Extracts an 11-character YouTube video ID from any YouTube URL, share text, or raw ID.
 */
function extractVideoId(input, depth = 0) {
  if (!input || typeof input !== 'string' || depth > 3) return null;
  const normalized = stripInvisible(input);
  const trimmed = cleanToken(normalized);
  if (!trimmed) return null;

  if (VIDEO_ID_RE.test(trimmed)) {
    return trimmed;
  }

  // Extract embedded URLs from share text (e.g. "Title — https://youtu.be/...?si=...")
  const embeddedUrls = normalized.match(/https?:\/\/[^\s"'<>“”‘’]+/gi);
  if (embeddedUrls && embeddedUrls.length > 0) {
    for (const candidate of embeddedUrls) {
      const cleanedCandidate = cleanToken(candidate);
      if (cleanedCandidate !== trimmed) {
        const id = extractVideoId(cleanedCandidate, depth + 1);
        if (id) return id;
      }
    }
  }

  let parsed;
  try {
    const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    parsed = new URL(withProto);
  } catch {
    // Final regex scan for v= or youtu.be/ inside malformed strings
    const rx = normalized.match(
      /(?:youtu\.be\/|youtube\.com\/(?:shorts|live|embed|v|e|watch)\/|[?&]vi?=)([A-Za-z0-9_-]{11})/i
    );
    return rx ? rx[1] : null;
  }

  const host = parsed.hostname.replace(/^www\./i, '').toLowerCase();

  // Google redirect / attribution links (?u=..., ?q=..., ?url=...)
  for (const param of ['u', 'q', 'url']) {
    const nested = parsed.searchParams.get(param);
    if (nested) {
      let decoded = nested;
      try {
        decoded = decodeURIComponent(nested);
      } catch {
        // use raw
      }
      if (decoded.startsWith('/')) {
        decoded = `https://www.youtube.com${decoded}`;
      }
      const nestedId = extractVideoId(decoded, depth + 1);
      if (nestedId) return nestedId;
    }
  }

  if (host === 'youtu.be' || host.endsWith('.youtu.be')) {
    const vParam = parsed.searchParams.get('v') || parsed.searchParams.get('vi');
    if (vParam && VIDEO_ID_RE.test(vParam)) return vParam;

    const parts = parsed.pathname.split('/').filter(Boolean);
    if (parts.length === 1 && VIDEO_ID_RE.test(parts[0])) {
      return parts[0];
    }
    if (parts.length >= 2 && ['shorts', 'live', 'embed', 'v', 'e', 'watch'].includes(parts[0])) {
      return VIDEO_ID_RE.test(parts[1]) ? parts[1] : null;
    }
    return null;
  }

  const isYoutubeHost =
    host === 'youtube.com' ||
    host.endsWith('.youtube.com') ||
    host === 'youtube-nocookie.com' ||
    host.endsWith('.youtube-nocookie.com');

  if (isYoutubeHost) {
    const vParam = parsed.searchParams.get('v') || parsed.searchParams.get('vi');
    if (vParam && VIDEO_ID_RE.test(vParam)) {
      return vParam;
    }
    const parts = parsed.pathname.split('/').filter(Boolean);
    if (
      parts.length >= 2 &&
      ['shorts', 'live', 'embed', 'v', 'e', 'watch', 'video'].includes(parts[0])
    ) {
      return VIDEO_ID_RE.test(parts[1]) ? parts[1] : null;
    }
  }

  return null;
}

/**
 * Splits multi-line, comma-separated, or space-separated URLs/IDs/share-text into unique entries.
 */
function parseBulkInputs(rawInput) {
  if (!rawInput || typeof rawInput !== 'string') return [];

  const normalized = stripInvisible(rawInput);
  const seen = new Set();
  const results = [];

  const urlMatches = normalized.match(/https?:\/\/[^\s"'<>“”‘’]+/gi) || [];
  for (const rawUrl of urlMatches) {
    const cleaned = cleanToken(rawUrl);
    const videoId = extractVideoId(cleaned);
    if (videoId && !seen.has(videoId)) {
      seen.add(videoId);
      results.push({ videoId, originalUrl: cleaned });
    }
  }

  const tokens = normalized
    .split(/[\r\n,\s]+/)
    .map((s) => cleanToken(s))
    .filter(Boolean);

  for (const token of tokens) {
    const videoId = extractVideoId(token);
    if (videoId && !seen.has(videoId)) {
      seen.add(videoId);
      results.push({ videoId, originalUrl: token });
    }
  }

  return results;
}

/**
 * Resolves known mobile shortener URLs and /clip/ pages by following redirects or reading embedded videoId.
 */
async function resolveShortLinks(rawInput) {
  const direct = parseBulkInputs(rawInput);
  if (direct.length > 0 || !rawInput || typeof rawInput !== 'string') {
    return direct;
  }

  const normalized = stripInvisible(rawInput);
  const urlMatches = normalized.match(/https?:\/\/[^\s"'<>“”‘’]+/gi) || [];
  const results = [];
  const seen = new Set();

  for (const rawUrl of urlMatches.slice(0, 5)) {
    const cleaned = cleanToken(rawUrl);
    let parsed;
    try {
      parsed = new URL(cleaned);
    } catch {
      continue;
    }
    const host = parsed.hostname.replace(/^www\./i, '').toLowerCase();
    const isClip = host.endsWith('youtube.com') && parsed.pathname.startsWith('/clip/');
    if (!SHORTENER_HOSTS.has(host) && !host.endsWith('.youtube.com') && !isClip) continue;

    try {
      const res = await fetch(cleaned, {
        method: 'GET',
        redirect: 'follow',
        headers: { 'User-Agent': IPHONE_UA, Cookie: CONSENT_COOKIE },
        signal: AbortSignal.timeout(8000)
      });
      let resolvedId = extractVideoId(res.url);
      if (!resolvedId && res.ok) {
        const html = await res.text();
        const vidMatch = html.match(/"videoId":"([A-Za-z0-9_-]{11})"/);
        if (vidMatch) resolvedId = vidMatch[1];
      }
      if (resolvedId && !seen.has(resolvedId)) {
        seen.add(resolvedId);
        results.push({ videoId: resolvedId, originalUrl: cleaned });
      }
    } catch {
      // ignore redirect resolution errors
    }
  }

  return results;
}

function extractJsonObject(html, markers) {
  for (const marker of markers) {
    const idx = html.indexOf(marker);
    if (idx === -1) continue;

    let start = idx + marker.length;
    while (start < html.length && html[start] !== '{') {
      if (html[start] === ';' || html[start] === '\n') break;
      start++;
    }
    if (html[start] !== '{') continue;

    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < html.length; i++) {
      const ch = html[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
      } else {
        if (ch === '"') inStr = true;
        else if (ch === '{') depth++;
        else if (ch === '}') {
          depth--;
          if (depth === 0) {
            try {
              return JSON.parse(html.slice(start, i + 1));
            } catch {
              break;
            }
          }
        }
      }
    }
  }
  return null;
}

function decodeHtmlEntities(str) {
  if (!str) return '';
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'");
}

function pickBestThumbnail(thumbnails, videoId) {
  if (Array.isArray(thumbnails) && thumbnails.length > 0) {
    const sorted = [...thumbnails].sort((a, b) => (b.width || 0) - (a.width || 0));
    if (sorted[0]?.url) return sorted[0].url;
  }
  return `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
}

function parseWatchHtml(html, videoId) {
  const playerResponse = extractJsonObject(html, [
    'var ytInitialPlayerResponse = ',
    'ytInitialPlayerResponse = ',
    'window["ytInitialPlayerResponse"] = '
  ]);

  const details = playerResponse?.videoDetails;
  const micro = playerResponse?.microformat?.playerMicroformatRenderer;
  const playability = playerResponse?.playabilityStatus;

  if (playability?.status === 'ERROR' && !details) {
    throw new Error(playability.reason || `Video ${videoId} unavailable`);
  }

  let title = details?.title;
  let author = details?.author;
  let rawViewCount = details?.viewCount;
  let durationSeconds = details?.lengthSeconds ? Number(details.lengthSeconds) : null;
  const thumbnail = pickBestThumbnail(details?.thumbnail?.thumbnails, videoId);
  const publishedAt = micro?.publishDate || micro?.uploadDate || null;
  const isLive = Boolean(details?.isLiveContent && details?.isLive);

  if (!rawViewCount) {
    const vcMatch =
      html.match(/"viewCount":"(\d+)"/) ||
      html.match(/\\"viewCount\\":\\"(\d+)\\"/) ||
      html.match(/<meta itemprop="interactionCount" content="(\d+)">/) ||
      html.match(/"interactionCount"\s*:\s*"?(\d+)"?/);
    if (vcMatch) {
      rawViewCount = vcMatch[1];
    } else {
      const rendererMatch = html.match(
        /"videoViewCountRenderer":\{"viewCount":\{"simpleText":"([^"]+)"\}/
      );
      if (rendererMatch) {
        const parsedHuman = parseHumanViewCount(rendererMatch[1]);
        if (Number.isFinite(parsedHuman)) rawViewCount = String(parsedHuman);
      }
    }
  }
  if (!title) {
    const titleMatch =
      html.match(/<meta name="title" content="([^"]*)">/) ||
      html.match(/<meta property="og:title" content="([^"]*)">/) ||
      html.match(/<title>(.*?) - YouTube<\/title>/);
    if (titleMatch) title = decodeHtmlEntities(titleMatch[1]);
  }
  if (!author) {
    const authorMatch =
      html.match(/"author":"([^"]*)"/) ||
      html.match(/\\"author\\":\\"([^\\"]*)\\"/) ||
      html.match(/<link itemprop="name" content="([^"]*)">/);
    if (authorMatch) author = decodeHtmlEntities(authorMatch[1]);
  }

  const views = rawViewCount !== undefined && rawViewCount !== null ? Number(rawViewCount) : NaN;
  return {
    title,
    author,
    views,
    thumbnail,
    durationSeconds,
    publishedAt,
    isLive
  };
}

function parseHumanViewCount(text) {
  if (!text || typeof text !== 'string') return NaN;
  const clean = text.trim().toLowerCase();
  if (clean.includes('no views')) return 0;
  const exact = clean.match(/^([\d,]+)\s*views?$/);
  if (exact) return Number(exact[1].replace(/,/g, ''));
  const compact = clean.match(/^([\d.]+)\s*([kmb])\s*views?$/i);
  if (compact) {
    const mult = { k: 1e3, m: 1e6, b: 1e9 }[compact[2].toLowerCase()];
    return Math.round(Number(compact[1]) * mult);
  }
  const digitsOnly = clean.replace(/[^\d]/g, '');
  return digitsOnly ? Number(digitsOnly) : NaN;
}

async function fetchViaInnertubeAndOembed(videoId, desktopHeaders) {
  let apiKey = null;
  let clientVer = '2.20241201.00.00';
  let visitorData = null;

  for (const probeUrl of [
    `https://www.youtube.com/embed/${videoId}?hl=en`,
    `https://www.youtube.com/watch?v=${videoId}&hl=en`
  ]) {
    try {
      const res = await fetch(probeUrl, {
        headers: desktopHeaders,
        signal: AbortSignal.timeout(7500)
      });
      if (!res.ok) continue;
      const html = await res.text();
      apiKey = html.match(/"INNERTUBE_API_KEY":"([^"]+)"/)?.[1] || apiKey;
      clientVer = html.match(/"INNERTUBE_CLIENT_VERSION":"([^"]+)"/)?.[1] || clientVer;
      visitorData = html.match(/"visitorData":"([^"]+)"/)?.[1] || visitorData;
      if (apiKey) break;
    } catch {
      // try next probe URL
    }
  }

  if (!apiKey) return null;

  const innertubeHeaders = {
    ...desktopHeaders,
    'Content-Type': 'application/json',
    ...(visitorData ? { 'X-Goog-Visitor-Id': visitorData } : {})
  };

  const makeClientBody = (clientName, version) => ({
    context: {
      client: {
        clientName,
        clientVersion: version,
        hl: 'en',
        gl: 'US',
        ...(visitorData ? { visitorData } : {})
      }
    },
    videoId
  });

  let title = null;
  let author = null;
  let views = NaN;
  let durationSeconds = null;
  let thumbnail = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
  let isLive = false;

  for (const [cName, cVer] of [
    ['WEB', clientVer],
    ['MWEB', '2.20241201.00.00']
  ]) {
    if (Number.isFinite(views)) break;
    try {
      const playerRes = await fetch(
        `https://www.youtube.com/youtubei/v1/player?key=${apiKey}&prettyPrint=false`,
        {
          method: 'POST',
          headers: innertubeHeaders,
          body: JSON.stringify(makeClientBody(cName, cVer)),
          signal: AbortSignal.timeout(7500)
        }
      );
      if (playerRes.ok) {
        const pJson = await playerRes.json();
        const d = pJson?.videoDetails;
        if (d) {
          title = d.title || title;
          author = d.author || author;
          if (d.viewCount !== undefined) views = Number(d.viewCount);
          if (d.lengthSeconds) durationSeconds = Number(d.lengthSeconds);
          thumbnail = pickBestThumbnail(d.thumbnail?.thumbnails, videoId);
          isLive = Boolean(d.isLiveContent && d.isLive);
        }
      }
    } catch {
      // try next client or /next
    }
  }

  for (const [cName, cVer] of [
    ['WEB', clientVer],
    ['MWEB', '2.20241201.00.00']
  ]) {
    if (Number.isFinite(views)) break;
    try {
      const nextRes = await fetch(
        `https://www.youtube.com/youtubei/v1/next?key=${apiKey}&prettyPrint=false`,
        {
          method: 'POST',
          headers: innertubeHeaders,
          body: JSON.stringify(makeClientBody(cName, cVer)),
          signal: AbortSignal.timeout(7500)
        }
      );
      if (nextRes.ok) {
        const nJson = await nextRes.json();
        const contents =
          nJson?.contents?.twoColumnWatchNextResults?.results?.results?.contents ||
          nJson?.contents?.singleColumnWatchNextResults?.results?.results?.contents ||
          [];
        const primary = contents.find((c) => c.videoPrimaryInfoRenderer)?.videoPrimaryInfoRenderer;
        const secondary = contents.find((c) => c.videoSecondaryInfoRenderer)
          ?.videoSecondaryInfoRenderer;
        if (!title) {
          title = primary?.title?.runs?.map((r) => r.text).join('') || title;
        }
        if (!author) {
          author = secondary?.owner?.videoOwnerRenderer?.title?.runs?.[0]?.text || author;
        }
        const vcRenderer = primary?.viewCount?.videoViewCountRenderer;
        const vcText =
          vcRenderer?.viewCount?.simpleText || vcRenderer?.shortViewCount?.simpleText || '';
        let parsedVc = parseHumanViewCount(vcText);
        if (!Number.isFinite(parsedVc)) {
          // Mobile singleColumnWatchNextResults fallback scan
          const rawStr = JSON.stringify(nJson);
          const mVc =
            rawStr.match(/"viewCount":"(\d+)"/)?.[1] ||
            rawStr.match(/"simpleText":"([\d,]+)\s+views?"/i)?.[1];
          if (mVc) parsedVc = parseHumanViewCount(mVc);
        }
        if (Number.isFinite(parsedVc)) views = parsedVc;
      }
    } catch {
      // try next client
    }
  }

  if (!title || !author) {
    try {
      const oeRes = await fetch(
        `https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${videoId}&format=json`,
        { signal: AbortSignal.timeout(5000) }
      );
      if (oeRes.ok) {
        const oe = await oeRes.json();
        title = title || oe.title;
        author = author || oe.author_name;
        if (oe.thumbnail_url) thumbnail = oe.thumbnail_url;
      }
    } catch {
      // ignore oembed failure
    }
  }

  return Number.isFinite(views)
    ? { title, author, views, thumbnail, durationSeconds, publishedAt: null, isLive }
    : null;
}

/**
 * Fetches live YouTube video metadata & exact view count directly with multi-endpoint fallbacks.
 */
async function fetchVideoLiveOnce(videoId) {
  const canonicalUrl = `https://www.youtube.com/watch?v=${videoId}`;
  const desktopHeaders = {
    'User-Agent': DESKTOP_UA,
    'Accept-Language': 'en-US,en;q=0.9',
    Accept: 'text/html,application/xhtml+xml',
    Cookie: CONSENT_COOKIE
  };
  const mobileHeaders = {
    'User-Agent': IPHONE_UA,
    'Accept-Language': 'en-US,en;q=0.9',
    Accept: 'text/html,application/xhtml+xml',
    Cookie: CONSENT_COOKIE
  };

  let parsed = null;

  // 1. Standard watch page
  try {
    const res = await fetch(`${canonicalUrl}&bpctr=9999999999&has_verified=1&hl=en`, {
      headers: desktopHeaders,
      signal: AbortSignal.timeout(7500)
    });
    if (res.ok) {
      parsed = parseWatchHtml(await res.text(), videoId);
    }
  } catch {
    // try fallbacks
  }

  // 2. Mobile watch page (iPhone UA)
  if (!parsed || !Number.isFinite(parsed.views)) {
    try {
      const mRes = await fetch(`https://m.youtube.com/watch?v=${videoId}&hl=en`, {
        headers: mobileHeaders,
        signal: AbortSignal.timeout(7500)
      });
      if (mRes.ok) {
        const mParsed = parseWatchHtml(await mRes.text(), videoId);
        if (Number.isFinite(mParsed.views)) parsed = mParsed;
      }
    } catch {
      // try shorts fallback
    }
  }

  // 3. Shorts endpoint fallback
  if (!parsed || !Number.isFinite(parsed.views)) {
    try {
      const shortsRes = await fetch(`https://www.youtube.com/shorts/${videoId}`, {
        headers: desktopHeaders,
        signal: AbortSignal.timeout(7500)
      });
      if (shortsRes.ok) {
        const shortsParsed = parseWatchHtml(await shortsRes.text(), videoId);
        if (Number.isFinite(shortsParsed.views)) parsed = shortsParsed;
      }
    } catch {
      // try Innertube fallback
    }
  }

  // 4. Embed + Innertube /player & /next + oEmbed fallback (resilient on Vercel/datacenter IPs)
  if (!parsed || !Number.isFinite(parsed.views)) {
    try {
      const innertubeParsed = await fetchViaInnertubeAndOembed(videoId, desktopHeaders);
      if (innertubeParsed && Number.isFinite(innertubeParsed.views)) {
        parsed = innertubeParsed;
      }
    } catch {
      // handled below
    }
  }

  if (!parsed || !Number.isFinite(parsed.views)) {
    throw new Error(`Could not extract view count for ${videoId}`);
  }

  return {
    videoId,
    canonicalUrl,
    title: parsed.title || `Video ${videoId}`,
    author: parsed.author || 'Unknown Channel',
    views: parsed.views,
    thumbnail: parsed.thumbnail,
    fallbackThumbnail: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
    durationSeconds: Number.isFinite(parsed.durationSeconds) ? parsed.durationSeconds : null,
    publishedAt: parsed.publishedAt,
    isLive: parsed.isLive,
    fetchedAt: new Date().toISOString()
  };
}

/**
 * Fetches live YouTube video metadata & exact view count directly with multi-endpoint fallbacks and retry.
 */
async function fetchVideoLive(videoId) {
  if (!VIDEO_ID_RE.test(videoId)) {
    throw new Error(`Invalid YouTube video ID: ${videoId}`);
  }

  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await fetchVideoLiveOnce(videoId);
    } catch (err) {
      lastErr = err;
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 350));
      }
    }
  }
  throw lastErr;
}

module.exports = {
  extractVideoId,
  parseBulkInputs,
  resolveShortLinks,
  parseHumanViewCount,
  fetchViaInnertubeAndOembed,
  fetchVideoLive
};
