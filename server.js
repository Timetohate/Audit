import 'dotenv/config';
import express from 'express';
import multer from 'multer';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import {
  normalizeUsername,
  fetchProfileViaApify,
  computePublicStats,
  selectReelsForVideoAudit,
  downloadReelToTemp
} from './lib/instagram.js';
import {
  uploadVideoToGemini,
  deleteGeminiFile,
  generateJsonAudit,
  chatAboutAudit,
  buildDemoReport
} from './lib/gemini.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env.PORT || 3000);
const HOST = '0.0.0.0';
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();
const GEMINI_MODEL = (process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite').trim();
const APIFY_TOKEN = (process.env.APIFY_TOKEN || '').trim();
const APIFY_ACTOR_ID = (process.env.APIFY_ACTOR_ID || 'apify~instagram-profile-scraper').trim();
const ACCESS_PASSCODE = (process.env.ACCESS_PASSCODE || '').trim();
const MAX_REELS_TO_WATCH = Math.min(Math.max(Number(process.env.MAX_REELS_TO_WATCH || 3), 1), 6);
const MAX_VIDEO_MB = Math.min(Math.max(Number(process.env.MAX_VIDEO_MB || 20), 5), 40);
const MAX_CONCURRENT_AUDITS = Math.min(Math.max(Number(process.env.MAX_CONCURRENT_AUDITS || 2), 1), 5);
const CACHE_TTL_MS = Math.max(Number(process.env.CACHE_TTL_MINUTES || 15), 0) * 60 * 1000;
const TMP_DIR = path.join(os.tmpdir(), 'instaaudit-ai');
const RULES_DIR = path.join(__dirname, 'rules');

fsSync.mkdirSync(TMP_DIR, { recursive: true });

let activeAudits = 0;
const reportCache = new Map();

function getCachedReport(username) {
  if (CACHE_TTL_MS <= 0) return null;
  const entry = reportCache.get(username);
  if (!entry) return null;
  if (Date.now() - entry.savedAt > CACHE_TTL_MS) {
    reportCache.delete(username);
    return null;
  }
  return entry.data;
}

function setCachedReport(username, data) {
  if (CACHE_TTL_MS <= 0) return;
  if (reportCache.size > 50) {
    const oldestKey = reportCache.keys().next().value;
    if (oldestKey) reportCache.delete(oldestKey);
  }
  reportCache.set(username, { savedAt: Date.now(), data });
}

const uploadStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, TMP_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').slice(0, 10) || '';
    cb(null, `upload-${Date.now()}-${crypto.randomBytes(5).toString('hex')}${ext}`);
  }
});

const uploadMiddleware = multer({
  storage: uploadStorage,
  limits: {
    fileSize: MAX_VIDEO_MB * 1024 * 1024,
    files: 4
  }
});

app.set('trust proxy', 1);
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

async function listRulesFiles() {
  try {
    const entries = await fs.readdir(RULES_DIR);
    return entries.filter((name) => name.toLowerCase().endsWith('.md')).sort();
  } catch {
    return [];
  }
}

async function loadRulesText() {
  const files = await listRulesFiles();
  if (files.length === 0) {
    return 'Запрещено советовать накрутки, массфолловинг, боты, спам тегами, агрессивный engagement bait и перезалив видео с водяными знаками.';
  }
  const chunks = [];
  for (const name of files) {
    try {
      const content = await fs.readFile(path.join(RULES_DIR, name), 'utf-8');
      chunks.push(`\n\n<!-- FILE: rules/${name} -->\n${content.trim()}`);
    } catch {
      // skip unreadable file
    }
  }
  return chunks.join('\n');
}

function sendSse(res, event, payload) {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
}

function startSseResponse(res, req) {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  const heartbeat = setInterval(() => {
    if (!res.writableEnded && !res.destroyed) {
      res.write(': keepalive\n\n');
    }
  }, 10000);

  const cleanupResponse = () => clearInterval(heartbeat);
  req.on('close', cleanupResponse);
  return cleanupResponse;
}

function isPasscodeValid(provided) {
  if (!ACCESS_PASSCODE) return true;
  if (typeof provided !== 'string') return false;
  const a = Buffer.from(provided.trim());
  const b = Buffer.from(ACCESS_PASSCODE);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function parseManualStats(raw) {
  if (!raw) return null;
  let obj = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== 'object') return null;
  const clean = {};
  for (const key of ['reach', 'saves', 'shares', 'avgWatchTime', 'nonFollowersPct', 'nicheHint', 'followersCount']) {
    const val = obj[key];
    if (val !== null && val !== undefined && String(val).trim() !== '') {
      clean[key] = String(val).trim().slice(0, 120);
    }
  }
  return Object.keys(clean).length > 0 ? clean : null;
}

