const api = window.quotaPilot;

let appState = null;
let activeClient = 'codex';
let selectedKey = null;
let editingItemId = null;
let logsOpen = false;
let logsCache = new Map();
let toastTimer = null;
let historyIndex = -1; // -1 = not browsing history; 0..N-1 = index in history list
let historyDraft = '';
let draftChips = [];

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

// ============================================================
// Render: Left Sidebar Quota Strip & Conversation List
// ============================================================
function renderQuotaCard() {
  if (!appState) return;
  const { quota, quotaLoading, settings } = appState;
  $('btn-refresh-quota').textContent = quotaLoading ? '...' : '刷新';
  $('btn-refresh-quota').disabled = quotaLoading;

  const card = $('codex-hero');
  card.classList.remove('state-ok', 'state-wait', 'state-error');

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
      if (head.status === 'running') queuePill = `<span class="queue-pill running">执行 ${activeItems.length}</span>`;
      else if (head.status === 'waiting_quota' || head.status === 'waiting_idle') queuePill = `<span class="queue-pill waiting">待发 ${activeItems.length}</span>`;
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
  const ms = appState.modeStatus || {};
  const strip = $('guardrail-strip');
  const textEl = $('guardrail-strip-text');
  const pill = $('tab-mode-pill');

  const mode = appState.settings.operatingMode === 'drain' ? 'drain' : 'workday';
  pill.className = `tab-mode-pill ${mode}`;
  pill.textContent = mode === 'drain' ? '榨干中' : '工作日';

  strip.classList.remove('blocked', 'drain', 'workday_active', 'workday_protected');
  if (ms.bannerTone && ms.bannerTone !== 'neutral') strip.classList.add(ms.bannerTone);

  let clock = '';
  if (ms.nextTransitionMs && ms.nextTransitionMs > Date.now()) {
    clock = ` · ${formatCountdown(ms.nextTransitionMs)}`;
  }

  let shortText = '';
  if (mode === 'drain') {
    shortText = ms.nextTransitionAt
      ? `疯狂榨干中 · ${formatDateTimeShort(ms.nextTransitionAt)} 自动停止并切回工作日`
      : '疯狂榨干中';
  } else if (ms.blocked) {
    shortText = ms.inWorkHours
      ? `工作日保护中 · 下班 ${appState.settings.workdayMode?.offWork || '18:00'} 自动续跑`
      : `控窗保护中 · 预留 ${appState.settings.workdayMode?.workStart || '10:00'} 满血上班`;
  } else {
    shortText = ms.nextTransitionAt
      ? `工作日模式 · ${formatClock(ms.nextTransitionAt)} 进入控窗保护`
      : '工作日模式';
  }

  textEl.textContent = `${shortText}${clock}`;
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
  $('btn-delete-virtual').hidden = !conv.isVirtualNew;
  $('btn-toggle-conv-pause').textContent = q.paused ? '恢复' : '暂停';

  const activeItems = (q.items || []).filter((i) => i.status !== 'done');
  const doneItems = (q.items || []).filter((i) => i.status === 'done');
  const head = activeItems[0];

  const statePill = $('active-conv-state');
  statePill.className = 'state-pill';
  if (q.paused) statePill.textContent = '已暂停';
  else if (head?.status === 'running') { statePill.classList.add('ok'); statePill.textContent = '执行中'; }
  else if (head?.status === 'waiting_quota') { statePill.classList.add('wait'); statePill.textContent = head.nextRetryAt ? `等 ${formatClock(head.nextRetryAt)}` : '等额度'; }
  else if (head?.status === 'waiting_idle') { statePill.classList.add('wait'); statePill.textContent = '等桌面端完成'; }
  else if (head?.status === 'waiting_window') { statePill.classList.add('alert'); statePill.textContent = '保护暂停'; }
  else if (head?.status === 'failed') { statePill.classList.add('alert'); statePill.textContent = '异常暂停'; }
  else if (conv.externalBusy) { statePill.classList.add('wait'); statePill.textContent = '桌面端运行中'; }
  else if (conv.needsContinue) { statePill.classList.add('alert'); statePill.textContent = '待继续'; }
  else { statePill.classList.add('ok'); statePill.textContent = '空闲'; }

  $('active-queue-counter').textContent = activeItems.length > 0 || doneItems.length > 0 ? `待发 ${activeItems.length} / 已完 ${doneItems.length}` : '';

  if (document.activeElement !== $('conv-continue-prompt') && document.activeElement !== $('conv-max-rounds')) {
    $('conv-continuous').checked = Boolean(q.continuousMode);
    $('autoloop-config').hidden = !q.continuousMode;
    $('conv-continue-prompt').value = q.continuePrompt || appState.settings.defaultContinuePrompt || '';
    $('conv-max-rounds').value = Number(q.maxAutoRounds) || 0;
  }

  const itemsEl = $('queue-items');
  if (activeItems.length === 0) {
    itemsEl.innerHTML = `<div class="queue-empty-hint">暂无排队指令，在下方输入或点快捷按钮添加</div>`;
  } else {
    itemsEl.innerHTML = activeItems
      .map((item, idx) => {
        const num = idx + 1;
        let statusLabel = '';
        if (item.status === 'running') statusLabel = '执行中';
        else if (item.status === 'waiting_quota') statusLabel = item.nextRetryAt ? `等 ${formatClock(item.nextRetryAt)} (${formatCountdown(Date.parse(item.nextRetryAt))})` : '等额度';
        else if (item.status === 'waiting_idle') statusLabel = '等桌面端完成';
        else if (item.status === 'waiting_window') statusLabel = '保护暂停';
        else if (item.status === 'failed') statusLabel = '失败';
        else statusLabel = idx === 0 ? '即将发送' : `等 #${num - 1} 完成`;

        const isEditing = editingItemId === item.id;
        const buttons = [];
        if (item.status === 'running') {
          buttons.push(`<button class="btn-danger-ghost" data-act="stopRun">停止</button>`);
        } else {
          if (idx > 0) buttons.push(`<button class="btn-mini" data-act="up" data-id="${item.id}">↑</button>`);
          if (idx < activeItems.length - 1) buttons.push(`<button class="btn-mini" data-act="down" data-id="${item.id}">↓</button>`);
          if (item.status === 'failed') buttons.push(`<button class="btn-mini btn-mini-accent" data-act="retry" data-id="${item.id}">重试</button>`);
          else if (idx === 0) buttons.push(`<button class="btn-mini" data-act="runNow" data-id="${item.id}">立即发</button>`);
          if (!isEditing) buttons.push(`<button class="btn-mini" data-act="edit" data-id="${item.id}">编辑</button>`);
          buttons.push(`<button class="btn-danger-ghost" data-act="remove" data-id="${item.id}">删</button>`);
        }

        const bodyHtml = isEditing
          ? `<textarea class="q-edit-area" id="edit-ta-${item.id}" rows="3">${escapeHtml(item.text)}</textarea>
             <div style="display:flex; gap:6px; justify-content:flex-end;">
               <button class="btn-mini" data-act="cancelEdit">取消</button>
               <button class="btn-mini btn-mini-accent" data-act="saveEdit" data-id="${item.id}">保存</button>
             </div>`
          : `<div class="q-text">${escapeHtml(item.text)}</div>`;

        const noteHtml = item.lastError && item.status !== 'waiting_quota'
          ? `<div class="q-note ${item.status === 'failed' || item.status === 'waiting_window' ? 'error' : ''}">${escapeHtml(item.lastError)}</div>`
          : '';

        return `
          <div class="q-item status-${item.status}">
            <div class="q-item-head">
              <div class="q-item-left">
                <span class="q-num">#${num}</span>
                <span class="q-status ${item.status}">${escapeHtml(statusLabel)}</span>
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

    itemsEl.querySelectorAll('button[data-act]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const act = btn.getAttribute('data-act');
        const id = btn.getAttribute('data-id');
        if (act === 'up') { appState = await api.moveItem(conv.key, id, 'up'); renderAll(); }
        else if (act === 'down') { appState = await api.moveItem(conv.key, id, 'down'); renderAll(); }
        else if (act === 'remove') { appState = await api.removeItem(conv.key, id); renderAll(); }
        else if (act === 'retry') { appState = await api.retryItem(conv.key, id); renderAll(); }
        else if (act === 'runNow') {
          const res = await api.runItemNow(conv.key, id);
          appState = res.state;
          if (!res.ok) showToast(res.error);
          renderAll();
        } else if (act === 'stopRun') { await api.stopQueueRun(conv.key); }
        else if (act === 'edit') { editingItemId = id; renderActiveConversation(); }
        else if (act === 'cancelEdit') { editingItemId = null; renderActiveConversation(); }
        else if (act === 'saveEdit') {
          const val = $(`edit-ta-${id}`)?.value?.trim();
          if (val) appState = await api.updateItem(conv.key, id, { text: val });
          editingItemId = null;
          renderAll();
        }
      });
    });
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
      .map((d) => `<div class="done-item"><span>✓ ${escapeHtml(d.text.slice(0, 120))}${d.text.length > 120 ? '...' : ''}</span><span class="mono-num">${d.finishedAt ? formatClock(d.finishedAt) : ''}</span></div>`)
      .join('');
  }

  $('composer-input').placeholder = `发给「${conv.title}」的排队指令（Enter 发送 · Shift+Enter 换行 · ↑ 复制上一条）...`;
  renderQuickChips();
  renderMiniLogs();
}

function renderQuickChips() {
  const container = $('quick-chips');
  if (!container || !appState) return;
  const chips = Array.isArray(appState.settings?.quickChips) ? appState.settings.quickChips : [];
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
        <textarea rows="2" data-chip-field="text" data-idx="${idx}" placeholder="点击该按钮时发送的完整指令...">${escapeHtml(c.text)}</textarea>
      </div>`
    )
    .join('');

  listEl.querySelectorAll('[data-chip-field]').forEach((el) => {
    el.addEventListener('input', () => {
      const idx = Number(el.getAttribute('data-idx'));
      const field = el.getAttribute('data-chip-field');
      if (draftChips[idx]) draftChips[idx][field] = el.value;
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
      renderChipsEditor();
    });
  });

  listEl.querySelectorAll('button[data-chip-del]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.getAttribute('data-chip-del'));
      draftChips.splice(idx, 1);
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
  $('workday-summary-line').textContent = `${daysStr} · ${wd.workStart || '10:00'}–${wd.offWork || '18:00'} 保护 · ${wd.autoPingEnabled !== false ? `自动打点「${wd.pingPrompt || '你好'}」(+${wd.pingAfterResetMinutes || 1}分续点)` : '未开打点'}`;

  $('btn-ping-now').disabled = Boolean(appState.pingStatus?.busy);
  $('btn-ping-now').textContent = appState.pingStatus?.busy ? '打点中...' : '立即打点';

  // Codex Pool Cards (with merged ping status!)
  const accounts = appState.quota?.codex?.accounts || [];
  const paid = accounts.filter((a) => !a.isFree);
  const freeAccs = accounts.filter((a) => a.isFree);
  const pingAccounts = appState.pingStatus?.accounts || {};
  const afterMin = Math.max(1, Number(wd.pingAfterResetMinutes) || 1);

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
              <div class="window-meta"><span>${escapeHtml(w.name)} ${w.used}%</span><span>${w.resetsAt ? formatClock(w.resetsAt) : ''}</span></div>
              <div class="bar-track"><div class="bar-fill ${fillCls}" style="width:${Math.min(100, w.used)}%"></div></div>`;
          })
          .join('');

        const rec = pingAccounts[acc.pin] || {};
        const w5 = acc.windows.find((w) => /5\s*hour/i.test(String(w.name || '')));
        let pingTag = `打点 ${wd.pingStartTime || wd.workStart || '10:00'}`;
        if (rec.round2Status === 'done') pingTag = `打点 ✓✓`;
        else if (rec.round2TargetAt) pingTag = `下轮打点 ${formatClock(rec.round2TargetAt)}`;
        else if (w5 && w5.used > 0 && w5.resetsAt) {
          pingTag = `下轮打点 ${formatClock(new Date(Date.parse(w5.resetsAt) + afterMin * 60000).toISOString())}`;
        }

        const stateCls = acc.available ? 'ok' : 'wait';
        const stateTxt = acc.isDisabledByUser
          ? '已排除'
          : acc.available
            ? '可用'
            : acc.blockedUntil
              ? `${formatClock(acc.blockedUntil)} 恢复`
              : '满额';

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
  const gemBody = $('pool-gemini-body');

  if (agyUsage && agyUsage.installed && agyUsage.connected) {
    const wins = (agyUsage.windows || [])
      .map((w) => {
        const fillCls = w.used >= 100 ? 'full' : w.used >= 80 ? 'warn' : '';
        return `
          <div class="window-meta"><span>${escapeHtml(w.name)} ${w.used}%</span><span>${w.resetsAt ? formatClock(w.resetsAt) : escapeHtml(w.display || '')}</span></div>
          <div class="bar-track"><div class="bar-fill ${fillCls}" style="width:${Math.min(100, w.used)}%"></div></div>`;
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
  $('set-reset-buffer').value = s.resetBufferSeconds || 30;
  $('set-agy-cooldown').value = s.antigravityCooldownMinutes || 15;
  $('set-codex-perm').value = s.defaultCodexPermission || 'approve-for-me';
  $('set-agy-mode').value = s.defaultAgyMode || 'auto';
  $('set-resume-prompt').value = s.resumePrompt || '';
  $('set-ignore-free').checked = s.ignoreFreeAccounts !== false;
  $('set-auto-fork').checked = s.autoForkOnWriterConflict !== false;
  $('set-minimize-tray').checked = s.minimizeToTray !== false;
  $('set-notifications').checked = s.desktopNotifications !== false;
  $('agy-install-hint').hidden = Boolean(appState.binaries?.agy);
}

async function selectConversation(key) {
  selectedKey = key;
  editingItemId = null;
  $('conv-options-drawer').hidden = true;
  const logs = await api.getLogs(key);
  logsCache.set(key, logs);
  renderConversationList();
  renderActiveConversation();
  $('composer-input').focus();
}

function buildMetaForConv(conv) {
  return {
    key: conv.key,
    executor: conv.executor,
    threadId: conv.queue?.threadId || conv.id || null,
    isVirtualNew: Boolean(conv.isVirtualNew),
    title: conv.title,
    workDir: conv.cwd,
    rolloutPath: conv.rolloutPath || '',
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
async function submitComposerText(textOverride = null) {
  const conv = getSelectedConversation();
  if (!conv) return;
  const text = (textOverride ?? $('composer-input').value).trim();
  if (!text) return;
  const res = await api.enqueuePrompt(buildMetaForConv(conv), text);
  appState = res.state;
  if (textOverride === null) {
    $('composer-input').value = '';
    historyIndex = -1;
    historyDraft = '';
  }
  renderAll();
  $('queue-scroll').scrollTop = $('queue-scroll').scrollHeight;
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

  document.querySelectorAll('.client-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeClient = btn.getAttribute('data-client');
      document.querySelectorAll('.client-tab').forEach((b) => b.classList.toggle('active', b === btn));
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
    });
    $('new-conv-modal').hidden = true;
    activeClient = created.executor;
    document.querySelectorAll('.client-tab').forEach((b) => b.classList.toggle('active', b.getAttribute('data-client') === activeClient));
    appState = await api.getState();
    await selectConversation(created.key);
  });

  // Settings Gear Modal
  $('btn-open-settings').addEventListener('click', () => {
    populateSettingsModal();
    $('settings-modal').hidden = false;
  });
  $('btn-close-settings').addEventListener('click', () => ($('settings-modal').hidden = true));
  $('btn-cancel-settings').addEventListener('click', () => ($('settings-modal').hidden = true));
  $('settings-modal').addEventListener('click', (e) => {
    if (e.target === $('settings-modal')) $('settings-modal').hidden = true;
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
    showToast(res.stoppedCount > 0 ? `已急停 ${res.stoppedCount} 条指令` : '已暂停自动排队');
  });

  // Active conversation actions
  $('btn-open-conv-dir').addEventListener('click', () => {
    const conv = getSelectedConversation();
    if (conv?.cwd) api.openPath(conv.cwd);
  });
  $('btn-toggle-conv-pause').addEventListener('click', async () => {
    const conv = getSelectedConversation();
    if (!conv) return;
    appState = await api.updateQueueSettings(conv.key, { paused: !conv.queue?.paused }, buildMetaForConv(conv));
    renderAll();
  });
  $('btn-conv-options').addEventListener('click', () => {
    const conv = getSelectedConversation();
    if (!conv) return;
    const drawer = $('conv-options-drawer');
    drawer.hidden = !drawer.hidden;
    if (!drawer.hidden) {
      $('conv-opt-model').value = conv.queue?.model || '';
      $('conv-opt-effort').value = conv.queue?.reasoningEffort || '';
      $('conv-opt-perm').value = conv.queue?.permissionMode || '';
    }
  });
  $('btn-save-conv-options').addEventListener('click', async () => {
    const conv = getSelectedConversation();
    if (!conv) return;
    appState = await api.updateQueueSettings(
      conv.key,
      {
        model: $('conv-opt-model').value.trim(),
        reasoningEffort: $('conv-opt-effort').value,
        permissionMode: $('conv-opt-perm').value,
      },
      buildMetaForConv(conv)
    );
    $('conv-options-drawer').hidden = true;
    renderAll();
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

  // Auto-loop
  $('conv-continuous').addEventListener('change', async () => {
    const conv = getSelectedConversation();
    if (!conv) return;
    const enabled = $('conv-continuous').checked;
    $('autoloop-config').hidden = !enabled;
    appState = await api.updateQueueSettings(
      conv.key,
      {
        continuousMode: enabled,
        continuePrompt: $('conv-continue-prompt').value.trim(),
        maxAutoRounds: Math.max(0, Number($('conv-max-rounds').value) || 0),
      },
      buildMetaForConv(conv)
    );
    renderAll();
  });
  $('btn-save-autoloop').addEventListener('click', async () => {
    const conv = getSelectedConversation();
    if (!conv) return;
    appState = await api.updateQueueSettings(
      conv.key,
      {
        continuousMode: $('conv-continuous').checked,
        continuePrompt: $('conv-continue-prompt').value.trim(),
        maxAutoRounds: Math.max(0, Number($('conv-max-rounds').value) || 0),
      },
      buildMetaForConv(conv)
    );
    renderAll();
    showToast('已保存');
  });

  // Composer: Enter sends, Shift+Enter inserts newline, ArrowUp/ArrowDown recalls sent history!
  $('btn-enqueue').addEventListener('click', () => submitComposerText());
  $('composer-input').addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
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
  });

  // Manage Quick Chips modal
  $('btn-manage-chips').addEventListener('click', () => {
    draftChips = (appState?.settings?.quickChips || []).map((c) => ({ ...c }));
    renderChipsEditor();
    $('chips-modal').hidden = false;
  });
  $('btn-close-chips').addEventListener('click', () => ($('chips-modal').hidden = true));
  $('btn-cancel-chips').addEventListener('click', () => ($('chips-modal').hidden = true));
  $('chips-modal').addEventListener('click', (e) => {
    if (e.target === $('chips-modal')) $('chips-modal').hidden = true;
  });
  $('btn-add-chip').addEventListener('click', () => {
    draftChips.push({ id: `chip-${Date.now().toString(36)}`, label: '', text: '' });
    renderChipsEditor();
  });
  $('btn-save-chips').addEventListener('click', async () => {
    const cleaned = draftChips
      .map((c) => ({
        id: c.id || `chip-${Math.random().toString(36).slice(2, 8)}`,
        label: String(c.label || '').trim(),
        text: String(c.text || '').trim(),
      }))
      .filter((c) => c.label && c.text);
    appState = await api.updateSettings({ quickChips: cleaned });
    $('chips-modal').hidden = true;
    renderQuickChips();
    showToast(`已保存 ${cleaned.length} 条快捷指令`);
  });
  $('btn-reset-chips').addEventListener('click', async () => {
    appState = await api.resetQuickChips();
    draftChips = (appState.settings.quickChips || []).map((c) => ({ ...c }));
    renderChipsEditor();
    renderQuickChips();
    showToast('已恢复默认快捷指令');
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
    appState = await api.updateSettings({
      operatingMode: 'workday',
      workdayMode: {
        workDays,
        workStart: startVal,
        offWork: $('wd-off').value || '18:00',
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
        if (now.getHours() >= 8) target.setDate(target.getDate() + 1);
        target.setHours(8, 0, 0, 0);
      } else if (preset === 'tomorrow-10') {
        if (now.getHours() >= 10) target.setDate(target.getDate() + 1);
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
      schedulerEnabled: true,
      drainMode: { cutoffAt: cutoffIso, afterAction: 'workday' },
    });
    populatePoolModeForms();
    renderAll();
    showToast(`疯狂榨干已开启，${formatDateTimeShort(cutoffIso)} 自动停机切回工作日模式`);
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
    appState = await api.updateSettings({
      magpiePath: $('set-magpie-path').value.trim(),
      codexPath: $('set-codex-path').value.trim(),
      agyPath: $('set-agy-path').value.trim(),
      pollIntervalSeconds: Math.max(15, Number($('set-poll-interval').value) || 60),
      resetBufferSeconds: Math.max(5, Number($('set-reset-buffer').value) || 30),
      antigravityCooldownMinutes: Math.max(1, Number($('set-agy-cooldown').value) || 15),
      defaultCodexPermission: $('set-codex-perm').value,
      defaultAgyMode: $('set-agy-mode').value,
      resumePrompt: $('set-resume-prompt').value.trim() || '继续，额度已恢复，请接着完成上面未完成的工作。',
      ignoreFreeAccounts: $('set-ignore-free').checked,
      autoForkOnWriterConflict: $('set-auto-fork').checked,
      minimizeToTray: $('set-minimize-tray').checked,
      desktopNotifications: $('set-notifications').checked,
    });
    $('settings-modal').hidden = true;
    renderAll();
    showToast('设置已保存');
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
    if (c && !c.hasQuota && c.nextResetMs && !$('codex-countdown').hidden) {
      const bufSec = appState.modeStatus?.effectiveResetBufferSeconds || Number(appState.settings.resetBufferSeconds) || 30;
      $('countdown-clock').textContent = formatCountdown(c.nextResetMs + bufSec * 1000);
    }
    renderGuardrailStrip();
    const conv = getSelectedConversation();
    if (conv?.queue?.items?.some((i) => i.status === 'waiting_quota' && i.nextRetryAt)) {
      if (!editingItemId) renderActiveConversation();
    }
  }, 1000);
}

async function init() {
  bindEvents();
  appState = await api.getState();
  populatePoolModeForms();
  renderAll();

  const codexConvs = getMergedConversations('codex');
  if (codexConvs.length > 0) {
    // Auto-select first conversation needing continue, otherwise first pinned/latest conversation
    const pref = codexConvs.find((c) => c.needsContinue) || codexConvs[0];
    await selectConversation(pref.key);
  }
}

init();
