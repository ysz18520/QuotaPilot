const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

function isWriteError(error) {
  return ['EPERM', 'EBUSY', 'EACCES', 'ENOSPC', 'EROFS', 'EIO', 'ENOENT', 'EMFILE', 'ENFILE'].includes(error?.code);
}

function detectDefaultPaths() {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');

  const magpieCandidates = [
    path.join(localAppData, 'Programs', 'magpie', 'magpie.com'),
    'magpie.com',
    'magpie',
  ];
  const codexCandidates = [
    path.join(appData, 'npm', 'codex.cmd'),
    'codex.cmd',
    'codex',
  ];
  const agyCandidates = [
    path.join(localAppData, 'agy', 'bin', 'agy.exe'),
    path.join(os.homedir(), '.local', 'bin', 'agy.exe'),
    'agy.exe',
    'agy',
  ];

  const pickExisting = (list) => list.find((p) => path.isAbsolute(p) && fs.existsSync(p)) || list[0];

  return {
    magpiePath: pickExisting(magpieCandidates),
    codexPath: pickExisting(codexCandidates),
    agyPath: pickExisting(agyCandidates),
  };
}

function defaultGuardrails() {
  return {
    hardStopEnabled: false,
    hardStopAt: null,
    scheduleEnabled: false,
    protectedDays: [1, 2, 3, 4, 5],
    protectedStart: '05:00',
    protectedEnd: '22:00',
    forceKillOnStop: true,
    weeklyReservePercent: 0,
  };
}

function defaultWorkdayMode() {
  return {
    workDays: [1, 2, 3, 4, 5], // 周一至周五
    workStart: '10:00',        // 上班时间（保证此时满血可用）
    offWork: '18:00',          // 下班时间（下班后开始消化后台排队）
    forceKillOnProtect: true,  // 进入控窗保护/上班时强制终止后台任务
    weeklyReservePercent: 0,   // 平时 7 天周额度保底 %
    autoPingEnabled: true,     // 工作日自动发「你好」触发 5h 窗口
    pingStartTime: '10:00',    // 第 1 轮触发时间
    pingSecondRound: true,     // 重置后自动触发第 2 轮（保证每天至少 2 个 5h）
    pingAfterResetMinutes: 1,  // Magpie 记录的重置时间后再过 1 分钟打点
    pingPrompt: '你好',
  };
}

function defaultDrainMode() {
  return {
    cutoffAt: null,            // ISO 截止时间，如明早 08:00
    afterAction: 'workday',    // 'workday' | 'pause' — 到达截止时间后自动切回
  };
}

function defaultQuickChips() {
  return [
    {
      id: 'chip-continue',
      label: '继续',
      text: '继续',
    },
    {
      id: 'chip-multiver',
      label: '继续出多版本',
      text: '继续，你可以接着研究更新的优化版本，多产出几个可对比的版本，并把每版的改动与实测结果记录下来。',
    },
    {
      id: 'chip-review-local',
      label: '深度审查（仅本地预览）',
      text: '深度审查当前项目代码，找出架构隐患、性能瓶颈与潜在 Bug；严禁直接推上线或改动生产环境，可在本地分支/沙盒中修改并验证预览效果，整理完整审查报告与本地预览方式，等我验收满意后再上线。',
    },
    {
      id: 'chip-review-backup',
      label: '审查优化并留回退',
      text: '深度审查当前代码并提出高价值优化方案；先完整备份当前原始版本（保留可一键回退的备份分支或副本），再直接实施优化、跑通测试并上线，最后写明改动清单与回退方式。',
    },
    {
      id: 'chip-test',
      label: '补测试并自测',
      text: '围绕核心链路与边界条件补充自动化测试，运行全量测试并修复暴露的问题，汇总测试结果。',
    },
    {
      id: 'chip-perf',
      label: '性能优化（留回退）',
      text: '分析当前运行耗时、内存占用或交互卡顿点，先留好可回退备份再落地优化，并输出优化前后实测对比。',
    },
    {
      id: 'chip-handoff',
      label: '写验收汇总',
      text: '把刚才完成的改动、验证结果、产物路径与注意事项汇总写入项目交接文档，方便我直接验收。',
    },
  ];
}

