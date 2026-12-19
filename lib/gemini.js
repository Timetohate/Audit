import fs from 'node:fs/promises';

const GEMINI_BASE = 'https://generativelanguage.googleapis.com';
const RETRYABLE_STATUSES = new Set([429, 500, 503, 504]);

const AUDIT_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  required: ['niche', 'overallScore', 'scoreSummary', 'breakdown', 'bioAudit', 'diagnosis', 'videoReviews', 'rulesCheck', 'actionPlan'],
  properties: {
    niche: {
      type: 'OBJECT',
      required: ['name', 'subNiche', 'targetAudience', 'contentFormat', 'moderationSensitivity'],
      properties: {
        name: { type: 'STRING' },
        subNiche: { type: 'STRING' },
        targetAudience: { type: 'STRING' },
        contentFormat: { type: 'STRING' },
        moderationSensitivity: { type: 'STRING', enum: ['low', 'medium', 'high'] }
      }
    },
    overallScore: { type: 'INTEGER' },
    scoreSummary: { type: 'STRING' },
    breakdown: {
      type: 'OBJECT',
      required: ['bio', 'visuals', 'hooks', 'pacing', 'nicheFit'],
      properties: {
        bio: { type: 'OBJECT', required: ['score', 'comment'], properties: { score: { type: 'INTEGER' }, comment: { type: 'STRING' } } },
        visuals: { type: 'OBJECT', required: ['score', 'comment'], properties: { score: { type: 'INTEGER' }, comment: { type: 'STRING' } } },
        hooks: { type: 'OBJECT', required: ['score', 'comment'], properties: { score: { type: 'INTEGER' }, comment: { type: 'STRING' } } },
        pacing: { type: 'OBJECT', required: ['score', 'comment'], properties: { score: { type: 'INTEGER' }, comment: { type: 'STRING' } } },
        nicheFit: { type: 'OBJECT', required: ['score', 'comment'], properties: { score: { type: 'INTEGER' }, comment: { type: 'STRING' } } }
      }
    },
    bioAudit: {
      type: 'OBJECT',
      required: ['strengths', 'issues', 'suggestedBio'],
      properties: {
        strengths: { type: 'ARRAY', items: { type: 'STRING' } },
        issues: { type: 'ARRAY', items: { type: 'STRING' } },
        suggestedBio: { type: 'STRING' }
      }
    },
    diagnosis: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        required: ['title', 'severity', 'evidenceBasis', 'evidence', 'fix'],
        properties: {
          title: { type: 'STRING' },
          severity: { type: 'STRING', enum: ['high', 'medium', 'low'] },
          evidenceBasis: { type: 'STRING', enum: ['confirmed_data', 'ai_visual', 'hypothesis'] },
          evidence: { type: 'STRING' },
          fix: { type: 'STRING' }
        }
      }
    },
    videoReviews: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        required: ['shortCode', 'url', 'label', 'hookScore', 'first3Seconds', 'strengths', 'issues', 'ruleFlags', 'exactFix'],
        properties: {
          shortCode: { type: 'STRING' },
          url: { type: 'STRING' },
          label: { type: 'STRING', enum: ['top', 'weak', 'middle'] },
          views: { type: 'INTEGER', nullable: true },
          hookScore: { type: 'INTEGER' },
          first3Seconds: { type: 'STRING' },
          strengths: { type: 'ARRAY', items: { type: 'STRING' } },
          issues: { type: 'ARRAY', items: { type: 'STRING' } },
          ruleFlags: { type: 'ARRAY', items: { type: 'STRING' } },
          exactFix: { type: 'STRING' }
        }
      }
    },
    rulesCheck: {
      type: 'OBJECT',
      required: ['status', 'summary', 'flags', 'adviceComplianceNote'],
      properties: {
        status: { type: 'STRING', enum: ['green', 'yellow', 'red'] },
        summary: { type: 'STRING' },
        flags: {
          type: 'ARRAY',
          items: {
            type: 'OBJECT',
            required: ['level', 'rule', 'detail'],
            properties: {
              level: { type: 'STRING', enum: ['green', 'yellow', 'red'] },
              rule: { type: 'STRING' },
              detail: { type: 'STRING' }
            }
          }
        },
        adviceComplianceNote: { type: 'STRING' }
      }
    },
    actionPlan: {
      type: 'OBJECT',
      required: ['quickWins', 'nextReels', 'strategy30Days'],
      properties: {
        quickWins: { type: 'ARRAY', items: { type: 'STRING' } },
        nextReels: {
          type: 'ARRAY',
          items: {
            type: 'OBJECT',
            required: ['title', 'hook', 'format', 'whyItWorks'],
            properties: {
              title: { type: 'STRING' },
              hook: { type: 'STRING' },
              format: { type: 'STRING' },
              whyItWorks: { type: 'STRING' }
            }
          }
        },
        strategy30Days: { type: 'ARRAY', items: { type: 'STRING' } }
      }
    }
  }
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildModelCandidates(primaryModel) {
  const envFallbacks = String(process.env.GEMINI_FALLBACK_MODELS || '')
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean);

  const unique = [];
  for (const m of [primaryModel, ...envFallbacks]) {
    if (m && !unique.includes(m)) unique.push(m);
  }
  return unique;
}

