const { EventEmitter } = require('events');
const { fetchMagpieSnapshot, checkBinaryAvailable } = require('./magpie');
const { fetchAgyUsageDirect } = require('./agy-usage');
const { executeTask } = require('./executors');
const { evaluateOperatingMode } = require('./modes');
const { WorkdayPinger } = require('./pinger');
const {
  listCodexConversations,
  listAntigravityConversations,
  isConversationExternallyBusy,
} = require('./conversations');

class Scheduler extends EventEmitter {
  constructor(store) {
    super();
    this.store = store;
    this.quotaSnapshot = null;
    this.agyUsage = null;
    this.quotaLoading = false;
    this.binaries = { magpie: false, codex: false, agy: false };

    this.codexConversations = [];
    this.antigravityConversations = [];

    this.pinger = new WorkdayPinger(this);

    // Execution mutex lock per executor: strictly 1 prompt running per executor at a time
    this.activeRuns = new Map();
    this.dispatchLock = false;

    this.pollTimer = null;
    this.guardrailTimer = null;
    this.convRefreshTimer = null;
    this.wakeTimer = null;
    this.started = false;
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

  getModeStatus() {
    return evaluateOperatingMode(this.store.getSettings(), this.quotaSnapshot, Date.now());
  }

  async start() {
    if (this.started) return;
    this.started = true;
    this.refreshBinaries();
    await Promise.all([this.refreshConversations(), this.refreshQuota(true)]);
    this.scheduleLoop();
    this.startGuardrailWatcher();
    this.convRefreshTimer = setInterval(() => this.refreshConversations(), 10000);
    await this.pinger.checkAndPing({ manual: false });
    await this.tick();
  }

  stop() {
    this.started = false;
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.guardrailTimer) clearInterval(this.guardrailTimer);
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
        if (Object.keys(patch).length > 0) {
          this.store.updateQueue(c.key, patch);
        }
      }
    }

    this.emitState();
  }

  scheduleLoop() {
    if (this.pollTimer) clearInterval(this.pollTimer);
    const s = this.store.getSettings();
    // In Turbo Drain mode poll faster (25s) so quota recovery is caught immediately
    const baseSec = s.operatingMode === 'drain' ? Math.min(25, Number(s.pollIntervalSeconds) || 60) : Number(s.pollIntervalSeconds) || 60;
    const intervalMs = Math.max(15, baseSec) * 1000;
    this.pollTimer = setInterval(async () => {
      await this.refreshQuota(false);
      await this.pinger.checkAndPing({ manual: false });
      await this.tick();
    }, intervalMs);
  }

  startGuardrailWatcher() {
    if (this.guardrailTimer) clearInterval(this.guardrailTimer);
    this.guardrailTimer = setInterval(async () => {
      this.enforceModeGuardrailsNow();
      await this.pinger.checkAndPing({ manual: false });
    }, 5000);
  }

  enforceModeGuardrailsNow() {
    const modeStatus = this.getModeStatus();

    // Auto-exit Turbo Drain mode the exact moment cutoff time passes!
    if (modeStatus.mode === 'drain' && modeStatus.drainExpired) {
      const s = this.store.getSettings();
      const afterAction = s.drainMode?.afterAction || 'workday';
      let stoppedCount = 0;

      for (const run of this.activeRuns.values()) {
        if (run.stoppingForGuardrail) continue;
        run.stoppingForGuardrail = true;
        run.targetStatus = 'waiting_window';
        run.stopReason = modeStatus.reason;
        this.log(run.queueKey, 'warn', `[疯狂榨干模式到期] ${modeStatus.reason} — 立即终止任务并保住新重置额度`);
        run.handle.cancel();
        stoppedCount++;
      }

      if (afterAction === 'pause') {
        this.store.updateSettings({
          operatingMode: 'workday',
          schedulerEnabled: false,
          drainMode: { ...s.drainMode, cutoffAt: null },
        });
      } else {
        this.store.updateSettings({
          operatingMode: 'workday',
          drainMode: { ...s.drainMode, cutoffAt: null },
        });
      }

      this.scheduleLoop();
      this.emit('notify', {
        title: '疯狂榨干模式已准时结束',
        body: `已到达截止时间，停止 ${stoppedCount} 条任务并自动切回${afterAction === 'pause' ? '暂停状态' : '工作日模式'}，为您保住新重置额度！`,
      });
      this.emitState();
      return true;
    }

    if (!modeStatus.blocked) return false;

    if (modeStatus.forceKillOnStop && this.activeRuns.size > 0) {
      let stoppedCount = 0;
      for (const run of this.activeRuns.values()) {
        if (run.stoppingForGuardrail) continue;
        run.stoppingForGuardrail = true;
        run.targetStatus = 'waiting_window';
        run.stopReason = modeStatus.reason;
        this.log(run.queueKey, 'warn', `[保护机制触发] ${modeStatus.reason} — 已立即停止当前指令并退回队首`);
        run.handle.cancel();
        stoppedCount++;
      }
      if (stoppedCount > 0) {
        this.emit('notify', {
          title: '工作额度保护已触发',
          body: `${modeStatus.reason}（已自动停止 ${stoppedCount} 条正在执行的指令）`,
        });
      }
    }
    return true;
  }

  emergencyStopAll() {
    this.store.updateSettings({ schedulerEnabled: false });
    let stoppedCount = 0;
    for (const run of this.activeRuns.values()) {
      run.targetStatus = 'queued';
      run.stopReason = '用户点击一键急停，已退回队首并暂停调度';
      this.log(run.queueKey, 'warn', '已触发一键急停，正在终止进程');
      run.handle.cancel();
      stoppedCount++;
    }
    this.emitState();
    return { stoppedCount };
  }

  cancelQueueRun(queueKey, targetStatus = 'queued', { pauseQueue = true } = {}) {
    const q = this.store.getQueue(queueKey);
    if (!q) return false;

    if (pauseQueue && !q.paused) {
      this.store.updateQueue(queueKey, { paused: true });
    }

    const run = this.activeRuns.get(q.executor);
    if (run && run.queueKey === queueKey) {
      run.targetStatus = targetStatus;
      run.stopReason = pauseQueue ? '已手动停止当前指令，队列已暂停' : '已手动停止当前指令';
      const current = this.store.getQueue(queueKey);
      const runningItem = current?.items.find((item) => item.id === run.itemId);
      if (runningItem?.status === 'running') {
        this.store.updateItem(queueKey, run.itemId, {
          status: targetStatus,
          lastError: run.stopReason,
        });
      }
      run.handle.cancel();
      this.emitState();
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
    const delay = Math.max(1500, targetMs - Date.now());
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
    if (this.quotaLoading) return this.quotaSnapshot;
    const settings = this.store.getSettings();
    this.refreshBinaries();

    if (!force && this.quotaSnapshot && this.quotaSnapshot.fetchedAt) {
      const age = Date.now() - Date.parse(this.quotaSnapshot.fetchedAt);
      if (age < 15000) return this.quotaSnapshot;
    }

    this.quotaLoading = true;
    this.emitState();

    try {
      const [magpieSnap, agySnap] = await Promise.all([
        fetchMagpieSnapshot(settings),
        fetchAgyUsageDirect(settings),
      ]);
      this.quotaSnapshot = magpieSnap;
      this.agyUsage = agySnap;
      this.updatePrecisionWakeFromState();
    } catch (err) {
      this.agyUsage = await fetchAgyUsageDirect(settings).catch(() => this.agyUsage);
      if (this.quotaSnapshot) {
        this.quotaSnapshot = { ...this.quotaSnapshot, error: err.message };
      } else {
        this.quotaSnapshot = {
          fetchedAt: new Date().toISOString(),
          error: err.message,
          codex: {
            totalAccounts: 0,
            activeCount: 0,
            availableCount: 0,
            hasQuota: false,
            weeklyReservePercent: 0,
            nextResetAt: null,
            nextResetMs: null,
            nextResetAccount: null,
            accounts: [],
          },
          otherProviders: [],
        };
      }
    } finally {
      this.quotaLoading = false;
      this.emitState();
    }

    return this.quotaSnapshot;
  }

  updatePrecisionWakeFromState() {
    const settings = this.store.getSettings();
    const modeStatus = this.getModeStatus();
    const bufferMs = (modeStatus.effectiveResetBufferSeconds || 30) * 1000;
    const now = Date.now();
    const candidates = [];

    if (modeStatus.nextTransitionMs && modeStatus.nextTransitionMs > now) {
      candidates.push(modeStatus.nextTransitionMs + 1000);
    }

    const nextPingMs = this.pinger.getNextPingWakeMs(settings, this.quotaSnapshot, now);
    if (nextPingMs && nextPingMs > now) {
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

    if (candidates.length > 0) {
      this.schedulePrecisionWake(Math.min(...candidates));
    }
  }

  getHeadActionableItem(queue) {
    if (!queue || queue.paused) return null;
    const head = queue.items.find((i) => i.status !== 'done');
    if (head) {
      if (head.status === 'failed' || head.status === 'running') return null;
      if (head.nextRetryAt) {
        const ms = Date.parse(head.nextRetryAt);
        if (Number.isFinite(ms) && ms > Date.now()) return null;
      }
      return head;
    }

    if (queue.continuousMode && (queue.maxAutoRounds === 0 || (queue.autoRoundsDone || 0) < queue.maxAutoRounds)) {
      const s = this.store.getSettings();
      const prompt = queue.continuePrompt || s.defaultContinuePrompt || '继续推进下一个优化版本并记录结果。';
      const { item } = this.store.enqueuePrompt(queue, prompt, { isAutoLoop: true });
      this.log(queue.key, 'info', `队列指令已全部发完，自动生成第 ${(queue.autoRoundsDone || 0) + 1} 轮持续迭代指令`);
      return item;
    }

    return null;
  }

  findNextDispatchTarget(executor) {
    const allQueues = Object.values(this.store.getAllQueues()).filter((q) => q.executor === executor && !q.paused);
    const candidates = [];

    for (const q of allQueues) {
      const item = this.getHeadActionableItem(q);
      if (item) candidates.push({ queue: q, item });
    }

    if (candidates.length === 0) return null;

    candidates.sort((a, b) => {
      const aInt = a.item.wasInterrupted ? 0 : 1;
      const bInt = b.item.wasInterrupted ? 0 : 1;
      if (aInt !== bInt) return aInt - bInt;
      return Date.parse(a.item.createdAt) - Date.parse(b.item.createdAt);
    });

    return candidates[0];
  }

  async tick() {
    if (this.dispatchLock) return;
    const settings = this.store.getSettings();
    if (!settings.schedulerEnabled) {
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
      await this.tryDispatchExecutor('codex');
      await this.tryDispatchExecutor('antigravity');
      this.updatePrecisionWakeFromState();
    } finally {
      this.dispatchLock = false;
      this.emitState();
    }
  }

  async tryDispatchExecutor(executor) {
    if (this.activeRuns.has(executor)) return;
    const target = this.findNextDispatchTarget(executor);
    if (!target) return;

    const { queue, item } = target;
    const modeStatus = this.getModeStatus();

    if (executor === 'codex') {
      const snap = await this.refreshQuota(false);
      if (!snap || snap.error || !snap.codex) return;

      // Re-evaluate mode AFTER fresh quota snapshot (critical for Workday 5h smart pre-work check!)
      const freshMode = this.getModeStatus();
      if (freshMode.blocked) {
        this.store.updateItem(queue.key, item.id, {
          status: 'waiting_window',
          nextRetryAt: freshMode.nextTransitionAt || null,
          lastError: freshMode.reason,
        });
        return;
      }

      if (!snap.codex.hasQuota) {
        const bufferMs = (freshMode.effectiveResetBufferSeconds || 30) * 1000;
        const wakeAt = snap.codex.nextResetMs
          ? new Date(Math.max(Date.now() + 15000, snap.codex.nextResetMs + bufferMs)).toISOString()
          : new Date(Date.now() + 5 * 60 * 1000).toISOString();

        if (item.status !== 'waiting_quota' || item.nextRetryAt !== wakeAt) {
          const reason =
            snap.codex.activeCount === 0
              ? '未检测到可用的付费 Codex 账号（Free 账号已忽略）'
              : `所有付费 Codex 账号冷却中，等 ${snap.codex.nextResetAccount || '最早账号'} 恢复后自动发出`;
          this.store.updateItem(queue.key, item.id, {
            status: 'waiting_quota',
            nextRetryAt: wakeAt,
            lastError: reason,
          });
          this.log(
            queue.key,
            'warn',
            `${reason} · 预计 ${new Date(wakeAt).toLocaleTimeString('zh-CN', { hour12: false })} 自动发出`
          );
        }
        return;
      }
    } else {
      if (modeStatus.blocked) return;
      this.refreshBinaries();
      if (!this.binaries.agy) {
        this.store.updateItem(queue.key, item.id, {
          status: 'failed',
          lastError: '未检测到 Antigravity CLI (agy.exe)，请先到「设置与接入」安装并登录',
        });
        this.log(queue.key, 'error', '未检测到 agy.exe，无法向 Antigravity 发送指令');
        return;
      }
    }

    if (queue.threadId) {
      const busy = await isConversationExternallyBusy(executor, queue.threadId, queue.rolloutPath);
      if (busy) {
        const retryAt = new Date(Date.now() + 12000).toISOString();
        this.store.updateItem(queue.key, item.id, {
          status: 'waiting_idle',
          nextRetryAt: retryAt,
          lastError: '检测到桌面端该对话框正在生成回复，严格排队等待其完成后再发送（绝不插队）',
        });
        this.log(queue.key, 'info', '检测到桌面端当前对话仍在运行，12 秒后再检测状态...');
        return;
      }
    }

    this.startItemRun(queue, item);
  }

  runItemNow(queueKey, itemId) {
    const q = this.store.getQueue(queueKey);
    if (!q) return { ok: false, error: '对话队列不存在' };
    if (this.activeRuns.has(q.executor)) {
      return { ok: false, error: `${q.executor === 'codex' ? 'Codex' : 'Antigravity'} 当前已有指令正在执行，请等它完成` };
    }
    const item = q.items.find((i) => i.id === itemId);
    if (!item) return { ok: false, error: '排队指令不存在' };

    if (q.paused) this.store.updateQueue(queueKey, { paused: false });
    this.store.updateItem(queueKey, itemId, { status: 'queued', nextRetryAt: null, lastError: null });
    const refreshedQueue = this.store.getQueue(queueKey);
    this.startItemRun(refreshedQueue, refreshedQueue.items.find((i) => i.id === itemId));
    return { ok: true };
  }

  startItemRun(queue, item, { useForkSession = false } = {}) {
    const settings = this.store.getSettings();
    const useResumeSession = Boolean(queue.threadId) && !useForkSession;
    const promptText =
      item.wasInterrupted && (useResumeSession || useForkSession)
        ? settings.resumePrompt || '继续，额度已恢复，请接着完成上面未完成的工作。'
        : item.text;

    const itemIdx = queue.items.findIndex((i) => i.id === item.id) + 1;
    const turnLabel = useForkSession
      ? `分叉续跑第 #${itemIdx} 条指令 · 保留完整上下文「${queue.title}」`
      : item.wasInterrupted
        ? `续跑第 #${itemIdx} 条指令 · 对话「${queue.title}」`
        : `发送第 #${itemIdx} 条排队指令 · 对话「${queue.title}」`;

    this.store.updateItem(queue.key, item.id, {
      status: 'running',
      attemptCount: useForkSession ? item.attemptCount || 1 : (item.attemptCount || 0) + 1,
      startedAt: item.startedAt || new Date().toISOString(),
      nextRetryAt: null,
      lastError: null,
    });

    this.log(queue.key, 'info', turnLabel);

    const runRecord = {
      queueKey: queue.key,
      itemId: item.id,
      targetStatus: 'queued',
      stopReason: null,
      stoppingForGuardrail: false,
      handle: null,
    };

    const taskShim = {
      executor: queue.executor,
      workDir: queue.workDir,
      sessionId: queue.threadId,
      rolloutPath: queue.rolloutPath,
      model: queue.model,
      reasoningEffort: queue.reasoningEffort,
      permissionMode: queue.permissionMode,
    };

    const handle = executeTask({
      task: taskShim,
      settings,
      useResumeSession,
      useForkSession,
      promptText,
      turnLabel,
      onLog: (level, text) => this.log(queue.key, level, text),
      onSessionId: (sid) => {
        const curQ = this.store.getQueue(queue.key);
        if (curQ && (!curQ.threadId || useForkSession)) {
          this.store.updateQueue(queue.key, { threadId: sid, ...(useForkSession ? { rolloutPath: '' } : {}) });
          this.emitState();
        }
      },
      onAssistantMessage: (msg) => {
        this.store.updateItem(queue.key, item.id, { lastSummary: msg.slice(-400) });
      },
    });

    runRecord.handle = handle;
    this.activeRuns.set(queue.executor, runRecord);
    this.emitState();

    handle.promise.then(async (res) => {
      this.activeRuns.delete(queue.executor);
      const latestQ = this.store.getQueue(queue.key);
      const latestItem = latestQ?.items.find((i) => i.id === item.id);
      if (!latestQ || !latestItem) {
        this.emitState();
        return;
      }

      if (res.sessionId && (!latestQ.threadId || useForkSession)) {
        this.store.updateQueue(queue.key, { threadId: res.sessionId, ...(useForkSession ? { rolloutPath: '' } : {}) });
      }

      // Handle Codex Desktop active-writer lock seamlessly via official `codex exec fork`!
      if (!res.ok && !res.cancelled && res.writerConflict && latestQ.executor === 'codex' && !useForkSession) {
        const curSettings = this.store.getSettings();
        if (curSettings.autoForkOnWriterConflict !== false) {
          this.log(
            queue.key,
            'warn',
            '检测到 Codex 桌面端正占用原对话写入锁，已自动通过 codex exec fork 保留完整上下文分叉续跑（新分支对话会直接出现在 Codex 侧边栏）'
          );
          this.emitState();
          this.startItemRun(latestQ, latestItem, { useForkSession: true });
          return;
        }
        this.store.updateItem(queue.key, item.id, {
          status: 'failed',
          lastError: '该对话正被 Codex 桌面端占用写入锁（请关闭 Codex 桌面端，或在右上角⚙开启「被占用时自动分叉续跑」）',
        });
        this.log(queue.key, 'error', '原对话被 Codex 桌面端锁定，未开启自动分叉');
        this.emitState();
        return;
      }

      if (res.cancelled) {
        const finalStatus = runRecord.targetStatus || 'queued';
        this.store.updateItem(queue.key, item.id, {
          status: finalStatus,
          wasInterrupted: Boolean(res.sessionId || latestQ.threadId),
          lastError: runRecord.stopReason || '已停止，保留在队首等待下次继续',
        });
        this.log(queue.key, 'warn', runRecord.stopReason || '当前指令已停止');
        this.emitState();
        return;
      }

      if (res.ok) {
        this.store.updateItem(queue.key, item.id, {
          status: 'done',
          wasInterrupted: false,
          finishedAt: new Date().toISOString(),
          lastError: null,
          lastSummary: res.lastMessage || latestItem.lastSummary,
        });
        if (latestItem.isAutoLoop) {
          this.store.updateQueue(queue.key, { autoRoundsDone: (latestQ.autoRoundsDone || 0) + 1 });
        }
        this.log(queue.key, 'success', `第 #${itemIdx} 条指令已执行完毕，准备检查下一条排队指令`);
        await this.refreshConversations();

        const refreshedQ = this.store.getQueue(queue.key);
        const remainingQueued = refreshedQ.items.filter((i) => i.status !== 'done').length;
        if (remainingQueued === 0 && !refreshedQ.continuousMode) {
          this.emit('notify', {
            title: `对话排队已全部跑完 · ${refreshedQ.title}`,
            body: '你现在可以打开客户端直接验收全部结果。',
          });
        }
      } else if (res.quotaExhausted) {
        const pauseCount = (latestItem.quotaPauseCount || 0) + 1;
        let wakeAt = null;
        const modeStatus = this.getModeStatus();
        if (latestQ.executor === 'codex') {
          const fresh = await this.refreshQuota(true);
          const bufferMs = (modeStatus.effectiveResetBufferSeconds || 30) * 1000;
          if (fresh?.codex && !fresh.codex.hasQuota && fresh.codex.nextResetMs) {
            wakeAt = new Date(Math.max(Date.now() + 15000, fresh.codex.nextResetMs + bufferMs)).toISOString();
          } else {
            wakeAt = new Date(Date.now() + 30 * 1000).toISOString();
          }
        } else {
          const mins = Math.max(1, Number(this.store.getSettings().antigravityCooldownMinutes) || 15);
          wakeAt = new Date(Date.now() + mins * 60 * 1000).toISOString();
        }

        this.store.updateItem(queue.key, item.id, {
          status: 'waiting_quota',
          wasInterrupted: Boolean(res.sessionId || latestQ.threadId),
          quotaPauseCount: pauseCount,
          nextRetryAt: wakeAt,
          lastError: res.lastError || '额度耗尽，等待恢复后自动续跑当前指令（不会跳发下一条）',
        });
        this.log(
          queue.key,
          'warn',
          `第 #${itemIdx} 条指令因额度耗尽暂停，预计 ${new Date(wakeAt).toLocaleTimeString('zh-CN', { hour12: false })} 自动续跑`
        );
        this.emit('notify', {
          title: `等待额度恢复 · ${latestQ.title}`,
          body: `第 #${itemIdx} 条指令已挂起，预计 ${new Date(wakeAt).toLocaleTimeString('zh-CN', { hour12: false })} 自动续跑`,
        });
      } else {
        this.store.updateItem(queue.key, item.id, {
          status: 'failed',
          lastError: res.lastError || `执行异常 (exit ${res.exitCode})`,
          lastSummary: res.lastMessage || latestItem.lastSummary,
        });
        this.log(queue.key, 'error', `第 #${itemIdx} 条指令执行失败（已暂停后续发送）: ${res.lastError}`);
        this.emit('notify', {
          title: `指令异常 · ${latestQ.title}`,
          body: (res.lastError || '已暂停后续指令发送，请查看日志').slice(0, 120),
        });
      }

      this.emitState();
      setTimeout(() => this.tick(), 2000);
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
        else if (['waiting_quota', 'waiting_window', 'waiting_idle'].includes(item.status)) waitingCount++;
        else if (item.status === 'done') doneCount++;
      }
    }

    const runningCount = this.activeRuns.size;
    const modeStatus = this.getModeStatus();

    let mode = 'ready';
    if (!settings.schedulerEnabled) mode = 'paused';
    else if (modeStatus.blocked) mode = 'protected';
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
    return {
      settings: this.store.getSettings(),
      queues: this.store.getAllQueues(),
      inputHistory: this.store.getInputHistory(),
      codexConversations: this.codexConversations,
      antigravityConversations: this.antigravityConversations,
      quota: this.quotaSnapshot,
      agyUsage: this.agyUsage,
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
