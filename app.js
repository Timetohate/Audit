const HISTORY_KEY = 'instaaudit_history_v1';
let viewsChartInstance = null;
let engagementChartInstance = null;
let apiConfigured = { apify: false, gemini: false };
let currentReport = null;
let chatMessages = [];
let activeMode = 'link';

const el = {
  apiStatus: document.getElementById('api-status'),
  form: document.getElementById('analyze-form'),
  tabLink: document.getElementById('tab-link'),
  tabVideo: document.getElementById('tab-video'),
  panelLink: document.getElementById('panel-link'),
  panelVideo: document.getElementById('panel-video'),
  urlInput: document.getElementById('url-input'),
  videoInput: document.getElementById('video-input'),
  videoFileLabel: document.getElementById('video-file-label'),
  nicheHintInput: document.getElementById('niche-hint-input'),
  screenshotsInput: document.getElementById('screenshots-input'),
  screenshotsLabel: document.getElementById('screenshots-label'),
  submitBtn: document.getElementById('submit-btn'),
  submitVideoBtn: document.getElementById('submit-video-btn'),
  demoBtn: document.getElementById('demo-btn'),
  progressBox: document.getElementById('progress-box'),
  progressLabel: document.getElementById('progress-label'),
  progressStep: document.getElementById('progress-step'),
  progressBar: document.getElementById('progress-bar'),
  errorBox: document.getElementById('error-box'),
  report: document.getElementById('report-container'),
  historyWrapper: document.getElementById('history-wrapper'),
  historySelect: document.getElementById('history-select'),
  passcodeRow: document.getElementById('passcode-row'),
  passcodeInput: document.getElementById('passcode-input'),
  statReach: document.getElementById('stat-reach'),
  statSaves: document.getElementById('stat-saves'),
  statShares: document.getElementById('stat-shares'),
  statWatch: document.getElementById('stat-watch'),
  statNonFollowers: document.getElementById('stat-nonfollowers'),
  statFollowers: document.getElementById('stat-followers')
};

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatNum(n) {
  return new Intl.NumberFormat('ru-RU').format(Number(n) || 0);
}

function formatChatText(text) {
  const escaped = escapeHtml(text);
  return escaped
    .replace(/\*\*(.+?)\*\*/g, '<strong class="text-slate-100">$1</strong>')
    .replace(/\n/g, '<br/>');
}

function statusPill(label, ok) {
  return `<span class="px-2.5 py-1 rounded-full border ${
    ok
      ? 'bg-emerald-950/60 border-emerald-500/40 text-emerald-300'
      : 'bg-amber-950/50 border-amber-500/40 text-amber-300'
  }">${escapeHtml(label)}: ${ok ? 'готов' : 'не задан'}</span>`;
}

function setMode(mode) {
  activeMode = mode === 'video' ? 'video' : 'link';
  if (activeMode === 'video') {
    el.tabVideo.classList.add('mode-tab-active');
    el.tabVideo.classList.remove('text-slate-400');
    el.tabLink.classList.remove('mode-tab-active');
    el.tabLink.classList.add('text-slate-400');
    el.panelVideo.classList.remove('hidden');
    el.panelLink.classList.add('hidden');
  } else {
    el.tabLink.classList.add('mode-tab-active');
    el.tabLink.classList.remove('text-slate-400');
    el.tabVideo.classList.remove('mode-tab-active');
    el.tabVideo.classList.add('text-slate-400');
    el.panelLink.classList.remove('hidden');
    el.panelVideo.classList.add('hidden');
  }
  hideError();
}

function collectManualStats() {
  const data = {
    reach: el.statReach?.value.trim() || '',
    saves: el.statSaves?.value.trim() || '',
    shares: el.statShares?.value.trim() || '',
    avgWatchTime: el.statWatch?.value.trim() || '',
    nonFollowersPct: el.statNonFollowers?.value.trim() || '',
    followersCount: el.statFollowers?.value.trim() || '',
    nicheHint: el.nicheHintInput?.value.trim() || ''
  };
  const hasAny = Object.values(data).some((v) => v !== '');
  return hasAny ? data : null;
}

async function checkHealth() {
  try {
    const res = await fetch('/api/health');
    const data = await res.json();
    apiConfigured = {
      apify: Boolean(data.configured?.apify),
      gemini: Boolean(data.configured?.gemini)
    };
    el.apiStatus.innerHTML =
      statusPill('Apify', apiConfigured.apify) +
      statusPill('Gemini', apiConfigured.gemini) +
      (data.passcodeRequired ? '<span class="px-2.5 py-1 rounded-full bg-slate-800 border border-slate-700 text-slate-300">Код: вкл</span>' : '');
    if (data.passcodeRequired) el.passcodeRow.classList.remove('hidden');
    if (data.maxVideoMb && el.videoFileLabel) {
      el.videoFileLabel.textContent = `До ${data.maxVideoMb} МБ • Не тратит лимит Apify`;
    }
  } catch {
    el.apiStatus.innerHTML = '<span class="px-2.5 py-1 rounded-full bg-rose-950/50 border border-rose-500/40 text-rose-300">Сервер недоступен</span>';
  }
}

function loadHistory() {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

function saveToHistory(reportData) {
  if (!reportData || reportData.isDemo || reportData.isDraftVideo) return;
  const history = loadHistory().filter((item) => item.profile?.username !== reportData.profile?.username);
  history.unshift(reportData);
  const trimmed = history.slice(0, 8);
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(trimmed));
  } catch {
    // ignore quota errors
  }
  renderHistorySelect();
}

function renderHistorySelect() {
  const history = loadHistory();
  if (!history.length) {
    el.historyWrapper.classList.add('hidden');
    return;
  }
  el.historyWrapper.classList.remove('hidden');
  el.historySelect.innerHTML =
    '<option value="">Выбрать…</option>' +
    history
      .map((item, idx) => {
        const dateStr = new Date(item.generatedAt).toLocaleDateString('ru-RU');
        return `<option value="${idx}">@${escapeHtml(item.profile.username)} (${dateStr})</option>`;
      })
      .join('');
}

function showError(msg) {
  el.errorBox.textContent = msg;
  el.errorBox.classList.remove('hidden');
}

function hideError() {
  el.errorBox.classList.add('hidden');
  el.errorBox.textContent = '';
}

function setProgress(step, total, message) {
  el.progressBox.classList.remove('hidden');
  el.progressLabel.textContent = message;
  el.progressStep.textContent = `${step} / ${total}`;
  const pct = Math.max(8, Math.min(100, Math.round((step / total) * 100)));
  el.progressBar.style.width = `${pct}%`;
}

function setLoading(isLoading) {
  el.submitBtn.disabled = isLoading;
  if (el.submitVideoBtn) {
    el.submitVideoBtn.disabled = isLoading;
    el.submitVideoBtn.textContent = isLoading ? 'Анализирую…' : 'Проверить видео';
  }
  el.demoBtn.disabled = isLoading;
  el.submitBtn.textContent = isLoading ? 'Анализирую…' : 'Запустить аудит';
}

