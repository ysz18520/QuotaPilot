const api = window.quotaPilot;
document.title = `QuotaPilot v${api.version}`;

let appState = null;
let activeClient = 'codex';
let selectedKey = null;
let drafts = {};
const saving = new Set();
let logsOpen = false;
let logsCache = new Map();
let toastTimer = null;
let historyIndex = -1; // -1 = not browsing history; 0..N-1 = index in history list
let historyDraft = '';
let draftChips = [];
let renderedChips = '';
let conclusionRequest = null;
let progressRequest = null;
let displayedConclusion = null;

const $ = (id) => document.getElementById(id);

const WEEKDAY_NAMES = ['日', '一', '二', '三', '四', '五', '六'];

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatClock(isoStr) {
  if (!isoStr) return '--:--';
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return '--:--';
  return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
}

function formatDateTimeShort(isoStr) {
  if (!isoStr) return '';
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function toDateTimeLocalValue(isoOrDate) {
  if (!isoOrDate) return '';
  const d = isoOrDate instanceof Date ? isoOrDate : new Date(isoOrDate);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatCountdown(targetMs) {
  const diffSec = Math.max(0, Math.floor((targetMs - Date.now()) / 1000));
  const h = Math.floor(diffSec / 3600);
  const m = Math.floor((diffSec % 3600) / 60);
  const s = diffSec % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(h)}:${pad(m)}:${pad(s)}`;
}

function showToast(msg, durationMs = 4000) {
  const el = $('toast-banner');
  el.textContent = msg;
  el.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
  }, durationMs);
}

function switchTab(tabName) {
  document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b.getAttribute('data-tab') === tabName));
  document.querySelectorAll('.view-pane').forEach((p) => p.classList.toggle('active', p.id === `view-${tabName}`));
  if (tabName === 'pool') populatePoolModeForms();
}

// Preserve exact native Pinned order first, then newest updatedAt DESC!
function getMergedConversations(executor) {
  if (!appState) return [];
  const discovered =
    executor === 'codex' ? appState.codexConversations || [] : appState.antigravityConversations || [];
  const queues = appState.queues || {};

  const map = new Map();
  for (const c of discovered) {
    map.set(c.key, {
      ...c,
      isVirtualNew: false,
      queue: queues[c.key] || null,
    });
  }

  for (const q of Object.values(queues)) {
    if (q.executor !== executor) continue;
    if (!map.has(q.key)) {
      map.set(q.key, {
        key: q.key,
        executor: q.executor,
        id: q.threadId || '',
        title: q.title,
        cwd: q.workDir,
        rolloutPath: q.rolloutPath || '',
        updatedAt: q.updatedAt,
        updatedMs: Date.parse(q.updatedAt) || 0,
        isPinned: false,
        pinOrder: Number.MAX_SAFE_INTEGER,
        externalBusy: false,
        needsContinue: false,
        isVirtualNew: Boolean(q.isVirtualNew),
        queue: q,
      });
    }
  }

  return Array.from(map.values()).sort((a, b) => {
    // 1. Native Pinned conversations always stay at top in their exact native pin order!
    if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
    if (a.isPinned && b.isPinned) {
      const po = (a.pinOrder ?? Number.MAX_SAFE_INTEGER) - (b.pinOrder ?? Number.MAX_SAFE_INTEGER);
      if (po !== 0) return po;
    }
    // 2. Non-pinned conversations sorted strictly by latest activity
    return (b.updatedMs || 0) - (a.updatedMs || 0);
  });
}

function getSelectedConversation() {
  if (!selectedKey || !appState) return null;
  const all = [...getMergedConversations('codex'), ...getMergedConversations('antigravity')];
  return all.find((c) => c.key === selectedKey) || null;
}

function setModelPresetList(inputId, executor) {
  const input = $(inputId);
  if (input) input.setAttribute('list', executor === 'antigravity' ? 'model-presets-agy' : 'model-presets-codex');
  updateNewConversationEfforts();
}

function updateNewConversationEfforts() {
  const spec = findModelSpec($('new-conv-exec').value, $('new-conv-model').value);
  const select = $('new-conv-effort');
  const current = select.value;
  const efforts = spec?.efforts || ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
  select.replaceChildren(new Option('默认', ''));
  for (const effort of efforts) select.add(new Option(effortLabel(effort), effort));
  select.value = efforts.includes(current) ? current : '';
  select.disabled = !efforts.length;
}

function getModelsForExecutor(executor) {
  return Array.isArray(appState?.modelCatalog?.[executor]) ? appState.modelCatalog[executor] : [];
}

function findModelSpec(executor, modelId) {
  const value = String(modelId || '').trim();
  if (!value) return null;
  const models = getModelsForExecutor(executor);
  return models.find((model) => model.id === value) ||
    (executor === 'codex' && models.find((model) => model.id === 'codex/' + value)) ||
    (executor === 'antigravity' ? models.find((model) => value.replace(/-(?:low|medium|high|xhigh)$/, '') === model.id) : null);
}

function modelLabel(executor, modelId) {
  const value = String(modelId || '').trim();
  if (!value) return '';
  return findModelSpec(executor, value)?.label || value;
}

function effortLabel(effort) {
  const labels = {
    none: 'None',
    low: 'Low',
    medium: 'Medium',
    high: 'High',
    xhigh: 'XHigh',
    max: 'Max',
    ultra: 'Ultra',
    persistent: 'Persistent',
  };
  return labels[effort] || effort;
}

function conversationNativeModel(conv) {
  return conv?.model || conv?.queue?.nativeModel || '';
}

function conversationNativeEffort(conv) {
  return conv?.reasoningEffort || conv?.queue?.nativeReasoningEffort || '';
}

function inheritedEffort(conv, modelId) {
  const spec = findModelSpec(conv.executor, modelId);
  const suffix = conv.executor === 'antigravity' && modelId.match(/-(low|medium|high|xhigh)$/);
  const effort = suffix?.[1] || conversationNativeEffort(conv);
  if (!effort && conv.executor === 'codex' && modelId === conversationNativeModel(conv)) return '';
  if (spec && !spec.efforts.includes(effort)) return spec.defaultEffort || '';
  return effort;
}

function populateConversationModelSelect(conv) {
  const select = $('conv-opt-model');
  if (!select || !conv) return;
  const current = conv.queue?.model || '';
  const native = conversationNativeModel(conv);
  const models = getModelsForExecutor(conv.executor).slice();
  if (current && !models.some((model) => model.id === current)) {
    models.unshift({ id: current, label: modelLabel(conv.executor, current), efforts: [] });
  }

  select.innerHTML = '';
  const inherit = document.createElement('option');
  inherit.value = '';
  inherit.textContent = native ? `跟随原对话 · ${modelLabel(conv.executor, native)}` : '跟随原对话';
  select.appendChild(inherit);
  for (const model of models) {
    const option = document.createElement('option');
    option.value = model.id;
    option.textContent = model.label || model.id;
    select.appendChild(option);
  }
  select.value = current;
  if (select.value !== current) select.value = '';
}

function populateConversationEffortSelect(conv, selectedEffort = null) {
  const select = $('conv-opt-effort');
  if (!select || !conv) return;
  const modelId = $('conv-opt-model')?.value || conversationNativeModel(conv);
  const spec = findModelSpec(conv.executor, modelId);
  const nativeEffort = inheritedEffort(conv, modelId);
  const current = selectedEffort === null ? (conv.queue?.reasoningEffort || '') : selectedEffort;
  const efforts = spec?.efforts || ['none', 'low', 'medium', 'high', 'xhigh', 'max'];

  select.innerHTML = '';
  const inherit = document.createElement('option');
  inherit.value = '';
  const label = $('conv-opt-model').value && nativeEffort !== conversationNativeEffort(conv) ? '模型默认' : '跟随原对话';
  inherit.textContent = nativeEffort ? `${label} · ${effortLabel(nativeEffort)}` : label;
  select.appendChild(inherit);
  for (const effort of efforts) {
    const option = document.createElement('option');
    option.value = effort;
    option.textContent = effortLabel(effort);
    select.appendChild(option);
  }
  select.value = efforts.includes(current) ? current : '';
  select.disabled = !efforts.length;
}

function renderConversationModelSummary(conv) {
  const el = $('active-conv-model');
  if (!el || !conv) return;
  const modelId = conv.queue?.model || conversationNativeModel(conv);
  const spec = findModelSpec(conv.executor, modelId);
  const selected = conv.queue?.reasoningEffort;
  const effort = selected && (!spec || spec.efforts.includes(selected)) ? selected : inheritedEffort(conv, modelId);
  const text = modelId ? modelLabel(conv.executor, modelId) : '跟随原对话';
  el.textContent = effort ? `${text} · ${effortLabel(effort)}` : text;
  el.title = `模型：${text}${effort ? ` · 强度：${effortLabel(effort)}` : ''}`;
}

function writeDraft(name, value) {
  const draft = value && { ...value, updatedAt: Date.now() };
  if (draft) drafts[name] = draft;
  let saved = false;
  try {
    saved = api.writeDraft(name, draft);
  } catch {
    // Preserve the in-memory copy, including when the IPC channel has closed.
  }
  if (saved && !draft) delete drafts[name];
  if (!saved) {
    const message = '草稿写入失败，请保留窗口并重试。';
    if (name === 'chips') showChipsStatus(message, true);
    else if (name === 'resume') $('settings-status').textContent = message;
    else showToast(message);
  }
  return saved;
}

function textDraft(field) {
  return { text: field.value, start: field.selectionStart, end: field.selectionEnd };
}

function restoreText(field, draft) {
  field.value = draft?.text ?? '';
  field.setSelectionRange(draft?.start ?? field.value.length, draft?.end ?? field.value.length);
}

function itemDraftName(key, id) {
  return `item:${key}:${id}`;
}

async function withSaveButton(button, save) {
  if (button.disabled) return;
  const label = button.textContent;
  button.disabled = true;
  button.textContent = '保存中…';
  try {
    await save();
  } catch (error) {
    showToast(`保存失败，请重试。 ${error.message}`);
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
}

// ============================================================
// Render: Left Sidebar Quota Strip & Conversation List
// ============================================================
function formatPercent(value) {
  if (!Number.isFinite(value)) return '未知';
  if (value > 0 && value < 1) return '<1%';
  return Math.round(value) + '%';
}

function renderQuotaCard() {
  if (!appState) return;
  const { quota, quotaLoading, settings } = appState;
  $('btn-refresh-quota').textContent = quotaLoading ? '...' : '刷新';
  $('btn-refresh-quota').disabled = quotaLoading;

  const card = $('codex-hero');
  card.classList.remove('state-ok', 'state-wait', 'state-error');

  if (activeClient === 'antigravity') {
    const agy = appState.queues[selectedKey]?.agyQuota || appState.agyQuota;
    const status = $('codex-hero-status');
    $('codex-countdown').hidden = !agy?.nextResetMs;
    if (!appState.binaries?.agy || !agy || !appState.agyUsage?.connected) {
      card.classList.add('state-error');
      status.textContent = appState.binaries?.agy ? agy?.reason || 'Gemini 额度未同步' : 'agy CLI 未安装';
      return;
    }
    card.classList.add(agy.hasQuota ? 'state-ok' : 'state-wait');
    status.textContent = agy.hasQuota
      ? `${agy.label} · 5h 余 ${formatPercent(agy.fiveHour?.remaining)} · 周余 ${formatPercent(agy.weekly?.remaining)}`
      : agy.reason;
    if (agy.nextResetMs) {
      $('countdown-clock').textContent = formatCountdown(agy.nextResetMs);
      $('countdown-meta').textContent = formatDateTimeShort(agy.nextResetMs) + ' 重置';
    }
    return;
  }

  if (!quota) {
    $('codex-hero-status').textContent = '同步 Magpie...';
    $('codex-countdown').hidden = true;
  } else if (quota.error) {
    card.classList.add('state-error');
    $('codex-hero-status').textContent = 'Magpie 未连接';
    $('codex-countdown').hidden = true;
  } else {
    const c = quota.codex;
    if (c.hasQuota) {
      card.classList.add('state-ok');
      $('codex-hero-status').textContent = `Codex 可用 ${c.availableCount}/${c.activeCount}`;
      $('codex-countdown').hidden = true;
    } else if (c.activeCount === 0) {
      card.classList.add('state-error');
      $('codex-hero-status').textContent = '无启用付费号';
      $('codex-countdown').hidden = true;
    } else if (c.incomplete) {
      card.classList.add('state-wait');
      $('codex-hero-status').textContent = 'Codex 额度未同步';
      $('codex-countdown').hidden = true;
    } else {
      card.classList.add('state-wait');
      $('codex-hero-status').textContent = 'Codex 付费池冷却中';
      if (c.nextResetMs) {
        const bufSec = appState.modeStatus?.effectiveResetBufferSeconds || Number(settings.resetBufferSeconds) || 30;
        const wakeMs = c.nextResetMs + bufSec * 1000;
        $('codex-countdown').hidden = false;
        $('countdown-clock').textContent = formatCountdown(wakeMs);
        $('countdown-meta').textContent = `${formatClock(c.nextResetAt)} 恢复`;
      } else {
        $('codex-countdown').hidden = true;
      }
    }
  }
}

function renderConversationList() {
  if (!appState) return;
  const codexList = getMergedConversations('codex');
  const agyList = getMergedConversations('antigravity');
  $('count-codex').textContent = String(codexList.length);
  $('count-agy').textContent = String(agyList.length);

  const summary = appState.summary;
  $('queued-total-hint').textContent = `待发 ${summary.pendingCount + summary.waitingCount + summary.runningCount}`;

  const qSearch = ($('conv-search').value || '').trim().toLowerCase();
  const onlyQueued = $('filter-queued-only').checked;
  const baseList = activeClient === 'codex' ? codexList : agyList;
  const filtered = baseList.filter((c) => {
    const activeItems = (c.queue?.items || []).filter((i) => i.status !== 'done');
    if (onlyQueued && activeItems.length === 0 && !c.queue?.continuousMode) return false;
    if (!qSearch) return true;
    return (
      (c.title || '').toLowerCase().includes(qSearch) ||
      (c.cwd || '').toLowerCase().includes(qSearch)
    );
  });

  const listEl = $('conv-list');
  if (filtered.length === 0) {
    listEl.innerHTML = `<div style="padding:20px 10px; text-align:center; color:var(--subtle); font-size:12px;">暂无匹配对话</div>`;
    return;
  }

  let hasPinned = false;
  let dividerAdded = false;
  const htmlParts = [];

  for (const c of filtered) {
    if (c.isPinned && !hasPinned) {
      hasPinned = true;
      htmlParts.push(`<div class="conv-section-divider">置顶</div>`);
    } else if (!c.isPinned && hasPinned && !dividerAdded) {
      dividerAdded = true;
      htmlParts.push(`<div class="conv-section-divider">最近</div>`);
    }

    const items = c.queue?.items || [];
    const activeItems = items.filter((i) => i.status !== 'done');
    const head = activeItems[0];

    let queuePill = '';
    if (head) {
      if (head.stopState) queuePill = `<span class="queue-pill waiting">${head.stopState === 'pending' ? '停止中' : '停止待确认'}</span>`;
      else if (c.queue.paused) queuePill = `<span class="queue-pill waiting">暂停 ${activeItems.length}</span>`;
      else if (head.status === 'running' && !head.turnAccepted) queuePill = `<span class="queue-pill waiting">${head.receiptHint ? '等回执' : '发送中'}</span>`;
      else if (head.status === 'running') queuePill = '<span class="queue-pill running">执行中</span>';
      else if (head.status === 'waiting_idle') queuePill = '<span class="queue-pill waiting">等原对话</span>';
      else if (c.queue.waitingForWindow) queuePill = '<span class="queue-pill waiting">等窗口</span>';
      else if (head.needsConfirmation) queuePill = '<span class="queue-pill waiting">待确认</span>';
      else if (head.status === 'waiting_desktop') queuePill = '<span class="queue-pill waiting">等待重试</span>';
      else if (head.status === 'waiting_quota') queuePill = `<span class="queue-pill waiting">待发 ${activeItems.length}</span>`;
      else if (head.status === 'failed' || head.status === 'waiting_window') queuePill = `<span class="queue-pill failed">暂停 ${activeItems.length}</span>`;
      else queuePill = `<span class="queue-pill queued">${activeItems.length}</span>`;
    } else if (c.queue?.continuousMode) {
      queuePill = `<span class="queue-pill queued">循环</span>`;
    }

    const alertBadge = c.needsContinue ? `<span class="limit-alert-icon" title="上次疑似触及上限">!</span>` : '';
    const folderName = c.cwd ? c.cwd.split(/[\\/]/).filter(Boolean).pop() || c.cwd : '';

    htmlParts.push(`
      <div class="conv-item ${c.key === selectedKey ? 'active' : ''}" data-key="${escapeHtml(c.key)}">
        <div class="conv-item-top">
          <div class="conv-title-wrap">
            ${c.isPinned ? '<span class="pin-mark">📌</span>' : ''}
            <span class="conv-item-title">${escapeHtml(c.title)}</span>
          </div>
          <div class="conv-item-badges">
            ${c.queue?.weight ? `<span class="conv-weight" title="对话权重 ${c.queue.weight}" aria-label="权重 ${c.queue.weight}">${c.queue.weight}</span>` : ''}
            ${alertBadge}
            ${queuePill}
          </div>
        </div>
        <div class="conv-item-sub">
          <span class="conv-item-cwd">${escapeHtml(folderName)}${c.externalBusy ? ' · 运行中' : ''}</span>
          <span>${c.updatedAt ? formatDateTimeShort(c.updatedAt) : ''}</span>
        </div>
      </div>`);
  }

  listEl.innerHTML = htmlParts.join('');
  listEl.querySelectorAll('.conv-item').forEach((el) => {
    el.addEventListener('click', () => selectConversation(el.getAttribute('data-key')));
  });
}

// ============================================================
// Render: Mode Banner & Active Conversation Queue
// ============================================================
function renderGuardrailStrip() {
  if (!appState) return;
  const ms = activeClient === 'antigravity'
    ? appState.queues[selectedKey]?.agyModeStatus || appState.agyModeStatus
    : appState.modeStatus;
  const strip = $('guardrail-strip');
  const textEl = $('guardrail-strip-text');
  const pill = $('tab-mode-pill');

  const mode = appState.settings.operatingMode === 'drain' ? 'drain' : 'workday';
  pill.className = `tab-mode-pill ${mode}`;
  pill.textContent = mode === 'drain' ? '榨干中' : '工作日';

  strip.classList.remove('blocked', 'drain', 'workday_active', 'workday_protected');
  if (appState.pendingWrite) {
    strip.classList.add('blocked');
    textEl.textContent = '运行状态暂存于内存，正在重试保存。新任务暂缓发送，请保持软件开启。';
    return;
  }
  if (ms.bannerTone && ms.bannerTone !== 'neutral') strip.classList.add(ms.bannerTone);

  let clock = '';
  if (ms.nextTransitionMs && ms.nextTransitionMs > Date.now()) {
    clock = ` · ${formatCountdown(ms.nextTransitionMs)}`;
  }

  let shortText = '';
  if (mode === 'drain') {
    shortText = ms.nextTransitionAt
      ? `疯狂榨干中 · ${formatDateTimeShort(ms.nextTransitionAt)} 暂停剩余队列，切回工作日`
      : '疯狂榨干中';
  } else if (ms.blocked) {
    shortText = ms.inWorkHours
      ? `工作日保护中 · 下班 ${appState.settings.workdayMode?.offWork || '18:00'} 自动续跑`
      : `上班前保护中 · 为 ${appState.settings.workdayMode?.workStart || '10:00'} 预留额度`;
  } else if (ms.inPreWorkGuard) {
    shortText = `仅使用当前余量 · ${formatClock(ms.nextTransitionAt)} 暂停`;
  } else {
    shortText = ms.nextTransitionAt
      ? `工作日模式 · ${formatClock(ms.nextTransitionAt)} 进入控窗保护`
      : '工作日模式';
  }

  textEl.textContent = `${shortText}${clock}`;
}

function deliveryLabel(item, executor) {
  if (executor === 'antigravity') return 'agy CLI';
  if (item.transport === 'desktop') return 'Codex 窗口';
  if (item.transport === 'cli') return 'Codex CLI';
  return '';
}

function previewText(full) {
  const preview = full
    .replace(/!?\[([^\]]+)\]\((?:<[^>]+>|[^)]+)\)/g, '$1')
    .replace(/^#{1,6}\s+|\*\*|`/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(preview);
  return chars.length > 140 ? chars.slice(0, 140).join('') + '…' : preview;
}

function renderConclusionText(expanded) {
  const full = displayedConclusion.text;
  const short = previewText(full);
  $('conclusion-text').textContent = expanded ? full : short;
  const button = $('btn-expand-conclusion');
  button.hidden = short === full;
  button.textContent = expanded ? '收起' : '展开';
  button.setAttribute('aria-expanded', String(expanded));
}

function showConclusion(threadId, result) {
  if (displayedConclusion?.threadId === threadId && displayedConclusion?.text === result?.text &&
      displayedConclusion?.timestamp === result?.timestamp) return;
  displayedConclusion = result ? { ...result, threadId } : null;
  $('conclusion').hidden = !result;
  if (!result) {
    $('conclusion-text').textContent = '';
    return;
  }
  $('conclusion-time').textContent = formatDateTimeShort(result.timestamp);
  renderConclusionText(false);
}

function renderConclusion(conv, doneItems) {
  const threadId = conv.executor === 'codex' ? conv.id : null;
  $('btn-open-codex').hidden = !threadId;
  if (!threadId) {
    conclusionRequest = null;
    const latest = doneItems.findLast((item) => item.lastSummary &&
      (!item.resultThreadId || item.resultThreadId === conv.id));
    showConclusion(conv.key, latest ? { text: latest.lastSummary, timestamp: latest.finishedAt } : null);
    return;
  }
  const latest = doneItems.findLast((item) => item.resultThreadId === threadId && item.lastSummary);
  const stamp = [threadId, conv.turnId || conv.updatedAt, conv.turnType, latest?.finishedAt].join('/');
  if (conclusionRequest?.stamp === stamp) return;
  const request = { stamp };
  conclusionRequest = request;
  if (displayedConclusion?.threadId !== threadId) showConclusion(threadId, null);
  if (latest && (!displayedConclusion || latest.finishedAt > displayedConclusion.timestamp)) {
    showConclusion(threadId, { text: latest.lastSummary, timestamp: latest.finishedAt });
  }
  api.getCodexConclusion(threadId).then((result) => {
    if (request !== conclusionRequest || selectedKey !== conv.key || !result) return;
    if (!latest || result.timestamp > latest.finishedAt) showConclusion(threadId, result);
  });
}

function showProgress(text, timestamp, label) {
  $('progress').hidden = !text;
  $('progress-label').textContent = label || '最新进度';
  $('progress-time').textContent = formatDateTimeShort(timestamp);
  $('progress-text').textContent = text ? previewText(text) : '';
}

function renderProgress(conv, head) {
  if (head?.lastProgress) {
    progressRequest = null;
    const current = head.status === 'running' && head.turnAccepted && head.progressTurnId === head.turnId;
    showProgress(head.lastProgress, head.progressAt, current ? '最新进度' : '上次进度');
    return;
  }
  const running = conv.turnType === 'task_started';
  const interrupted = conv.needsContinue || conv.turnType === 'turn_aborted';
  if (conv.executor !== 'codex' || !conv.turnId || (!running && !interrupted) || head?.status === 'running') {
    progressRequest = null;
    showProgress();
    return;
  }
  const stamp = [conv.key, conv.turnId, conv.lastTurnAt].join('/');
  if (progressRequest?.stamp === stamp) return;
  if (progressRequest?.turnId !== conv.turnId) showProgress();
  const request = { stamp, turnId: conv.turnId };
  progressRequest = request;
  api.getCodexProgress(conv.id, conv.turnId).then((result) => {
    if (request !== progressRequest || selectedKey !== conv.key) return;
    showProgress(result?.text, result?.timestamp, running ? '最新进度' : '上次进度');
  });
}

function renderActiveConversation() {
  if (!appState) return;
  const summary = appState.summary;
  $('toggle-scheduler').checked = Boolean(summary.schedulerEnabled);

  const conv = getSelectedConversation();
  if (!conv) {
    $('empty-select').hidden = false;
    $('active-conv-pane').hidden = true;
    return;
  }

  $('empty-select').hidden = true;
  $('active-conv-pane').hidden = false;

  const q = conv.queue || {
    key: conv.key,
    executor: conv.executor,
    threadId: conv.id || null,
    title: conv.title,
    workDir: conv.cwd,
    paused: false,
    continuousMode: false,
    continuePrompt: '',
    maxAutoRounds: 0,
    items: [],
  };

  const execBadge = $('active-conv-exec');
  execBadge.textContent = conv.executor === 'codex' ? 'Codex' : 'Antigravity';
  execBadge.className = `badge badge-${conv.executor}`;

  $('active-conv-title').textContent = conv.title;
  $('active-conv-cwd').textContent = conv.cwd || '';
  renderConversationModelSummary(conv);
  const activeItems = (q.items || []).filter((i) => i.status !== 'done');
  const doneItems = (q.items || []).filter((i) => i.status === 'done');
  const head = activeItems[0];
  const waitingForDesktop = head?.status === 'waiting_desktop';
  const headEditing = head && drafts[itemDraftName(conv.key, head.id)];
  const stopping = head?.stopState === 'pending';
  const unconfirmed = head?.stopState === 'unconfirmed';
  const stopLabel = stopping ? '正在停止' : '停止待确认';
  $('btn-delete-virtual').hidden = !conv.isVirtualNew;
  $('btn-delete-virtual').disabled = head?.status === 'running';
  $('btn-toggle-conv-pause').disabled = Boolean(head?.stopState);
  $('btn-toggle-conv-pause').textContent = head?.stopState ? '已暂停排队' : q.paused ? '恢复' : '暂停';
  const weightSelect = $('conv-weight');
  const weight = String(q.weight || 0);
  if (!weightSelect.disabled && weightSelect.value !== weight) weightSelect.value = weight;
  renderProgress(conv, head);
  renderConclusion(conv, doneItems);

  const statePill = $('active-conv-state');
  const issue = $('queue-issue');
  const mode = conv.executor === 'antigravity' ? q.agyModeStatus || appState.agyModeStatus : appState.modeStatus;
  const protectedHead = head && !q.paused && head.status !== 'running' && mode?.blocked;
  const showIssue = head?.status === 'failed' || head?.status?.startsWith('waiting_') || head?.stopState || q.paused;
  const receiptHint = head?.status === 'running' && !head.turnAccepted && !head.stopState && head.receiptHint;
  issue.textContent = receiptHint || (showIssue && head?.lastError ? head.lastError : protectedHead ? mode.reason : '');
  issue.hidden = !issue.textContent;
  issue.classList.toggle('wait', head?.status !== 'failed' || Boolean(head?.needsConfirmation));
  statePill.className = 'state-pill';
  if (head?.stopState) { statePill.classList.add('wait'); statePill.textContent = stopLabel; }
  else if (headEditing) { statePill.classList.add('wait'); statePill.textContent = '等待保存'; }
  else if (head?.needsConfirmation) { statePill.classList.add('wait'); statePill.textContent = '发送待确认'; }
  else if (receiptHint) { statePill.classList.add('wait'); statePill.textContent = '等待回执'; }
  else if (q.paused || (!summary.schedulerEnabled && head && head.status !== 'running')) statePill.textContent = conv.externalBusy ? '排队暂停 · 对话运行中' : '已暂停';
  else if (head?.status === 'running') { statePill.classList.add('ok'); statePill.textContent = head.turnAccepted ? '执行中' : '发送中'; }
  else if (protectedHead) { statePill.classList.add('wait'); statePill.textContent = '保护暂停'; }
  else if (q.waitingForWindow) { statePill.classList.add('wait'); statePill.textContent = '等窗口'; }
  else if (head?.status === 'waiting_quota') { statePill.classList.add('wait'); statePill.textContent = head.nextRetryAt ? `等 ${formatClock(head.nextRetryAt)}` : '等额度'; }
  else if (head?.status === 'waiting_idle' || waitingForDesktop) {
    statePill.classList.add('wait');
    statePill.textContent = waitingForDesktop ? '等待重试' : '等原对话完成';
  }
  else if (head?.status === 'waiting_window') { statePill.classList.add('alert'); statePill.textContent = '保护暂停'; }
  else if (head?.status === 'failed') { statePill.classList.add('alert'); statePill.textContent = '异常暂停'; }
  else if (conv.externalBusy) { statePill.classList.add('wait'); statePill.textContent = '桌面端运行中'; }
  else if (conv.needsContinue) { statePill.classList.add('alert'); statePill.textContent = '待继续'; }
  else { statePill.classList.add('ok'); statePill.textContent = '空闲'; }

  $('active-queue-counter').textContent = activeItems.length > 0 || doneItems.length > 0 ? `待发 ${activeItems.length} / 已完 ${doneItems.length}` : '';

  const loopDraft = drafts[`loop:${conv.key}`];
  if (!loopDraft) {
    $('conv-continuous').checked = Boolean(q.continuousMode);
    $('autoloop-config').hidden = !q.continuousMode;
    $('conv-continue-prompt').value = q.continuePrompt || appState.settings.defaultContinuePrompt || '';
    $('conv-max-rounds').value = Number(q.maxAutoRounds) || 0;
  }

  const itemsEl = $('queue-items');
  itemsEl.hidden = activeItems.length === 0 && doneItems.length > 0;
  if (activeItems.length === 0) {
    itemsEl.innerHTML = `<div class="queue-empty-hint">暂无队列指令，在下方输入或点快捷按钮添加</div>`;
  } else {
    const template = document.createElement('template');
    template.innerHTML = activeItems
      .map((item, idx) => {
        const num = idx + 1;
        const isEditing = Boolean(drafts[itemDraftName(conv.key, item.id)]);
        let statusLabel = '';
        if (item.stopState) statusLabel = stopLabel;
        else if (isEditing) statusLabel = '编辑中';
        else if (item.needsConfirmation) statusLabel = '待确认';
        else if (item.status === 'running' && item.receiptHint) statusLabel = '原窗口 · 等待回执';
        else if (item.status === 'running') {
          const route = deliveryLabel(item, conv.executor);
          statusLabel = route ? route + (item.turnAccepted ? ' · 已收到，执行中' : ' · 等待确认') : '正在检测 Codex';
        }
        else if (q.paused || !summary.schedulerEnabled) statusLabel = '已暂停';
        else if (item.status === 'waiting_quota') statusLabel = item.nextRetryAt ? `等 ${formatClock(item.nextRetryAt)} (${formatCountdown(Date.parse(item.nextRetryAt))})` : '等额度';
        else if (item.status === 'waiting_idle') statusLabel = '等原对话完成';
        else if (item.status === 'waiting_desktop') statusLabel = '等待重试';
        else if (item.status === 'waiting_window') statusLabel = '保护暂停';
        else if (item.status === 'failed') statusLabel = '失败';
        else if (mode?.blocked) statusLabel = '等待保护结束';
        else if (idx === 0 && q.waitingForWindow) statusLabel = '等窗口';
        else statusLabel = idx === 0 ? '即将发送' : `等 #${num - 1} 完成`;

        const buttons = [];
        if (item.status === 'running') {
          if (!stopping) buttons.push(`<button type="button" class="btn-danger-ghost" data-act="stopRun">${unconfirmed ? '重试停止' : '停止'}</button>`);
        } else if (!isEditing) {
          if (idx > 0) buttons.push('<button type="button" class="btn-mini" data-act="up">↑</button>');
          if (idx < activeItems.length - 1) buttons.push('<button type="button" class="btn-mini" data-act="down">↓</button>');
          if (item.status === 'failed') buttons.push(`<button type="button" class="btn-mini btn-mini-accent" data-act="retry">${item.needsConfirmation ? '核对后重试' : '重试'}</button>`);
          buttons.push('<button type="button" class="btn-mini" data-act="edit">编辑</button>');
          buttons.push('<button type="button" class="btn-danger-ghost" data-act="remove">删</button>');
        }

        const bodyHtml = isEditing
          ? `<textarea class="q-edit-area" id="edit-ta-${item.id}" rows="3"></textarea>
             <div style="display:flex; gap:6px; justify-content:flex-end;">
               <button type="button" class="btn-mini" data-act="cancelEdit">放弃修改</button>
               <button type="button" class="btn-mini btn-mini-accent" data-act="saveEdit">保存</button>
             </div>`
          : `<div class="q-text">${escapeHtml(item.text)}</div>`;

        const noteHtml = item.lastError && !(idx === 0 && showIssue)
          ? `<div class="q-note ${item.status === 'failed' || item.status === 'waiting_window' ? 'error' : ''}">${escapeHtml(item.lastError)}</div>`
          : '';

        return `
          <div class="q-item status-${item.status}" data-id="${item.id}">
            <div class="q-item-head">
              <div class="q-item-left">
                <span class="q-num">#${num}</span>
                <span class="q-status ${item.stopState || item.status}">${escapeHtml(statusLabel)}</span>
                ${item.isAutoLoop ? '<span class="badge" style="background:#fef3c7;color:#92400e;">循环</span>' : ''}
                ${item.wasInterrupted ? '<span class="badge" style="background:#e0f2fe;color:#0369a1;">续跑</span>' : ''}
              </div>
              <div class="q-actions">${buttons.join('')}</div>
            </div>
            ${bodyHtml}
            ${noteHtml}
          </div>`;
      })
      .join('');

    // Keep live editors mounted across refreshes, including during IME input and clicks.
    if (itemsEl.dataset.key !== conv.key) itemsEl.replaceChildren();
    itemsEl.dataset.key = conv.key;
    const ids = new Set(activeItems.map((item) => item.id));
    for (const row of [...itemsEl.children]) {
      if (!ids.has(row.dataset.id)) row.remove();
    }
    for (const [index, row] of [...template.content.children].entries()) {
      const old = itemsEl.children[index];
      const field = row.querySelector('textarea');
      if (old?.dataset.id === row.dataset.id) {
        if (field && old.querySelector('textarea')) {
          old.firstElementChild.replaceWith(row.firstElementChild);
          continue;
        }
        if (old.isEqualNode(row)) continue;
        old.replaceWith(row);
      } else {
        itemsEl.insertBefore(row, old || null);
      }
      if (field) {
        const name = itemDraftName(conv.key, row.dataset.id);
        restoreText(field, drafts[name]);
        field.readOnly = saving.has(name);
      }
    }
    while (itemsEl.children.length > activeItems.length) itemsEl.lastElementChild.remove();
  }

  const doneDrawer = $('done-drawer');
  if (doneItems.length === 0) {
    doneDrawer.hidden = true;
  } else {
    doneDrawer.hidden = false;
    $('done-summary-label').textContent = `已完成 (${doneItems.length})`;
    $('done-list').innerHTML = doneItems
      .slice()
      .reverse()
      .map((d) => {
        const answer = d.lastSummary && (conv.executor === 'antigravity' || d.resultThreadId)
          ? `<div class="conclusion-text">${escapeHtml(d.lastSummary)}</div>` : '';
        return `<div class="done-item">
          <div>✓ ${deliveryLabel(d, conv.executor) ? deliveryLabel(d, conv.executor) + ' · ' : ''}${escapeHtml(d.text.slice(0, 120))}${d.text.length > 120 ? '…' : ''}${answer}</div>
          <span class="mono-num">${formatDateTimeShort(d.finishedAt)}</span>
        </div>`;
      })
      .join('');
  }

  $('composer-input').placeholder = `发给「${conv.title}」的队列指令（Enter 加入队列 · Shift+Enter 换行 · ↑ 复制上一条）...`;
  renderQuickChips();
  renderMiniLogs();
}

function renderQuickChips() {
  const container = $('quick-chips');
  if (!container || !appState) return;
  const chips = Array.isArray(appState.settings?.quickChips) ? appState.settings.quickChips : [];
  $('btn-manage-chips').textContent = drafts.chips ? '✎ 管理 · 草稿' : '✎ 管理';
  const signature = JSON.stringify(chips);
  if (renderedChips === signature) return;
  renderedChips = signature;
  container.innerHTML = chips
    .map(
      (c) =>
        `<button type="button" class="chip-btn" data-chip-id="${escapeHtml(c.id)}" title="${escapeHtml(c.text)}">${escapeHtml(c.label)}</button>`
    )
    .join('');

  container.querySelectorAll('button[data-chip-id]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('data-chip-id');
      const found = chips.find((c) => c.id === id);
      if (found) submitComposerText(found.text);
    });
  });
}