/**
 * Вызывает Gemini generateContent с автоповторами при 429/500/503/504
 * и переключением на запасные модели из GEMINI_FALLBACK_MODELS (если заданы).
 */
async function callGeminiWithRetry({ model, apiKey, body, timeoutMs = 120000, maxAttemptsPerModel = 4 }) {
  const candidates = buildModelCandidates(model);
  const delays = [2000, 5000, 9000];
  let lastError = null;

  for (const candidateModel of candidates) {
    const endpoint = `${GEMINI_BASE}/v1beta/models/${encodeURIComponent(candidateModel)}:generateContent?key=${encodeURIComponent(apiKey)}`;

    for (let attempt = 1; attempt <= maxAttemptsPerModel; attempt += 1) {
      try {
        const response = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs)
        });

        if (response.ok) {
          if (attempt > 1 || candidateModel !== model) {
            console.log(`[Gemini] Успешно с модели ${candidateModel} (попытка ${attempt})`);
          }
          return await response.json();
        }

        const errText = await response.text().catch(() => '');
        const shortErr = errText.slice(0, 260);
        lastError = new Error(`Ошибка Gemini API (${response.status}, модель ${candidateModel}): ${shortErr}`);

        if (RETRYABLE_STATUSES.has(response.status) && attempt < maxAttemptsPerModel) {
          const waitMs = delays[attempt - 1] || 9000;
          console.warn(`[Gemini] ${response.status} на ${candidateModel}, попытка ${attempt}/${maxAttemptsPerModel}. Повтор через ${waitMs / 1000}с...`);
          await sleep(waitMs);
          continue;
        }

        // Если модель перегружена (503/429) и попытки исчерпаны — пробуем следующую запасную модель
        if (RETRYABLE_STATUSES.has(response.status)) {
          console.warn(`[Gemini] Модель ${candidateModel} недоступна после ${attempt} попыток (${response.status}).`);
          break;
        }

        // Неповторяемая ошибка (например 400/401/403/404) — выходим сразу, если нет запасной модели для 404
        if (response.status === 404 && candidates.indexOf(candidateModel) < candidates.length - 1) {
          console.warn(`[Gemini] Модель ${candidateModel} не найдена (404), пробую следующую...`);
          break;
        }
        throw lastError;
      } catch (err) {
        if (err === lastError) throw err;
        lastError = err;
        const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
        if (attempt < maxAttemptsPerModel && (isTimeout || err?.code === 'ECONNRESET')) {
          const waitMs = delays[attempt - 1] || 9000;
          console.warn(`[Gemini] Сетевая ошибка/таймаут на ${candidateModel}, попытка ${attempt}/${maxAttemptsPerModel}. Повтор через ${waitMs / 1000}с...`);
          await sleep(waitMs);
          continue;
        }
        break;
      }
    }
  }

  const triedList = candidates.join(', ');
  const msg = lastError?.message || 'неизвестная ошибка';
  if (msg.includes('(503')) {
    throw new Error(`Сервер Gemini сейчас перегружен (503) — пробовали модели [${triedList}] с повторами. Подождите 1–2 минуты и повторите.`);
  }
  throw lastError || new Error(`Не удалось получить ответ от Gemini (модели: ${triedList}).`);
}

/**
 * Загружает видеофайл в Gemini File API (resumable upload) и ждёт готовности к анализу.
 */