function defaultSettings() {
  const detected = detectDefaultPaths();
  return {
    magpiePath: detected.magpiePath,
    codexPath: detected.codexPath,
    agyPath: detected.agyPath,
    ignoreFreeAccounts: true,
    disabledPins: [],
    pollIntervalSeconds: 60,
    desktopMaxAttempts: 3,
    resetBufferSeconds: 30,
    antigravityCooldownMinutes: 15,
    minimizeToTray: true,
    desktopNotifications: true,
    schedulerEnabled: true,
    defaultCodexModel: '',
    defaultCodexPermission: 'approve-for-me',
    defaultAgyModel: '',
    defaultAgyMode: 'auto',
    resumePrompt: '继续，额度已恢复，请接着完成上面未完成的工作。',
    defaultContinuePrompt: '继续，你可以接着研究更新的优化版本，多出几个版本，把每个版本的改动和测试对比记录下来。',
    operatingMode: 'workday',
    workdayMode: defaultWorkdayMode(),
    drainMode: defaultDrainMode(),
    guardrails: defaultGuardrails(),
    quickChips: defaultQuickChips(),
  };
}

function makeQueueItem(text, extra = {}) {
  return {
    id: crypto.randomUUID().slice(0, 8),
    text: String(text || '').trim(),
    status: 'queued', // queued | running | waiting_quota | waiting_window | waiting_idle | waiting_desktop | done | failed
    isAutoLoop: Boolean(extra.isAutoLoop),
    wasInterrupted: false,
    attemptCount: 0,
    quotaPauseCount: 0,
    nextRetryAt: null,
    lastError: null,
    lastSummary: '',
    lastProgress: '',
    progressAt: null,
    progressTurnId: null,
    stopState: null,
    createdAt: new Date().toISOString(),
    startedAt: null,
    finishedAt: null,
    ...extra,
  };
}

function normalizeQueue(q) {
  const executor = q.executor === 'antigravity' ? 'antigravity' : 'codex';
  const isVirtualNew = Boolean(q.isVirtualNew);
  const key = q.key;
  const nativeCodexThreadId =
    executor === 'codex' && !isVirtualNew && String(key || '').startsWith('codex:')
      ? String(key).slice('codex:'.length).trim()
      : '';

  return {
    key,
    executor,
    // Discovered Codex queues stay anchored to their native conversation key.
    // Older versions could replace it with an auto-fork session ID.
    threadId: nativeCodexThreadId || q.threadId || null,
    isVirtualNew,
    title: q.title || '未命名对话',
    workDir: q.workDir || os.homedir(),
    rolloutPath: q.rolloutPath || '',
    legacyThreadId: q.legacyThreadId || null,
    paused: Boolean(q.paused),
    weight: Math.min(9, Math.max(0, Math.trunc(Number(q.weight) || 0))),
    continuousMode: Boolean(q.continuousMode),
    continuePrompt: (q.continuePrompt || '').trim(),
    maxAutoRounds: Math.min(200, Math.max(0, Math.floor(Number(q.maxAutoRounds) || 0))),
    autoRoundsDone: Number.isFinite(Number(q.autoRoundsDone)) ? Number(q.autoRoundsDone) : 0,
    model: (q.model || '').trim(),
    reasoningEffort: (q.reasoningEffort || '').trim(),
    nativeModel: (q.nativeModel || '').trim(),
    nativeReasoningEffort: (q.nativeReasoningEffort || '').trim(),
    permissionMode: (q.permissionMode || '').trim(),
    items: Array.isArray(q.items) ? q.items.map((it) => ({ ...it })) : [],
    updatedAt: q.updatedAt || new Date().toISOString(),
  };
}

class Store {
  constructor(dataDir, initialSettings = {}) {
    this.dataDir = dataDir;
    this.logsDir = path.join(dataDir, 'logs');
    this.stateFile = path.join(dataDir, 'state.json');
    this.stateRecoveryFile = path.join(dataDir, 'state-recovery.json');
    this.draftRecoveryFile = path.join(dataDir, 'draft-recovery.json');
    this.pendingWrite = false;
    fs.mkdirSync(this.logsDir, { recursive: true });

    const settings = defaultSettings();
    this.state = {
      version: 3,
      settings: {
        ...settings,
        ...initialSettings,
        workdayMode: { ...settings.workdayMode, ...initialSettings.workdayMode },
      },
      workdayPings: null,
      queues: {}, // key -> ConversationQueue
      drafts: {},
      inputHistory: [], // newest last, persisted for Up/Down arrow recall
    };
    this.load();
  }