async function readScreenshotsAsInlineImages(files = []) {
  const images = [];
  for (const file of files.slice(0, 3)) {
    const mime = String(file.mimetype || '').toLowerCase();
    if (!mime.startsWith('image/')) continue;
    if (file.size > 6 * 1024 * 1024) continue;
    const buf = await fs.readFile(file.path);
    images.push({
      mimeType: mime,
      base64: buf.toString('base64'),
      originalName: file.originalname || 'insights.png'
    });
  }
  return images;
}

async function removeTempFiles(files = []) {
  await Promise.allSettled(files.map((f) => fs.unlink(f.path).catch(() => {})));
}

app.get('/api/health', async (_req, res) => {
  const rulesFiles = await listRulesFiles();
  res.json({
    ok: true,
    cloudReady: true,
    configured: {
      gemini: Boolean(GEMINI_API_KEY),
      apify: Boolean(APIFY_TOKEN)
    },
    passcodeRequired: Boolean(ACCESS_PASSCODE),
    model: GEMINI_MODEL,
    maxReelsToWatch: MAX_REELS_TO_WATCH,
    maxVideoMb: MAX_VIDEO_MB,
    maxConcurrentAudits: MAX_CONCURRENT_AUDITS,
    activeAudits,
    cacheTtlMinutes: Math.round(CACHE_TTL_MS / 60000),
    features: {
      videoUpload: true,
      insightsUpload: true,
      pdfExport: true
    },
    rulesFiles
  });
});

app.post('/api/chat', async (req, res) => {
  const { passcode, report, messages, question } = req.body || {};

  if (!question || typeof question !== 'string' || !question.trim()) {
    return res.status(400).json({ error: 'Введите вопрос по отчёту.' });
  }

  if (report?.isDemo && !GEMINI_API_KEY) {
    return res.json({
      reply: 'Это демо-режим без подключённого Gemini. После запуска реального аудита здесь можно обсудить каждый ролик, переписать хуки и шапку профиля.'
    });
  }

  if (!isPasscodeValid(passcode)) {
    return res.status(403).json({ error: 'Неверный код доступа к сервису.' });
  }

  if (!GEMINI_API_KEY) {
    return res.status(503).json({ error: 'Чат временно недоступен: не настроен ключ Gemini.' });
  }

  if (!report || !report.audit || !report.profile) {
    return res.status(400).json({ error: 'Сначала выполните аудит профиля или видео.' });
  }

  try {
    const rulesText = await loadRulesText();
    const reply = await chatAboutAudit({
      profile: report.profile,
      stats: report.stats,
      audit: report.audit,
      messages: Array.isArray(messages) ? messages : [],
      question: question.trim(),
      rulesText,
      apiKey: GEMINI_API_KEY,
      model: GEMINI_MODEL
    });
    return res.json({ reply });
  } catch (err) {
    console.error('Ошибка чата:', err);
    return res.status(500).json({ error: err?.message || 'Не удалось получить ответ.' });
  }
});