export async function uploadVideoToGemini(filePath, mimeType, apiKey) {
  const fileBytes = await fs.readFile(filePath);
  const displayName = filePath.split(/[\\/]/).pop() || 'reel.mp4';

  const startRes = await fetch(
    `${GEMINI_BASE}/upload/v1beta/files?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: {
        'X-Goog-Upload-Protocol': 'resumable',
        'X-Goog-Upload-Command': 'start',
        'X-Goog-Upload-Header-Content-Length': String(fileBytes.byteLength),
        'X-Goog-Upload-Header-Content-Type': mimeType || 'video/mp4',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ file: { display_name: displayName } }),
      signal: AbortSignal.timeout(30000)
    }
  );

  if (!startRes.ok) {
    const errText = await startRes.text().catch(() => '');
    throw new Error(`Ошибка старта загрузки в Gemini (${startRes.status}): ${errText.slice(0, 200)}`);
  }

  const uploadUrl = startRes.headers.get('x-goog-upload-url');
  if (!uploadUrl) {
    throw new Error('Gemini не вернул URL для загрузки видео.');
  }

  const uploadRes = await fetch(uploadUrl, {
    method: 'POST',
    headers: {
      'Content-Length': String(fileBytes.byteLength),
      'X-Goog-Upload-Offset': '0',
      'X-Goog-Upload-Command': 'upload, finalize'
    },
    body: fileBytes,
    signal: AbortSignal.timeout(90000)
  });

  if (!uploadRes.ok) {
    const errText = await uploadRes.text().catch(() => '');
    throw new Error(`Ошибка загрузки видео в Gemini (${uploadRes.status}): ${errText.slice(0, 200)}`);
  }

  const uploaded = await uploadRes.json();
  let fileInfo = uploaded.file || uploaded;

  const deadline = Date.now() + 75000;
  while (fileInfo.state === 'PROCESSING' && Date.now() < deadline) {
    await sleep(2500);
    const pollRes = await fetch(
      `${GEMINI_BASE}/v1beta/${fileInfo.name}?key=${encodeURIComponent(apiKey)}`,
      { signal: AbortSignal.timeout(15000) }
    );
    if (!pollRes.ok) break;
    fileInfo = await pollRes.json();
  }

  if (fileInfo.state === 'FAILED') {
    throw new Error('Gemini не смог обработать этот видеофайл.');
  }
  if (fileInfo.state !== 'ACTIVE') {
    throw new Error('Превышено время ожидания обработки видео в Gemini.');
  }

  return {
    name: fileInfo.name,
    uri: fileInfo.uri,
    mimeType: fileInfo.mimeType || mimeType || 'video/mp4'
  };
}

/**
 * Удаляет временный файл из Gemini File API после завершения аудита.
 */
export async function deleteGeminiFile(fileName, apiKey) {
  if (!fileName || !apiKey) return;
  try {
    await fetch(`${GEMINI_BASE}/v1beta/${fileName}?key=${encodeURIComponent(apiKey)}`, {
      method: 'DELETE',
      signal: AbortSignal.timeout(10000)
    });
  } catch {
    // Тихо игнорируем ошибки очистки
  }
}

function parseJsonLoose(rawText) {
  const base = String(rawText || '')
    .trim()
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  const firstBrace = base.indexOf('{');
  const lastBrace = base.lastIndexOf('}');
  const sliced = firstBrace !== -1 && lastBrace > firstBrace
    ? base.slice(firstBrace, lastBrace + 1)
    : base;

  try {
    return JSON.parse(sliced);
  } catch {
    // Убираем висячие запятые перед } или ]
    const noTrailingCommas = sliced.replace(/,\s*([}\]])/g, '$1');
    return JSON.parse(noTrailingCommas);
  }
}

/**
 * Нормализует оценки в шкалу 0–100 (страховка, если LLM вернёт шкалу 0–10).
 */
export function normalizeAuditScores(audit, watchedReels = []) {
  if (!audit || typeof audit !== 'object') return audit;

  const breakdownKeys = ['bio', 'visuals', 'hooks', 'pacing', 'nicheFit'];
  const rawBreakdownScores = breakdownKeys
    .map((k) => Number(audit.breakdown?.[k]?.score))
    .filter((v) => Number.isFinite(v) && v >= 0);

  const rawOverall = Number(audit.overallScore);
  const looksLikeTenScale =
    (Number.isFinite(rawOverall) && rawOverall > 0 && rawOverall <= 10) &&
    rawBreakdownScores.every((v) => v <= 10);

  const toHundred = (val) => {
    const n = Number(val);
    if (!Number.isFinite(n)) return 0;
    const scaled = looksLikeTenScale ? n * 10 : n;
    return Math.max(0, Math.min(100, Math.round(scaled)));
  };

  if (Number.isFinite(rawOverall)) {
    audit.overallScore = toHundred(rawOverall);
  }

  if (audit.breakdown && typeof audit.breakdown === 'object') {
    for (const k of breakdownKeys) {
      if (audit.breakdown[k] && audit.breakdown[k].score !== undefined) {
        audit.breakdown[k].score = toHundred(audit.breakdown[k].score);
      }
    }
  }

  if (Array.isArray(audit.videoReviews)) {
    const reelByCode = new Map(watchedReels.map((r) => [String(r.shortCode), r]));
    audit.videoReviews = audit.videoReviews.map((v) => {
      const matched = reelByCode.get(String(v.shortCode));
      const hookNum = Number(v.hookScore);
      const normalizedHook = Number.isFinite(hookNum)
        ? Math.max(0, Math.min(10, hookNum > 10 ? Math.round(hookNum / 10) : Math.round(hookNum)))
        : 0;
      return {
        ...v,
        hookScore: normalizedHook,
        views: matched ? (matched.viewsAvailable ? matched.views : null) : (Number(v.views) > 0 ? Number(v.views) : null),
        label: matched ? matched.performanceLabel : v.label
      };
    });
  }

  return audit;
}

/**
 * Запускает мультимодальный аудит профиля и загруженных Reels с проверкой правил Instagram под нишу.
 */
export async function generateJsonAudit({ profile, stats, watchedReels, rulesText, apiKey, model, manualStats = null, insightsImages = [], mode = 'link' }) {
  if (!apiKey) {
    throw new Error('Сервис временно не настроен: отсутствует ключ Gemini.');
  }

  const viewsNote = mode === 'video'
    ? 'Пользователь загрузил СВОЙ видеофайл (черновик до публикации). Оцени его как полноценный будущий Reels: первые 3 секунды, звук, текст на экране, темп, соответствие правилам и вероятность зацепить аудиторию. Не выдумывай просмотры или ER для неопубликованного ролика.'
    : stats.viewsAvailable
      ? 'Просмотры Reels доступны в данных — используй их для сравнения.'
      : 'ВНИМАНИЕ: Парсер НЕ получил данные о просмотрах Reels (viewsAvailable = false). НЕ утверждай, что у роликов «0 просмотров» или «алгоритмическая невидимость в Reels» — вместо этого оценивай по лайкам, комментариям, ER и визуальному разбору видео.';

  const hasManualStats = Boolean(
    manualStats && Object.values(manualStats).some((v) => v !== null && v !== undefined && String(v).trim() !== '')
  );
  const insightsNote = (hasManualStats || insightsImages.length > 0)
    ? 'ДОПОЛНИТЕЛЬНО пользователь передал реальные данные из Instagram Insights (вручную и/или скриншотами). Внимательно прочитай ВСЕ цифры со скриншотов (охваты, сохранения, репосты, среднее время просмотра, долю неподписчиков) и обязательно используй их в выводах с evidenceBasis = "confirmed_data".'
    : '';

  const systemInstruction = `Ты — опытный SMM-стратег и аналитик Instagram с фокусом на органический рост Reels.
Твоя задача:
1. Определить точную нишу, целевую аудиторию и формат блога по шапке, подписям и РЕАЛЬНО просмотренным видео.
2. Провести глубокий, честный и конкретный аудит профиля (без воды и общих фраз).
3. Сравнить лучшие и слабые Reels (визуал, первые 3 секунды, темп, текст на экране, звук/речь, удержание, призыв к действию) и объяснить, ПОЧЕМУ они набирают или недобирают охваты/реакции.
4. Проверить контент и шапку на соответствие правилам рекомендаций Instagram и убедиться, что НИ ОДНА твоя рекомендация не нарушает приведённые ниже правила.
5. Дать конкретный план действий именно под определённую нишу.

ЖЁСТКИЕ ТРЕБОВАНИЯ К ШКАЛЕ И ДАННЫМ:
- Отвечай СТРОГО на русском языке.
- Внутри строк JSON НИКОГДА не используй прямые двойные кавычки (") — для цитат используй только ёлочки «».
- Шкала оценок: overallScore и ВСЕ breakdown.*.score — ЦЕЛЫЕ ЧИСЛА СТРОГО от 0 до 100 (НЕ от 0 до 10!). Например, «хорошая шапка» — это 75–85, а не 8.
- Шкала hookScore внутри videoReviews — ЦЕЛОЕ ЧИСЛО от 1 до 10.
- ${viewsNote}
- Не придумывай закрытую статистику (Retention%, процент досмотров, сохранения, репосты, охваты неподписчиков). Не утверждай, сколько процентов зрителей досматривают ролик — оценивай только визуальный потенциал удержания (хук, темп, монтаж).
- Учитывай возраст публикации (ageDays) и среднесуточные просмотры (viewsPerDay): не сравнивай свежий ролик со старым только по сумме просмотров.
- Для каждого пункта diagnosis обязательно укажи evidenceBasis:
  - "confirmed_data" — подтверждено числами/метаданными из профиля;
  - "ai_visual" — напрямую видно/слышно в просмотренном видео;
  - "hypothesis" — гипотеза SMM-стратега, требующая проверки.
- Помни: автоматический аудит не заменяет официальную проверку Account Status в Instagram и не гарантирует попадание в рекомендации — не формулируй правила как абсолютную гарантию.
- Обязательно выдай:
  - 3 пункта в diagnosis,
  - 3 пункта в actionPlan.quickWins,
  - 3 пункта в actionPlan.strategy30Days,
  - ровно 3 идеи в actionPlan.nextReels.
- Если externalUrl отсутствует (null), в suggestedBio НЕ обрывай строку двоеточием под несуществующую ссылку — либо убери призыв перейти по ссылке, либо явно допиши в скобках «(после добавления ссылки)».
${insightsNote ? `- ${insightsNote}
` : ''}- Обязательно учитывай следующие правила:

${rulesText}`;

  const postsSummary = (profile.posts || []).slice(0, 12).map((p, idx) => ({
    index: idx + 1,
    shortCode: p.shortCode,
    type: p.type,
    views: stats.viewsAvailable ? p.views : 'недоступно',
    viewsPerDay: p.viewsPerDay,
    ageDays: p.ageDays,
    likes: p.likes,
    comments: p.comments,
    hashtagsCount: p.hashtags.length,
    hashtags: p.hashtags.slice(0, 12),
    captionPreview: String(p.caption || '').slice(0, 260),
    date: p.timestamp
  }));

  const parts = [];

  parts.push({
    text: `Данные профиля Instagram:
${JSON.stringify({
      username: profile.username,
      fullName: profile.fullName,
      biography: profile.biography,
      externalUrl: profile.externalUrl,
      category: profile.category,
      isVerified: profile.isVerified,
      followersCount: profile.followersCount,
      followsCount: profile.followsCount,
      postsCount: profile.postsCount,
      publicStats: stats,
      recentPosts: postsSummary
    }, null, 2)}

${hasManualStats ? `
Дополнительная статистика, указанная пользователем (из Instagram Insights):
${JSON.stringify(manualStats, null, 2)}
` : ''}${insightsImages.length > 0 ? `
Прикреплено скриншотов статистики Insights: ${insightsImages.length} шт. Прочитай с них реальные цифры и учти их в анализе.
` : ''}
Ниже прикреплены видеофайлы показательных Reels (${watchedReels.length} шт.). Посмотри КАЖДОЕ видео целиком, обрати внимание на первые 3 секунды, звук/речь, субтитры, качество картинки, водяные знаки и соответствие правилам Instagram.`
  });

  for (let idx = 0; idx < insightsImages.length; idx += 1) {
    const img = insightsImages[idx];
    if (img?.base64 && img?.mimeType) {
      parts.push({ text: `Скриншот статистики Insights #${idx + 1} (${img.originalName || 'screenshot'})` });
      parts.push({
        inline_data: {
          mime_type: img.mimeType,
          data: img.base64
        }
      });
    }
  }

  for (let i = 0; i < watchedReels.length; i += 1) {
    const reel = watchedReels[i];
    const basisMap = {
      views_per_day: 'ПРОСМОТРАМ В ДЕНЬ',
      views: 'ПРОСМОТРАМ',
      engagement_per_day: 'ВОВЛЕЧЕНИЮ В ДЕНЬ',
      engagement: 'ВОВЛЕЧЕНИЮ'
    };
    const basis = basisMap[reel.sortMetric] || 'ВОВЛЕЧЕНИЮ';
    const labelText = reel.performanceLabel === 'top'
      ? `ЛУЧШИЙ ПО ${basis}`
      : reel.performanceLabel === 'weak'
        ? `СЛАБЫЙ ПО ${basis}`
        : 'СРЕДНИЙ';
    const viewsText = reel.viewsAvailable ? `${reel.views}${reel.viewsPerDay ? ` (~${reel.viewsPerDay}/день)` : ''}` : 'недоступно (не путать с 0)';
    const ageText = reel.ageDays !== null && reel.ageDays !== undefined ? `${reel.ageDays} дн.` : 'н/д';
    parts.push({
      text: `Видео #${i + 1} (${labelText}): shortCode=${reel.shortCode}, url=${reel.url}, возраст=${ageText}, просмотры=${viewsText}, лайки=${reel.likes}, комментарии=${reel.comments}, длительность=${reel.videoDuration || 'н/д'}с, подпись="${String(reel.caption || '').slice(0, 300)}"`
    });
    if (reel.geminiFile?.uri) {
      parts.push({
        file_data: {
          mime_type: reel.geminiFile.mimeType || 'video/mp4',
          file_uri: reel.geminiFile.uri
        }
      });
    }
  }

  parts.push({
    text: `Верни СТРОГО валидный JSON без пояснений вне JSON по следующей схеме:
{
  "niche": {
    "name": "Точное название ниши",
    "subNiche": "Узкий фокус/позиционирование",
    "targetAudience": "Кто целевая аудитория (1-2 предложения)",
    "contentFormat": "Основной формат контента",
    "moderationSensitivity": "low | medium | high"
  },
  "overallScore": 70,
  "scoreSummary": "Короткий вывод в 2 предложения, почему такая оценка (по шкале 0–100)",
  "breakdown": {
    "bio": { "score": 70, "comment": "Конкретный комментарий по шапке профиля и УТП" },
    "visuals": { "score": 70, "comment": "Конкретный комментарий по визуалу, свету, читаемости текста" },
    "hooks": { "score": 70, "comment": "Оценка первых 3 секунд в Reels" },
    "pacing": { "score": 70, "comment": "Динамика, монтаж, речь/звук" },
    "nicheFit": { "score": 70, "comment": "Попадание в ожидания и боли ниши" }
  },
  "bioAudit": {
    "strengths": ["Сильная сторона 1", "Сильная сторона 2"],
    "issues": ["Проблема 1", "Проблема 2"],
    "suggestedBio": "Готовый улучшенный вариант шапки профиля (3-4 короткие строки)"
  },
  "diagnosis": [
    {
      "title": "Причина просадки (выдай 3 пункта)",
      "severity": "high | medium | low",
      "evidence": "Конкретный факт из метрик или просмотренных видео",
      "fix": "Что именно изменить"
    }
  ],
  "videoReviews": [
    {
      "shortCode": "shortCode ролика",
      "url": "https://...",
      "label": "top | weak | middle",
      "views": 0,
      "hookScore": 7,
      "first3Seconds": "Что реально происходит и говорится в первые 3 секунды",
      "strengths": ["Что сработало"],
      "issues": ["Что мешает просмотрам"],
      "ruleFlags": ["Флаг по правилам (если есть) или пустой массив []"],
      "exactFix": "Конкретная правка с ориентиром по времени (например: 0:00-0:03 ...)"
    }
  ],
  "rulesCheck": {
    "status": "green | yellow | red",
    "summary": "Общая оценка соответствия блога Recommendation Guidelines",
    "flags": [
      {
        "level": "green | yellow | red",
        "rule": "Название правила",
        "detail": "Что найдено или подтверждено"
      }
    ],
    "adviceComplianceNote": "Короткое подтверждение, что все рекомендации безопасны для аккаунта"
  },
  "actionPlan": {
    "quickWins": ["Правка на сегодня 1", "Правка 2", "Правка 3"],
    "nextReels": [
      {
        "title": "Тема нового Reels под нишу (ровно 3 идеи)",
        "hook": "Первая фраза / текст на экране в 0:00-0:03",
        "format": "Формат подачи",
        "whyItWorks": "Почему это безопасно и сработает в этой нише"
      }
    ],
    "strategy30Days": ["Стратегический шаг 1", "Шаг 2", "Шаг 3"]
  }
}`
  });

  let parsed = null;
  let lastParseErr = null;

  for (let jsonAttempt = 1; jsonAttempt <= 2; jsonAttempt += 1) {
    const requestParts = jsonAttempt === 1
      ? parts
      : [
          ...parts,
          { text: 'В предыдущей попытке JSON содержал синтаксическую ошибку (возможно, неэкранированные кавычки внутри строки). Верни строго валидный JSON. Для любых цитат внутри текста используй только кавычки-ёлочки «».' }
        ];

    const data = await callGeminiWithRetry({
      model,
      apiKey,
      body: {
        systemInstruction: { parts: [{ text: systemInstruction }] },
        contents: [{ role: 'user', parts: requestParts }],
        generationConfig: {
          temperature: jsonAttempt === 1 ? 0.3 : 0.1,
          maxOutputTokens: 8192,
          responseMimeType: 'application/json',
          responseSchema: AUDIT_RESPONSE_SCHEMA
        }
      },
      timeoutMs: 120000,
      maxAttemptsPerModel: 4
    });

    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!text) {
      throw new Error('Gemini вернул пустой ответ. Попробуйте повторить анализ.');
    }

    try {
      parsed = parseJsonLoose(text);
      break;
    } catch (err) {
      lastParseErr = err;
      const posMatch = String(err.message || '').match(/position (\d+)/i);
      const pos = posMatch ? Number(posMatch[1]) : 0;
      const snippet = text.slice(Math.max(0, pos - 60), pos + 60);
      console.warn(`[Gemini] Ошибка разбора JSON (попытка ${jsonAttempt}/2): ${err.message} | фрагмент: ${snippet}`);
    }
  }

  if (!parsed) {
    throw new Error(`Не удалось разобрать JSON от модели после 2 попыток: ${lastParseErr?.message || 'ошибка формата'}`);
  }

  return normalizeAuditScores(parsed, watchedReels);
}