async function consumeSseResponse(response) {
  if (!response.ok || !response.body) {
    throw new Error(`Ошибка соединения с сервером (${response.status}).`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    const chunks = buffer.split('\n\n');
    buffer = chunks.pop() || '';

    for (const chunk of chunks) {
      const lines = chunk.split('\n');
      let eventName = 'message';
      let dataStr = '';
      for (const line of lines) {
        if (line.startsWith(':')) continue;
        if (line.startsWith('event:')) eventName = line.slice(6).trim();
        if (line.startsWith('data:')) dataStr += line.slice(5).trim();
      }
      if (!dataStr) continue;

      const data = JSON.parse(dataStr);
      if (eventName === 'progress') {
        setProgress(data.step || 1, data.total || 5, data.message || 'Обработка…');
      } else if (eventName === 'error') {
        throw new Error(data.message || 'Ошибка при выполнении аудита.');
      } else if (eventName === 'result') {
        setProgress(5, 5, 'Готово!');
        saveToHistory(data);
        renderReport(data);
      }
    }
  }
}

async function runJsonAnalysis(payload) {
  hideError();
  el.report.classList.add('hidden');
  setLoading(true);
  setProgress(1, 5, 'Подключаюсь к серверу…');

  try {
    const response = await fetch('/api/analyze', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    await consumeSseResponse(response);
  } catch (err) {
    showError(err.message || 'Не удалось выполнить аудит.');
  } finally {
    setLoading(false);
    setTimeout(() => {
      if (!el.submitBtn.disabled) el.progressBox.classList.add('hidden');
    }, 1200);
  }
}

async function runUploadAnalysis(formData) {
  hideError();
  el.report.classList.add('hidden');
  setLoading(true);
  setProgress(1, 5, 'Загружаю файлы на сервер…');

  try {
    const response = await fetch('/api/analyze-upload', {
      method: 'POST',
      body: formData
    });
    await consumeSseResponse(response);
  } catch (err) {
    showError(err.message || 'Не удалось выполнить анализ.');
  } finally {
    setLoading(false);
    setTimeout(() => {
      if (!el.submitBtn.disabled) el.progressBox.classList.add('hidden');
    }, 1200);
  }
}

function scoreColor(score) {
  if (score >= 75) return '#10b981';
  if (score >= 50) return '#f59e0b';
  return '#f43f5e';
}

function levelBadge(level) {
  const map = {
    green: 'bg-emerald-950/60 border-emerald-500/40 text-emerald-300',
    yellow: 'bg-amber-950/60 border-amber-500/40 text-amber-300',
    red: 'bg-rose-950/60 border-rose-500/40 text-rose-300',
    low: 'bg-slate-800 border-slate-700 text-slate-300',
    medium: 'bg-amber-950/60 border-amber-500/40 text-amber-300',
    high: 'bg-rose-950/60 border-rose-500/40 text-rose-300'
  };
  return map[level] || map.low;
}

function levelText(level) {
  const map = {
    green: 'Безопасно',
    yellow: 'Внимание',
    red: 'Риск',
    high: 'Высокий приоритет',
    medium: 'Средний приоритет',
    low: 'Низкий приоритет'
  };
  return map[level] || level;
}

function evidenceBadge(basis) {
  const map = {
    confirmed_data: {
      cls: 'bg-sky-950/60 border-sky-500/40 text-sky-300',
      label: 'Подтверждено данными'
    },
    ai_visual: {
      cls: 'bg-violet-950/60 border-violet-500/40 text-violet-300',
      label: 'Визуальная оценка AI'
    },
    hypothesis: {
      cls: 'bg-slate-800 border-slate-700 text-slate-300',
      label: 'Гипотеза'
    }
  };
  const info = map[basis];
  if (!info) return '';
  return `<span class="text-[10px] px-2 py-0.5 rounded-full border ${info.cls}">${info.label}</span>`;
}

function evidenceLabelPlain(basis) {
  const map = {
    confirmed_data: 'Подтверждено данными',
    ai_visual: 'Визуальная оценка AI',
    hypothesis: 'Гипотеза'
  };
  return map[basis] || '';
}

function renderChatMessages() {
  const box = document.getElementById('chat-messages');
  if (!box) return;
  if (!chatMessages.length) {
    box.innerHTML = `<div class="text-xs text-slate-400">Задай любой вопрос по разбору — например, попроси переписать хук слабого ролика, предложить 3 варианта шапки или составить план съёмки на неделю.</div>`;
    return;
  }
  box.innerHTML = chatMessages
    .map((m) => {
      const isUser = m.role === 'user';
      return `
        <div class="flex ${isUser ? 'justify-end' : 'justify-start'}">
          <div class="max-w-[85%] rounded-2xl px-3.5 py-2.5 text-xs leading-relaxed ${
            isUser
              ? 'bg-fuchsia-600/30 border border-fuchsia-500/40 text-slate-100'
              : 'bg-slate-900 border border-slate-700/80 text-slate-200'
          }">${formatChatText(m.text)}</div>
        </div>
      `;
    })
    .join('');
  box.scrollTop = box.scrollHeight;
}

async function sendChatMessage(questionText) {
  const q = String(questionText || '').trim();
  if (!q || !currentReport) return;

  const input = document.getElementById('chat-input');
  const sendBtn = document.getElementById('chat-send-btn');
  const errorEl = document.getElementById('chat-error');

  if (errorEl) {
    errorEl.classList.add('hidden');
    errorEl.textContent = '';
  }

  chatMessages.push({ role: 'user', text: q });
  renderChatMessages();
  if (input) input.value = '';
  if (sendBtn) {
    sendBtn.disabled = true;
    sendBtn.textContent = 'Думаю…';
  }

  try {
    const passcode = el.passcodeInput ? el.passcodeInput.value.trim() : '';
    const historyForApi = chatMessages.slice(0, -1).slice(-12);
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        passcode,
        report: currentReport,
        messages: historyForApi,
        question: q
      })
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data?.error || 'Не удалось получить ответ.');
    }
    chatMessages.push({ role: 'assistant', text: data.reply });
    renderChatMessages();
  } catch (err) {
    chatMessages.pop();
    renderChatMessages();
    if (errorEl) {
      errorEl.textContent = err.message || 'Ошибка при отправке вопроса.';
      errorEl.classList.remove('hidden');
    }
  } finally {
    if (sendBtn) {
      sendBtn.disabled = false;
      sendBtn.textContent = 'Отправить';
    }
  }
}