  load() {
    const hasPrimary = fs.existsSync(this.stateFile);
    this.stateRecoveryPending = fs.existsSync(this.stateRecoveryFile);
    if (!hasPrimary && !this.stateRecoveryPending) {
      this.save();
      return;
    }
    function readState(file) {
      const raw = fs.readFileSync(file, 'utf8');
      try {
        return JSON.parse(raw);
      } catch (err) {
        fs.copyFileSync(file, `${file}.bak-${Date.now()}`);
        throw err;
      }
    }
    const primary = hasPrimary ? readState(this.stateFile) : null;
    const recovery = this.stateRecoveryPending ? readState(this.stateRecoveryFile) : null;
    const parsed = !primary || recovery?.revision > (primary.revision || 0) ? recovery : primary;
    const mergedSettings = {
      ...defaultSettings(),
      ...(parsed.settings || {}),
      workdayMode: {
        ...defaultWorkdayMode(),
        ...(parsed.settings?.workdayMode || {}),
      },
      drainMode: {
        ...defaultDrainMode(),
        ...(parsed.settings?.drainMode || {}),
      },
      guardrails: {
        ...defaultGuardrails(),
        ...(parsed.settings?.guardrails || {}),
      },
      quickChips: Array.isArray(parsed.settings?.quickChips)
        ? parsed.settings.quickChips
        : defaultQuickChips(),
    };

    const queues = {};
    let mutated = 'autoForkOnWriterConflict' in mergedSettings;
    delete mergedSettings.autoForkOnWriterConflict;
    if (parsed.queues && typeof parsed.queues === 'object') {
      for (const [k, v] of Object.entries(parsed.queues)) {
        const queue = normalizeQueue({ ...v, key: k });
        queues[k] = queue;
        if (queue.threadId === (v.threadId || null)) continue;
        mutated = true;
        if (!v.threadId) continue;
        queue.legacyThreadId = v.threadId;
        queue.rolloutPath = '';
        for (const item of queue.items) {
          if (item.status !== 'done' && (item.status === 'running' || item.wasInterrupted)) {
            // The old CLI may still own the fork. Never replay that turn on the parent.
            queue.paused = true;
            item.status = 'queued';
            item.wasInterrupted = false;
            item.nextRetryAt = null;
            item.lastSummary = '';
            item.lastProgress = '';
            item.progressAt = null;
            item.progressTurnId = null;
            item.stopState = null;
            item.turnId = null;
            item.turnAccepted = false;
            item.transport = null;
            item.lastError = '旧版曾在分支执行。请查看旧分支，恢复后将向原对话发送本条指令。';
          }
        }
      }
    }

    // A pending desktop turn can resume observation only, never submission.
    const runningByThread = new Map();
    for (const queue of Object.values(queues)) {
      if (queue.executor !== 'codex' || !queue.threadId) continue;
      const count = queue.items.filter((item) => item.status === 'running').length;
      runningByThread.set(queue.threadId, (runningByThread.get(queue.threadId) || 0) + count);
    }
    for (const q of Object.values(queues)) {
      for (const item of q.items) {
        if (item.waitingForExecutor && item.status === 'waiting_idle') {
          item.status = 'queued';
          item.nextRetryAt = null;
          item.lastError = null;
          mutated = true;
        }
        delete item.waitingForExecutor;
        if (item.status === 'running') {
          if (runningByThread.get(q.threadId) === 1 && mergedSettings.schedulerEnabled && !q.paused &&
              q.executor === 'codex' && q.threadId && q.rolloutPath && item.transport === 'desktop' &&
              (item.turnAccepted ? item.turnId : item.pendingTurnId) && !item.stopState && !item.needsConfirmation &&
              q.items.find((entry) => entry.status !== 'done') === item) continue;
          item.status = 'queued';
          item.stopState = null;
          q.paused = true;
          item.wasInterrupted = Boolean(item.turnAccepted || item.wasInterrupted);
          item.lastError = '上次退出时任务仍在执行，请核对原对话后恢复。';
          item.nextRetryAt = null;
          mutated = true;
        }
      }
    }

    this.state = {
      version: 3,
      revision: parsed.revision || 0,
      settings: mergedSettings,
      workdayPings: parsed.workdayPings || null,
      queues,
      drafts: parsed.drafts || {},
      inputHistory: Array.isArray(parsed.inputHistory) ? parsed.inputHistory.slice(-100) : [],
    };
    if (fs.existsSync(this.draftRecoveryFile)) {
      const recovery = JSON.parse(fs.readFileSync(this.draftRecoveryFile, 'utf8'));
      if (recovery.revision === this.state.revision) this.state.drafts = recovery.drafts;
      this.recoveryPending = true;
    }
    if (mutated || this.stateRecoveryPending) this.save();
  }