/**
 * Чат-консультация по уже готовому отчёту аудита.
 */
export async function chatAboutAudit({
  profile,
  stats,
  audit,
  messages = [],
  question,
  rulesText,
  apiKey,
  model
}) {
  if (!apiKey) {
    throw new Error('Сервис временно не настроен: отсутствует ключ Gemini.');
  }

  const compactContext = {
    profile: {
      username: profile?.username,
      fullName: profile?.fullName,
      biography: profile?.biography,
      externalUrl: profile?.externalUrl,
      followersCount: profile?.followersCount,
      postsCount: profile?.postsCount
    },
    stats,
    audit
  };

  const systemInstruction = `Ты — опытный SMM-стратег и автор только что выполненного аудита Instagram-профиля @${profile?.username || 'blog'}.
Пользователь хочет обсудить этот отчёт и задать уточняющие вопросы.

Правила:
- Отвечай СТРОГО на русском языке, дружелюбно, по делу и без воды.
- Опирайся на факты из контекста отчёта ниже. Не выдумывай закрытую статистику или просмотры, если viewsAvailable = false.
- Давай конкретные формулировки, сценарии хуков, варианты шапок и шаги, строго безопасные для рекомендаций Instagram (без накруток, массфолловинга и спама).

Правила Instagram:
${rulesText}

Контекст отчёта (JSON):
${JSON.stringify(compactContext)}`;

  const contents = [];
  const trimmedHistory = Array.isArray(messages) ? messages.slice(-12) : [];
  for (const m of trimmedHistory) {
    const role = m.role === 'model' || m.role === 'assistant' ? 'model' : 'user';
    const text = String(m.text || '').trim().slice(0, 3000);
    if (text) {
      contents.push({ role, parts: [{ text }] });
    }
  }
  contents.push({ role: 'user', parts: [{ text: String(question || '').trim().slice(0, 2000) }] });

  const data = await callGeminiWithRetry({
    model,
    apiKey,
    body: {
      systemInstruction: { parts: [{ text: systemInstruction }] },
      contents,
      generationConfig: {
        temperature: 0.6,
        maxOutputTokens: 1200
      }
    },
    timeoutMs: 45000,
    maxAttemptsPerModel: 3
  });

  const reply = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!reply) {
    throw new Error('Не удалось получить ответ от ассистента.');
  }
  return reply.trim();
}