function showChipsStatus(text, error = false) {
  $('chips-status').textContent = text;
  $('chips-status').classList.toggle('error', error);
}

function saveChipDraft(field) {
  const cursor = field && { idx: field.dataset.idx, field: field.dataset.chipField, start: field.selectionStart, end: field.selectionEnd };
  if (writeDraft('chips', { chips: structuredClone(draftChips), cursor })) showChipsStatus('草稿已保存到本机');
}

function renderChipsEditor() {
  const listEl = $('chips-editor-list');
  if (!listEl) return;
  listEl.innerHTML = draftChips
    .map(
      (c, idx) => `
      <div class="chip-editor-row">
        <div class="chip-editor-top">
          <input type="text" data-chip-field="label" data-idx="${idx}" value="${escapeHtml(c.label)}" placeholder="快捷按钮短名" />
          ${idx > 0 ? `<button type="button" class="btn-mini" data-chip-move="up" data-idx="${idx}">↑</button>` : ''}
          ${idx < draftChips.length - 1 ? `<button type="button" class="btn-mini" data-chip-move="down" data-idx="${idx}">↓</button>` : ''}
          <button type="button" class="btn-danger-ghost" data-chip-del="${idx}">删除</button>
        </div>
        <textarea rows="2" data-chip-field="text" data-idx="${idx}" placeholder="点击该按钮时发送的完整指令..."></textarea>
      </div>`
    )
    .join('');

  listEl.querySelectorAll('[data-chip-field]').forEach((el) => {
    el.value = draftChips[Number(el.dataset.idx)][el.dataset.chipField];
    el.addEventListener('input', () => {
      const idx = Number(el.getAttribute('data-idx'));
      const field = el.getAttribute('data-chip-field');
      if (draftChips[idx]) draftChips[idx][field] = el.value;
      saveChipDraft(el);
    });
  });

  listEl.querySelectorAll('button[data-chip-move]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.getAttribute('data-idx'));
      const dir = btn.getAttribute('data-chip-move');
      const target = dir === 'up' ? idx - 1 : idx + 1;
      if (target < 0 || target >= draftChips.length) return;
      const tmp = draftChips[idx];
      draftChips[idx] = draftChips[target];
      draftChips[target] = tmp;
      saveChipDraft();
      renderChipsEditor();
    });
  });

  listEl.querySelectorAll('button[data-chip-del]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.getAttribute('data-chip-del'));
      draftChips.splice(idx, 1);
      saveChipDraft();
      renderChipsEditor();
    });
  });
}

