[Uploading README.md…]()
# InstaAudit AI (Cloud Edition) — Веб SMM-менеджер в бесплатном облаке

Проект полностью перестроен под **бесплатные облачные контейнеры (512 MB RAM)** — ставить Node.js или запускать что-то на своём ПК **не нужно**:
- Есть готовые **`Dockerfile`** и **`render.yaml`** (Blueprint для запуска на Render в пару кликов).
- **Последовательная обработка Reels:** скачивает 1 ролик → загружает в Gemini → сразу удаляет локальный файл (не забивает память 512 MB).
- Использует системный **`os.tmpdir()`**, слушает `0.0.0.0:$PORT`, корректно завершается по `SIGTERM`.
- **SSE-поток без обрывов:** добавлены `X-Accel-Buffering: no` и keepalive-пинг каждые 10 секунд для облачных прокси.
- **Опциональная защита `ACCESS_PASSCODE`:** можно закрыть сервис своим паролем, чтобы посторонние не тратили ваши бесплатные лимиты Apify и Gemini.

---

## Лучшие бесплатные облака (без привязки карты)

| Платформа | Бесплатный лимит | Docker | Карта | Сон / пробуждение |
| --- | --- | --- | --- | --- |
| **Render** (рекомендуем) | 750 ч/мес, 512 MB RAM, 5 GB трафика | Да | Нет | Спит через 15 мин простоя (~1 мин на запуск) |
| **Railway** | $5 кредитов/мес (~0.5 GB RAM, 1 vCPU) | Да | Нет | Спит через 5–10 мин без трафика |
| **SnapDeploy** | 4 контейнера, 100 ч/мес, 512 MB RAM | Да | Нет | Спит через 15 мин простоя (~60–90 с) |

*(Альтернативы, если есть карта: **Koyeb** — 512 MB, просыпается за секунды; **Google Cloud Run** — оплата по запросам в рамках бесплатных лимитов.)*

---

## Шаг 1. Получите 2 бесплатных API-ключа

1. **Gemini API Key** (реальный просмотр видео и аудит):  
   [aistudio.google.com/app/apikey](https://aistudio.google.com/app/apikey) → **Create API key**.
2. **Apify Token** (сбор профиля и Reels по одной ссылке без логина/пароля, $5/мес бесплатно):  
   [console.apify.com/account/integrations](https://console.apify.com/account/integrations) → скопируйте **Personal API token**.

---

## Шаг 2. Загрузите проект в GitHub (прямо в браузере)

1. Создайте новый **приватный или публичный** репозиторий на [github.com](https://github.com/) (например, `instaaudit-ai`).
2. Нажмите **Add file → Upload files** и перетащите туда **всё содержимое** распакованной папки `instaaudit-ai` (вместе с `Dockerfile`, `render.yaml`, `lib/`, `public/`, `rules/`).
3. Нажмите **Commit changes**.

---

## Шаг 3. Деплой на Render.com (основной вариант, без карты)

1. Зарегистрируйтесь на [render.com](https://render.com/) (можно через GitHub).
2. Нажмите **New → Blueprint** и выберите ваш репозиторий `instaaudit-ai`.
3. Render сам прочитает файл `render.yaml` (`plan: free`, `runtime: docker`, `healthCheckPath: /api/health`).
4. В открывшихся полях заполните переменные:
   - `GEMINI_API_KEY` — ваш ключ Google AI Studio
   - `APIFY_TOKEN` — ваш токен Apify
   - `ACCESS_PASSCODE` — *(по желанию)* любой короткий пароль, чтобы пользоваться сервисом могли только вы
5. Нажмите **Apply** — через ~2 минуты получите готовую HTTPS-ссылку вида `https://instaaudit-ai.onrender.com`.

> **Чтобы Render не засыпал (по желанию):** бесплатный сервис засыпает через 15 минут без обращений. Можно добавить бесплатный пинг раз в 14 минут на `/api/health` через [console.cron-job.org](https://console.cron-job.org/) или UptimeRobot.

---

## Альтернативный деплой (Railway / SnapDeploy)

- **Railway:** *New Project → Deploy from GitHub Repo* → выберите репозиторий (Railway автоматически подхватит `Dockerfile`). Вкладка **Variables** → добавьте `GEMINI_API_KEY`, `APIFY_TOKEN`, `MAX_REELS_TO_WATCH=3`, `MAX_VIDEO_MB=20`. В разделе **Settings → Networking** нажмите **Generate Domain**.
- **SnapDeploy:** создайте контейнер из GitHub-репозитория по `Dockerfile`, укажите порт `3000` и те же переменные окружения.

---

## Настройка правил и экономии лимитов

- **Правила Instagram:** редактируйте `rules/instagram_rules.md` прямо в интерфейсе GitHub (после `Commit` Render автоматически перезапустит контейнер).
- **Экономия памяти и трафика:** в `render.yaml` уже выставлены безопасные для облака значения `MAX_REELS_TO_WATCH=3` и `MAX_VIDEO_MB=20`.
- **Демо без ключей:** сразу после деплоя на сайте работает кнопка **«Посмотреть демо-отчёт»**.