// Unified multipart endpoint for:
// - mode='video' (uploaded draft video + optional Insights screenshots + manual stats)
// - mode='link'  (Instagram profile via Apify + optional Insights screenshots + manual stats)
app.post('/api/analyze-upload', (req, res) => {
  const cleanupResponse = startSseResponse(res, req);

  uploadMiddleware.fields([
    { name: 'video', maxCount: 1 },
    { name: 'screenshots', maxCount: 3 }
  ])(req, res, async (uploadErr) => {
    const uploadedVideoFiles = req.files?.video || [];
    const uploadedScreenshotFiles = req.files?.screenshots || [];
    const allUploaded = [...uploadedVideoFiles, ...uploadedScreenshotFiles];

    if (uploadErr) {
      await removeTempFiles(allUploaded);
      const msg = uploadErr.code === 'LIMIT_FILE_SIZE'
        ? `Файл слишком большой. Максимальный размер видео: ${MAX_VIDEO_MB} МБ.`
        : `Ошибка загрузки файла: ${uploadErr.message}`;
      sendSse(res, 'error', { message: msg });
      cleanupResponse();
      return res.end();
    }

    const mode = req.body?.mode === 'video' ? 'video' : 'link';
    const passcode = req.body?.passcode || '';
    const manualStats = parseManualStats(req.body?.manualStats);

    if (!isPasscodeValid(passcode)) {
      await removeTempFiles(allUploaded);
      sendSse(res, 'error', { message: 'Неверный код доступа к сервису.' });
      cleanupResponse();
      return res.end();
    }

    if (!GEMINI_API_KEY) {
      await removeTempFiles(allUploaded);
      sendSse(res, 'error', { message: 'Сервис временно не настроен: отсутствует ключ Gemini.' });
      cleanupResponse();
      return res.end();
    }

    if (activeAudits >= MAX_CONCURRENT_AUDITS) {
      await removeTempFiles(allUploaded);
      sendSse(res, 'error', {
        message: `Сейчас уже выполняется ${activeAudits} аудита. Подождите 20–40 секунд и повторите.`
      });
      cleanupResponse();
      return res.end();
    }

    activeAudits += 1;
    const geminiFiles = [];
    const jobId = crypto.randomBytes(6).toString('hex');

    try {
      await fs.mkdir(TMP_DIR, { recursive: true });
      const insightsImages = await readScreenshotsAsInlineImages(uploadedScreenshotFiles);
      const rulesText = await loadRulesText();

      if (mode === 'video') {
        const videoFile = uploadedVideoFiles[0];
        if (!videoFile) {
          throw new Error('Выберите видеофайл (.mp4, .mov или .webm) для проверки.');
        }

        sendSse(res, 'progress', {
          step: 2,
          total: 5,
          message: `Загружаю ваше видео (${(videoFile.size / (1024 * 1024)).toFixed(1)} МБ) в Gemini…`
        });

        const uploaded = await uploadVideoToGemini(videoFile.path, videoFile.mimetype || 'video/mp4', GEMINI_API_KEY);
        geminiFiles.push(uploaded.name);

        const nicheHint = manualStats?.nicheHint || 'Черновик Reels';
        const customFollowers = Number(manualStats?.followersCount) || 0;
        const videoName = (videoFile.originalname || 'draft.mp4').slice(0, 60);

        const profile = {
          username: 'draft_video',
          fullName: `Черновик: ${videoName}`,
          biography: manualStats?.nicheHint ? `Ниша / контекст: ${manualStats.nicheHint}` : 'Загруженный видеофайл (до публикации)',
          externalUrl: null,
          category: nicheHint,
          isVerified: false,
          isBusiness: false,
          followersCount: customFollowers,
          followsCount: 0,
          postsCount: 0,
          profilePicUrl: null,
          posts: []
        };

        const stats = {
          sampleSize: 1,
          reelsWithViewsCount: 0,
          viewsAvailable: false,
          avgLikes: 0,
          avgComments: 0,
          erPercent: 0,
          avgViews: null,
          medianViews: null,
          viewsToFollowersRatio: null,
          postsPerWeek: null,
          avgHashtags: 0,
          maxViews: null,
          minViews: null,
          hasManualInsights: Boolean(manualStats || insightsImages.length > 0)
        };

        const watchedReels = [{
          shortCode: videoName.replace(/\.[^.]+$/, '').slice(0, 24) || 'DRAFT1',
          url: '',
          performanceLabel: 'middle',
          sortMetric: 'draft',
          views: 0,
          viewsAvailable: false,
          ageDays: null,
          viewsPerDay: null,
          likes: 0,
          comments: 0,
          videoDuration: null,
          caption: manualStats?.nicheHint || '',
          geminiFile: uploaded
        }];

        sendSse(res, 'progress', {
          step: 4,
          total: 5,
          message: insightsImages.length > 0
            ? `Анализирую видео и ${insightsImages.length} скрин(а) статистики Insights…`
            : 'Разбираю хук, темп, визуал и готовлю рекомендации…'
        });

        const audit = await generateJsonAudit({
          profile,
          stats,
          watchedReels,
          rulesText,
          apiKey: GEMINI_API_KEY,
          model: GEMINI_MODEL,
          manualStats,
          insightsImages,
          mode: 'video'
        });

        sendSse(res, 'result', {
          isDemo: false,
          isDraftVideo: true,
          cacheHit: false,
          manualStats,
          insightsCount: insightsImages.length,
          generatedAt: new Date().toISOString(),
          watchedCount: 1,
          profile,
          stats,
          audit
        });
      } else {
        // mode === 'link' with optional Insights screenshots / manual stats
        const url = req.body?.url || '';
        const username = normalizeUsername(url);
        const hasExtra = Boolean(manualStats || insightsImages.length > 0);

        if (!APIFY_TOKEN) {
          throw new Error('Сервис временно не настроен: отсутствует ключ Apify.');
        }

        if (!hasExtra) {
          const cached = getCachedReport(username);
          if (cached) {
            sendSse(res, 'progress', { step: 5, total: 5, message: 'Нашёл свежий отчёт в кэше…' });
            sendSse(res, 'result', { ...cached, cacheHit: true });
            return;
          }
        }

        sendSse(res, 'progress', {
          step: 1,
          total: 5,
          message: `Читаю публичный профиль @${username} через Apify…`
        });

        const profile = await fetchProfileViaApify(username, {
          token: APIFY_TOKEN,
          actorId: APIFY_ACTOR_ID
        });

        sendSse(res, 'progress', {
          step: 2,
          total: 5,
          message: `Считаю метрики (с учётом возраста постов) и отбираю до ${MAX_REELS_TO_WATCH} Reels…`
        });

        const stats = computePublicStats(profile);
        stats.hasManualInsights = hasExtra;
        const selectedReels = selectReelsForVideoAudit(profile.posts, MAX_REELS_TO_WATCH);
        const watchedReels = [];

        if (selectedReels.length > 0) {
          const maxBytes = MAX_VIDEO_MB * 1024 * 1024;
          for (let i = 0; i < selectedReels.length; i += 1) {
            const reel = selectedReels[i];
            const filePath = path.join(TMP_DIR, `${jobId}-${i + 1}-${reel.shortCode}.mp4`);

            sendSse(res, 'progress', {
              step: i === 0 ? 3 : 4,
              total: 5,
              message: `Обрабатываю видео ${i + 1} из ${selectedReels.length} (${reel.shortCode}): загрузка в Gemini…`
            });

            try {
              const downloaded = await downloadReelToTemp(reel.videoUrl, filePath, maxBytes);
              const uploaded = await uploadVideoToGemini(filePath, downloaded.mimeType, GEMINI_API_KEY);
              geminiFiles.push(uploaded.name);
              watchedReels.push({ ...reel, geminiFile: uploaded });
            } catch (err) {
              console.warn(`Пропуск Reels ${reel.shortCode}: ${err.message}`);
            } finally {
              await fs.unlink(filePath).catch(() => {});
            }
          }
        }

        sendSse(res, 'progress', {
          step: 5,
          total: 5,
          message: hasExtra
            ? 'Объединяю данные профиля, видео и вашу статистику Insights…'
            : 'Анализирую нишу, проверяю правила Instagram и собираю отчёт…'
        });

        const audit = await generateJsonAudit({
          profile,
          stats,
          watchedReels,
          rulesText,
          apiKey: GEMINI_API_KEY,
          model: GEMINI_MODEL,
          manualStats,
          insightsImages,
          mode: 'link'
        });

        const resultPayload = {
          isDemo: false,
          isDraftVideo: false,
          cacheHit: false,
          manualStats,
          insightsCount: insightsImages.length,
          generatedAt: new Date().toISOString(),
          watchedCount: watchedReels.length,
          profile,
          stats,
          audit
        };
        if (!hasExtra) setCachedReport(username, resultPayload);
        sendSse(res, 'result', resultPayload);
      }
    } catch (err) {
      console.error('Ошибка аудита:', err);
      sendSse(res, 'error', { message: err?.message || 'Непредвиденная ошибка при анализе.' });
    } finally {
      activeAudits = Math.max(0, activeAudits - 1);
      await removeTempFiles(allUploaded);
      await Promise.allSettled(geminiFiles.map((fileName) => deleteGeminiFile(fileName, GEMINI_API_KEY)));
      cleanupResponse();
      res.end();
    }
  });
});