function renderMiniLogs() {
  const body = $('mini-log-body');
  $('btn-toggle-log').textContent = logsOpen ? '▾ 日志' : '▸ 日志';
  body.hidden = !logsOpen;
  if (!logsOpen || !selectedKey) return;

  const logs = logsCache.get(selectedKey) || [];
  if (logs.length === 0) {
    body.innerHTML = '<div style="color:#7b869c;">暂无日志</div>';
    return;
  }
  body.innerHTML = logs
    .map((e) => `<div class="log-line log-level-${escapeHtml(e.level || 'info')}"><span class="log-ts">${e.ts ? new Date(e.ts).toLocaleTimeString('zh-CN', { hour12: false }) : ''}</span><span class="log-text">${escapeHtml(e.text)}</span></div>`)
    .join('');
  body.scrollTop = body.scrollHeight;
}

// ============================================================
// Render: Tab 2 — Pool & Modes (Concise!)
// ============================================================
function renderPoolAndModes() {
  if (!appState) return;
  const s = appState.settings;
  const isDrain = s.operatingMode === 'drain';
  const wd = s.workdayMode || {};

  $('card-workday').classList.toggle('active-mode', !isDrain);
  $('card-drain').classList.toggle('active-mode', isDrain);
  $('badge-workday-active').hidden = isDrain;
  $('badge-drain-active').hidden = !isDrain;
  $('btn-exit-drain').hidden = !isDrain;
  $('btn-drain-submit').textContent = isDrain ? '更新截止时间' : '开启榨干';

  const daysStr = (wd.workDays || [1, 2, 3, 4, 5]).map((d) => `周${WEEKDAY_NAMES[d]}`).join(' ');
  const secondRound = wd.pingSecondRound !== false ? ` · 重置 ${wd.pingAfterResetMinutes || 1} 分钟后续点` : '';
  const pingSummary = wd.autoPingEnabled !== false ? `Codex 自动打点「${wd.pingPrompt || '你好'}」${secondRound}` : '未开打点';
  $('workday-summary-line').textContent = `${daysStr} · ${wd.workStart || '10:00'}–${wd.offWork || '18:00'} 保护 · ${pingSummary}`;

  $('btn-ping-now').disabled = Boolean(appState.pingStatus?.busy);
  $('btn-ping-now').textContent = appState.pingStatus?.busy ? '打点中...' : '立即打点';

  // Codex Pool Cards (with merged ping status!)
  const accounts = appState.quota?.codex?.accounts || [];
  const paid = accounts.filter((a) => !a.isFree);
  const freeAccs = accounts.filter((a) => a.isFree);
  const pingAccounts = appState.pingStatus?.accounts || {};

  const codexListEl = $('pool-codex-list');
  if (paid.length === 0) {
    codexListEl.innerHTML = `<div style="color:var(--muted); font-size:12.5px;">未读取到付费 Codex 账号</div>`;
  } else {
    codexListEl.innerHTML = paid
      .map((acc) => {
        const planCls = acc.plan.toLowerCase();
        const checked = !acc.isDisabledByUser;
        const wins = acc.windows
          .filter((w) => !w.aside)
          .map((w) => {
            const fillCls = w.used >= 100 ? 'full' : w.used >= 80 ? 'warn' : '';
            return `
              <div class="window-meta"><span>${escapeHtml(w.name)} 已用 ${formatPercent(w.used)}</span><span>${w.resetsAt ? formatDateTimeShort(w.resetsAt) : ''}</span></div>
              <div class="bar-track"><div class="bar-fill ${fillCls}" style="width:${Math.min(100, w.used)}%"></div></div>`;
          })
          .join('');

        const rec = pingAccounts[acc.pin] || {};
        let pingTag = `打点 ${wd.pingStartTime || wd.workStart || '10:00'}`;
        if (isDrain || !wd.autoPingEnabled || acc.ignored || acc.isExpired || acc.incomplete) pingTag = '';
        else if (rec.lastError) pingTag = '打点失败';
        else if (rec.round2At) pingTag = rec.round2Status === 'active' ? '第二轮已在用' : '第二轮已发送';
        else if (rec.round2TargetAt && wd.pingSecondRound !== false) pingTag = `下轮打点 ${formatClock(rec.round2TargetAt)}`;
        else if (rec.round1At) pingTag = rec.round1Status === 'active' ? '首轮已在用' : '首轮已发送';

        const stateCls = acc.available ? 'ok' : 'wait';
        let stateTxt = '满额';
        if (acc.isDisabledByUser) stateTxt = '已排除';
        else if (acc.isExpired) stateTxt = '已过期';
        else if (acc.incomplete) stateTxt = '额度未同步';
        else if (acc.available) stateTxt = '可用';
        else if (acc.blockedUntil) stateTxt = `${formatClock(acc.blockedUntil)} 恢复`;

        return `
          <div class="pool-card ${acc.isDisabledByUser ? 'disabled' : ''}">
            <div class="pool-card-top">
              <label class="pool-check">
                <input type="checkbox" data-pool-pin="${escapeHtml(acc.pin)}" ${checked ? 'checked' : ''} />
                <span class="pool-user" title="${escapeHtml(acc.user)}">${escapeHtml(acc.user)}</span>
              </label>
              <span class="plan-tag ${escapeHtml(planCls)}">${escapeHtml(acc.plan)}</span>
            </div>
            ${wins}
            <div class="pool-foot">
              <span class="${stateCls}">${escapeHtml(stateTxt)}</span>
              <span>${escapeHtml(pingTag)}</span>
            </div>
          </div>`;
      })
      .join('');

    codexListEl.querySelectorAll('input[data-pool-pin]').forEach((cb) => {
      cb.addEventListener('change', async (e) => {
        appState = await api.toggleAccountPin(e.target.getAttribute('data-pool-pin'), e.target.checked);
        renderAll();
      });
    });
  }

  const freeLine = $('pool-free-line');
  if (freeAccs.length > 0 && s.ignoreFreeAccounts !== false) {
    freeLine.hidden = false;
    freeLine.textContent = `Free 占位主账号（${freeAccs.map((a) => a.user).join('、')}）已忽略`;
  } else {
    freeLine.hidden = true;
  }

  const hist = appState.pingStatus?.history || [];
  $('ping-log').innerHTML = hist.slice(0, 4).map((h) => `<div>[${formatClock(h.ts)}] ${escapeHtml(h.text)}</div>`).join('');

  // Gemini / Antigravity Direct Quota (via official `agy usage --json`, NO Magpie needed!)
  const agyUsage = appState.agyUsage;
  $('agy-cli-badge').textContent = appState.binaries?.agy ? 'agy CLI 已就绪' : 'agy CLI 未安装';
  $('btn-agy-refresh').textContent = appState.quotaLoading ? '刷新中...' : '刷新额度';
  $('btn-agy-refresh').disabled = appState.quotaLoading || !appState.binaries?.agy;
  const gemBody = $('pool-gemini-body');

  if (agyUsage && agyUsage.installed && agyUsage.connected) {
    const wins = (agyUsage.windows || [])
      .map((w) => {
        const fillCls = w.remaining <= 0 ? 'full' : w.remaining <= 20 ? 'warn' : '';
        return `
          <div class="window-meta"><span>${escapeHtml(w.name)} · 剩余 ${escapeHtml(formatPercent(w.remaining))}</span><span>${w.resetsAt ? `重置 ${formatDateTimeShort(w.resetsAt)}` : escapeHtml(w.display || '')}</span></div>
          <div class="bar-track"><div class="bar-fill ${fillCls}" style="width:${Math.min(100, Math.max(0, w.remaining))}%"></div></div>`;
      })
      .join('');
    const summaryBlock = !wins && agyUsage.summaryText
      ? `<pre style="font-family:var(--font-mono); font-size:11.5px; color:var(--muted); white-space:pre-wrap; margin-top:6px;">${escapeHtml(agyUsage.summaryText)}</pre>`
      : '';
    gemBody.innerHTML = `
      <div class="pool-card" style="max-width:460px;">
        <div class="pool-card-top">
          <span class="pool-user" style="font-weight:600;">${escapeHtml(agyUsage.user || 'Antigravity')}</span>
          <span class="plan-tag plus">${escapeHtml(agyUsage.plan || '直连 agy')}</span>
        </div>
        ${wins}
        ${summaryBlock}
        <div class="ping-log">${escapeHtml(appState.agyPingReason)}</div>
      </div>`;
  } else if (appState.binaries?.agy) {
    gemBody.innerHTML = `
      <div class="gemini-connect-row">
        <span>${escapeHtml(agyUsage?.error || '请运行 agy login 登录后点击上方「刷新额度」直连读取')}</span>
        <button type="button" class="btn-ghost btn-sm" id="btn-copy-agy-login">复制登录命令</button>
      </div>`;
    $('btn-copy-agy-login')?.addEventListener('click', async () => {
      await navigator.clipboard.writeText('agy login');
      showToast('已复制 agy login');
    });
  } else {
    gemBody.innerHTML = `
      <div class="gemini-connect-row">
        <span>安装官方 <code>agy</code> CLI 并登录即可免 Magpie 直连读取 Gemini / Antigravity 额度</span>
        <button type="button" class="btn-ghost btn-sm" id="btn-copy-agy-install-pool">复制安装命令</button>
      </div>`;
    $('btn-copy-agy-install-pool')?.addEventListener('click', async () => {
      await navigator.clipboard.writeText('irm https://antigravity.google/cli/install.ps1 | iex');
      showToast('已复制安装命令（安装后运行 agy login 即可）');
    });
  }
}

