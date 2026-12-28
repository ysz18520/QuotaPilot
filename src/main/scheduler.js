const { EventEmitter } = require('events');
const { isWriteError } = require('./store');
const { fetchMagpieSnapshot, checkBinaryAvailable } = require('./magpie');
const { fetchAgyUsageDirect, getAgyQuota, AGY_PING_REASON } = require('./agy-usage');
const { executeTask } = require('./executors');
const { evaluateOperatingMode, weeklyReservePercent } = require('./modes');
const { WorkdayPinger } = require('./pinger');
const {
  listCodexConversations,
  listAntigravityConversations,
  isConversationExternallyBusy,
} = require('./conversations');
const { getModelCatalog, resolveModelOptions } = require('./model-catalog');

const observedState = { deferOnError: true };

function hasDesktopOverride(queue) {
  return Boolean(queue.model || queue.reasoningEffort || queue.permissionMode);
}

function usesDesktop(queue) {
  return queue.executor === 'codex' && Boolean(queue.threadId) && !hasDesktopOverride(queue);
}

function quotaSettingsKey(settings) {
  return JSON.stringify([
    settings.magpiePath, settings.agyPath, settings.ignoreFreeAccounts,
    settings.disabledPins, weeklyReservePercent(settings),
  ]);
}

class Scheduler extends EventEmitter {
  constructor(store) {
    super();
    this.store = store;
    this.quotaSnapshot = null;
    this.agyUsage = null;
    this.quotaLoading = false;
    this.quotaRequest = null;
    this.quotaKey = null;
    this.binaries = { magpie: false, codex: false, agy: false };

    this.codexConversations = [];
    this.antigravityConversations = [];

    this.pinger = new WorkdayPinger(this);

    // Runs own a conversation. Only the short preflight is shared per provider.
    this.activeRuns = new Map();
    this.pendingDispatches = new Map();
    this.dispatchLock = false;
    this.tickRequested = false;

    this.pollTimer = null;
    this.guardrailTimer = null;
    this.boundaryTimer = null;
    this.convRefreshTimer = null;
    this.wakeTimer = null;
    this.started = false;
    this.stopped = false;
  }

  refreshBinaries() {
    const s = this.store.getSettings();
    this.binaries = {
      magpie: checkBinaryAvailable(s.magpiePath),
      codex: checkBinaryAvailable(s.codexPath),
      agy: checkBinaryAvailable(s.agyPath),
    };
    return this.binaries;
  }

  getAgyQuota(queue) {
    const settings = this.store.getSettings();
    const reserve = weeklyReservePercent(settings);
    return getAgyQuota(this.agyUsage, queue?.model || queue?.nativeModel || settings.defaultAgyModel, reserve);
  }

  getModeStatus(executor = 'codex', queue) {
    const agy = executor === 'antigravity' ? this.getAgyQuota(queue) : null;
    return evaluateOperatingMode(this.store.getSettings(), this.quotaSnapshot, Date.now(), agy);
  }

  async start() {
    if (this.started) return;
    this.stopped = false;
    this.started = true;
    const settings = this.store.getSettings();
    if (settings.operatingMode === 'drain') {
      this.log('global', 'info', '启动时榨干截止 · ' + (settings.drainMode.cutoffAt || '时间无效'));
    }
    for (const queue of Object.values(this.store.getAllQueues())) {
      const running = queue.items.find((entry) => entry.status === 'running');
      if (running) this.startItemRun(queue, running, null, true);
    }
    this.refreshBinaries();
    this.enforceModeGuardrailsNow();
    this.scheduleLoop();
    this.startGuardrailWatcher();
    await Promise.all([this.refreshConversations(), this.refreshQuota(true)]);
    if (!this.started) return;
    this.convRefreshTimer = setInterval(() => this.refreshConversations(), 10000);
    await this.pinger.checkAndPing({ manual: false });
    await this.tick();
  }

  stop() {
    this.stopped = true;
    this.started = false;
    this.store.flushPending();
    this.tickRequested = false;
    this.pendingDispatches.clear();
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.guardrailTimer) clearInterval(this.guardrailTimer);
    clearTimeout(this.boundaryTimer);
    if (this.convRefreshTimer) clearInterval(this.convRefreshTimer);
    if (this.wakeTimer) clearTimeout(this.wakeTimer);
    this.pollTimer = this.guardrailTimer = this.convRefreshTimer = this.wakeTimer = null;

