import fs from 'node:fs/promises';

const GEMINI_BASE = 'https://generativelanguage.googleapis.com';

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
    await new Promise((resolve) => setTimeout(resolve, 2500));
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
  let cleaned = String(rawText || '')
    .trim()
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    cleaned = cleaned.slice(firstBrace, lastBrace + 1);
  }

  // Try strict parse first
  try {
    return JSON.parse(cleaned);
  } catch {
    // Common LLM glitches: trailing commas before } or ]
    const repaired = cleaned
      .replace(/,\s*([}\]])/g, '$1')
      .replace(/[\u201C\u201D]/g, '\"')
      .replace(/[\u0000-\u001F]+/g, ' ');
    return JSON.parse(repaired);
  }
}

/**
 * Запускает мультимодальный аудит профиля и загруженных Reels с проверкой правил Instagram под нишу.
 */
export async function generateJsonAudit({ profile, stats, watchedReels, rulesText, apiKey, model = 'gemini-2.5-flash' }) {
  if (!apiKey) {
    throw new Error('Не задан GEMINI_API_KEY в файле .env.');
  }

  const systemInstruction = `Ты — опытный SMM-стратег и аналитик Instagram с фокусом на органический рост Reels.
Твоя задача:
1. Определить точную нишу, целевую аудиторию и формат блога по шапке, подписям и РЕАЛЬНО просмотренным видео.
2. Провести глубокий, честный и конкретный аудит профиля (без воды и общих фраз).
3. Сравнить лучшие и слабые Reels (визуал, первые 3 секунды, темп, текст на экране, звук/речь, удержание, призыв к действию) и объяснить, ПОЧЕМУ не набираются просмотры.
4. Проверить контент и шапку на соответствие правилам рекомендаций Instagram и убедиться, что НИ ОДНА твоя рекомендация не нарушает приведённые ниже правила.
5. Дать конкретный план действий именно под определённую нишу.

ВАЖНО:
- Отвечай СТРОГО на русском языке.
- Не придумывай закрытую статистику (Retention%, сохранения, репосты, охваты неподписчиков) — опирайся только на переданные публичные цифры и то, что реально увидел в видео.
- Обязательно учитывай следующие правила:

${rulesText}`;

  const postsSummary = (profile.posts || []).slice(0, 12).map((p, idx) => ({
    index: idx + 1,
    shortCode: p.shortCode,
    type: p.type,
    views: p.views,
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

Ниже прикреплены видеофайлы показательных Reels (${watchedReels.length} шт.). Посмотри КАЖДОЕ видео целиком, обрати внимание на первые 3 секунды, звук/речь, субтитры, качество картинки, водяные знаки и соответствие правилам Instagram.`
  });

  for (let i = 0; i < watchedReels.length; i += 1) {
    const reel = watchedReels[i];
    parts.push({
      text: `Видео #${i + 1} (${reel.performanceLabel === 'top' ? 'ЛУЧШИЙ ПО ПРОСМОТРАМ' : reel.performanceLabel === 'weak' ? 'СЛАБЫЙ ПО ПРОСМОТРАМ' : 'СРЕДНИЙ'}): shortCode=${reel.shortCode}, url=${reel.url}, просмотры=${reel.views}, лайки=${reel.likes}, комментарии=${reel.comments}, длительность=${reel.videoDuration || 'н/д'}с, подпись="${String(reel.caption || '').slice(0, 300)}"`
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
  "overallScore": 0,
  "scoreSummary": "Короткий вывод в 2 предложения, почему такая оценка",
  "breakdown": {
    "bio": { "score": 0, "comment": "Конкретный комментарий по шапке профиля и УТП" },
    "visuals": { "score": 0, "comment": "Конкретный комментарий по визуалу, свету, читаемости текста" },
    "hooks": { "score": 0, "comment": "Оценка первых 3 секунд в Reels" },
    "pacing": { "score": 0, "comment": "Динамика, монтаж, речь/звук" },
    "nicheFit": { "score": 0, "comment": "Попадание в ожидания и боли ниши" }
  },
  "bioAudit": {
    "strengths": ["Сильная сторона 1", "Сильная сторона 2"],
    "issues": ["Проблема 1", "Проблема 2"],
    "suggestedBio": "Готовый улучшенный вариант шапки профиля (3-4 короткие строки)"
  },
  "diagnosis": [
    {
      "title": "Главная причина просадки просмотров",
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
      "hookScore": 0,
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
        "title": "Тема нового Reels под нишу",
        "hook": "Первая фраза / текст на экране в 0:00-0:03",
        "format": "Формат подачи",
        "whyItWorks": "Почему это безопасно и сработает в этой нише"
      }
    ],
    "strategy30Days": ["Стратегический шаг 1", "Шаг 2", "Шаг 3"]
  }
}`
  });

  const endpoint = `${GEMINI_BASE}/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const maxAttempts = 3;
  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemInstruction }] },
          contents: [{ role: 'user', parts }],
          generationConfig: {
            temperature: 0.2,
            responseMimeType: 'application/json'
          }
        }),
        signal: AbortSignal.timeout(120000)
      });

      if (!response.ok) {
        const errText = await response.text().catch(() => '');
        const retryable = response.status === 503 || response.status === 429 || response.status === 500;
        if (retryable && attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, attempt * 3500));
          continue;
        }
        throw new Error(`Ошибка Gemini API (${response.status}): ${errText.slice(0, 260)}`);
      }

      const data = await response.json();
      const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!text) {
        throw new Error('Gemini вернул пустой ответ. Попробуйте повторить анализ.');
      }

      return parseJsonLoose(text);
    } catch (err) {
      lastError = err;
      const isJsonGlitch = err instanceof SyntaxError || /JSON|position/i.test(String(err?.message || ''));
      if (isJsonGlitch && attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 2000));
        continue;
      }
      throw err;
    }
  }

  throw lastError || new Error('Не удалось получить корректный JSON-ответ от Gemini.');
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
      { shortCode: 'DEMO1', url: 'https://www.instagram.com/', type: 'reel', isVideo: true, views: 28400, likes: 1420, comments: 89, hashtags: ['reels', 'монтаж', 'съемка'] },
      { shortCode: 'DEMO2', url: 'https://www.instagram.com/', type: 'reel', isVideo: true, views: 19200, likes: 980, comments: 62, hashtags: ['reels', 'контент'] },
      { shortCode: 'DEMO3', url: 'https://www.instagram.com/', type: 'reel', isVideo: true, views: 6100, likes: 245, comments: 18, hashtags: ['блог', 'монтаж', 'лайфхак', 'видео'] },
      { shortCode: 'DEMO4', url: 'https://www.instagram.com/', type: 'reel', isVideo: true, views: 1840, likes: 71, comments: 4, hashtags: ['reels', 'рек', 'топ', 'инстаграм', 'продвижение', 'контент'] },
      { shortCode: 'DEMO5', url: 'https://www.instagram.com/', type: 'reel', isVideo: true, views: 1120, likes: 44, comments: 2, hashtags: ['reels', 'инст', 'подписка', 'fyp', 'viral'] },
      { shortCode: 'DEMO6', url: 'https://www.instagram.com/', type: 'reel', isVideo: true, views: 4300, likes: 168, comments: 11, hashtags: ['монтаж', 'свет'] }
    ]
  };

  const stats = {
    sampleSize: 6,
    reelsWithViewsCount: 6,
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
        evidence: 'DEMO4 (1 840) и DEMO5 (1 120) начинаются с общего приветствия и без текстового хука в кадре.',
        fix: 'Убрать приветствие. В 0:00–0:02 показывать готовый результат или конкретную ошибку крупным текстом по центру экрана.'
      },
      {
        title: 'Спам общими хэштегами на слабых роликах',
        severity: 'medium',
        evidence: 'На DEMO5 стоят нерелевантные теги #fyp, #viral, #подписка вместо нишевых ключей.',
        fix: 'Заменить общие теги на 3–5 точных ключей под тему ролика и прописать главный запрос прямо в первой строке описания.'
      },
      {
        title: 'Слабый переход к подписке после просмотра',
        severity: 'medium',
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
      adviceComplianceNote: 'Все рекомендации ниже проверены по встроенному файлу rules/instagram_rules.md и безопасны для аккаунта.'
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