function populatePoolModeForms() {
  if (!appState) return;
  const s = appState.settings;
  const wd = s.workdayMode || {};
  const wdDays = new Set((wd.workDays || [1, 2, 3, 4, 5]).map(Number));
  $('wd-days').querySelectorAll('input[type="checkbox"]').forEach((cb) => {
    cb.checked = wdDays.has(Number(cb.value));
  });
  $('wd-start').value = wd.workStart || '10:00';
  $('wd-off').value = wd.offWork || '18:00';
  $('wd-ping-after').value = Number(wd.pingAfterResetMinutes) || 1;
  $('wd-ping-enabled').checked = wd.autoPingEnabled !== false;
  $('wd-ping-r2').checked = wd.pingSecondRound !== false;
  $('wd-force-kill').checked = wd.forceKillOnProtect !== false;

  const drain = s.drainMode || {};
  if (drain.cutoffAt) {
    $('drain-cutoff').value = toDateTimeLocalValue(drain.cutoffAt);
  } else {
    const def = new Date();
    if (def.getHours() >= 8) def.setDate(def.getDate() + 1);
    def.setHours(8, 0, 0, 0);
    $('drain-cutoff').value = toDateTimeLocalValue(def);
  }
}

function populateSettingsModal() {
  if (!appState) return;
  const s = appState.settings;
  $('set-magpie-path').value = s.magpiePath || '';
  $('set-codex-path').value = s.codexPath || '';
  $('set-agy-path').value = s.agyPath || '';
  $('set-poll-interval').value = s.pollIntervalSeconds || 60;
  $('set-desktop-attempts').value = s.desktopMaxAttempts || 3;
  $('set-reset-buffer').value = s.resetBufferSeconds || 30;
  $('set-agy-cooldown').value = s.antigravityCooldownMinutes || 15;
  $('set-codex-perm').value = s.defaultCodexPermission || 'approve-for-me';
  $('set-agy-mode').value = s.defaultAgyMode || 'auto';
  restoreText($('set-resume-prompt'), drafts.resume || { text: s.resumePrompt || '' });
  $('settings-status').textContent = drafts.resume ? '已恢复续跑指令草稿' : '';
  $('set-ignore-free').checked = s.ignoreFreeAccounts !== false;
  $('set-minimize-tray').checked = s.minimizeToTray !== false;
  $('set-notifications').checked = s.desktopNotifications !== false;
  $('agy-install-hint').hidden = Boolean(appState.binaries?.agy);
}