// Keep legacy JSON /api/analyze for backward compatibility
app.post('/api/analyze', async (req, res) => {
  const cleanupResponse = startSseResponse(res, req);
  const { url, demo, passcode } = req.body || {};

  if (demo) {
    sendSse(res, 'progress', { step: 1, total: 5, message: 'Загружаю демо-профиль…' });
    await new Promise((r) => setTimeout(r, 350));
    sendSse(res, 'progress', { step: 4, total: 5, message: 'Готовлю пример разбора Reels…' });
    await new Promise((r) => setTimeout(r, 350));
    sendSse(res, 'result', buildDemoReport('demo_creator'));
    cleanupResponse();
    return res.end();
  }

  if (!isPasscodeValid(passcode)) {
    sendSse(res, 'error', { message: 'Неверный код доступа к сервису.' });
    cleanupResponse();
    return res.end();
  }

  let username;
  try {
    username = normalizeUsername(url);
  } catch (err) {
    sendSse(res, 'error', { message: err.message });
    cleanupResponse();
    return res.end();
  }

  if (!APIFY_TOKEN || !GEMINI_API_KEY) {
    sendSse(res, 'error', {
      message: 'Сервис временно не настроен. Попробуйте позже или посмотрите демо-отчёт.'
    });
    cleanupResponse();
    return res.end();
  }

  const cached = getCachedReport(username);
  if (cached) {
    sendSse(res, 'progress', { step: 5, total: 5, message: 'Нашёл свежий отчёт в кэше…' });
    sendSse(res, 'result', { ...cached, cacheHit: true });
    cleanupResponse();
    return res.end();
  }

  if (activeAudits >= MAX_CONCURRENT_AUDITS) {
    sendSse(res, 'error', {
      message: `Сейчас уже выполняется ${activeAudits} аудита. Подождите 20–40 секунд и повторите.`
    });
    cleanupResponse();
    return res.end();
  }

  activeAudits += 1;
  const geminiFiles = [];
  const jobId = crypto.randomBytes(6).toString('hex');

  try {
    await fs.mkdir(TMP_DIR, { recursive: true });
    sendSse(res, 'progress', { step: 1, total: 5, message: `Читаю публичный профиль @${username} через Apify…` });

    const profile = await fetchProfileViaApify(username, { token: APIFY_TOKEN, actorId: APIFY_ACTOR_ID });
    sendSse(res, 'progress', { step: 2, total: 5, message: `Считаю метрики и отбираю до ${MAX_REELS_TO_WATCH} Reels…` });

    const stats = computePublicStats(profile);
    const selectedReels = selectReelsForVideoAudit(profile.posts, MAX_REELS_TO_WATCH);
    const watchedReels = [];

    if (selectedReels.length > 0) {
      const maxBytes = MAX_VIDEO_MB * 1024 * 1024;
      for (let i = 0; i < selectedReels.length; i += 1) {
        const reel = selectedReels[i];
        const filePath = path.join(TMP_DIR, `${jobId}-${i + 1}-${reel.shortCode}.mp4`);
        sendSse(res, 'progress', {
          step: i === 0 ? 3 : 4,
          total: 5,
          message: `Обрабатываю видео ${i + 1} из ${selectedReels.length} (${reel.shortCode}): загрузка в Gemini…`
        });
        try {
          const downloaded = await downloadReelToTemp(reel.videoUrl, filePath, maxBytes);
          const uploaded = await uploadVideoToGemini(filePath, downloaded.mimeType, GEMINI_API_KEY);
          geminiFiles.push(uploaded.name);
          watchedReels.push({ ...reel, geminiFile: uploaded });
        } catch (err) {
          console.warn(`Пропуск Reels ${reel.shortCode}: ${err.message}`);
        } finally {
          await fs.unlink(filePath).catch(() => {});
        }
      }
    }

    sendSse(res, 'progress', { step: 5, total: 5, message: 'Анализирую нишу, проверяю правила Instagram и собираю отчёт…' });
    const rulesText = await loadRulesText();
    const audit = await generateJsonAudit({
      profile,
      stats,
      watchedReels,
      rulesText,
      apiKey: GEMINI_API_KEY,
      model: GEMINI_MODEL
    });

    const resultPayload = {
      isDemo: false,
      isDraftVideo: false,
      cacheHit: false,
      generatedAt: new Date().toISOString(),
      watchedCount: watchedReels.length,
      profile,
      stats,
      audit
    };
    setCachedReport(username, resultPayload);
    sendSse(res, 'result', resultPayload);
  } catch (err) {
    console.error('Ошибка аудита:', err);
    sendSse(res, 'error', { message: err?.message || 'Непредвиденная ошибка при анализе профиля.' });
  } finally {
    activeAudits = Math.max(0, activeAudits - 1);
    await Promise.allSettled(geminiFiles.map((fileName) => deleteGeminiFile(fileName, GEMINI_API_KEY)));
    cleanupResponse();
    res.end();
  }
});

const server = app.listen(PORT, HOST, () => {
  console.log(`\n🚀 InstaAudit AI (Cloud) слушает http://${HOST}:${PORT}`);
  console.log(`   Gemini API     : ${GEMINI_API_KEY ? 'подключён' : 'не задан'}`);
  console.log(`   Apify API      : ${APIFY_TOKEN ? 'подключён' : 'не задан'}`);
  console.log(`   Код доступа    : ${ACCESS_PASSCODE ? 'включён' : 'выключен'}\n`);
});

function shutdown(signal) {
  console.log(`Получен ${signal}, корректное завершение...`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 10000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));