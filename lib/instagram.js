import fs from 'node:fs/promises';

const RESERVED_PATHS = new Set([
  'p', 'reel', 'reels', 'tv', 'stories', 'explore',
  'accounts', 'direct', 'about', 'legal', 'developer'
]);

/**
 * Извлекает чистый username из ссылки Instagram или строки вида @username.
 */
export function normalizeUsername(input) {
  if (!input || typeof input !== 'string') {
    throw new Error('Вставьте ссылку на профиль Instagram или @username.');
  }

  let value = input.trim();

  if (/^https?:\/\//i.test(value) || value.toLowerCase().includes('instagram.com')) {
    const withProtocol = /^https?:\/\//i.test(value) ? value : `https://${value}`;
    let parsed;
    try {
      parsed = new URL(withProtocol);
    } catch {
      throw new Error('Не удалось распознать ссылку. Пример: https://www.instagram.com/username/');
    }

    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (!host.endsWith('instagram.com')) {
      throw new Error('Нужна ссылка именно на instagram.com.');
    }

    const segments = parsed.pathname.split('/').filter(Boolean);
    if (segments.length === 0) {
      throw new Error('В ссылке отсутствует имя профиля.');
    }

    const first = segments[0].toLowerCase();
    if (RESERVED_PATHS.has(first)) {
      throw new Error('Вставьте ссылку на сам профиль блога, а не на отдельный пост или Reels.');
    }

    value = segments[0];
  }

  value = value.replace(/^@+/, '').replace(/\/+$/, '').trim();

  if (!/^[a-zA-Z0-9._]{1,30}$/.test(value)) {
    throw new Error('Некорректный формат username Instagram. Разрешены латинские буквы, цифры, точка и подчёркивание.');
  }

  return value.toLowerCase();
}