async function selectConversation(key) {
  if (selectedKey === key) return;
  selectedKey = key;
  historyIndex = -1;
  historyDraft = '';
  const composerDraft = drafts[`composer:${key}`];
  const loopDraft = drafts[`loop:${key}`];
  restoreText($('composer-input'), composerDraft);
  $('composer-input').readOnly = saving.has(`composer:${key}`);
  $('btn-enqueue').disabled = $('composer-input').readOnly;
  if (loopDraft) {
    $('conv-continuous').checked = loopDraft.enabled;
    $('autoloop-config').hidden = !loopDraft.enabled;
    restoreText($('conv-continue-prompt'), loopDraft);
    $('conv-max-rounds').value = loopDraft.rounds;
  }
  conclusionRequest = null;
  progressRequest = null;
  $('queue-scroll').scrollTop = 0;
  $('done-drawer').open = false;
  $('conv-options-drawer').hidden = true;
  renderQuotaCard();
  renderGuardrailStrip();
  renderConversationList();
  renderActiveConversation();
  const editor = $('queue-items').querySelector('textarea');
  if (editor || composerDraft || loopDraft) showToast('已恢复本地草稿');
  (editor || $('composer-input')).focus();
  const logs = await api.getLogs(key);
  logsCache.set(key, logs);
  if (selectedKey === key) renderMiniLogs();
}