async function downloadDesignedPdf() {
  if (!currentReport) return;
  if (typeof html2pdf === 'undefined') {
    window.print();
    return;
  }

  const btn = document.getElementById('download-pdf-btn');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Генерирую PDF…';
  }

  let mount = null;
  try {
    const { profile, stats, audit, watchedCount, isDraftVideo, generatedAt, insightsCount, manualStats } = currentReport;
    const score = Math.max(0, Math.min(100, Math.round(Number(audit.overallScore || 0))));
    const color = scoreColor(score);
    const dateStr = new Date(generatedAt || Date.now()).toLocaleDateString('ru-RU');
    const viewsCanvas = document.getElementById('viewsChart');
    const engCanvas = document.getElementById('engagementChart');
    const viewsImg = viewsCanvas ? viewsCanvas.toDataURL('image/png', 1.0) : '';
    const engImg = engCanvas ? engCanvas.toDataURL('image/png', 1.0) : '';

    const breakdownItems = [
      { key: 'bio', title: 'Шапка и УТП' },
      { key: 'visuals', title: 'Визуал и читаемость' },
      { key: 'hooks', title: 'Хуки (0:00–0:03)' },
      { key: 'pacing', title: 'Динамика и звук' },
      { key: 'nicheFit', title: 'Попадание в нишу' }
    ];

    const viewsAvailable = stats.viewsAvailable !== false && stats.avgViews !== null && stats.avgViews !== undefined;
    const titleLabel = isDraftVideo ? profile.fullName : `@${profile.username}`;
    const filename = isDraftVideo
      ? `instaaudit-draft-${new Date().toISOString().slice(0, 10)}.pdf`
      : `instaaudit-${profile.username || 'report'}.pdf`;

    const cardStyle = 'background:#111827;border:1px solid #1e293b;border-radius:12px;padding:14px 16px;margin-bottom:12px;page-break-inside:avoid;break-inside:avoid;';

    mount = document.createElement('div');
    mount.style.cssText = 'position:fixed;top:0;left:0;width:740px;z-index:-9999;pointer-events:none;background:#0b1120;';

    const wrapper = document.createElement('div');
    wrapper.style.cssText = 'background:#0b1120;color:#f1f5f9;font-family:Inter,Arial,sans-serif;padding:24px;width:740px;box-sizing:border-box;';
    wrapper.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #334155;padding-bottom:12px;margin-bottom:16px;">
        <div style="display:flex;align-items:center;gap:10px;">
          <div style="width:36px;height:36px;border-radius:10px;background:#c026d3;display:flex;align-items:center;justify-content:center;font-weight:800;font-size:14px;color:#ffffff;">IA</div>
          <div>
            <div style="font-size:16px;font-weight:700;color:#f8fafc;">InstaAudit AI</div>
            <div style="font-size:11px;color:#94a3b8;">SMM-аудит Instagram и Reels • ${escapeHtml(dateStr)}</div>
          </div>
        </div>
        <div style="text-align:right;font-size:11px;color:#94a3b8;">
          <div style="color:#e2e8f0;font-weight:600;">${escapeHtml(titleLabel)}</div>
          <div>Просмотрено видео: ${formatNum(watchedCount)}</div>
        </div>
      </div>

      <div style="${cardStyle}display:flex;justify-content:space-between;align-items:center;gap:18px;">
        <div style="flex:1;">
          <div style="font-size:19px;font-weight:800;color:#f8fafc;margin-bottom:4px;">${escapeHtml(titleLabel)}</div>
          <div style="font-size:12px;color:#e2e8f0;margin-bottom:6px;">${escapeHtml(audit.niche?.name || '')}${audit.niche?.subNiche ? ` — <span style="color:#94a3b8;">${escapeHtml(audit.niche.subNiche)}</span>` : ''}</div>
          <div style="font-size:11px;color:#cbd5e1;line-height:1.5;">${escapeHtml(audit.scoreSummary || '')}</div>
          ${(insightsCount > 0 || manualStats) ? `<div style="margin-top:6px;font-size:10px;color:#7dd3fc;">Учтены данные из Instagram Insights</div>` : ''}
        </div>
        <div style="width:92px;height:92px;min-width:92px;border-radius:50%;border:7px solid ${color};display:flex;flex-direction:column;align-items:center;justify-content:center;box-sizing:border-box;">
          <div style="font-size:24px;font-weight:800;color:${color};line-height:1;">${score}</div>
          <div style="font-size:9px;color:#94a3b8;text-transform:uppercase;margin-top:3px;">из 100</div>
        </div>
      </div>

      ${!isDraftVideo ? `
      <div style="display:flex;gap:10px;margin-bottom:12px;">
        <div style="${cardStyle}flex:1;margin:0;padding:12px;">
          <div style="font-size:10px;color:#94a3b8;">Подписчики</div>
          <div style="font-size:16px;font-weight:700;color:#f8fafc;margin-top:2px;">${formatNum(profile.followersCount)}</div>
        </div>
        <div style="${cardStyle}flex:1;margin:0;padding:12px;">
          <div style="font-size:10px;color:#94a3b8;">ER по подписчикам</div>
          <div style="font-size:16px;font-weight:700;color:#e879f9;margin-top:2px;">${stats.erPercent}%</div>
        </div>
        <div style="${cardStyle}flex:1;margin:0;padding:12px;">
          <div style="font-size:10px;color:#94a3b8;">Ср. просмотры</div>
          <div style="font-size:16px;font-weight:700;color:#f8fafc;margin-top:2px;">${viewsAvailable ? formatNum(stats.avgViews) : 'н/д'}</div>
        </div>
        <div style="${cardStyle}flex:1;margin:0;padding:12px;">
          <div style="font-size:10px;color:#94a3b8;">Частота</div>
          <div style="font-size:16px;font-weight:700;color:#f8fafc;margin-top:2px;">${stats.postsPerWeek ? `${stats.postsPerWeek}/нед` : 'н/д'}</div>
        </div>
      </div>` : ''}

      ${(viewsImg || engImg) ? `
      <div style="display:flex;gap:12px;margin-bottom:12px;page-break-inside:avoid;">
        ${viewsImg ? `<div style="${cardStyle}flex:1;margin:0;"><div style="font-size:11px;font-weight:600;color:#f8fafc;margin-bottom:8px;">Просмотры Reels</div><img src="${viewsImg}" style="width:100%;height:auto;display:block;"/></div>` : ''}
        ${engImg ? `<div style="${cardStyle}flex:1;margin:0;"><div style="font-size:11px;font-weight:600;color:#f8fafc;margin-bottom:8px;">Вовлечение (лайки и комменты)</div><img src="${engImg}" style="width:100%;height:auto;display:block;"/></div>` : ''}
      </div>` : ''}

      <div style="${cardStyle}">
        <div style="font-size:13px;font-weight:700;color:#f8fafc;margin-bottom:10px;">Оценка элементов</div>
        ${breakdownItems.map((item) => {
          const b = audit.breakdown?.[item.key] || { score: 0, comment: '' };
          const bs = Math.max(0, Math.min(100, Math.round(Number(b.score || 0))));
          const bc = scoreColor(bs);
          return `
            <div style="margin-bottom:9px;">
              <div style="display:flex;justify-content:space-between;font-size:11px;margin-bottom:3px;">
                <span style="font-weight:600;color:#e2e8f0;">${item.title}</span>
                <span style="font-weight:700;color:${bc};">${bs}/100</span>
              </div>
              <div style="width:100%;height:5px;background:#1e293b;border-radius:4px;overflow:hidden;margin-bottom:3px;">
                <div style="width:${bs}%;height:5px;background:${bc};"></div>
              </div>
              <div style="font-size:10px;color:#94a3b8;line-height:1.4;">${escapeHtml(b.comment)}</div>
            </div>
          `;
        }).join('')}
      </div>

      ${!isDraftVideo ? `
      <div style="${cardStyle}">
        <div style="font-size:13px;font-weight:700;color:#f8fafc;margin-bottom:8px;">Готовый вариант шапки профиля</div>
        <div style="background:#0f172a;border:1px solid #334155;border-radius:8px;padding:10px;font-size:11px;color:#f1f5f9;white-space:pre-wrap;line-height:1.5;">${escapeHtml(audit.bioAudit?.suggestedBio || '')}</div>
      </div>` : ''}

      <div style="${cardStyle}">
        <div style="font-size:13px;font-weight:700;color:#f8fafc;margin-bottom:6px;">Ключевые проблемы и решения</div>
        ${(audit.diagnosis || []).map((d) => `
          <div style="border-top:1px solid #1e293b;padding-top:8px;margin-top:8px;">
            <div style="font-size:11px;font-weight:700;color:#f8fafc;">${escapeHtml(d.title)} <span style="font-weight:400;color:#94a3b8;">(${escapeHtml(levelText(d.severity))}${d.evidenceBasis ? ` • ${escapeHtml(evidenceLabelPlain(d.evidenceBasis))}` : ''})</span></div>
            <div style="font-size:10px;color:#94a3b8;margin-top:2px;line-height:1.4;">${escapeHtml(d.evidence)}</div>
            <div style="font-size:10px;color:#6ee7b7;margin-top:2px;line-height:1.4;"><strong>Решение:</strong> ${escapeHtml(d.fix)}</div>
          </div>
        `).join('')}
      </div>

      ${(audit.videoReviews || []).length ? `
      <div style="${cardStyle}">
        <div style="font-size:13px;font-weight:700;color:#f8fafc;margin-bottom:6px;">Разбор видео</div>
        ${audit.videoReviews.map((v) => `
          <div style="border-top:1px solid #1e293b;padding-top:8px;margin-top:8px;font-size:10px;line-height:1.45;">
            <div style="font-size:11px;font-weight:700;color:#f8fafc;margin-bottom:2px;">${escapeHtml(v.shortCode)} • Хук ${escapeHtml(v.hookScore)}/10</div>
            <div style="color:#cbd5e1;"><strong>0:00–0:03:</strong> ${escapeHtml(v.first3Seconds)}</div>
            <div style="color:#f0abfc;margin-top:2px;"><strong>Правка:</strong> ${escapeHtml(v.exactFix)}</div>
          </div>
        `).join('')}
      </div>` : ''}

      <div style="${cardStyle}">
        <div style="font-size:13px;font-weight:700;color:#f8fafc;margin-bottom:6px;">План действий и идеи Reels</div>
        <div style="font-size:10px;color:#6ee7b7;font-weight:600;margin-bottom:3px;">Быстрые правки (сегодня)</div>
        <ul style="font-size:10px;color:#cbd5e1;margin:0 0 8px 16px;padding:0;line-height:1.45;">
          ${(audit.actionPlan?.quickWins || []).map((s) => `<li style="margin-bottom:2px;">${escapeHtml(s)}</li>`).join('')}
        </ul>
        <div style="font-size:10px;color:#f0abfc;font-weight:600;margin-bottom:3px;">Идеи следующих Reels</div>
        ${(audit.actionPlan?.nextReels || []).map((r) => `
          <div style="font-size:10px;color:#cbd5e1;margin-bottom:4px;line-height:1.45;"><strong>${escapeHtml(r.title)}</strong> — Хук: ${escapeHtml(r.hook)}</div>
        `).join('')}
      </div>

      <div style="font-size:9px;color:#64748b;text-align:center;margin-top:10px;">
        Автоматический аудит не заменяет официальную проверку Account Status в Instagram и не гарантирует попадание в рекомендации. • InstaAudit AI
      </div>
    `;

    mount.appendChild(wrapper);
    document.body.appendChild(mount);

    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

    await html2pdf()
      .set({
        margin: [6, 6, 6, 6],
        filename,
        image: { type: 'jpeg', quality: 0.96 },
        html2canvas: {
          scale: 2,
          backgroundColor: '#0b1120',
          useCORS: true,
          scrollX: 0,
          scrollY: 0,
          windowWidth: 740
        },
        jsPDF: { unit: 'mm', format: 'a4', orientation: 'portrait' },
        pagebreak: { mode: ['avoid-all', 'css', 'legacy'] }
      })
      .from(wrapper)
      .save();
  } catch (err) {
    console.error('PDF error:', err);
    window.print();
  } finally {
    if (mount && mount.parentNode) mount.parentNode.removeChild(mount);
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Скачать PDF';
    }
  }
}

function bindChatEvents() {
  const form = document.getElementById('chat-form');
  const input = document.getElementById('chat-input');
  if (form) {
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      sendChatMessage(input?.value || '');
    });
  }
  document.querySelectorAll('[data-chat-prompt]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const prompt = btn.getAttribute('data-chat-prompt');
      const chatSection = document.getElementById('audit-chat-section');
      if (chatSection && btn.hasAttribute('data-scroll-chat')) {
        chatSection.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
      sendChatMessage(prompt);
    });
  });

  const pdfBtn = document.getElementById('download-pdf-btn');
  if (pdfBtn) pdfBtn.addEventListener('click', downloadDesignedPdf);
}

function renderReport(data) {
  currentReport = data;
  chatMessages = [];

  const { profile, stats, audit, watchedCount, isDemo, isDraftVideo, insightsCount, manualStats } = data;
  const viewsAvailable = stats.viewsAvailable !== false && stats.avgViews !== null && stats.avgViews !== undefined;
  const score = Math.max(0, Math.min(100, Math.round(Number(audit.overallScore || 0))));
  const radius = 44;
  const circumference = 2 * Math.PI * radius;
  const offset = circumference - (score / 100) * circumference;
  const color = scoreColor(score);

  const breakdownItems = [
    { key: 'bio', title: 'Шапка и УТП' },
    { key: 'visuals', title: 'Визуал и читаемость' },
    { key: 'hooks', title: 'Хуки (0:00–0:03)' },
    { key: 'pacing', title: 'Динамика и звук' },
    { key: 'nicheFit', title: 'Попадание в нишу' }
  ];

  const rulesStatusLabel =
    audit.rulesCheck?.status === 'green'
      ? 'Правила Instagram: ОК'
      : audit.rulesCheck?.status === 'red'
        ? 'Найдены риски рекомендаций'
        : 'Есть точки риска по правилам';

  const demoBannerText = apiConfigured.apify && apiConfigured.gemini
    ? 'Это демонстрационный отчёт для примера. Вставьте ссылку на свой профиль или загрузите черновик видео выше.'
    : 'Это демонстрационный отчёт для проверки интерфейса. Чтобы разбирать реальные блоги, подключите ключи Apify и Gemini в настройках сервера.';

  const headerTitle = isDraftVideo ? profile.fullName : `@${profile.username}`;
  const hasInsights = Boolean(insightsCount > 0 || (manualStats && Object.keys(manualStats).length > 0));

  el.report.classList.remove('hidden');
  el.report.innerHTML = `
    ${isDemo ? `
      <div class="no-print px-4 py-2.5 rounded-xl bg-amber-950/40 border border-amber-500/30 text-amber-200 text-xs flex items-center justify-between gap-2">
        <span>${escapeHtml(demoBannerText)}</span>
      </div>
    ` : ''}

    <!-- Profile Header & Score -->
    <section class="glass-card rounded-2xl p-6 border border-slate-800/80 grid grid-cols-1 lg:grid-cols-3 gap-6 items-center">
      <div class="lg:col-span-2 flex flex-col sm:flex-row gap-4 items-start sm:items-center">
        ${profile.profilePicUrl
          ? `<img src="${escapeHtml(profile.profilePicUrl)}" alt="" class="w-16 h-16 rounded-full object-cover border border-slate-700 shrink-0" />`
          : `<div class="w-16 h-16 rounded-full bg-gradient-to-br from-fuchsia-600 to-rose-500 flex items-center justify-center text-xl font-bold shrink-0">${isDraftVideo ? '▶' : escapeHtml((profile.username || 'I')[0].toUpperCase())}</div>`
        }
        <div class="space-y-2">
          <div class="flex flex-wrap items-center gap-2">
            <h3 class="text-xl font-bold">${escapeHtml(headerTitle)}</h3>
            <span class="text-xs px-2.5 py-0.5 rounded-full border ${levelBadge(audit.rulesCheck?.status || 'green')}">${escapeHtml(rulesStatusLabel)}</span>
            <span class="text-xs px-2.5 py-0.5 rounded-full bg-slate-800 border border-slate-700 text-slate-300">Просмотрено видео: ${formatNum(watchedCount)}</span>
            ${hasInsights ? '<span class="text-xs px-2.5 py-0.5 rounded-full bg-sky-950/60 border border-sky-500/40 text-sky-300">Insights подключены</span>' : ''}
            ${data.cacheHit ? '<span class="no-print text-xs px-2.5 py-0.5 rounded-full bg-sky-950/60 border border-sky-500/40 text-sky-300">Из кэша • 0 списаний лимита</span>' : ''}
          </div>
          <p class="text-sm text-slate-300 font-medium">${escapeHtml(audit.niche?.name || 'Ниша определяется')} — <span class="text-slate-400 font-normal">${escapeHtml(audit.niche?.subNiche || '')}</span></p>
          <p class="text-xs text-slate-400 leading-relaxed max-w-2xl">${escapeHtml(audit.scoreSummary || '')}</p>
        </div>
      </div>

      <div class="flex items-center lg:justify-end gap-4">
        <div class="relative w-28 h-28 shrink-0">
          <svg class="w-28 h-28 score-ring" viewBox="0 0 100 100">
            <circle cx="50" cy="50" r="${radius}" fill="none" stroke="#1e293b" stroke-width="8"></circle>
            <circle class="score-ring-value" cx="50" cy="50" r="${radius}" fill="none" stroke="${color}" stroke-width="8" stroke-linecap="round" stroke-dasharray="${circumference}" stroke-dashoffset="${offset}"></circle>
          </svg>
          <div class="absolute inset-0 flex flex-col items-center justify-center">
            <span class="text-2xl font-extrabold" style="color:${color}">${score}</span>
            <span class="text-[10px] text-slate-400 uppercase tracking-wider">из 100</span>
          </div>
        </div>
        <div class="text-xs text-slate-400 space-y-1">
          <div><strong class="text-slate-200">Аудитория:</strong></div>
          <p class="leading-relaxed max-w-[190px]">${escapeHtml(audit.niche?.targetAudience || '')}</p>
        </div>
      </div>
    </section>

    ${!isDraftVideo ? `
    <!-- Public KPIs -->
    <section class="grid grid-cols-2 lg:grid-cols-5 gap-3 sm:gap-4">
      <div class="glass-card rounded-xl p-4 border border-slate-800/80">
        <div class="text-xs text-slate-400 mb-1">Подписчики</div>
        <div class="text-xl font-bold">${formatNum(profile.followersCount)}</div>
        <div class="text-[11px] text-slate-500 mt-0.5">Постов: ${formatNum(profile.postsCount)}</div>
      </div>
      <div class="glass-card rounded-xl p-4 border border-slate-800/80">
        <div class="text-xs text-slate-400 mb-1">Публичный ER по подписчикам</div>
        <div class="text-xl font-bold text-fuchsia-300">${stats.erPercent}%</div>
        <div class="text-[11px] text-slate-500 mt-0.5">Лайки + комменты</div>
      </div>
      <div class="glass-card rounded-xl p-4 border border-slate-800/80">
        <div class="text-xs text-slate-400 mb-1">Ср. просмотры Reels</div>
        <div class="text-xl font-bold">${viewsAvailable ? formatNum(stats.avgViews) : 'н/д'}</div>
        <div class="text-[11px] text-slate-500 mt-0.5">${viewsAvailable ? `Медиана: ${formatNum(stats.medianViews)}` : 'Скрыты в ответе Apify'}</div>
      </div>
      <div class="glass-card rounded-xl p-4 border border-slate-800/80">
        <div class="text-xs text-slate-400 mb-1">Просмотры / База</div>
        <div class="text-xl font-bold ${viewsAvailable && stats.viewsToFollowersRatio >= 1 ? 'text-emerald-300' : 'text-slate-300'}">${viewsAvailable ? `${stats.viewsToFollowersRatio}x` : 'н/д'}</div>
        <div class="text-[11px] text-slate-500 mt-0.5">${viewsAvailable ? 'Выход в рекомендации' : 'Оценка по лайкам/ER'}</div>
      </div>
      <div class="glass-card rounded-xl p-4 border border-slate-800/80 col-span-2 lg:col-span-1">
        <div class="text-xs text-slate-400 mb-1">Частота и теги</div>
        <div class="text-xl font-bold">${stats.postsPerWeek ? `${stats.postsPerWeek}/нед` : 'н/д'}</div>
        <div class="text-[11px] text-slate-500 mt-0.5">Ср. хэштегов: ${stats.avgHashtags}</div>
      </div>
    </section>

    <!-- Charts -->
    <section class="grid grid-cols-1 lg:grid-cols-2 gap-6">
      <div class="glass-card rounded-2xl p-5 border border-slate-800/80">
        <h4 class="text-sm font-semibold mb-1">Просмотры по последним Reels</h4>
        <p class="text-xs text-slate-400 mb-4">${viewsAvailable ? 'Зелёный — выше медианы, красный — заметная просадка' : 'Данные о просмотрах не пришли от Instagram/Apify — сравнивайте публикации по вовлечению справа'}</p>
        ${viewsAvailable
          ? '<div class="h-60"><canvas id="viewsChart"></canvas></div>'
          : '<div class="h-60 rounded-xl bg-slate-900/60 border border-slate-800 flex items-center justify-center text-xs text-slate-400 text-center px-6">Счётчики просмотров недоступны для этой выборки постов. Разбор роликов выполнен по лайкам, комментариям и содержанию видео.</div>'}
      </div>
      <div class="glass-card rounded-2xl p-5 border border-slate-800/80">
        <h4 class="text-sm font-semibold mb-1">Вовлечение (лайки и комментарии)</h4>
        <p class="text-xs text-slate-400 mb-4">Сравнение реакции аудитории на публикации</p>
        <div class="h-60"><canvas id="engagementChart"></canvas></div>
      </div>
    </section>` : ''}

    <!-- Breakdown & Bio Audit -->
    <section class="grid grid-cols-1 lg:grid-cols-2 gap-6">
      <div class="glass-card rounded-2xl p-5 border border-slate-800/80 space-y-4">
        <h4 class="text-sm font-semibold">Оценка элементов</h4>
        ${breakdownItems.map((item) => {
          const b = audit.breakdown?.[item.key] || { score: 0, comment: '' };
          const bScore = Math.max(0, Math.min(100, Math.round(Number(b.score || 0))));
          const c = scoreColor(bScore);
          return `
            <div>
              <div class="flex justify-between text-xs mb-1">
                <span class="font-medium text-slate-200">${item.title}</span>
                <span class="font-bold" style="color:${c}">${bScore}/100</span>
              </div>
              <div class="w-full h-1.5 bg-slate-800 rounded-full overflow-hidden mb-1">
                <div class="h-full rounded-full" style="width:${bScore}%;background:${c}"></div>
              </div>
              <p class="text-xs text-slate-400">${escapeHtml(b.comment)}</p>
            </div>
          `;
        }).join('')}
      </div>

      <div class="glass-card rounded-2xl p-5 border border-slate-800/80 space-y-4">
        <h4 class="text-sm font-semibold">${isDraftVideo ? 'Сильные стороны и точки роста ролика' : 'Аудит шапки профиля'}</h4>
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <div class="p-3 rounded-xl bg-emerald-950/30 border border-emerald-500/20">
            <div class="font-semibold text-emerald-300 mb-1.5">Сильные стороны</div>
            <ul class="space-y-1 text-slate-300 list-disc pl-4">
              ${(audit.bioAudit?.strengths || []).map((s) => `<li>${escapeHtml(s)}</li>`).join('')}
            </ul>
          </div>
          <div class="p-3 rounded-xl bg-rose-950/30 border border-rose-500/20">
            <div class="font-semibold text-rose-300 mb-1.5">Что исправить</div>
            <ul class="space-y-1 text-slate-300 list-disc pl-4">
              ${(audit.bioAudit?.issues || []).map((s) => `<li>${escapeHtml(s)}</li>`).join('')}
            </ul>
          </div>
        </div>
        <div class="p-3.5 rounded-xl bg-slate-900 border border-slate-700/80">
          <div class="text-[11px] uppercase tracking-wider text-fuchsia-300 font-semibold mb-1.5">${isDraftVideo ? 'Рекомендуемая подпись / шапка' : 'Готовый вариант шапки'}</div>
          <pre class="text-xs text-slate-200 whitespace-pre-wrap font-sans leading-relaxed">${escapeHtml(audit.bioAudit?.suggestedBio || '')}</pre>
        </div>
      </div>
    </section>

    <!-- Diagnosis -->
    <section class="glass-card rounded-2xl p-5 border border-slate-800/80">
      <h4 class="text-sm font-semibold mb-4">${isDraftVideo ? 'Что усилить перед публикацией' : 'Почему не набираются просмотры'}</h4>
      <div class="grid grid-cols-1 md:grid-cols-3 gap-4">
        ${(audit.diagnosis || []).map((d) => `
          <div class="p-4 rounded-xl bg-slate-900/80 border border-slate-800 flex flex-col gap-2">
            <div class="flex flex-wrap items-center justify-between gap-1.5">
              <span class="text-[10px] px-2 py-0.5 rounded-full border ${levelBadge(d.severity)}">${escapeHtml(levelText(d.severity))}</span>
              ${evidenceBadge(d.evidenceBasis)}
            </div>
            <div class="text-sm font-semibold text-slate-100">${escapeHtml(d.title)}</div>
            <p class="text-xs text-slate-400 leading-relaxed">${escapeHtml(d.evidence)}</p>
            <div class="mt-auto pt-2 border-t border-slate-800 text-xs text-emerald-300">
              <strong>Решение:</strong> ${escapeHtml(d.fix)}
            </div>
          </div>
        `).join('')}
      </div>
    </section>

    <!-- Video-by-Video Audit -->
    ${(audit.videoReviews || []).length ? `
    <section class="glass-card rounded-2xl p-5 border border-slate-800/80">
      <h4 class="text-sm font-semibold mb-4">Разбор просмотренных Reels (по видеофайлу)</h4>
      <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
        ${audit.videoReviews.map((v) => `
          <div class="p-4 rounded-xl bg-slate-900/80 border border-slate-800 space-y-3">
            <div class="flex items-center justify-between gap-2 flex-wrap">
              <div class="flex items-center gap-2">
                <span class="text-[10px] uppercase font-bold px-2 py-0.5 rounded-full ${
                  v.label === 'top'
                    ? 'bg-emerald-950/70 text-emerald-300 border border-emerald-500/40'
                    : v.label === 'weak'
                      ? 'bg-rose-950/70 text-rose-300 border border-rose-500/40'
                      : 'bg-slate-800 text-slate-300 border border-slate-700'
                }">${v.label === 'top' ? 'Топ' : v.label === 'weak' ? 'Слабый' : isDraftVideo ? 'Черновик' : 'Средний'}</span>
                ${v.url
                  ? `<a href="${escapeHtml(v.url)}" target="_blank" rel="noopener noreferrer" class="text-sm font-semibold hover:text-fuchsia-300 transition">${escapeHtml(v.shortCode)}</a>`
                  : `<span class="text-sm font-semibold">${escapeHtml(v.shortCode)}</span>`
                }
              </div>
              <div class="text-xs text-slate-400">${v.views !== null && v.views !== undefined && Number(v.views) > 0 ? `${formatNum(v.views)} просм. • ` : ''}Хук: <strong class="text-slate-100">${escapeHtml(v.hookScore)}/10</strong></div>
            </div>
            <div class="text-xs text-slate-300 leading-relaxed">
              <strong class="text-slate-200">Первые 3 секунды:</strong> ${escapeHtml(v.first3Seconds)}
            </div>
            ${(v.ruleFlags || []).length ? `
              <div class="p-2.5 rounded-lg bg-amber-950/40 border border-amber-500/30 text-xs text-amber-200">
                ${v.ruleFlags.map((f) => `⚠️ ${escapeHtml(f)}`).join('<br/>')}
              </div>
            ` : ''}
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
              <div>
                <div class="text-emerald-300 font-medium mb-1">Плюсы</div>
                <ul class="list-disc pl-4 text-slate-400 space-y-0.5">${(v.strengths || []).map((s) => `<li>${escapeHtml(s)}</li>`).join('')}</ul>
              </div>
              <div>
                <div class="text-rose-300 font-medium mb-1">Минусы</div>
                <ul class="list-disc pl-4 text-slate-400 space-y-0.5">${(v.issues || []).map((s) => `<li>${escapeHtml(s)}</li>`).join('')}</ul>
              </div>
            </div>
            <div class="pt-2 border-t border-slate-800 text-xs text-fuchsia-300 flex flex-col gap-2">
              <div><strong>Правка:</strong> ${escapeHtml(v.exactFix)}</div>
              <button
                type="button"
                data-scroll-chat="1"
                data-chat-prompt="Исправь ролик ${escapeHtml(v.shortCode)}: дай готовый новый сценарий, 3 сильных хука (0:00–0:03), текст на экран, текст для озвучки, рекомендации по монтажу и призыв к действию."
                class="no-print self-start text-[11px] px-3 py-1.5 rounded-lg bg-fuchsia-600/20 hover:bg-fuchsia-600/35 border border-fuchsia-500/40 text-fuchsia-200 transition cursor-pointer"
              >
                Исправить этот ролик (сценарий + хуки)
              </button>
            </div>
          </div>
        `).join('')}
      </div>
    </section>` : ''}

    <!-- Instagram Rules Check -->
    <section class="glass-card rounded-2xl p-5 border border-slate-800/80 space-y-4">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h4 class="text-sm font-semibold">Проверка потенциальных ограничений рекомендаций</h4>
        <span class="text-xs text-slate-400">${escapeHtml(audit.rulesCheck?.adviceComplianceNote || '')}</span>
      </div>
      <p class="text-xs text-slate-300">${escapeHtml(audit.rulesCheck?.summary || '')}</p>
      <p class="text-[11px] text-slate-400 bg-slate-900/70 border border-slate-800 rounded-lg px-3 py-2">Автоматический аудит не заменяет официальную проверку <strong>Account Status</strong> в настройках Instagram и не гарантирует попадание в рекомендации.</p>
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
        ${(audit.rulesCheck?.flags || []).map((f) => `
          <div class="p-3 rounded-xl border text-xs ${levelBadge(f.level)}">
            <div class="font-semibold mb-0.5">${escapeHtml(f.rule)} • ${escapeHtml(levelText(f.level))}</div>
            <div class="opacity-90 leading-relaxed">${escapeHtml(f.detail)}</div>
          </div>
        `).join('')}
      </div>
    </section>

    <!-- Niche Action Plan -->
    <section class="glass-card rounded-2xl p-5 border border-slate-800/80 space-y-5">
      <h4 class="text-sm font-semibold">План продвижения под нишу «${escapeHtml(audit.niche?.name || '')}»</h4>
      <div class="grid grid-cols-1 lg:grid-cols-2 gap-4 text-xs">
        <div class="p-4 rounded-xl bg-slate-900/80 border border-slate-800">
          <div class="font-semibold text-emerald-300 mb-2">Быстрые правки (сегодня)</div>
          <ul class="list-disc pl-4 space-y-1.5 text-slate-300">${(audit.actionPlan?.quickWins || []).map((s) => `<li>${escapeHtml(s)}</li>`).join('')}</ul>
        </div>
        <div class="p-4 rounded-xl bg-slate-900/80 border border-slate-800">
          <div class="font-semibold text-fuchsia-300 mb-2">Стратегия на 30 дней</div>
          <ul class="list-disc pl-4 space-y-1.5 text-slate-300">${(audit.actionPlan?.strategy30Days || []).map((s) => `<li>${escapeHtml(s)}</li>`).join('')}</ul>
        </div>
      </div>

      <div>
        <div class="text-xs font-semibold text-slate-300 mb-3">Идеи для следующих Reels</div>
        <div class="grid grid-cols-1 md:grid-cols-3 gap-4">
          ${(audit.actionPlan?.nextReels || []).map((r) => `
            <div class="p-4 rounded-xl bg-slate-900/80 border border-slate-800 space-y-2 text-xs">
              <div class="font-semibold text-slate-100 text-sm">${escapeHtml(r.title)}</div>
              <div class="text-amber-300"><strong>Хук:</strong> ${escapeHtml(r.hook)}</div>
              <div class="text-slate-400"><strong>Формат:</strong> ${escapeHtml(r.format)}</div>
              <div class="text-emerald-300/90 leading-relaxed">${escapeHtml(r.whyItWorks)}</div>
            </div>
          `).join('')}
        </div>
      </div>
    </section>

    <!-- Follow-up Chat about this Audit -->
    <section id="audit-chat-section" class="no-print glass-card rounded-2xl p-5 border border-fuchsia-500/30 space-y-4">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h4 class="text-sm font-semibold text-slate-100">Обсудить отчёт и задать вопросы</h4>
          <p class="text-xs text-slate-400">Ассистент помнит весь этот разбор и отвечает в рамках правил Instagram</p>
        </div>
      </div>

      <div class="flex flex-wrap gap-2">
        <button type="button" data-chat-prompt="Перепиши хуки первых 3 секунд для слабого ролика — дай 3 сильных варианта" class="text-[11px] px-3 py-1.5 rounded-full bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 transition cursor-pointer">
          Переписать хуки слабого ролика
        </button>
        <button type="button" data-chat-prompt="Дай 3 разных варианта шапки профиля под мою нишу" class="text-[11px] px-3 py-1.5 rounded-full bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 transition cursor-pointer">
          3 варианта шапки профиля
        </button>
        <button type="button" data-chat-prompt="Составь подробный план съёмки Reels на ближайшие 7 дней" class="text-[11px] px-3 py-1.5 rounded-full bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 transition cursor-pointer">
          План съёмки на 7 дней
        </button>
      </div>

      <div id="chat-messages" class="max-h-80 overflow-y-auto space-y-3 p-3.5 rounded-xl bg-slate-950/60 border border-slate-800"></div>

      <div id="chat-error" class="hidden text-xs text-rose-300 bg-rose-950/40 border border-rose-500/30 rounded-lg px-3 py-2"></div>

      <form id="chat-form" class="flex flex-col sm:flex-row gap-2.5">
        <input
          id="chat-input"
          type="text"
          placeholder="Спросите про любой ролик, метрику или попросите готовый сценарий..."
          class="flex-1 px-4 py-2.5 rounded-xl bg-slate-900 border border-slate-700 text-slate-100 placeholder-slate-500 focus:outline-none focus:ring-2 focus:ring-fuchsia-500/60 text-xs"
          required
        />
        <button
          id="chat-send-btn"
          type="submit"
          class="px-5 py-2.5 rounded-xl bg-gradient-to-r from-fuchsia-600 to-rose-600 hover:from-fuchsia-500 hover:to-rose-500 font-semibold text-xs text-white transition cursor-pointer whitespace-nowrap disabled:opacity-50"
        >
          Отправить
        </button>
      </form>
    </section>

    <div class="no-print flex flex-wrap justify-end gap-3 pb-4">
      <button type="button" onclick="window.print()" class="text-xs px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 cursor-pointer">
        Печать
      </button>
      <button id="download-pdf-btn" type="button" class="text-xs px-4 py-2 rounded-lg bg-gradient-to-r from-fuchsia-600 to-rose-600 hover:from-fuchsia-500 hover:to-rose-500 font-semibold text-white cursor-pointer">
        Скачать PDF
      </button>
    </div>
  `;

  renderChatMessages();
  bindChatEvents();
  if (!isDraftVideo) {
    renderCharts(profile.posts || [], stats.medianViews || 0, viewsAvailable);
  }
}

function renderCharts(posts, medianViews, viewsAvailable) {
  if (viewsChartInstance) viewsChartInstance.destroy();
  if (engagementChartInstance) engagementChartInstance.destroy();

  const slice = posts.slice(0, 10);
  const labels = slice.map((p, i) => p.shortCode || `#${i + 1}`);
  const views = slice.map((p) => Number(p.views || 0));
  const likes = slice.map((p) => Number(p.likes || 0));
  const comments = slice.map((p) => Number(p.comments || 0));

  const viewsCtx = document.getElementById('viewsChart');
  if (viewsCtx && viewsAvailable) {
    viewsChartInstance = new Chart(viewsCtx, {
      type: 'bar',
      data: {
        labels,
        datasets: [
          {
            label: 'Просмотры',
            data: views,
            backgroundColor: views.map((v) =>
              v >= medianViews ? 'rgba(16, 185, 129, 0.78)' : 'rgba(244, 63, 94, 0.72)'
            ),
            borderRadius: 6
          }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: {
          x: { ticks: { color: '#94a3b8', font: { size: 10 } }, grid: { display: false } },
          y: { ticks: { color: '#94a3b8', font: { size: 10 } }, grid: { color: 'rgba(148,163,184,0.12)' } }
        }
      }
    });
  }

  const engCtx = document.getElementById('engagementChart');
  if (engCtx) {
    engagementChartInstance = new Chart(engCtx, {
      type: 'bar',
      data: {
        labels,
        datasets: [
          { label: 'Лайки', data: likes, backgroundColor: 'rgba(192, 38, 211, 0.75)', borderRadius: 5 },
          { label: 'Комментарии', data: comments, backgroundColor: 'rgba(251, 191, 36, 0.85)', borderRadius: 5 }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { labels: { color: '#cbd5e1', font: { size: 11 } } } },
        scales: {
          x: { ticks: { color: '#94a3b8', font: { size: 10 } }, grid: { display: false } },
          y: { ticks: { color: '#94a3b8', font: { size: 10 } }, grid: { color: 'rgba(148,163,184,0.12)' } }
        }
      }
    });
  }
}