/**
 * Демо-отчёт для мгновенного предпросмотра дашборда без ввода API-ключей.
 */
export function buildDemoReport(username = 'demo_creator') {
  const profile = {
    username,
    fullName: 'Алексей | Монтаж и контент (ДЕМО)',
    biography: 'Помогаю снимать Reels без стресса 🎬\nОбзоры, советы, монтаж\nПиши в директ',
    externalUrl: null,
    category: 'Digital Creator',
    isVerified: false,
    isBusiness: true,
    followersCount: 4280,
    followsCount: 312,
    postsCount: 84,
    profilePicUrl: null,
    posts: [
      { shortCode: 'DEMO1', url: 'https://www.instagram.com/', type: 'reel', isVideo: true, views: 28400, viewsAvailable: true, likes: 1420, comments: 89, hashtags: ['reels', 'монтаж', 'съемка'] },
      { shortCode: 'DEMO2', url: 'https://www.instagram.com/', type: 'reel', isVideo: true, views: 19200, viewsAvailable: true, likes: 980, comments: 62, hashtags: ['reels', 'контент'] },
      { shortCode: 'DEMO3', url: 'https://www.instagram.com/', type: 'reel', isVideo: true, views: 6100, viewsAvailable: true, likes: 245, comments: 18, hashtags: ['блог', 'монтаж', 'лайфхак', 'видео'] },
      { shortCode: 'DEMO4', url: 'https://www.instagram.com/', type: 'reel', isVideo: true, views: 1840, viewsAvailable: true, likes: 71, comments: 4, hashtags: ['reels', 'рек', 'топ', 'инстаграм', 'продвижение', 'контент'] },
      { shortCode: 'DEMO5', url: 'https://www.instagram.com/', type: 'reel', isVideo: true, views: 1120, viewsAvailable: true, likes: 44, comments: 2, hashtags: ['reels', 'инст', 'подписка', 'fyp', 'viral'] },
      { shortCode: 'DEMO6', url: 'https://www.instagram.com/', type: 'reel', isVideo: true, views: 4300, viewsAvailable: true, likes: 168, comments: 11, hashtags: ['монтаж', 'свет'] }
    ]
  };

  const stats = {
    sampleSize: 6,
    reelsWithViewsCount: 6,
    viewsAvailable: true,
    avgLikes: 488,
    avgComments: 31,
    erPercent: 12.13,
    avgViews: 10160,
    medianViews: 5200,
    viewsToFollowersRatio: 2.37,
    postsPerWeek: 2.8,
    avgHashtags: 4.0,
    maxViews: 28400,
    minViews: 1120
  };

  const audit = {
    niche: {
      name: 'Видеомонтаж и создание контента',
      subNiche: 'Практические советы для экспертов и блогеров, снимающих на телефон',
      targetAudience: 'Начинающие авторы и малый бизнес, которые хотят быстрее монтировать и получать органические просмотры с Reels.',
      contentFormat: 'Короткие скринкасты и говорящая голова с демонстрацией до/после',
      moderationSensitivity: 'low'
    },
    overallScore: 71,
    scoreSummary: 'Демо-режим: профиль уже выходит в рекомендации на отдельных роликах, но слабые старты первых 3 секунд и размытое УТП в шапке мешают стабильному росту.',
    breakdown: {
      bio: { score: 62, comment: 'Понятна тема, но нет измеримой пользы, формата и понятного следующего шага кроме общего «Пиши в директ».' },
      visuals: { score: 78, comment: 'Картинка чистая, но на двух слабых роликах субтитры попадают близко к нижнему краю (safe zone).' },
      hooks: { score: 64, comment: 'В лучших Reels сразу есть контраст результата, а в слабых — приветствие «Всем привет, сегодня расскажу».' },
      pacing: { score: 74, comment: 'Хороший темп в туториалах, но затянутые паузы на 0:04–0:09 снижают динамику.' },
      nicheFit: { score: 79, comment: 'Темы точно попадают в запросы новичков, особенно разборы типовых ошибок света и звука.' }
    },
    bioAudit: {
      strengths: [
        'Короткий и читаемый текст без перегруза эмодзи',
        'Сразу понятна основная тематика блога'
      ],
      issues: [
        'Нет конкретной выгоды для подписчика (зачем подписываться именно сейчас)',
        'Отсутствует лид-магнит или ссылка на полезный материал'
      ],
      suggestedBio: 'Учу снимать и монтировать Reels на телефон за 20 минут\nРазборы ошибок, свет и схемы удержания без воды\nНачни с закреплённого гайда по свету ↓'
    },
    diagnosis: [
      {
        title: 'Медленный старт в 2 слабых Reels',
        severity: 'high',
        evidenceBasis: 'ai_visual',
        evidence: 'DEMO4 (1 840) и DEMO5 (1 120) начинаются с общего приветствия и без текстового хука в кадре.',
        fix: 'Убрать приветствие. В 0:00–0:02 показывать готовый результат или конкретную ошибку крупным текстом по центру экрана.'
      },
      {
        title: 'Спам общими хэштегами на слабых роликах',
        severity: 'medium',
        evidenceBasis: 'confirmed_data',
        evidence: 'На DEMO5 стоят нерелевантные теги #fyp, #viral, #подписка вместо нишевых ключей.',
        fix: 'Заменить общие теги на 3–5 точных ключей под тему ролика и прописать главный запрос прямо в первой строке описания.'
      },
      {
        title: 'Слабый переход к подписке после просмотра',
        severity: 'medium',
        evidenceBasis: 'hypothesis',
        evidence: 'Даже в лучшем ролике (28 400 просмотров) в конце нет логичного продолжения серии.',
        fix: 'Завершать полезные разборы короткой связкой: «В следующем ролике покажу настройку звука для этой же схемы».'
      }
    ],
    videoReviews: [
      {
        shortCode: 'DEMO1',
        url: 'https://www.instagram.com/',
        label: 'top',
        views: 28400,
        hookScore: 9,
        first3Seconds: 'На 0:00 экран разделён «Плохой свет / Хороший свет», крупный заголовок и мгновенное переключение на 0:02.',
        strengths: ['Мгновенный визуальный контраст', 'Нет лишней воды', 'Читаемые субтитры в безопасной зоне'],
        issues: ['В финале нет короткого призыва сохранить чек-лист'],
        ruleFlags: [],
        exactFix: '0:21–0:24 добавить экран-резюме из 3 пунктов, чтобы повысить сохранения.'
      },
      {
        shortCode: 'DEMO5',
        url: 'https://www.instagram.com/',
        label: 'weak',
        views: 1120,
        hookScore: 3,
        first3Seconds: 'Автор 3 секунды смотрит в камеру, поправляет петличку и начинает со слов «Ребят, всем привет».',
        strengths: ['Хороший звук речи'],
        issues: ['Потеря внимания до сути ролика', 'На 0:11 виден водяной знак редактора'],
        ruleFlags: ['Обнаружен водяной знак стороннего редактора (риск снижения охватов в рекомендациях)'],
        exactFix: 'Вырезать первые 3.2 секунды, экспортировать видео без водяного знака и вынести заголовок ошибки на кадр 0:00.'
      }
    ],
    rulesCheck: {
      status: 'yellow',
      summary: 'В целом профиль соответствует правилам, но на одном ролике найден риск по водяному знаку и общие спам-теги.',
      flags: [
        { level: 'green', rule: 'Оригинальность контента', detail: 'Ролики авторские, перезаливов чужого контента не выявлено.' },
        { level: 'yellow', rule: 'Водяные знаки', detail: 'В DEMO5 присутствует логотип стороннего редактора на финальном кадре.' },
        { level: 'yellow', rule: 'Нерелевантные хэштеги', detail: 'Использование #fyp и #viral не помогает алгоритму определить нишу.' },
        { level: 'green', rule: 'Безопасность рекомендаций', detail: 'Никаких серых механик (накрутки, массфолловинга, агрессивного кликбейта) не предлагается.' }
      ],
      adviceComplianceNote: 'Все рекомендации проверены по правилам рекомендаций Instagram и безопасны для аккаунта.'
    },
    actionPlan: {
      quickWins: [
        'Обновить шапку профиля по предложенному шаблону выше.',
        'Убрать шаблонные хэштеги #fyp/#viral и оставить 3–5 нишевых.',
        'Проверить экспорт из видеоредактора, чтобы отключался финальный водяной знак.'
      ],
      nextReels: [
        {
          title: '3 настройки камеры телефона, из-за которых видео выглядит «дёшево»',
          hook: '«Проверь эти 3 ползунка — картинка сразу станет киношной»',
          format: 'Скринкаст настроек + сравнение кадра до/после',
          whyItWorks: 'Тот же визуальный контраст, который уже сработал в DEMO1, плюс высокая полезность без кликбейта.'
        },
        {
          title: 'Как спрятать звук улицы за 15 секунд на бесплатном монтаже',
          hook: '«Шум машин портит ролик? Вот 1 нажатие, которое спасает звук»',
          format: 'Демонстрация аудио «до / после» в первые 2 секунды',
          whyItWorks: 'Чистый звук — один из факторов комфортного просмотра, тема бьёт точно в боль новичков.'
        },
        {
          title: 'Разбор ошибки: почему текст на Reels перекрывается кнопками',
          hook: '«Вот где зритель вообще не видит твои субтитры»',
          format: 'Наглядная сетка безопасных зон поверх обычного ролика',
          whyItWorks: 'Улучшает читаемость и напрямую помогает соблюдать технические стандарты Instagram.'
        }
      ],
      strategy30Days: [
        'Закрепить 3 лучших ролика-инструкции (знакомство, главный разбор до/после, частые ошибки).',
        'Собирать контент-серии (Часть 1 / 2 / 3) вместо разовых разрозненных видео.',
        'Раз в неделю повторять структуру самого успешного ролика, меняя только конкретный пример или инструмент.'
      ]
    }
  };

  return {
    isDemo: true,
    generatedAt: new Date().toISOString(),
    watchedCount: 2,
    profile,
    stats,
    audit
  };
}