function buildMetaForConv(conv) {
  return {
    key: conv.key,
    executor: conv.executor,
    threadId: conv.id || conv.queue?.threadId || null,
    isVirtualNew: Boolean(conv.isVirtualNew),
    title: conv.title,
    workDir: conv.cwd,
    rolloutPath: conv.rolloutPath || '',
    nativeModel: conversationNativeModel(conv),
    nativeReasoningEffort: conversationNativeEffort(conv),
  };
}

function renderAll() {
  renderQuotaCard();
  renderConversationList();
  renderGuardrailStrip();
  renderActiveConversation();
  renderPoolAndModes();
}

// ============================================================
// Event Wiring
// ============================================================
async function handleQueueAction(event) {
  const button = event.target.closest('button[data-act]');
  const conv = getSelectedConversation();
  if (!button || !conv) return;
  const act = button.dataset.act;
  const row = button.closest('.q-item');
  const id = row.dataset.id;
  const item = conv.queue?.items.find((entry) => entry.id === id);
  const name = itemDraftName(conv.key, id);
  if (!item || saving.has(name)) return;
  if (act === 'edit') {
    if (!writeDraft(name, { text: item.text })) {
      delete drafts[name];
      return;
    }
    renderActiveConversation();
    $(`edit-ta-${id}`)?.focus();
    return;
  }
  if (act === 'cancelEdit') {
    if (writeDraft(name, null)) renderActiveConversation();
    return;
  }
  if (act === 'saveEdit') {
    const field = row.querySelector('textarea');
    const text = field.value.trim();
    if (!text) return showToast('指令不能为空');
    saving.add(name);
    field.readOnly = true;
    try {
      await withSaveButton(button, async () => {
        const res = await api.updateItem(conv.key, id, { text });
        if (!res.ok) return showToast(res.error);
        delete drafts[name];
        appState = res.state;
        renderAll();
        showToast('队列指令已保存');
      });
    } finally {
      saving.delete(name);
      field.readOnly = false;
      if (selectedKey === conv.key && drafts[name]) $(`edit-ta-${id}`)?.removeAttribute('readonly');
    }
    return;
  }
  if (act === 'up' || act === 'down') appState = await api.moveItem(conv.key, id, act);
  else if (act === 'remove') appState = await api.removeItem(conv.key, id);
  else if (act === 'retry') {
    appState = await api.retryItem(conv.key, id);
  } else if (act === 'stopRun') await api.stopQueueRun(conv.key);
  renderAll();
}

function saveComposerDraft() {
  const field = $('composer-input');
  if (selectedKey && !field.readOnly) writeDraft(`composer:${selectedKey}`, field.value ? textDraft(field) : null);
}

async function submitComposerText(textOverride = null) {
  const conv = getSelectedConversation();
  if (!conv) return;
  const name = `composer:${conv.key}`;
  const field = $('composer-input');
  const text = (textOverride ?? field.value).trim();
  if (!text || saving.has(name)) return;
  saving.add(name);
  field.readOnly = true;
  $('btn-enqueue').disabled = true;
  try {
    const res = await api.enqueuePrompt(buildMetaForConv(conv), text, textOverride === null);
    if (!res.item?.id) throw new Error('未收到入队确认');
    appState = res.state;
    if (textOverride === null) {
      delete drafts[name];
      if (selectedKey === conv.key) {
        field.value = '';
        historyIndex = -1;
        historyDraft = '';
      }
    }
    renderAll();
    if (selectedKey === conv.key) $('queue-scroll').scrollTop = $('queue-scroll').scrollHeight;
  } catch (error) {
    showToast(`加入队列失败，请重试。 ${error.message}`);
  } finally {
    saving.delete(name);
    if (selectedKey === conv.key) {
      field.readOnly = false;
      $('btn-enqueue').disabled = false;
    }
  }
}

function getCombinedHistory() {
  const list = [];
  const conv = getSelectedConversation();
  const globalHist = Array.isArray(appState?.inputHistory) ? appState.inputHistory : [];
  for (const t of globalHist) {
    if (t && list[list.length - 1] !== t) list.push(t);
  }
  if (conv?.queue?.items) {
    for (const item of conv.queue.items) {
      if (item.text && !item.isAutoLoop && list[list.length - 1] !== item.text) {
        list.push(item.text);
      }
    }
  }
  return list;
}