  save(next = this.state) {
    next = { ...next, revision: (this.state.revision || 0) + 1 };
    const tmp = `${this.stateFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
    // On Windows a reader can temporarily prevent replacement of state.json.
    // Commit the entire revision so that a receipt, queue and draft stay together.
    let primarySaved = false;
    try {
      fs.renameSync(tmp, this.stateFile);
      primarySaved = true;
    } catch (error) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
      fs.renameSync(tmp, this.stateRecoveryFile);
      if (!this.stateRecoveryPending) this.appendLog('global', 'warn', '状态文件被占用，已将队列和草稿写入恢复文件。');
      this.stateRecoveryPending = true;
    }
    this.state = next;
    if (this.pendingWrite) {
      this.pendingWrite = false;
      this.appendLog('global', 'info', '运行回执和停止状态已保存，恢复检查队列。');
    }
    if (primarySaved && this.stateRecoveryPending) {
      try {
        fs.unlinkSync(this.stateRecoveryFile);
        this.stateRecoveryPending = false;
        this.appendLog('global', 'info', '队列和草稿已恢复写入主状态文件。');
      } catch {
        // The primary now has a higher revision than the leftover copy.
      }
    }
    if (this.recoveryPending) {
      try {
        fs.unlinkSync(this.draftRecoveryFile);
        this.recoveryPending = false;
      } catch {
        // A stale copy cannot override a newer committed revision.
      }
    }
  }

  getDrafts() {
    return structuredClone(this.state.drafts);
  }

  hasItemDraft(key, itemId) {
    return this.hasDraft(`item:${key}:${itemId}`);
  }

  hasDraft(name) {
    return Boolean(this.state.drafts[name]);
  }

  // Commit an edit and remove its draft in the same atomic file replacement.
  commit(changes, clearDraft, { deferOnError = false } = {}) {
    const next = { ...this.state, ...changes };
    if (clearDraft) {
      next.drafts = { ...next.drafts };
      delete next.drafts[clearDraft];
    }
    try {
      this.save(next);
    } catch (error) {
      // A provider event or stop cannot be rolled back. Keep it in memory
      // and block further submissions. Interactive edits still fail atomically.
      if (!deferOnError || !isWriteError(error)) throw error;
      this.state = next;
      if (!this.pendingWrite) this.appendLog('global', 'error', '运行状态暂存于内存，暂停新发送并重试写入。');
      this.pendingWrite = true;
    }
  }

  flushPending() {
    if (!this.pendingWrite) return true;
    try {
      this.save();
      return true;
    } catch (error) {
      if (!isWriteError(error)) throw error;
      return false;
    }
  }

  writeDraft(name, draft) {
    const drafts = { ...this.state.drafts };
    if (draft === null) delete drafts[name];
    else drafts[name] = draft;
    try {
      this.commit({ drafts });
    } catch {
      // A locked state file must not lose a keystroke or release an edited queue head.
      const tmp = this.draftRecoveryFile + '.tmp';
      const recovery = { revision: this.state.revision || 0, drafts };
      fs.writeFileSync(tmp, JSON.stringify(recovery), 'utf8');
      fs.renameSync(tmp, this.draftRecoveryFile);
      this.recoveryPending = true;
      this.state.drafts = drafts;
    }
  }

  getWorkdayPings() {
    return structuredClone(this.state.workdayPings);
  }

  saveWorkdayPings(dayState) {
    if (JSON.stringify(this.state.workdayPings) === JSON.stringify(dayState)) return;
    this.commit({ workdayPings: structuredClone(dayState) }, null, { deferOnError: true });
  }

  getSettings() {
    return {
      ...this.state.settings,
      workdayMode: { ...defaultWorkdayMode(), ...(this.state.settings.workdayMode || {}) },
      drainMode: { ...defaultDrainMode(), ...(this.state.settings.drainMode || {}) },
      guardrails: { ...defaultGuardrails(), ...(this.state.settings.guardrails || {}) },
    };
  }

  updateSettings(patch, options) {
    const previous = this.state.settings;
    const nextWorkday = patch.workdayMode
      ? { ...defaultWorkdayMode(), ...(this.state.settings.workdayMode || {}), ...patch.workdayMode }
      : this.state.settings.workdayMode;
    const nextDrain = patch.drainMode
      ? { ...defaultDrainMode(), ...(this.state.settings.drainMode || {}), ...patch.drainMode }
      : this.state.settings.drainMode;
    const nextGuardrails = patch.guardrails
      ? { ...defaultGuardrails(), ...(this.state.settings.guardrails || {}), ...patch.guardrails }
      : this.state.settings.guardrails;
    const settings = {
      ...this.state.settings,
      ...patch,
      workdayMode: nextWorkday,
      drainMode: nextDrain,
      guardrails: nextGuardrails,
    };
    const drafts = { ...this.state.drafts };
    if ('quickChips' in patch) delete drafts.chips;
    if ('resumePrompt' in patch) delete drafts.resume;
    this.commit({ settings, drafts }, null, options);
    const before = previous.operatingMode === 'drain' ? previous.drainMode.cutoffAt : null;
    const after = settings.operatingMode === 'drain' ? settings.drainMode.cutoffAt : null;
    if (before !== after) {
      const describe = (iso) => iso ? new Date(iso).toLocaleString('zh-CN', { hour12: false }) + ' (' + iso + ')' : '关闭';
      this.appendLog('global', 'info', '榨干截止设置 · ' + describe(before) + ' → ' + describe(after));
    }
    return this.getSettings();
  }

  getAllQueues() {
    const copy = {};
    for (const [k, q] of Object.entries(this.state.queues)) {
      copy[k] = normalizeQueue(q);
    }
    return copy;
  }

  getQueue(key) {
    const found = this.state.queues[key];
    return found ? normalizeQueue(found) : null;
  }

  queueFromMeta(meta) {
    const existing = this.getQueue(meta.key);
    if (existing) {
      if (meta.title && !existing.isVirtualNew) existing.title = meta.title;
      if (meta.workDir) existing.workDir = meta.workDir;
      if (meta.rolloutPath) existing.rolloutPath = meta.rolloutPath;
      if (meta.threadId && !existing.threadId) existing.threadId = meta.threadId;
      if (meta.nativeModel) existing.nativeModel = meta.nativeModel;
      if (meta.nativeReasoningEffort) existing.nativeReasoningEffort = meta.nativeReasoningEffort;
      existing.updatedAt = new Date().toISOString();
      return normalizeQueue(existing);
    }
    return normalizeQueue({
      key: meta.key,
      executor: meta.executor || 'codex',
      threadId: meta.threadId || null,
      isVirtualNew: Boolean(meta.isVirtualNew),
      title: meta.title || '新对话',
      workDir: meta.workDir || os.homedir(),
      rolloutPath: meta.rolloutPath || '',
      weight: meta.weight,
      model: (meta.model || '').trim(),
      reasoningEffort: (meta.reasoningEffort || '').trim(),
      nativeModel: (meta.nativeModel || '').trim(),
      nativeReasoningEffort: (meta.nativeReasoningEffort || '').trim(),
      items: [],
    });
  }

  ensureQueue(meta) {
    const queue = this.queueFromMeta(meta);
    this.commit({ queues: { ...this.state.queues, [meta.key]: queue } });
    return normalizeQueue(queue);
  }

  createVirtualConversation({ executor, title, workDir, model, reasoningEffort }) {
    const id = crypto.randomUUID().slice(0, 8);
    const key = `${executor}:new-${id}`;
    return this.ensureQueue({
      key,
      executor,
      threadId: null,
      isVirtualNew: true,
      title: (title || '').trim() || `新建 ${executor === 'codex' ? 'Codex' : 'Antigravity'} 对话`,
      workDir: (workDir || '').trim() || os.homedir(),
      model: (model || '').trim(),
      reasoningEffort: (reasoningEffort || '').trim(),
    });
  }

  updateQueue(key, patch, clearDraft, options) {
    const q = this.state.queues[key];
    if (!q) return null;
    const updated = normalizeQueue({
      ...q,
      ...patch,
      key,
      updatedAt: new Date().toISOString(),
    });
    this.commit({ queues: { ...this.state.queues, [key]: updated } }, clearDraft, options);
    return normalizeQueue(updated);
  }

  deleteVirtualQueue(key) {
    if (this.state.queues[key]) {
      const queues = { ...this.state.queues };
      const drafts = { ...this.state.drafts };
      delete queues[key];
      delete drafts[`composer:${key}`];
      delete drafts[`loop:${key}`];
      for (const item of this.state.queues[key].items) delete drafts[`item:${key}:${item.id}`];
      this.commit({ queues, drafts });
      return true;
    }
    return false;
  }

  getInputHistory() {
    return [...(this.state.inputHistory || [])];
  }

  enqueuePrompt(meta, text, extra = {}, fromComposer = false) {
    const q = this.queueFromMeta(meta);
    // Distinguish heads created within the same millisecond, including loop rounds.
    const item = makeQueueItem(text, { ...extra, enqueueOrder: (this.state.revision || 0) + 1 });
    q.items.push(item);
    const inputHistory = this.getInputHistory();
    if (!extra.isAutoLoop && item.text && inputHistory.at(-1) !== item.text) inputHistory.push(item.text);
    this.commit({
      queues: { ...this.state.queues, [q.key]: q },
      inputHistory: inputHistory.slice(-100),
    }, fromComposer ? `composer:${q.key}` : null);
    return { queue: normalizeQueue(q), item: { ...item } };
  }

  updateItem(key, itemId, patch, clearDraft, options) {
    const q = this.state.queues[key];
    if (!q) return null;
    const idx = q.items.findIndex((i) => i.id === itemId);
    if (idx === -1) return null;
    const items = [...q.items];
    items[idx] = { ...items[idx], ...patch };
    this.updateQueue(key, { items }, clearDraft, options);
    return { ...items[idx] };
  }

  removeItem(key, itemId) {
    const q = this.state.queues[key];
    if (!q) return false;
    const items = q.items.filter((i) => i.id !== itemId);
    if (items.length !== q.items.length) {
      const removed = q.items.find((item) => item.id === itemId);
      const endLoop = removed.isAutoLoop && removed.status !== 'done' && items.every((item) => item.status === 'done');
      this.updateQueue(key, { items, continuousMode: q.continuousMode && !endLoop }, `item:${key}:${itemId}`);
      return true;
    }
    return false;
  }

  moveItem(key, itemId, direction) {
    const q = this.state.queues[key];
    if (!q) return false;
    const idx = q.items.findIndex((i) => i.id === itemId);
    if (idx === -1) return false;
    const target = direction === 'up' ? idx - 1 : idx + 1;
    if (target < 0 || target >= q.items.length) return false;
    if (q.items[idx].status === 'running' || q.items[target].status === 'running') return false;
    if (q.items[idx].status === 'done' || q.items[target].status === 'done') return false;
    const items = [...q.items];
    [items[idx], items[target]] = [items[target], items[idx]];
    this.updateQueue(key, { items });
    return true;
  }

  clearDoneItems(key) {
    const q = this.state.queues[key];
    if (!q) return false;
    this.updateQueue(key, { items: q.items.filter((i) => i.status !== 'done') });
    return true;
  }

  safeLogName(key) {
    return String(key || 'global').replace(/[^a-zA-Z0-9_-]/g, '_');
  }

  appendLog(key, level, text) {
    const ts = new Date().toISOString();
    const entry = { ts, level, text: String(text) };
    const line = JSON.stringify(entry) + '\n';
    try {
      fs.appendFileSync(path.join(this.logsDir, `${this.safeLogName(key)}.log`), line, 'utf8');
    } catch (_) {}
    return entry;
  }

  readLogs(key, limit = 300) {
    const p = path.join(this.logsDir, `${this.safeLogName(key)}.log`);
    if (!fs.existsSync(p)) return [];
    try {
      const lines = fs.readFileSync(p, 'utf8').split(/\r?\n/).filter(Boolean).slice(-limit);
      return lines.map((l) => {
        try {
          return JSON.parse(l);
        } catch (_) {
          return { ts: '', level: 'info', text: l };
        }
      });
    } catch (_) {
      return [];
    }
  }
}

module.exports = { Store, isWriteError, detectDefaultPaths, defaultSettings, defaultGuardrails, defaultWorkdayMode, defaultDrainMode, defaultQuickChips };