el.tabLink.addEventListener('click', () => setMode('link'));
el.tabVideo.addEventListener('click', () => setMode('video'));

el.videoInput.addEventListener('change', () => {
  const file = el.videoInput.files?.[0];
  if (file) {
    const mb = (file.size / (1024 * 1024)).toFixed(1);
    el.videoFileLabel.textContent = `Выбрано: ${file.name} (${mb} МБ)`;
  }
});

el.screenshotsInput.addEventListener('change', () => {
  const count = el.screenshotsInput.files?.length || 0;
  el.screenshotsLabel.textContent = count > 0
    ? `Выбрано скриншотов: ${Math.min(count, 3)} шт.`
    : 'Прикрепить до 3 скриншотов Instagram Insights (PNG/JPG)';
});

el.form.addEventListener('submit', (e) => {
  e.preventDefault();
  const passcode = el.passcodeInput ? el.passcodeInput.value.trim() : '';
  const manualStats = collectManualStats();
  const screenshots = Array.from(el.screenshotsInput.files || []).slice(0, 3);

  if (activeMode === 'video') {
    const videoFile = el.videoInput.files?.[0];
    if (!videoFile) {
      showError('Сначала выберите видеофайл (.mp4, .mov или .webm).');
      return;
    }
    const fd = new FormData();
    fd.append('mode', 'video');
    fd.append('passcode', passcode);
    fd.append('video', videoFile);
    if (manualStats) fd.append('manualStats', JSON.stringify(manualStats));
    for (const img of screenshots) fd.append('screenshots', img);
    runUploadAnalysis(fd);
    return;
  }

  const url = el.urlInput.value.trim();
  if (!url) {
    showError('Вставьте ссылку на профиль Instagram или @username.');
    return;
  }

  if (manualStats || screenshots.length > 0) {
    const fd = new FormData();
    fd.append('mode', 'link');
    fd.append('url', url);
    fd.append('passcode', passcode);
    if (manualStats) fd.append('manualStats', JSON.stringify(manualStats));
    for (const img of screenshots) fd.append('screenshots', img);
    runUploadAnalysis(fd);
  } else {
    runJsonAnalysis({ url, passcode });
  }
});

el.demoBtn.addEventListener('click', () => {
  runJsonAnalysis({ demo: true });
});

el.historySelect.addEventListener('change', (e) => {
  const idx = e.target.value;
  if (idx === '') return;
  const history = loadHistory();
  if (history[idx]) {
    renderReport(history[idx]);
  }
});

checkHealth();
renderHistorySelect();