function extractHashtags(caption = '', existing = []) {
  const set = new Set(Array.isArray(existing) ? existing.map((h) => String(h).replace(/^#/, '').toLowerCase()) : []);
  const matches = String(caption).match(/#([\p{L}\p{N}_]+)/gu) || [];
  for (const tag of matches) {
    set.add(tag.slice(1).toLowerCase());
  }
  return Array.from(set);
}

/**
 * Запрашивает публичный профиль и последние посты/Reels через Apify REST API (без логина/пароля).
 */
export async function fetchProfileViaApify(username, { token, actorId = 'apify~instagram-profile-scraper' }) {
  if (!token) {
    throw new Error('Не задан APIFY_TOKEN в файле .env.');
  }

  const encodedActor = encodeURIComponent(actorId.replace('/', '~'));
  const endpoint = `https://api.apify.com/v2/acts/${encodedActor}/run-sync-get-dataset-items?token=${encodeURIComponent(token)}&timeout=120`;

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ usernames: [username] }),
    signal: AbortSignal.timeout(130000)
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    if (response.status === 401 || response.status === 403) {
      throw new Error('Apify отклонил APIFY_TOKEN. Проверьте ключ в .env.');
    }
    if (response.status === 402) {
      throw new Error('Закончился бесплатный лимит кредитов Apify на этот месяц.');
    }
    throw new Error(`Ошибка Apify (${response.status}): ${errText.slice(0, 220)}`);
  }

  const items = await response.json();
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error(`Профиль @${username} не найден или временно недоступен.`);
  }

  const raw = items[0];
  if (raw.error) {
    throw new Error(`Apify вернул ошибку: ${raw.errorDescription || raw.error}`);
  }
  if (raw.private || raw.isPrivate) {
    throw new Error(`Аккаунт @${username} закрытый (Private). По одной ссылке без входа можно анализировать только открытые профили.`);
  }

  const latestRaw = Array.isArray(raw.latestPosts)
    ? raw.latestPosts
    : Array.isArray(raw.posts)
      ? raw.posts
      : [];

  const posts = latestRaw.map((p, idx) => {
    const caption = p.caption || '';
    const isVideo = Boolean(
      p.isVideo ||
      p.videoUrl ||
      p.type === 'Video' ||
      p.productType === 'clips' ||
      p.productType === 'reels'
    );
    const views = Number(p.videoPlayCount ?? p.videoViewCount ?? p.playCount ?? p.viewCount ?? 0) || 0;
    const likes = Number(p.likesCount ?? p.likes ?? 0);
    const comments = Number(p.commentsCount ?? p.comments ?? 0);
    const shortCode = p.shortCode || p.shortcode || `post-${idx + 1}`;
    const url = p.url || (shortCode ? `https://www.instagram.com/p/${shortCode}/` : '');

    return {
      id: p.id || shortCode,
      shortCode,
      url,
      type: isVideo ? (p.productType === 'clips' || p.videoUrl ? 'reel' : 'video') : (p.type === 'Sidecar' ? 'carousel' : 'image'),
      isVideo,
      caption,
      hashtags: extractHashtags(caption, p.hashtags),
      likes: likes < 0 ? 0 : likes,
      comments: comments < 0 ? 0 : comments,
      views,
      timestamp: p.timestamp || null,
      displayUrl: p.displayUrl || p.thumbnailUrl || null,
      videoUrl: p.videoUrl || null,
      videoDuration: Number(p.videoDuration || 0) || null
    };
  });

  return {
    username: raw.username || username,
    fullName: raw.fullName || raw.username || username,
    biography: raw.biography || '',
    externalUrl: raw.externalUrl || raw.website || null,
    category: raw.businessCategoryName || raw.categoryName || null,
    isVerified: Boolean(raw.verified || raw.isVerified),
    isBusiness: Boolean(raw.isBusinessAccount),
    followersCount: Number(raw.followersCount ?? 0) || 0,
    followsCount: Number(raw.followsCount ?? 0) || 0,
    postsCount: Number(raw.postsCount ?? posts.length) || 0,
    profilePicUrl: raw.profilePicUrlHD || raw.profilePicUrl || null,
    posts
  };
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 !== 0 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

/**
 * Считает объективные публичные метрики блога.
 */
export function computePublicStats(profile) {
  const posts = profile.posts || [];
  const followers = Math.max(profile.followersCount || 0, 1);

  const avgLikes = posts.length
    ? Math.round(posts.reduce((sum, p) => sum + p.likes, 0) / posts.length)
    : 0;
  const avgComments = posts.length
    ? Number((posts.reduce((sum, p) => sum + p.comments, 0) / posts.length).toFixed(1))
    : 0;

  const erPercent = profile.followersCount > 0 && posts.length > 0
    ? Number((((avgLikes + avgComments) / followers) * 100).toFixed(2))
    : 0;

  const videoPosts = posts.filter((p) => p.isVideo && p.views > 0);
  const viewList = videoPosts.map((p) => p.views);
  const avgViews = viewList.length
    ? Math.round(viewList.reduce((sum, v) => sum + v, 0) / viewList.length)
    : 0;
  const medianViews = median(viewList);
  const viewsToFollowersRatio = profile.followersCount > 0 && avgViews > 0
    ? Number((avgViews / followers).toFixed(2))
    : 0;

  const dated = posts
    .map((p) => (p.timestamp ? new Date(p.timestamp).getTime() : NaN))
    .filter((t) => Number.isFinite(t))
    .sort((a, b) => a - b);

  let postsPerWeek = null;
  if (dated.length >= 2) {
    const spanDays = Math.max((dated[dated.length - 1] - dated[0]) / (1000 * 60 * 60 * 24), 1);
    postsPerWeek = Number(((dated.length / spanDays) * 7).toFixed(1));
  }

  const avgHashtags = posts.length
    ? Number((posts.reduce((sum, p) => sum + p.hashtags.length, 0) / posts.length).toFixed(1))
    : 0;

  return {
    sampleSize: posts.length,
    reelsWithViewsCount: videoPosts.length,
    avgLikes,
    avgComments,
    erPercent,
    avgViews,
    medianViews,
    viewsToFollowersRatio,
    postsPerWeek,
    avgHashtags,
    maxViews: viewList.length ? Math.max(...viewList) : 0,
    minViews: viewList.length ? Math.min(...viewList) : 0
  };
}

/**
 * Выбирает показательные Reels для реального просмотра видео ИИ:
 * половину лучших по просмотрам и половину слабых, чтобы найти причину просадки.
 */
export function selectReelsForVideoAudit(posts, maxReels = 4) {
  const candidates = posts.filter((p) => p.isVideo && p.videoUrl);
  if (candidates.length === 0) return [];

  const sorted = [...candidates].sort((a, b) => b.views - a.views);
  if (sorted.length <= maxReels) {
    return sorted.map((p, idx) => ({
      ...p,
      performanceLabel: idx === 0 && sorted.length > 1 ? 'top' : idx === sorted.length - 1 && sorted.length > 1 ? 'weak' : 'middle'
    }));
  }

  const topCount = Math.ceil(maxReels / 2);
  const weakCount = maxReels - topCount;
  const top = sorted.slice(0, topCount).map((p) => ({ ...p, performanceLabel: 'top' }));
  const weak = sorted.slice(-weakCount).map((p) => ({ ...p, performanceLabel: 'weak' }));

  const seen = new Set();
  return [...top, ...weak].filter((item) => {
    if (seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  });
}

/**
 * Скачивает временный .mp4 файл Reels с защитой по размеру и таймауту.
 */
export async function downloadReelToTemp(url, destPath, maxBytes = 25 * 1024 * 1024) {
  const response = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
    },
    signal: AbortSignal.timeout(45000)
  });

  if (!response.ok) {
    throw new Error(`Не удалось скачать видео (${response.status})`);
  }

  const contentLength = Number(response.headers.get('content-length') || 0);
  if (contentLength > maxBytes) {
    throw new Error(`Видео превышает лимит ${Math.round(maxBytes / (1024 * 1024))} МБ`);
  }

  const arrayBuffer = await response.arrayBuffer();
  if (arrayBuffer.byteLength > maxBytes) {
    throw new Error(`Видео превышает лимит ${Math.round(maxBytes / (1024 * 1024))} МБ`);
  }

  const buffer = Buffer.from(arrayBuffer);
  await fs.writeFile(destPath, buffer);
  return {
    sizeBytes: buffer.byteLength,
    mimeType: (response.headers.get('content-type') || 'video/mp4').split(';')[0].trim() || 'video/mp4'
  };
}