function bindEvents() {
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.getAttribute('data-tab')));
  });
  $('btn-goto-pool').addEventListener('click', () => switchTab('pool'));
  $('quota-card-jump').addEventListener('click', () => switchTab('pool'));

  $('btn-refresh-quota').addEventListener('click', async () => {
    appState = await api.refreshQuota();
    renderAll();
  });
  $('btn-pool-refresh').addEventListener('click', async () => {
    appState = await api.refreshQuota();
    renderAll();
  });
  $('btn-agy-refresh').addEventListener('click', async () => {
    appState = await api.refreshQuota();
    renderAll();
  });

  document.querySelectorAll('.client-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeClient = btn.getAttribute('data-client');
      document.querySelectorAll('.client-tab').forEach((b) => b.classList.toggle('active', b === btn));
      renderQuotaCard();
      renderGuardrailStrip();
      renderConversationList();
    });
  });

  $('conv-search').addEventListener('input', () => renderConversationList());
  $('filter-queued-only').addEventListener('change', () => renderConversationList());
  $('btn-refresh-convs').addEventListener('click', async () => {
    appState = await api.refreshConversations();
    renderAll();
  });

  // New conversation modal
  $('btn-new-conv').addEventListener('click', () => {
    $('new-conv-form').reset();
    $('new-conv-exec').value = activeClient;
    setModelPresetList('new-conv-model', activeClient);
    $('new-conv-modal').hidden = false;
    $('new-conv-title').focus();
  });
  $('btn-close-new-conv').addEventListener('click', () => ($('new-conv-modal').hidden = true));
  $('btn-cancel-new-conv').addEventListener('click', () => ($('new-conv-modal').hidden = true));
  $('btn-pick-new-cwd').addEventListener('click', async () => {
    const dir = await api.pickDirectory();
    if (dir) $('new-conv-cwd').value = dir;
  });
  $('new-conv-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const created = await api.createConversation({
      executor: $('new-conv-exec').value,
      title: $('new-conv-title').value.trim(),
      workDir: $('new-conv-cwd').value.trim(),
      model: $('new-conv-model').value.trim(),
      reasoningEffort: $('new-conv-effort').value,
    });
    $('new-conv-modal').hidden = true;
    activeClient = created.executor;
    document.querySelectorAll('.client-tab').forEach((b) => b.classList.toggle('active', b.getAttribute('data-client') === activeClient));
    appState = await api.getState();
    await selectConversation(created.key);
  });
  $('new-conv-exec').addEventListener('change', (e) => {
    setModelPresetList('new-conv-model', e.target.value);
  });
  $('new-conv-model').addEventListener('input', updateNewConversationEfforts);

  // Settings Gear Modal
  $('btn-open-settings').addEventListener('click', () => {
    populateSettingsModal();
    $('settings-modal').hidden = false;
  });
  $('btn-close-settings').addEventListener('click', () => ($('settings-modal').hidden = true));
  $('btn-cancel-settings').addEventListener('click', () => ($('settings-modal').hidden = true));
  $('settings-modal').addEventListener('click', (e) => {
    if (e.target === $('settings-modal') && !drafts.resume) $('settings-modal').hidden = true;
  });
  $('set-resume-prompt').addEventListener('input', (event) => {
    if (writeDraft('resume', textDraft(event.target))) $('settings-status').textContent = '续跑指令草稿已保存';
  });

  // Global scheduler controls
  $('toggle-scheduler').addEventListener('change', async (e) => {
    appState = await api.toggleScheduler(e.target.checked);
    renderAll();
  });
  $('btn-emergency-stop').addEventListener('click', async () => {
    const res = await api.emergencyStopAll();
    appState = res.state;
    renderAll();
    showToast(res.stoppedCount > 0 ? `已请求停止 ${res.stoppedCount} 条指令` : '已暂停自动排队');
  });

  // Active conversation actions
  $('btn-expand-conclusion').addEventListener('click', (event) => {
    renderConclusionText(event.currentTarget.getAttribute('aria-expanded') !== 'true');
  });
  $('btn-open-codex').addEventListener('click', async () => {
    const conv = getSelectedConversation();
    if (conv?.id && !(await api.openCodexThread(conv.id))) showToast('无法打开 Codex 对话');
  });
  $('btn-toggle-conv-pause').addEventListener('click', async () => {
    const conv = getSelectedConversation();
    if (!conv) return;
    appState = await api.updateQueueSettings(conv.key, { paused: !conv.queue?.paused }, buildMetaForConv(conv));
    renderAll();
  });
  $('conv-weight').addEventListener('change', async (event) => {
    const conv = getSelectedConversation();
    if (!conv) return;
    const select = event.currentTarget;
    const weight = Number(select.value);
    select.disabled = true;
    try {
      appState = await api.updateQueueSettings(conv.key, { weight }, buildMetaForConv(conv));
    } catch (error) {
      showToast(`权重保存失败，请重试。 ${error.message}`);
    } finally {
      select.disabled = false;
      renderAll();
    }
  });
  $('btn-conv-options').addEventListener('click', () => {
    const conv = getSelectedConversation();
    if (!conv) return;
    const drawer = $('conv-options-drawer');
    drawer.hidden = !drawer.hidden;
    if (!drawer.hidden) {
      populateConversationModelSelect(conv);
      populateConversationEffortSelect(conv);
      const permissions = $('conv-opt-perm');
      const source = conv.executor === 'antigravity' ? $('set-agy-mode') : $('set-codex-perm');
      permissions.replaceChildren(new Option('默认', ''));
      for (const option of source.options) permissions.add(new Option(option.text, option.value));
      permissions.value = conv.queue?.permissionMode || '';
      if (permissions.selectedIndex < 0) permissions.value = '';
      const nativeModel = conversationNativeModel(conv);
      const nativeEffort = conversationNativeEffort(conv);
      $('conv-model-hint').textContent = nativeModel
        ? `当前原对话为 ${modelLabel(conv.executor, nativeModel)}${nativeEffort ? ` · ${effortLabel(nativeEffort)}` : ''}。清空选择即可跟随原对话。选择覆盖模型或强度后仍写入同一个原对话。`
        : '当前对话没有可读取的模型信息，清空选择会使用客户端默认值。';
    }
  });
  $('conv-opt-model').addEventListener('change', () => {
    const conv = getSelectedConversation();
    if (conv) populateConversationEffortSelect(conv, $('conv-opt-effort').value);
  });
  $('btn-save-conv-options').addEventListener('click', (event) => {
    const conv = getSelectedConversation();
    if (!conv) return;
    withSaveButton(event.currentTarget, async () => {
      appState = await api.updateQueueSettings(
        conv.key,
        {
          model: $('conv-opt-model').value.trim(),
          reasoningEffort: $('conv-opt-effort').value,
          permissionMode: $('conv-opt-perm').value,
        },
        buildMetaForConv(conv)
      );
      if (selectedKey === conv.key) $('conv-options-drawer').hidden = true;
      renderAll();
      showToast('模型设置已保存');
    });
  });
  $('btn-delete-virtual').addEventListener('click', async () => {
    const conv = getSelectedConversation();
    if (!conv || !conv.isVirtualNew) return;
    if (confirm('删除此新建对话？')) {
      await api.deleteVirtualConversation(conv.key);
      selectedKey = null;
      appState = await api.getState();
      renderAll();
    }
  });
  $('btn-clear-done').addEventListener('click', async (e) => {
    e.preventDefault();
    e.stopPropagation();
    const conv = getSelectedConversation();
    if (!conv) return;
    appState = await api.clearDoneItems(conv.key);
    renderAll();
  });

  $('queue-items').addEventListener('click', handleQueueAction);
  $('queue-items').addEventListener('input', (event) => {
    const field = event.target;
    if (!field.matches('.q-edit-area')) return;
    writeDraft(itemDraftName(selectedKey, field.closest('.q-item').dataset.id), textDraft(field));
  });

  function saveLoopDraft() {
    writeDraft(`loop:${selectedKey}`, {
      ...textDraft($('conv-continue-prompt')),
      enabled: $('conv-continuous').checked,
      rounds: $('conv-max-rounds').value,
    });
  }
  $('conv-continue-prompt').addEventListener('input', saveLoopDraft);
  $('conv-max-rounds').addEventListener('input', saveLoopDraft);

  function saveLoopSettings() {
    const conv = getSelectedConversation();
    if (!conv) return;
    const name = `loop:${conv.key}`;
    const enabled = $('conv-continuous').checked;
    $('autoloop-config').hidden = !enabled;
    if (enabled && (!$('conv-max-rounds').value || !$('conv-max-rounds').checkValidity())) {
      showToast('请填写 0 到 200 的整数，0 表示不限轮数');
      return;
    }
    withSaveButton($('btn-save-autoloop'), async () => {
      $('conv-continuous').disabled = true;
      $('conv-continue-prompt').readOnly = true;
      $('conv-max-rounds').readOnly = true;
      try {
        appState = await api.updateQueueSettings(
          conv.key,
          {
            continuousMode: enabled,
            continuePrompt: $('conv-continue-prompt').value.trim(),
            maxAutoRounds: Math.max(0, Number($('conv-max-rounds').value) || 0),
          },
          buildMetaForConv(conv)
        );
        delete drafts[name];
        renderAll();
        showToast('循环设置已保存');
      } catch (error) {
        if (selectedKey === conv.key) {
          $('conv-continuous').checked = Boolean(conv.queue?.continuousMode);
          $('autoloop-config').hidden = !$('conv-continuous').checked;
        }
        throw error;
      } finally {
        $('conv-continuous').disabled = false;
        $('conv-continue-prompt').readOnly = false;
        $('conv-max-rounds').readOnly = false;
      }
    });
  }
  $('conv-continuous').addEventListener('change', saveLoopSettings);
  $('btn-save-autoloop').addEventListener('click', saveLoopSettings);

  // Composer: Enter sends, Shift+Enter inserts newline, ArrowUp/ArrowDown recalls sent history!
  $('btn-enqueue').addEventListener('click', () => submitComposerText());
  $('composer-input').addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229 || e.target.readOnly) return;
    const ta = $('composer-input');

    // Enter (without Shift) -> send to queue; Shift+Enter -> newline
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submitComposerText();
      return;
    }

    // ArrowUp on first line (or while already browsing history) -> recall previous sent prompt
    if (e.key === 'ArrowUp') {
      const beforeCursor = ta.value.slice(0, ta.selectionStart);
      const onFirstLine = !beforeCursor.includes('\n');
      if (onFirstLine || historyIndex !== -1) {
        const hist = getCombinedHistory();
        if (hist.length === 0) return;
        e.preventDefault();
        if (historyIndex === -1) {
          historyDraft = ta.value;
          historyIndex = hist.length - 1;
        } else if (historyIndex > 0) {
          historyIndex -= 1;
        }
        ta.value = hist[historyIndex];
        ta.setSelectionRange(ta.value.length, ta.value.length);
      }
      return;
    }

    // ArrowDown while browsing history -> move forward or back to draft
    if (e.key === 'ArrowDown' && historyIndex !== -1) {
      const afterCursor = ta.value.slice(ta.selectionEnd);
      const onLastLine = !afterCursor.includes('\n');
      if (onLastLine) {
        const hist = getCombinedHistory();
        e.preventDefault();
        if (historyIndex < hist.length - 1) {
          historyIndex += 1;
          ta.value = hist[historyIndex];
        } else {
          historyIndex = -1;
          ta.value = historyDraft;
        }
        ta.setSelectionRange(ta.value.length, ta.value.length);
      }
    }
  });

  $('composer-input').addEventListener('input', () => {
    historyIndex = -1;
    saveComposerDraft();
  });

  // Manage Quick Chips modal
  const chipsModal = $('chips-modal');
  function closeChips() {
    chipsModal.hidden = true;
    renderQuickChips();
  }
  $('btn-manage-chips').addEventListener('click', () => {
    const saved = drafts.chips;
    draftChips = structuredClone(saved?.chips ?? appState.settings.quickChips ?? []);
    renderChipsEditor();
    chipsModal.hidden = false;
    showChipsStatus(saved ? '已恢复上次编辑的草稿' : '');
    if (saved?.cursor) {
      const { idx, field, start, end } = saved.cursor;
      const el = chipsModal.querySelector(`[data-idx="${idx}"][data-chip-field="${field}"]`);
      el?.focus();
      el?.setSelectionRange(start, end);
    }
  });
  $('btn-close-chips').addEventListener('click', closeChips);
  $('btn-cancel-chips').addEventListener('click', () => {
    if (!drafts.chips || writeDraft('chips', null)) closeChips();
  });
  chipsModal.addEventListener('click', (e) => {
    if (e.target === chipsModal && !drafts.chips && !chipsModal.inert) closeChips();
  });
  $('btn-add-chip').addEventListener('click', () => {
    draftChips.push({ id: `chip-${Date.now().toString(36)}`, label: '', text: '' });
    saveChipDraft();
    renderChipsEditor();
    $('chips-editor-list').lastElementChild.querySelector('input').focus();
  });
  $('btn-save-chips').addEventListener('click', async () => {
    if (chipsModal.inert) return;
    const cleaned = draftChips.map((chip) => ({
      id: chip.id || crypto.randomUUID(),
      label: chip.label.trim(),
      text: chip.text.trim(),
    }));
    const invalid = cleaned.findIndex((chip) => !chip.label || !chip.text);
    if (invalid >= 0) {
      const field = cleaned[invalid].label ? 'text' : 'label';
      chipsModal.querySelector(`[data-idx="${invalid}"][data-chip-field="${field}"]`).focus();
      showChipsStatus(`请补全第 ${invalid + 1} 条的名称和正文`, true);
      return;
    }
    chipsModal.inert = true;
    $('btn-save-chips').disabled = true;
    showChipsStatus('正在保存…');
    try {
      const state = await api.updateSettings({ quickChips: cleaned });
      if (JSON.stringify(state.settings.quickChips) !== JSON.stringify(cleaned)) {
        throw new Error('写入结果与编辑内容不一致');
      }
      appState = state;
      delete drafts.chips;
      closeChips();
      showToast(`已保存 ${cleaned.length} 条快捷指令`);
    } catch (error) {
      showChipsStatus('保存失败，已保留编辑内容，请重试。', true);
    } finally {
      chipsModal.inert = false;
      $('btn-save-chips').disabled = false;
    }
  });
  $('btn-reset-chips').addEventListener('click', async () => {
    chipsModal.inert = true;
    try {
      draftChips = structuredClone(await api.defaultQuickChips());
      saveChipDraft();
      renderChipsEditor();
    } catch {
      showChipsStatus('读取默认指令失败，请重试。', true);
    } finally {
      chipsModal.inert = false;
    }
  });

  $('btn-toggle-log').addEventListener('click', async () => {
    logsOpen = !logsOpen;
    if (logsOpen && selectedKey) logsCache.set(selectedKey, await api.getLogs(selectedKey));
    renderMiniLogs();
  });

  // Workday tune form
  $('workday-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const workDays = Array.from($('wd-days').querySelectorAll('input[type="checkbox"]:checked')).map((cb) => Number(cb.value));
    const startVal = $('wd-start').value || '10:00';
    const endVal = $('wd-off').value || '18:00';
    if (endVal <= startVal) {
      showToast('下班时间应晚于上班时间');
      return;
    }
    appState = await api.updateSettings({
      operatingMode: 'workday',
      workdayMode: {
        workDays,
        workStart: startVal,
        offWork: endVal,
        pingStartTime: startVal,
        pingAfterResetMinutes: Math.max(1, Number($('wd-ping-after').value) || 1),
        autoPingEnabled: $('wd-ping-enabled').checked,
        pingSecondRound: $('wd-ping-r2').checked,
        forceKillOnProtect: $('wd-force-kill').checked,
      },
    });
    populatePoolModeForms();
    renderAll();
    showToast('工作日设置已保存');
  });

  $('btn-ping-now').addEventListener('click', async () => {
    const res = await api.runPingNow();
    appState = res.state;
    renderAll();
    if (!res.ok) showToast(res.error || '打点失败');
    else showToast(res.pinged > 0 ? `已向 ${res.pinged} 个未计时付费号打点` : '当前无未计时付费号');
  });

  // Drain mode
  document.querySelectorAll('button[data-drain-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const preset = btn.getAttribute('data-drain-preset');
      const now = new Date();
      let target = new Date(now);
      if (preset === 'tomorrow-08') {
        target.setDate(target.getDate() + 1);
        target.setHours(8, 0, 0, 0);
      } else if (preset === 'tomorrow-10') {
        target.setDate(target.getDate() + 1);
        target.setHours(10, 0, 0, 0);
      } else if (preset === 'plus-6h') {
        target = new Date(now.getTime() + 6 * 60 * 60 * 1000);
      }
      $('drain-cutoff').value = toDateTimeLocalValue(target);
    });
  });

  $('drain-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const raw = $('drain-cutoff').value;
    if (!raw || Date.parse(raw) <= Date.now()) {
      showToast('请选择晚于当前时间的截止时间');
      return;
    }
    const cutoffIso = new Date(raw).toISOString();
    appState = await api.updateSettings({
      operatingMode: 'drain',
      ...(appState.settings.operatingMode === 'drain' ? {} : { schedulerEnabled: true }),
      drainMode: { cutoffAt: cutoffIso, afterAction: 'workday' },
    });
    populatePoolModeForms();
    renderAll();
    showToast(`疯狂榨干已开启，${formatDateTimeShort(cutoffIso)} 暂停剩余队列并切回工作日模式`);
  });

  $('btn-exit-drain').addEventListener('click', async () => {
    appState = await api.updateSettings({
      operatingMode: 'workday',
      drainMode: { cutoffAt: null, afterAction: 'workday' },
    });
    populatePoolModeForms();
    renderAll();
    showToast('已切回工作日模式');
  });

  // Gear settings form
  document.querySelectorAll('button[data-pick-file]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const targetId = btn.getAttribute('data-pick-file');
      const file = await api.pickFile('选择文件');
      if (file) $(targetId).value = file;
    });
  });
  $('btn-copy-agy-install').addEventListener('click', async () => {
    await navigator.clipboard.writeText('irm https://antigravity.google/cli/install.ps1 | iex');
    showToast('已复制安装命令');
  });
  $('settings-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const patch = {
      magpiePath: $('set-magpie-path').value.trim(),
      codexPath: $('set-codex-path').value.trim(),
      agyPath: $('set-agy-path').value.trim(),
      pollIntervalSeconds: Math.max(15, Number($('set-poll-interval').value) || 60),
      desktopMaxAttempts: Number($('set-desktop-attempts').value),
      resetBufferSeconds: Math.max(5, Number($('set-reset-buffer').value) || 30),
      antigravityCooldownMinutes: Math.max(1, Number($('set-agy-cooldown').value) || 15),
      defaultCodexPermission: $('set-codex-perm').value,
      defaultAgyMode: $('set-agy-mode').value,
      resumePrompt: $('set-resume-prompt').value.trim() || '继续，额度已恢复，请接着完成上面未完成的工作。',
      ignoreFreeAccounts: $('set-ignore-free').checked,
      minimizeToTray: $('set-minimize-tray').checked,
      desktopNotifications: $('set-notifications').checked,
    };
    const modal = $('settings-modal');
    if (modal.inert) return;
    modal.inert = true;
    $('settings-status').textContent = '正在保存…';
    try {
      appState = await api.updateSettings(patch);
      delete drafts.resume;
      modal.hidden = true;
      renderAll();
      showToast('设置已保存');
    } catch {
      $('settings-status').textContent = '保存失败，已保留编辑内容，请重试。';
    } finally {
      modal.inert = false;
    }
  });

  // Live IPC listeners
  api.onState((nextState) => {
    appState = nextState;
    renderAll();
  });
  api.onLog(({ key, entry }) => {
    const arr = logsCache.get(key) || [];
    arr.push(entry);
    if (arr.length > 400) arr.shift();
    logsCache.set(key, arr);
    if (key === selectedKey && logsOpen) renderMiniLogs();
  });
  api.onNotice(({ message }) => {
    if (message) showToast(message, 5000);
  });

  setInterval(() => {
    if (!appState) return;
    const c = appState.quota?.codex;
    const agy = appState.queues[selectedKey]?.agyQuota || appState.agyQuota;
    if (activeClient === 'antigravity' && agy?.nextResetMs) {
      $('countdown-clock').textContent = formatCountdown(agy.nextResetMs);
    } else if (activeClient === 'codex' && c && !c.hasQuota && c.nextResetMs && !$('codex-countdown').hidden) {
      const bufSec = appState.modeStatus?.effectiveResetBufferSeconds || Number(appState.settings.resetBufferSeconds) || 30;
      $('countdown-clock').textContent = formatCountdown(c.nextResetMs + bufSec * 1000);
    }
    renderGuardrailStrip();
    const conv = getSelectedConversation();
    if (conv?.queue?.items?.some((i) => i.status === 'waiting_quota' && i.nextRetryAt)) {
      renderActiveConversation();
    }
  }, 1000);
}

async function init() {
  $('app-version').textContent = 'v' + api.version;
  drafts = await api.getDrafts();
  bindEvents();
  appState = await api.getState();
  populatePoolModeForms();
  renderAll();

  const codexConvs = getMergedConversations('codex');
  const pending = Object.entries(drafts).sort((a, b) => b[1].updatedAt - a[1].updatedAt);
  const all = [...codexConvs, ...getMergedConversations('antigravity')];
  for (const [name] of pending) {
    const match = all.find((conv) => name === `composer:${conv.key}` || name === `loop:${conv.key}` || name.startsWith(`item:${conv.key}:`));
    if (match) {
      activeClient = match.executor;
      document.querySelectorAll('.client-tab').forEach((button) => button.classList.toggle('active', button.dataset.client === activeClient));
      renderQuotaCard();
      await selectConversation(match.key);
      return;
    }
  }
  if (codexConvs.length > 0) {
    const pref = codexConvs.find((c) => c.queue?.items.some((item) => item.status === 'running')) ||
      codexConvs.find((c) => c.queue?.items.some((item) => item.status !== 'done')) ||
      codexConvs.find((c) => c.needsContinue) || codexConvs[0];
    await selectConversation(pref.key);
  }
}

init();
