import 'dotenv/config';
import express from 'express';
import fs from 'node:fs/promises';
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
const GEMINI_MODEL = (process.env.GEMINI_MODEL || 'gemini-2.5-flash').trim();
const APIFY_TOKEN = (process.env.APIFY_TOKEN || '').trim();
const APIFY_ACTOR_ID = (process.env.APIFY_ACTOR_ID || 'apify~instagram-profile-scraper').trim();
const ACCESS_PASSCODE = (process.env.ACCESS_PASSCODE || '').trim();
const MAX_REELS_TO_WATCH = Math.min(Math.max(Number(process.env.MAX_REELS_TO_WATCH || 3), 1), 6);
const MAX_VIDEO_MB = Math.min(Math.max(Number(process.env.MAX_VIDEO_MB || 20), 5), 40);
const TMP_DIR = path.join(os.tmpdir(), 'instaaudit-ai');
const RULES_DIR = path.join(__dirname, 'rules');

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

function isPasscodeValid(provided) {
  if (!ACCESS_PASSCODE) return true;
  if (typeof provided !== 'string') return false;
  const a = Buffer.from(provided.trim());
  const b = Buffer.from(ACCESS_PASSCODE);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

app.get('/api/health', async (req, res) => {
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
    return res.status(400).json({ error: 'Сначала выполните аудит профиля.' });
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

app.post('/api/analyze', async (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  // Keep-alive heartbeat every 10s so cloud proxies (Render, Railway, Cloudflare) don't drop SSE
  const heartbeat = setInterval(() => {
    if (!res.writableEnded && !res.destroyed) {
      res.write(': keepalive\n\n');
    }
  }, 10000);

  const cleanupResponse = () => clearInterval(heartbeat);
  req.on('close', cleanupResponse);

  const { url, demo, passcode } = req.body || {};

  if (demo) {
    sendSse(res, 'progress', { step: 1, total: 5, message: 'Загружаю демо-профиль...' });
    await new Promise((r) => setTimeout(r, 350));
    sendSse(res, 'progress', { step: 4, total: 5, message: 'Готовлю пример разбора Reels...' });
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

  const geminiFiles = [];
  const jobId = crypto.randomBytes(6).toString('hex');

  try {
    await fs.mkdir(TMP_DIR, { recursive: true });

    sendSse(res, 'progress', {
      step: 1,
      total: 5,
      message: `Читаю публичный профиль @${username} через Apify...`
    });

    const profile = await fetchProfileViaApify(username, {
      token: APIFY_TOKEN,
      actorId: APIFY_ACTOR_ID
    });

    sendSse(res, 'progress', {
      step: 2,
      total: 5,
      message: `Считаю метрики и отбираю до ${MAX_REELS_TO_WATCH} показательных Reels...`
    });

    const stats = computePublicStats(profile);
    const selectedReels = selectReelsForVideoAudit(profile.posts, MAX_REELS_TO_WATCH);
    const watchedReels = [];

    // Sequential download -> upload -> immediate delete to stay well inside 512 MB RAM free clouds
    if (selectedReels.length > 0) {
      const maxBytes = MAX_VIDEO_MB * 1024 * 1024;
      for (let i = 0; i < selectedReels.length; i += 1) {
        const reel = selectedReels[i];
        const filePath = path.join(TMP_DIR, `${jobId}-${i + 1}-${reel.shortCode}.mp4`);

        sendSse(res, 'progress', {
          step: i === 0 ? 3 : 4,
          total: 5,
          message: `Обрабатываю видео ${i + 1} из ${selectedReels.length} (${reel.shortCode}): загрузка в Gemini...`
        });

        try {
          const downloaded = await downloadReelToTemp(reel.videoUrl, filePath, maxBytes);
          const uploaded = await uploadVideoToGemini(filePath, downloaded.mimeType, GEMINI_API_KEY);
          geminiFiles.push(uploaded.name);
          watchedReels.push({
            ...reel,
            geminiFile: uploaded
          });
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
      message: 'Анализирую нишу, проверяю правила Instagram и собираю отчёт...'
    });

    const rulesText = await loadRulesText();
    const audit = await generateJsonAudit({
      profile,
      stats,
      watchedReels,
      rulesText,
      apiKey: GEMINI_API_KEY,
      model: GEMINI_MODEL
    });

    sendSse(res, 'result', {
      isDemo: false,
      generatedAt: new Date().toISOString(),
      watchedCount: watchedReels.length,
      profile,
      stats,
      audit
    });
  } catch (err) {
    console.error('Ошибка аудита:', err);
    sendSse(res, 'error', {
      message: err?.message || 'Непредвиденная ошибка при анализе профиля.'
    });
  } finally {
    await Promise.allSettled(
      geminiFiles.map((fileName) => deleteGeminiFile(fileName, GEMINI_API_KEY))
    );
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