    for (const run of this.activeRuns.values()) {
      run.handle.cancel();
    }
    this.activeRuns.clear();
  }

  async refreshConversations() {
    const [codex, agy] = await Promise.all([
      listCodexConversations(100),
      listAntigravityConversations(100),
    ]);
    this.codexConversations = codex;
    this.antigravityConversations = agy;

    // Sync renamed titles & updated cwd from Codex / Antigravity back into saved queues
    const allDiscovered = [...codex, ...agy];
    for (const c of allDiscovered) {
      const existing = this.store.getQueue(c.key);
      if (existing && !existing.isVirtualNew) {
        const patch = {};
        if (c.title && c.title !== existing.title) patch.title = c.title;
        if (c.cwd && c.cwd !== existing.workDir) patch.workDir = c.cwd;
        if (c.rolloutPath && c.rolloutPath !== existing.rolloutPath) patch.rolloutPath = c.rolloutPath;
        if (c.model && c.model !== existing.nativeModel) patch.nativeModel = c.model;
        if (c.reasoningEffort && c.reasoningEffort !== existing.nativeReasoningEffort) {
          patch.nativeReasoningEffort = c.reasoningEffort;
        }
        if (Object.keys(patch).length > 0) {
          this.store.updateQueue(c.key, patch, null, observedState);
        }
      }
    }

    this.emitState();
  }

  scheduleLoop() {
    this.scheduleModeBoundary();
    if (this.pollTimer) clearInterval(this.pollTimer);
    const s = this.store.getSettings();
    // In Turbo Drain mode poll faster (25s) so quota recovery is caught immediately
    const baseSec = s.operatingMode === 'drain' ? Math.min(25, Number(s.pollIntervalSeconds) || 60) : Number(s.pollIntervalSeconds) || 60;
    const intervalMs = Math.max(15, baseSec) * 1000;
    this.pollTimer = setInterval(async () => {
      // The cache starts when the provider replies, after the poll timer starts.
      // Always read on a scheduled poll. Overlapping requests still share one read.
      await this.refreshQuota(true);
      await this.pinger.checkAndPing({ manual: false });
      await this.tick();
    }, intervalMs);
  }

  startGuardrailWatcher() {
    if (this.guardrailTimer) clearInterval(this.guardrailTimer);
    this.guardrailTimer = setInterval(async () => {
      this.enforceModeGuardrailsNow();
      if (this.store.pendingWrite && this.store.flushPending()) await this.tick();
      await this.pinger.checkAndPing({ manual: false });
    }, 5000);
  }

  scheduleModeBoundary() {
    clearTimeout(this.boundaryTimer);
    if (!this.started) return;
    const modes = [this.getModeStatus()];
    for (const run of this.activeRuns.values()) {
      if (run.executor === 'antigravity') modes.push(this.getModeStatus(run.executor, run));
    }
    const nextTransitionMs = Math.min(...modes.map((m) => m.nextTransitionMs).filter(Number.isFinite));
    if (!Number.isFinite(nextTransitionMs)) return;
    // A quota refresh or a scheduled ping can still be in flight at the cutoff.
    const delay = Math.max(0, Math.min(nextTransitionMs - Date.now(), 86400000));
    this.boundaryTimer = setTimeout(async () => {
      this.enforceModeGuardrailsNow();
      this.scheduleModeBoundary();
      await this.refreshQuota(true);
      await this.pinger.checkAndPing();
      await this.tick();
    }, delay);
  }

  enforceModeGuardrailsNow() {
    const modeStatus = this.getModeStatus();
    if (modeStatus.drainExpired) {
      const settings = this.store.getSettings();
      const stopped = this.activeRuns.size;
      // Freeze all unfinished work before changing modes. A weekend or an
      // evening cutoff can otherwise become immediately dispatchable again.
      for (const queue of Object.values(this.store.getAllQueues())) {
        if (queue.continuousMode || queue.items.some((item) => item.status !== 'done')) {
          this.cancelQueueRun(queue.key, 'queued', { reason: modeStatus.reason });
        }
      }
      this.log('global', 'warn', `榨干截止 · ${settings.drainMode.cutoffAt || '时间无效'} · 请求停止 ${stopped} 条，暂停余项并切回工作日`);
      this.store.updateSettings({
        operatingMode: 'workday',
        schedulerEnabled: settings.drainMode?.afterAction === 'pause' ? false : settings.schedulerEnabled,
        drainMode: { ...settings.drainMode, cutoffAt: null },
      }, observedState);
      if (this.started) this.scheduleLoop();
      this.emit('notify', {
        title: '疯狂榨干模式已结束',
        body: `已请求停止 ${stopped} 条指令并切回工作日模式，剩余队列已暂停。`,
      });
      this.emitState();
      return true;
    }

    for (const run of this.activeRuns.values()) {
      const mode = this.getModeStatus(run.executor, run);
      if (!mode.blocked || !mode.forceKillOnStop || run.stopStatus) continue;
      this.cancelQueueRun(run.queueKey, 'waiting_window', { pauseQueue: false, reason: mode.reason });
      this.emit('notify', { title: '工作额度保护已触发', body: mode.reason });
    }
    // Before work, one provider can still have a safe window while another is blocked.
    return modeStatus.blocked && !modeStatus.inPreWorkGuard;
  }

  async setEnabled(enabled) {
    this.store.updateSettings({ schedulerEnabled: enabled }, { deferOnError: !enabled });
    if (!enabled) {
      this.pendingDispatches.clear();
      for (const run of this.activeRuns.values()) {
        this.cancelQueueRun(run.queueKey, 'queued', { pauseQueue: false, reason: '全局暂停' });
      }
    }
    this.emitState();
    if (enabled) await this.tick();
  }

  emergencyStopAll() {
    this.store.updateSettings({ schedulerEnabled: false }, observedState);
    this.pendingDispatches.clear();
    const stoppedCount = this.activeRuns.size;
    for (const run of this.activeRuns.values()) {
      this.cancelQueueRun(run.queueKey, 'queued', { reason: '一键急停', retry: true });
    }
    this.emitState();
    return { stoppedCount };
  }

  cancelQueueRun(queueKey, targetStatus = 'queued', { pauseQueue = true, reason, retry = false } = {}) {
    const q = this.store.getQueue(queueKey);
    if (!q) return false;
    if (this.pendingDispatches.get(q.executor)?.queue.key === queueKey) {
      this.pendingDispatches.delete(q.executor);
    }

    if (pauseQueue && !q.paused) {
      this.store.updateQueue(queueKey, { paused: true }, null, observedState);
    }

    const run = this.activeRuns.get(queueKey);
    if (run) {
      const runningItem = q.items.find((item) => item.id === run.itemId);
      // A click or a taskkill invocation is only a request. Keep the lock until
      // this turn reports an abort/completion or the CLI emits close.
      if (run.stopStatus && !(retry && runningItem?.stopState === 'unconfirmed')) return true;
      run.stopStatus = targetStatus;
      run.stopReason = reason || '手动停止';
      const target = runningItem?.transport === 'cli' ? 'CLI 退出' : '原对话停止';
      const message = run.stopReason + '，正在确认' + target + '…';
      this.store.updateItem(queueKey, run.itemId, { stopState: 'pending', lastError: message }, null, observedState);
      this.log(queueKey, 'info', message);
      this.emitState();
      run.handle?.cancel();
      return true;
    }

    if (pauseQueue) this.emitState();
    return Boolean(pauseQueue);
  }

  schedulePrecisionWake(targetMs) {
    if (this.wakeTimer) {
      clearTimeout(this.wakeTimer);
      this.wakeTimer = null;
    }
    if (!targetMs || !Number.isFinite(targetMs)) return;
    const delay = Math.max(1, targetMs - Date.now());
    const safeDelay = Math.min(delay, 24 * 60 * 60 * 1000);
    this.wakeTimer = setTimeout(async () => {
      this.wakeTimer = null;
      this.enforceModeGuardrailsNow();
      await this.refreshQuota(true);
      await this.pinger.checkAndPing({ manual: false });
      await this.tick();
    }, safeDelay);
  }

  async refreshQuota(force = false) {
    if (this.stopped) return this.quotaSnapshot;
    if (this.quotaRequest) return this.quotaRequest;
    const settings = this.store.getSettings();
    this.refreshBinaries();

    if (!force && this.quotaSnapshot?.fetchedAt && this.quotaKey === quotaSettingsKey(settings)) {
      const age = Date.now() - Date.parse(this.quotaSnapshot.fetchedAt);
      if (age < 15000) return this.quotaSnapshot;
    }

    this.quotaRequest = this.loadQuota(settings);
    try {
      return await this.quotaRequest;
    } finally {
      this.quotaRequest = null;
    }
  }

  async loadQuota(settings) {
    this.quotaLoading = true;
    this.emitState();

    try {
      // A pin or reserve can change while the external tools are running.
      // All waiting dispatches must see one snapshot for the latest settings.
      let results;
      let key;
      do {
        key = quotaSettingsKey(settings);
        results = await Promise.allSettled([
          fetchMagpieSnapshot(settings),
          fetchAgyUsageDirect(settings),
        ]);
        if (this.stopped) return this.quotaSnapshot;
        settings = this.store.getSettings();
      } while (key !== quotaSettingsKey(settings));
      const [magpie, agy] = results;
      this.quotaKey = key;
      this.quotaSnapshot = magpie.status === 'fulfilled' ? magpie.value : {
        fetchedAt: new Date().toISOString(),
        error: magpie.reason.message,
        codex: {
          accounts: [], hasQuota: false, incomplete: true, activeCount: 0, availableCount: 0,
          reason: 'Magpie 额度查询失败，等待重新查询。',
        },
        otherProviders: [],
      };
      this.agyUsage = agy.status === 'fulfilled' ? agy.value : {
        installed: this.binaries.agy, connected: false, windows: [], error: agy.reason.message,
      };
      if (this.agyUsage.installed && !this.reportedAgyPingLimit) {
        this.reportedAgyPingLimit = true;
        this.log('global', 'info', AGY_PING_REASON);
        this.pinger.addHistory('info', AGY_PING_REASON);
      }
    } finally {
      this.quotaLoading = false;
      if (!this.stopped) {
        this.enforceModeGuardrailsNow();
        this.updatePrecisionWakeFromState();
        this.emitState();
      }
    }

    return this.quotaSnapshot;
  }

  updatePrecisionWakeFromState() {
    if (this.stopped) return;
    const settings = this.store.getSettings();
    const modeStatus = this.getModeStatus();
    const bufferMs = (modeStatus.effectiveResetBufferSeconds || 30) * 1000;
    const now = Date.now();
    const candidates = [];

    this.scheduleModeBoundary();

    const nextPingMs = this.pinger.getNextPingWakeMs(settings, this.quotaSnapshot, now);
    if (nextPingMs && nextPingMs > now && nextPingMs !== modeStatus.nextTransitionMs) {
      candidates.push(nextPingMs);
    }

    if (this.quotaSnapshot?.codex && !this.quotaSnapshot.codex.hasQuota && this.quotaSnapshot.codex.nextResetMs) {
      const wakeAt = this.quotaSnapshot.codex.nextResetMs + bufferMs;
      if (wakeAt > now) candidates.push(wakeAt);
    }

    for (const q of Object.values(this.store.getAllQueues())) {
      for (const item of q.items) {
        if (item.nextRetryAt) {
          const ms = Date.parse(item.nextRetryAt);
          if (Number.isFinite(ms) && ms > now) candidates.push(ms + 1000);
        }
      }
    }

    this.schedulePrecisionWake(candidates.length ? Math.min(...candidates) : null);
  }

  getHeadActionableItem(queue, allowLoop, manualTarget) {
    if (!queue || queue.paused) return null;
    const head = queue.items.find((i) => i.status !== 'done');
    if (head) {
      if (head.status === 'failed' || head.status === 'running' || head.needsConfirmation ||
          this.store.hasItemDraft(queue.key, head.id)) return null;
      let poolChanged = false;
      if (head.status === 'waiting_quota') {
        // The first reading after a 429 may still show the old balance.
        // Recheck both the later depletion and the subsequent recovery.
        const codex = queue.executor === 'codex';
        const quota = codex ? this.quotaSnapshot?.codex : this.getAgyQuota(queue);
        if (quota && !quota.incomplete) poolChanged = head.waitingForPool ? quota.hasQuota : !quota.hasQuota;
      }
      const recheckDesktop = ['waiting_idle', 'waiting_desktop'].includes(head.status) &&
        manualTarget?.queue.key === queue.key && manualTarget.item.id === head.id;
      if (head.nextRetryAt && head.status !== 'waiting_window' && !poolChanged && !recheckDesktop) {
        const ms = Date.parse(head.nextRetryAt);
        if (Number.isFinite(ms) && ms > Date.now()) return null;
      }
      return head;
    }

    if (allowLoop && queue.continuousMode && queue.items.length && !this.store.hasDraft('loop:' + queue.key) &&
        (queue.maxAutoRounds === 0 || (queue.autoRoundsDone || 0) < queue.maxAutoRounds)) {
      const s = this.store.getSettings();
      const prompt = queue.continuePrompt || s.defaultContinuePrompt || '继续推进下一个优化版本并记录结果。';
      const { item } = this.store.enqueuePrompt(queue, prompt, { isAutoLoop: true });
      this.log(queue.key, 'info', `队列指令已全部发完，自动生成第 ${(queue.autoRoundsDone || 0) + 1} 轮持续迭代指令`);
      return item;
    }

    return null;
  }

  hasActiveThread(queue) {
    if (this.activeRuns.has(queue.key)) return true;
    // A new CLI conversation can later appear again under its native key.
    if (!queue.threadId) return false;
    for (const run of this.activeRuns.values()) {
      if (run.executor === queue.executor && run.threadId === queue.threadId) return true;
    }
    return false;
  }

  isSubmittingToDesktop() {
    return Array.from(this.activeRuns.values()).some((run) => run.submitting);
  }

  dispatchTargets(executor, { allowLoop = false, manualTarget, checked } = {}) {
    if (this.store.pendingWrite) return [];
    const allQueues = Object.values(this.store.getAllQueues()).filter((q) => q.executor === executor && !q.paused);
    const candidates = [];
    const sending = this.isSubmittingToDesktop();

    for (const q of allQueues) {
      if (checked?.has(q.key) || (sending && usesDesktop(q)) || this.getModeStatus(executor, q).blocked) continue;
      const item = this.getHeadActionableItem(q, allowLoop, manualTarget);
      if (item) candidates.push({ queue: q, item });
    }

    return candidates.sort((a, b) =>
      b.queue.weight - a.queue.weight ||
      Date.parse(a.item.createdAt) - Date.parse(b.item.createdAt) ||
      (a.item.enqueueOrder || 0) - (b.item.enqueueOrder || 0)
    );
  }

  async tick(confirmedDraft = null) {
    if (this.stopped) return;
    if (this.dispatchLock) {
      this.tickRequested = true;
      return;
    }
    const settings = this.store.getSettings();
    if (!this.store.flushPending() || !settings.schedulerEnabled) {
      this.emitState();
      return;
    }

    if (this.enforceModeGuardrailsNow()) {
      this.updatePrecisionWakeFromState();
      this.emitState();
      return;
    }

    this.dispatchLock = true;
    try {
      await this.tryDispatchExecutor('codex', null, confirmedDraft);
      await this.tryDispatchExecutor('antigravity');
      this.updatePrecisionWakeFromState();
    } catch (error) {
      // A new attempt must be durably registered before contacting the client.
      if (!isWriteError(error)) throw error;
      // Retry the last committed state, never the rejected "running" transition.
      this.store.pendingWrite = true;
      this.log('global', 'error', '本次队列写入失败，稍后重试。' + error.code);
    } finally {
      this.dispatchLock = false;
      this.emitState();
      if (this.tickRequested) {
        this.tickRequested = false;
        await this.tick();
      }
    }
  }

  async tryDispatchExecutor(executor, manualTarget = null, confirmedDraft = null) {
    if (this.stopped) return { ok: false, error: '调度器已停止' };
    if (this.store.pendingWrite) return { ok: false, error: '正在重试保存运行状态' };
    if (this.pendingDispatches.has(executor)) {
      return { ok: false, error: '正在检查或执行其他指令，请稍候' };
    }
    if (!this.store.getSettings().schedulerEnabled) return { ok: false, error: '自动排队已暂停' };
    // Re-rank after each check. A busy head, an empty model group or an
    // in-flight desktop submission must not hold up other eligible queues.
    const checked = new Set();
    let target = this.dispatchTargets(executor, { allowLoop: !manualTarget, manualTarget })[0];
    if (manualTarget && (target?.queue.key !== manualTarget.queue.key || target.item.id !== manualTarget.item.id)) {
      return { ok: false, error: '请等待队首满足自动调度条件' };
    }
    while (target && this.store.getSettings().schedulerEnabled) {
      if (confirmedDraft && confirmedDraft.key === target.queue.key &&
          confirmedDraft.itemId === target.item.id && confirmedDraft.attempt === target.item.attemptCount) {
        target.confirmedDraft = confirmedDraft;
      }
      this.pendingDispatches.set(executor, target);
      try {
        const result = await this.dispatchItem(target, Boolean(manualTarget), checked);
        if (manualTarget || this.pendingDispatches.get(executor) !== target) return result;
      } finally {
        if (this.pendingDispatches.get(executor) === target) this.pendingDispatches.delete(executor);
      }
      checked.add(target.queue.key);
      target = this.dispatchTargets(executor, { checked })[0];
    }
  }

  async dispatchItem(target, manual, checked) {
    const { queue, item } = target;
    const { executor } = queue;
    const cancelled = { ok: false, error: '队列或发送设置已变更，本次发送已取消' };
    // A stop, pause, edit or manual run can arrive during either asynchronous check.
    const stillPending = () => {
      if (this.stopped || this.pendingDispatches.get(executor) !== target) return false;
      if (this.quotaKey && (this.quotaKey !== quotaSettingsKey(this.store.getSettings()) ||
          this.quotaSnapshot !== snap)) {
        if (this.dispatchLock) this.tickRequested = true;
        return false;
      }
      const current = this.store.getQueue(queue.key);
      const head = current?.items.find((entry) => entry.status !== 'done');
      const next = this.dispatchTargets(executor, { manualTarget: manual ? target : null, checked })[0];
      if (next?.queue.key !== queue.key || next.item.id !== item.id) {
        // Quota recovery and edits can both change the winner during an async check.
        if (next && this.dispatchLock) this.tickRequested = true;
        return false;
      }
      return this.store.getSettings().schedulerEnabled && current?.paused === queue.paused &&
        current.threadId === queue.threadId && current.model === queue.model &&
        current.nativeModel === queue.nativeModel && current.nativeReasoningEffort === queue.nativeReasoningEffort &&
        current.reasoningEffort === queue.reasoningEffort && current.permissionMode === queue.permissionMode &&
        head?.id === item.id && !head.needsConfirmation && !this.store.hasItemDraft(queue.key, item.id) &&
        head.status === item.status && head.text === item.text && head.attemptCount === item.attemptCount;
    };
    const snap = await this.refreshQuota(manual);
    if (!stillPending()) return cancelled;
    const freshMode = this.getModeStatus(executor, queue);
    if (freshMode.blocked) return { ok: false, error: freshMode.reason };

    if (executor === 'codex') {
      if (!snap?.codex || snap.error || snap.codex.incomplete) {
        return this.waitForQuota(queue, item, snap?.codex?.reason || 'Magpie 额度查询失败，等待重新查询。');
      }

      if (!snap.codex.hasQuota) {
        const bufferMs = (freshMode.effectiveResetBufferSeconds || 30) * 1000;
        const wakeAt = snap.codex.nextResetMs
          ? new Date(Math.max(Date.now() + 15000, snap.codex.nextResetMs + bufferMs)).toISOString()
          : new Date(Date.now() + 5 * 60 * 1000).toISOString();

        const reason = snap.codex.activeCount === 0
          ? '未检测到可用的付费 Codex 账号（Free 账号已忽略）'
          : `所有付费 Codex 账号冷却中，等 ${snap.codex.nextResetAccount || '最早账号'} 恢复后自动发出`;
        for (const candidate of this.dispatchTargets(executor, { manualTarget: manual ? target : null })) {
          const head = candidate.item;
          if (head.status === 'waiting_quota' && head.nextRetryAt === wakeAt && head.lastError === reason) continue;
          this.store.updateItem(candidate.queue.key, head.id, {
            status: 'waiting_quota',
            waitingForPool: true,
            nextRetryAt: wakeAt,
            lastError: reason,
          });
          this.log(
            candidate.queue.key,
            'warn',
            `${reason} · 预计 ${new Date(wakeAt).toLocaleTimeString('zh-CN', { hour12: false })} 自动发出`
          );
        }
        return { ok: false, error: reason };
      }
    } else {
      this.refreshBinaries();
      if (!this.binaries.agy) {
        const reason = '未检测到 Antigravity CLI (agy.exe)，请先到「设置与接入」安装并登录';
        this.store.updateItem(queue.key, item.id, {
          status: 'failed',
          lastError: reason,
        });
        this.log(queue.key, 'error', reason);
        return { ok: false, error: reason };
      }
      const quota = this.getAgyQuota(queue);
      if (!quota.hasQuota) {
        return this.waitForQuota(queue, item, quota.reason, quota.nextResetMs);
      }
    }

    if (queue.threadId) {
      const busy = await isConversationExternallyBusy(executor, queue.threadId, queue.rolloutPath);
      if (!stillPending()) return cancelled;
      if (busy) return this.waitForConversation(queue, item);
    }
    if (this.hasActiveThread(queue)) return this.waitForConversation(queue, item);

    const current = this.store.getQueue(queue.key);
    const mode = this.getModeStatus(executor, current);
    if (mode.blocked) return { ok: false, error: mode.reason };
    this.startItemRun(current, item, target.confirmedDraft);
    return { ok: true };
  }

  waitForQuota(queue, item, reason, resetMs, previousAttempt) {
    const buffer = (this.getModeStatus(queue.executor, queue).effectiveResetBufferSeconds || 30) * 1000;
    const now = Date.now();
    const wakeAt = resetMs > now ? resetMs + buffer : now + 60000;
    const nextRetryAt = new Date(wakeAt).toISOString();
    this.store.updateItem(queue.key, item.id, {
      ...previousAttempt,
      status: 'waiting_quota', waitingForPool: true,
      nextRetryAt, lastError: reason,
    }, null, observedState);
    if (item.lastError !== reason) {
      this.log(queue.key, 'warn', reason + ' · ' + new Date(wakeAt).toLocaleString('zh-CN') + ' 复查');
    }
    return { ok: false, error: reason };
  }

  waitForConversation(queue, item, previousAttempt) {
    const reason = '原对话正在运行，结束后自动续发。';
    this.store.updateItem(queue.key, item.id, {
      ...previousAttempt,
      status: 'waiting_idle',
      waitingForPool: false,
      nextRetryAt: new Date(Date.now() + 12000).toISOString(),
      lastError: reason,
    }, null, observedState);
    if (item.lastError !== reason) this.log(queue.key, 'info', reason);
    return { ok: false, error: reason };
  }

  async runItemNow(queueKey, itemId) {
    const q = this.store.getQueue(queueKey);
    if (!q) return { ok: false, error: '对话队列不存在' };
    const mode = this.getModeStatus(q.executor, q);
    if (mode.blocked) return { ok: false, error: mode.reason };
    if (this.hasActiveThread(q)) return { ok: false, error: '请等待原对话当前指令结束' };
    const item = q.items.find((i) => i.id === itemId);
    if (!item) return { ok: false, error: '排队指令不存在' };
    if (this.store.hasItemDraft(queueKey, itemId)) return { ok: false, error: '请先保存或取消编辑' };
    if (item.needsConfirmation) return { ok: false, error: '请先核对原对话的发送结果' };
    if (item.status === 'failed') return { ok: false, error: '请核对失败原因后点「重试」' };
    if (item.status === 'running' || item.stopState) return { ok: false, error: '请等待当前指令结束' };
    if (item !== q.items.find((entry) => entry.status !== 'done')) {
      return { ok: false, error: '请先完成队首指令' };
    }

    const result = await this.tryDispatchExecutor(q.executor, { queue: q, item });
    this.updatePrecisionWakeFromState();
    this.emitState();
    return result;
  }

  getPromptText(queue, item) {
    return item.wasInterrupted && queue.threadId
      ? this.store.getSettings().resumePrompt || '继续，额度已恢复，请接着完成上面未完成的工作。'
      : item.text;
  }

  startItemRun(queue, item, confirmedDraft, reconnect = false) {
    const settings = this.store.getSettings();
    const useResumeSession = Boolean(queue.threadId);
    const promptText = this.getPromptText(queue, item);

    const itemIdx = queue.items.findIndex((i) => i.id === item.id) + 1;
    const turnLabel = `${item.wasInterrupted ? '续跑' : '发送'}第 #${itemIdx} 条指令 · 对话「${queue.title}」`;

    if (!reconnect) this.store.updateItem(queue.key, item.id, {
      status: 'running',
      attemptCount: (item.attemptCount || 0) + 1,
      lastAttemptAt: new Date().toISOString(),
      turnAccepted: false,
      waitingForPool: false,
      stopState: null,
      turnId: null,
      pendingTurnId: null,
      receiptHint: '',
      lastProgress: item.wasInterrupted ? item.lastProgress || '' : '',
      progressAt: item.wasInterrupted ? item.progressAt || null : null,
      progressTurnId: item.wasInterrupted ? item.progressTurnId || null : null,
      transport: queue.executor === 'codex' && !useResumeSession ? 'cli' : null,
      lastSummary: '',
      startedAt: item.startedAt || new Date().toISOString(),
      nextRetryAt: null,
      lastError: null,
    });

    this.log(queue.key, 'info', reconnect ? '正在核对原对话回执并恢复监控…' :
      `${turnLabel} · 权重 ${queue.weight || '默认'} · 入队 ${item.createdAt}`);

    const runRecord = {
      queueKey: queue.key,
      executor: queue.executor,
      threadId: queue.threadId,
      submitting: !reconnect && usesDesktop(queue),
      itemId: item.id,
      handle: null,
      transport: reconnect ? 'desktop' : null,
      ...resolveModelOptions(queue, settings),
    };
    this.activeRuns.set(queue.key, runRecord);
    const isCurrentRun = () => this.activeRuns.get(queue.key) === runRecord;
    const recordItem = (patch) => this.store.updateItem(queue.key, item.id, patch, null, observedState);
    const recordQueue = (patch) => this.store.updateQueue(queue.key, patch, null, observedState);
    let quotaHeld = false;

    const taskShim = {
      executor: queue.executor,
      workDir: queue.workDir,
      sessionId: queue.threadId,
      title: queue.title,
      model: runRecord.model,
      reasoningEffort: runRecord.reasoningEffort,
      desktopOverride: hasDesktopOverride(queue),
      permissionMode: queue.permissionMode,
    };

    const handle = executeTask({
      task: taskShim,
      reconnect: reconnect ? {
        file: queue.rolloutPath,
        expectedTurnId: item.turnAccepted ? item.turnId : item.pendingTurnId,
        awaitingReceipt: !item.turnAccepted,
      } : null,
      confirmedDraft,
      onWindowReleased: () => {
        if (!isCurrentRun() || !runRecord.submitting) return;
        runRecord.submitting = false;
        // Re-evaluate priority immediately, even during a long compaction.
        if (this.started) this.tick().catch((error) => this.log('global', 'error', '窗口释放后调度失败：' + error.message));
      },
      canSubmit: () => {
        if (this.getModeStatus(queue.executor, runRecord).blocked) {
          this.enforceModeGuardrailsNow();
          return false;
        }
        const currentSettings = this.store.getSettings();
        if (!isCurrentRun() || runRecord.stopStatus || this.store.pendingWrite ||
            !currentSettings.schedulerEnabled || this.store.getQueue(queue.key)?.paused !== false) return false;
        // Window navigation can outlast a quota refresh or a change of accounts.
        if (usesDesktop(queue) && (!this.quotaSnapshot?.codex?.hasQuota ||
            (this.quotaKey && this.quotaKey !== quotaSettingsKey(currentSettings)))) {
          quotaHeld = true;
          return false;
        }
        return true;
      },
      settings,
      useResumeSession,
      promptText,
      turnLabel,
      onLog: (level, text) => this.log(queue.key, level, text),
      onTransport: (transport) => {
        if (!isCurrentRun()) return;
        runRecord.transport = transport;
        recordItem({ transport });
        this.emitState();
      },
      onSessionId: (sid) => {
        const curQ = this.store.getQueue(queue.key);
        if (!isCurrentRun()) return;
        if (curQ && !curQ.threadId && sid) {
          runRecord.threadId = sid;
          recordQueue({ threadId: sid });
          this.emitState();
        }
      },
      onPending: (pendingTurnId, receiptHint) => {
        if (!isCurrentRun()) return;
        recordItem({ pendingTurnId, receiptHint });
        this.log(queue.key, 'info', receiptHint);
        this.emitState();
      },
      onAccepted: (turnId) => {
        if (!isCurrentRun() || (reconnect && item.turnAccepted)) return;
        recordItem({
          turnAccepted: true, turnId: turnId || null, desktopRetries: 0, pendingTurnId: null, receiptHint: '',
        });
        this.emitState();
      },
      onProgress: (text, timestamp) => {
        if (!isCurrentRun()) return;
        const current = this.store.getQueue(queue.key)?.items.find((entry) => entry.id === item.id);
        if (!current?.turnAccepted || current.status !== 'running') return;
        if (reconnect && current.progressTurnId === current.turnId && Date.parse(timestamp) <= Date.parse(current.progressAt)) return;
        if (current.lastProgress === text && current.progressTurnId === current.turnId) return;
        recordItem({
          lastProgress: text,
          progressAt: timestamp || new Date().toISOString(),
          progressTurnId: current.turnId,
        });
        this.emitState();
      },
      onStopUnconfirmed: (detail) => {
        if (!isCurrentRun() || !runRecord.stopStatus) return;
        const message = detail || (runRecord.transport === 'cli'
          ? '尚未确认 CLI 退出，请重试停止。'
          : '未收到中断回执，Codex 可能仍在运行。请重试停止或在原对话中停止。');
        recordItem({ stopState: 'unconfirmed', lastError: message });
        this.log(queue.key, 'warn', message);
        this.emit('notify', { title: '停止待确认', body: message });
        this.emitState();
      },
    });

    runRecord.handle = handle;
    this.emitState();

    handle.promise.catch((error) => ({ ok: false, lastError: error.message })).then(async (res) => {
      if (!isCurrentRun()) return;
      this.activeRuns.delete(queue.key);
      // Recheck the next item or loop round after the terminal state is saved.
      if (this.started) setTimeout(() => {
        if (this.started) this.tick();
      }, 2000);
      const latestQ = this.store.getQueue(queue.key);
      const latestItem = latestQ?.items.find((i) => i.id === item.id);
      if (!latestQ || !latestItem) {
        this.emitState();
        return;
      }

      if (latestItem.stopState) recordItem({ stopState: null });
      if (res.sessionId && !latestQ.threadId) {
        recordQueue({ threadId: res.sessionId });
      }

      // Only a confirmed pre-paste cancellation may resume automatically.
      if (quotaHeld && !runRecord.stopStatus && !confirmedDraft && !res.needsConfirmation &&
          !latestItem.turnAccepted && !res.accepted && (res.cancelled || res.retryBeforePaste)) {
        this.waitForQuota(latestQ, latestItem, '发送前额度或账号已变更，等待复查。', this.quotaSnapshot?.codex?.nextResetMs, {
          attemptCount: item.attemptCount, lastAttemptAt: item.lastAttemptAt || null,
          startedAt: item.startedAt || null, transport: item.transport || null,
        });
        this.updatePrecisionWakeFromState();
        this.emitState();
        return;
      }

      if (res.busyConversation && !runRecord.stopStatus && !latestItem.turnAccepted) {
        this.waitForConversation(latestQ, latestItem, {
          attemptCount: item.attemptCount, lastAttemptAt: item.lastAttemptAt || null,
        });
        this.updatePrecisionWakeFromState();
        this.emitState();
        return;
      }

      const retries = latestItem.desktopRetries || 0;
      const maxAttempts = Math.min(3, Math.max(1, Number(this.store.getSettings().desktopMaxAttempts) || 3));
      const canRetryDesktop = res.retryBeforePaste && !res.needsConfirmation && !res.accepted &&
        !latestItem.turnAccepted && !runRecord.stopStatus && !res.cancelled && !res.aborted;
      const reachedLimit = retries + 1 >= maxAttempts;
      if (canRetryDesktop && (!reachedLimit || res.desktopNotReady)) {
        const message = reachedLimit
          ? `${res.lastError} 已尝试 ${retries + 1} 次，确认尚未发送。60 秒后自动复查原窗口。`
          : `${res.lastError} 第 ${retries + 1}/${maxAttempts} 次未发送，15 秒后重试。`;
        recordItem({
          status: 'waiting_desktop',
          desktopRetries: retries + 1,
          nextRetryAt: new Date(Date.now() + (reachedLimit ? 60000 : 15000)).toISOString(),
          lastError: message,
        });
        this.log(queue.key, 'warn', message);
        this.updatePrecisionWakeFromState();
        this.emitState();
        return;
      }

      if (res.writerConflict && queue.executor === 'codex' && !runRecord.stopStatus &&
          !latestItem.turnAccepted && !res.accepted && !res.cancelled && !res.needsConfirmation) {
        recordItem({
          status: 'waiting_idle',
          nextRetryAt: new Date(Date.now() + 15000).toISOString(),
          lastError: '原对话正在被占用，稍后重试原对话。',
        });
        this.log(queue.key, 'warn', '等待原对话释放写入锁。');
        this.updatePrecisionWakeFromState();
        this.emitState();
        return;
      }

      const wasInterrupted = Boolean(latestItem.turnAccepted || latestItem.wasInterrupted || res.accepted);
      if ((res.cancelled || res.aborted) && !res.needsConfirmation) {
        if (!runRecord.stopStatus) recordQueue({ paused: true });
        const receipt = res.aborted ? 'Codex 已中断本轮' : latestItem.transport === 'cli' ? 'CLI 已退出' : '已取消发送';
        const reason = [runRecord.stopReason, receipt + '，保留在队首。'].filter(Boolean).join(' · ');
        recordItem({
          status: runRecord.stopStatus || 'queued',
          wasInterrupted,
          lastError: reason,
          nextRetryAt: null,
        });
        this.log(queue.key, 'info', reason);
        this.emitState();
        if (res.aborted) await this.refreshConversations();
        return;
      }

      if (res.ok) {
        const doneItem = {
          status: 'done',
          stopState: null,
          wasInterrupted: false,
          finishedAt: new Date().toISOString(),
          lastError: null,
          lastSummary: res.lastMessage || latestItem.lastSummary,
          lastProgress: '',
          progressAt: null,
          progressTurnId: null,
          resultThreadId: latestQ.threadId || res.sessionId,
        };
        recordQueue({
          items: latestQ.items.map((entry) => entry.id === item.id ? { ...entry, ...doneItem } : entry),
          autoRoundsDone: latestQ.autoRoundsDone + (latestItem.isAutoLoop ? 1 : 0),
        });
        this.emitState();
        this.log(queue.key, 'success', `第 #${itemIdx} 条指令已执行完毕，准备检查下一条排队指令`);
        await this.refreshConversations();

        const refreshedQ = this.store.getQueue(queue.key);
        if (!refreshedQ) return;
        const remainingQueued = refreshedQ.items.filter((i) => i.status !== 'done').length;
        if (remainingQueued === 0 && !refreshedQ.continuousMode) {
          this.emit('notify', {
            title: `对话排队已全部跑完 · ${refreshedQ.title}`,
            body: '你现在可以打开客户端直接验收全部结果。',
          });
        }
      } else if (res.quotaExhausted && !res.needsConfirmation) {
        const pauseCount = (latestItem.quotaPauseCount || 0) + 1;
        recordItem({
          status: 'waiting_quota', wasInterrupted, quotaPauseCount: pauseCount,
          nextRetryAt: new Date(Date.now() + 30000).toISOString(),
          lastError: '正在核对额度恢复时间',
        });
        const fresh = await this.refreshQuota(true);
        if (this.stopped) return;
        const current = this.store.getQueue(queue.key)?.items.find((entry) => entry.id === item.id);
        if (current?.status !== 'waiting_quota' || current.attemptCount !== latestItem.attemptCount) return;

        const isCodex = latestQ.executor === 'codex';
        const quota = isCodex ? fresh?.codex : this.getAgyQuota(runRecord);
        const mode = this.getModeStatus(latestQ.executor, runRecord);
        const bufferMs = (mode.effectiveResetBufferSeconds || 30) * 1000;
        // A failed read followed by an old balance is not a reset.
        const waitingForPool = Boolean(quota && !quota.incomplete && !quota.hasQuota);
        const fallbackMs = isCodex ? 30000 :
          Math.max(1, Number(this.store.getSettings().antigravityCooldownMinutes) || 15) * 60000;
        const now = Date.now();
        const retryMs = waitingForPool && quota.nextResetMs > now
          ? quota.nextResetMs + bufferMs : now + fallbackMs;
        const wakeAt = new Date(retryMs).toISOString();
        const reason = quota?.reason || res.lastError || '额度耗尽，等待恢复后自动续跑当前指令。';
        recordItem({
          waitingForPool, nextRetryAt: wakeAt, lastError: reason,
        });
        this.updatePrecisionWakeFromState();
        this.log(queue.key, 'warn', reason + ' · ' + new Date(wakeAt).toLocaleString('zh-CN') + ' 复查');
        this.emit('notify', {
          title: `等待额度恢复 · ${latestQ.title}`,
          body: `第 #${itemIdx} 条指令已挂起，预计 ${new Date(wakeAt).toLocaleTimeString('zh-CN', { hour12: false })} 自动续跑`,
        });
      } else {
        const reason = canRetryDesktop
          ? `${res.lastError} 已尝试 ${retries + 1} 次，尚未发送。请检查后点「重试」。`
          : res.lastError || `执行异常 (exit ${res.exitCode})`;
        recordItem({
          status: 'failed',
          needsConfirmation: Boolean(res.needsConfirmation),
          lastError: reason,
          lastSummary: '',
        });
        const resultLabel = res.needsConfirmation ? '发送待确认' : '执行失败';
        this.log(queue.key, res.needsConfirmation ? 'warn' : 'error', `第 #${itemIdx} 条指令${resultLabel}（已暂停后续发送）: ${reason}`);
        this.emit('notify', {
          title: `${res.needsConfirmation ? '发送待确认' : '指令异常'} · ${latestQ.title}`,
          body: reason.slice(0, 120),
        });
      }

      this.emitState();
    });
  }

  log(key, level, text) {
    const entry = this.store.appendLog(key, level, text);
    this.emit('log', { key, entry });
  }

  getSummaryStatus() {
    const settings = this.store.getSettings();
    const allQueues = Object.values(this.store.getAllQueues());
    let pendingCount = 0;
    let waitingCount = 0;
    let doneCount = 0;

    for (const q of allQueues) {
      for (const item of q.items) {
        if (item.status === 'queued') pendingCount++;
        else if (['waiting_quota', 'waiting_window', 'waiting_idle', 'waiting_desktop', 'failed'].includes(item.status)) waitingCount++;
        else if (item.status === 'done') doneCount++;
      }
    }

    const runningCount = this.activeRuns.size;
    const modeStatus = this.getModeStatus();

    let mode = 'ready';
    if (!settings.schedulerEnabled) mode = 'paused';
    else if (modeStatus.blocked && (!modeStatus.inPreWorkGuard || this.getModeStatus('antigravity').blocked)) mode = 'protected';
    else if (runningCount > 0) mode = 'running';
    else if (waitingCount > 0 || (pendingCount > 0 && this.quotaSnapshot?.codex && !this.quotaSnapshot.codex.hasQuota)) {
      mode = 'waiting';
    }

    return {
      mode,
      operatingMode: settings.operatingMode || 'workday',
      schedulerEnabled: settings.schedulerEnabled,
      runningCount,
      waitingCount,
      pendingCount,
      doneCount,
      activeRuns: Array.from(this.activeRuns.values()).map((r) => ({
        queueKey: r.queueKey,
        itemId: r.itemId,
      })),
    };
  }

  getSnapshotPayload() {
    const queues = this.store.getAllQueues();
    const sending = this.isSubmittingToDesktop();
    for (const queue of Object.values(queues)) {
      if (sending && usesDesktop(queue) && !queue.paused && !this.hasActiveThread(queue)) {
        queue.waitingForWindow = queue.items.find((entry) => entry.status !== 'done')?.status === 'queued';
      }
      if (queue.executor !== 'antigravity') continue;
      const target = this.activeRuns.get(queue.key) || queue;
      queue.agyQuota = this.getAgyQuota(target);
      queue.agyModeStatus = this.getModeStatus('antigravity', target);
    }
    return {
      settings: this.store.getSettings(),
      pendingWrite: this.store.pendingWrite,
      queues,
      inputHistory: this.store.getInputHistory(),
      codexConversations: this.codexConversations,
      antigravityConversations: this.antigravityConversations,
      modelCatalog: getModelCatalog(),
      quota: this.quotaSnapshot,
      agyUsage: this.agyUsage,
      agyQuota: this.getAgyQuota(),
      agyPingReason: this.binaries.agy ? AGY_PING_REASON : '',
      agyModeStatus: this.getModeStatus('antigravity'),
      quotaLoading: this.quotaLoading,
      binaries: this.binaries,
      modeStatus: this.getModeStatus(),
      pingStatus: this.pinger.getStatusSnapshot(),
      summary: this.getSummaryStatus(),
    };
  }

  emitState() {
    this.emit('state', this.getSnapshotPayload());
  }
}

module.exports = { Scheduler };
