const { app, BrowserWindow, Tray, Menu, ipcMain, dialog, Notification, shell, nativeImage } = require('electron');
const fs = require('fs');
const path = require('path');
const { Store, defaultQuickChips } = require('./store');
const { Scheduler } = require('./scheduler');
const { findCodexConversation, matchesCodexPaste } = require('./conversations');
const { latestConclusion, latestProgress } = require('./codex-rollout');
const { openCodexThread } = require('./codex-desktop');

// Single-Instance Mutex Lock ("竞争锁"): prevents opening multiple EXEs
const version = app.getVersion();
const instanceFile = path.join(app.getPath('userData'), 'running-version');
const gotTheLock = app.requestSingleInstanceLock({ version });
if (!gotTheLock) {
  let runningVersion;
  try { runningVersion = fs.readFileSync(instanceFile, 'utf8'); } catch {}
  if (runningVersion !== version) {
    dialog.showErrorBox(`QuotaPilot v${version} 未启动`, '另一个版本仍在运行。请先右键托盘图标选择「彻底退出」，再启动新版。');
  }
  app.quit();
  process.exit(0);
}

app.setAppUserModelId('com.quotapilot.scheduler');

let mainWindow = null;
let tray = null;
let store = null;
let scheduler = null;
let isQuitting = false;
let currentTrayMode = null;

function assetPath(filename) {
  return path.join(__dirname, '..', '..', 'build', filename);
}

function showMainWindow() {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

app.on('second-instance', (_event, _argv, _cwd, data) => {
  showMainWindow();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('app:notice', {
      type: 'info',
      message: data?.version === version ? `已切换到 QuotaPilot v${version}。` :
        `当前运行的是 v${version}。切换版本请先从托盘彻底退出。`,
    });
  }
});

function formatShortReset(isoStr) {
  if (!isoStr) return '';
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return '';
  const diffSec = Math.max(0, Math.floor((d.getTime() - Date.now()) / 1000));
  const h = Math.floor(diffSec / 3600);
  const m = Math.floor((diffSec % 3600) / 60);
  const timeStr = d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  return `${timeStr}（剩余 ${h > 0 ? `${h}h` : ''}${m}m）`;
}

function updateTray(payload) {
  if (!tray) return;
  const summary = payload.summary;
  const mode = summary.mode || 'ready';

  if (mode !== currentTrayMode) {
    currentTrayMode = mode;
    const iconFile =
      mode === 'running'
        ? 'tray-running.png'
        : mode === 'waiting'
          ? 'tray-waiting.png'
          : mode === 'paused' || mode === 'protected'
            ? 'tray-paused.png'
            : 'tray-ready.png';
    const img = nativeImage.createFromPath(assetPath(iconFile));
    if (!img.isEmpty()) tray.setImage(img);
  }

  const modeName = summary.operatingMode === 'drain' ? '疯狂榨干' : summary.operatingMode === 'workday' ? '工作日模式' : '自由模式';
  let tooltip = `QuotaPilot [${modeName}]`;
  if (mode === 'protected') {
    tooltip = `QuotaPilot [${modeName}] · 工作额度保护中`;
  } else if (mode === 'paused') {
    tooltip = `QuotaPilot [${modeName}] · 已暂停 · 排队 ${summary.pendingCount + summary.waitingCount} 条`;
  } else if (mode === 'running') {
    tooltip = `QuotaPilot [${modeName}] · 执行中 ${summary.runningCount} 条 · 剩余 ${summary.pendingCount + summary.waitingCount} 条`;
  } else if (mode === 'waiting') {
    const resetText = formatShortReset(payload.quota?.codex?.nextResetAt);
    tooltip = `QuotaPilot [${modeName}] · 等额度 ${resetText ? `(${resetText})` : ''} · 待发 ${summary.waitingCount + summary.pendingCount} 条`;
  } else {
    const avail = payload.quota?.codex?.availableCount ?? 0;
    tooltip = `QuotaPilot [${modeName}] · Codex 可用 ${avail} 个 · 队列空闲`;
  }
  tray.setToolTip(tooltip.replace('QuotaPilot', `QuotaPilot v${version}`));

  const menu = Menu.buildFromTemplate([
    { label: '打开 QuotaPilot', click: () => showMainWindow() },
    { type: 'separator' },
    {
      label: summary.schedulerEnabled ? '暂停自动排队发送' : '开启自动排队发送',
      click: () => scheduler.setEnabled(!summary.schedulerEnabled),
    },
    {
      label: '立即停止全部运行中的指令',
      click: () => scheduler.emergencyStopAll(),
    },
    {
      label: '立即刷新 Magpie 额度',
      click: async () => {
        await scheduler.refreshQuota(true);
        await scheduler.tick();
      },
    },
    { type: 'separator' },
    {
      label: '彻底退出',
      click: () => {
        isQuitting = true;
        if (scheduler) scheduler.stop();
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
}

function createTray() {
  const icon = nativeImage.createFromPath(assetPath('tray-ready.png'));
  tray = new Tray(icon);
  tray.setToolTip('QuotaPilot · 正在初始化');
  tray.on('double-click', () => showMainWindow());
  tray.on('click', () => showMainWindow());
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 830,
    minWidth: 1020,
    minHeight: 660,
    title: `QuotaPilot v${version}`,
    icon: assetPath('icon.png'),
    backgroundColor: '#F5F6F8',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  mainWindow.on('close', (event) => {
    if (!isQuitting && store && store.getSettings().minimizeToTray) {
      event.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function scheduleAfterSave(refreshSettings = false) {
  setImmediate(async () => {
    try {
      if (refreshSettings) {
        await scheduler.refreshQuota(true);
        await scheduler.pinger.checkAndPing({ manual: false });
      }
      await scheduler.tick();
    } catch (error) {
      console.error('[Scheduler] 保存后刷新失败', error);
      mainWindow?.webContents.send('app:notice', { message: '已保存，调度刷新失败，请检查日志。' });
    }
  });
}

function registerIpc() {
  ipcMain.handle('app:getState', () => scheduler.getSnapshotPayload());
  ipcMain.handle('drafts:get', () => store.getDrafts());
  // A completed input event must survive even an immediate renderer/app exit.
  ipcMain.on('drafts:write', (event, { name, draft }) => {
    try {
      store.writeDraft(name, draft);
      event.returnValue = true;
    } catch {
      event.returnValue = false;
    }
  });

  ipcMain.handle('quota:refresh', async () => {
    await scheduler.refreshQuota(true);
    await scheduler.tick();
    return scheduler.getSnapshotPayload();
  });

  ipcMain.handle('conv:refresh', async () => {
    await scheduler.refreshConversations();
    return scheduler.getSnapshotPayload();
  });

  ipcMain.handle('codex:open', (_, threadId) => openCodexThread(threadId));
  ipcMain.handle('codex:progress', async (_, threadId, turnId) => {
    try {
      const conversation = await findCodexConversation(threadId);
      if (!conversation?.rolloutPath || conversation.turnId !== turnId) return null;
      return await latestProgress(conversation.rolloutPath, threadId, turnId);
    } catch {
      return null;
    }
  });
  ipcMain.handle('codex:conclusion', async (_, threadId) => {
    try {
      const conversation = await findCodexConversation(threadId);
      if (!conversation?.rolloutPath) return null;
      return await latestConclusion(conversation.rolloutPath, threadId);
    } catch {
      return null;
    }
  });

  ipcMain.handle('quota:togglePin', async (_, { pin, enabled }) => {
    const s = store.getSettings();
    const set = new Set(s.disabledPins || []);
    if (enabled) set.delete(pin);
    else set.add(pin);
    store.updateSettings({ disabledPins: Array.from(set) });
    await scheduler.refreshQuota(true);
    await scheduler.tick();
    return scheduler.getSnapshotPayload();
  });

  ipcMain.handle('scheduler:toggle', async (_, enabled) => {
    await scheduler.setEnabled(Boolean(enabled));
    return scheduler.getSnapshotPayload();
  });

  ipcMain.handle('scheduler:emergencyStop', () => {
    const res = scheduler.emergencyStopAll();
    return { ...res, state: scheduler.getSnapshotPayload() };
  });

  ipcMain.handle('ping:runNow', async () => {
    const res = await scheduler.pinger.checkAndPing({ manual: true });
    return { ...res, state: scheduler.getSnapshotPayload() };
  });

  ipcMain.handle('conv:create', (_, payload) => {
    const created = store.createVirtualConversation(payload);
    scheduler.emitState();
    return created;
  });

  ipcMain.handle('conv:deleteVirtual', (_, key) => {
    if (store.getQueue(key)?.items.some((item) => item.status === 'running')) return false;
    const ok = store.deleteVirtualQueue(key);
    scheduler.emitState();
    return ok;
  });

  ipcMain.handle('queue:update', (_, { key, patch, meta }) => {
    // A stop must reach the executor even if updating queue metadata fails.
    if (patch.paused === true && Object.keys(patch).length === 1 && store.getQueue(key)) {
      scheduler.cancelQueueRun(key);
      return scheduler.getSnapshotPayload();
    }
    if (meta) store.ensureQueue(meta);
    if (patch.paused === false && store.getQueue(key)?.items.some((item) => item.stopState)) {
      return scheduler.getSnapshotPayload();
    }
    const previousWeight = 'weight' in patch ? store.getQueue(key)?.weight : undefined;
    const updated = store.updateQueue(key, patch, 'continuePrompt' in patch ? `loop:${key}` : null);
    if (updated && previousWeight !== undefined && previousWeight !== updated.weight) {
      scheduler.log(key, 'info', `对话权重 · ${previousWeight || '默认'} → ${updated.weight || '默认'}`);
    }
    if (patch.paused === true) scheduler.cancelQueueRun(key);
    scheduler.emitState();
    if (updated && !updated.paused) scheduleAfterSave();
    return scheduler.getSnapshotPayload();
  });

  ipcMain.handle('queue:stopRun', (_, key) => {
    const ok = scheduler.cancelQueueRun(key, 'queued', { retry: true });
    scheduler.emitState();
    return ok;
  });

  ipcMain.handle('item:enqueue', (_, { meta, text, fromComposer }) => {
    if (!text?.trim()) throw new Error('指令不能为空');
    const { queue, item } = store.enqueuePrompt(meta, text, {}, fromComposer);
    scheduler.log(queue.key, 'info', `新增队列指令 #${queue.items.length}: ${text.slice(0, 80)}`);
    scheduler.emitState();
    scheduleAfterSave();
    return { queue, item, state: scheduler.getSnapshotPayload() };
  });

  ipcMain.handle('item:update', (_, { key, itemId, patch }) => {
    const item = store.getQueue(key)?.items.find((entry) => entry.id === itemId);
    if (!item || item.status === 'running' || item.status === 'done' || item.stopState) {
      return { ok: false, error: '任务已开始、已完成或已移除，请复制草稿后检查队列。' };
    }
    const text = patch.text?.trim();
    if (!text) return { ok: false, error: '指令不能为空' };
    const changes = item.text === text ? {} : {
      text, wasInterrupted: false, lastProgress: '', progressAt: null, progressTurnId: null, desktopRetries: 0,
    };
    store.updateItem(key, itemId, changes, `item:${key}:${itemId}`);
    scheduler.emitState();
    scheduleAfterSave();
    return { ok: true, state: scheduler.getSnapshotPayload() };
  });

  ipcMain.handle('item:remove', (_, { key, itemId }) => {
    const q = store.getQueue(key);
    if (q) {
      const target = q.items.find((i) => i.id === itemId);
      if (target && target.status === 'running') {
        return scheduler.getSnapshotPayload();
      }
    }
    if (store.removeItem(key, itemId)) scheduleAfterSave();
    scheduler.emitState();
    return scheduler.getSnapshotPayload();
  });

  ipcMain.handle('item:move', (_, { key, itemId, direction }) => {
    if (store.moveItem(key, itemId, direction)) scheduleAfterSave();
    scheduler.emitState();
    return scheduler.getSnapshotPayload();
  });

  ipcMain.handle('item:retry', async (_, { key, itemId }) => {
    const queue = store.getQueue(key);
    const target = queue?.items.find((entry) => entry.id === itemId);
    if (target?.status !== 'failed' || store.hasItemDraft(key, itemId)) return scheduler.getSnapshotPayload();
    const promptText = scheduler.getPromptText(queue, target);
    let confirmedDraft = null;
    if (queue.executor === 'codex' && target.transport === 'desktop' && !target.turnAccepted &&
        !queue.model && !queue.reasoningEffort && !queue.permissionMode &&
        !queue.paused && store.getSettings().schedulerEnabled &&
        queue.items.find((entry) => entry.status !== 'done') === target &&
        await matchesCodexPaste(queue.threadId, promptText)) {
      const conversation = await findCodexConversation(queue.threadId).catch(() => null);
      if (!conversation?.turnId || !['task_complete', 'turn_aborted'].includes(conversation.turnType) ||
          !(Date.parse(conversation.lastTurnAt) < Date.parse(target.lastAttemptAt || queue.updatedAt))) {
        scheduler.log(key, 'warn', '无法确认粘贴后原对话是否新增了回合，保留草稿。');
        mainWindow.webContents.send('app:notice', { message: '请核对原对话中的最新回合和草稿。' });
        return scheduler.getSnapshotPayload();
      }
      confirmedDraft = {
        key, itemId, attempt: target.attemptCount, promptText,
        threadId: queue.threadId, turnId: conversation.turnId, rolloutPath: conversation.rolloutPath,
      };
    }
    if (confirmedDraft || target.needsConfirmation) {
      const result = await dialog.showMessageBox(mainWindow, {
        type: 'question', buttons: ['取消', '确认发送'], defaultId: 0, cancelId: 0,
        message: confirmedDraft ? '确认原对话还没收到这条指令？' : '已核对原对话，确认需要重新发送这条指令？',
        detail: confirmedDraft ? queue.title + ' 的输入框中已有相同的粘贴内容，将直接发送一次。\n\n' + promptText : '',
      });
      if (result.response !== 1) return scheduler.getSnapshotPayload();
    }
    const current = store.getQueue(key);
    const item = current?.items.find((entry) => entry.id === itemId);
    if (item?.status !== 'failed' || item.attemptCount !== target.attemptCount ||
        item.text !== target.text || current.threadId !== queue.threadId || store.hasItemDraft(key, itemId) ||
        scheduler.getPromptText(current, item) !== promptText || current.paused !== queue.paused ||
        current.model !== queue.model || current.reasoningEffort !== queue.reasoningEffort ||
        current.permissionMode !== queue.permissionMode) return scheduler.getSnapshotPayload();
    store.updateItem(key, itemId, {
      status: 'queued',
      desktopRetries: 0,
      needsConfirmation: false,
      nextRetryAt: null,
      lastError: null,
    });
    scheduler.emitState();
    await scheduler.tick(confirmedDraft);
    return scheduler.getSnapshotPayload();
  });

  ipcMain.handle('item:runNow', async (_, { key, itemId }) => {
    const res = await scheduler.runItemNow(key, itemId);
    return { ...res, state: scheduler.getSnapshotPayload() };
  });

  ipcMain.handle('item:clearDone', (_, key) => {
    store.clearDoneItems(key);
    scheduler.emitState();
    return scheduler.getSnapshotPayload();
  });

  ipcMain.handle('queue:logs', (_, key) => store.readLogs(key, 300));

  ipcMain.handle('chips:defaults', () => defaultQuickChips());

  ipcMain.handle('settings:update', (_, patch) => {
    if (patch.quickChips?.some((chip) => !chip.label?.trim() || !chip.text?.trim())) {
      throw new Error('请填写快捷指令名称和正文');
    }
    store.updateSettings(patch);
    if (Object.keys(patch).some((key) => key !== 'quickChips')) {
      scheduler.refreshBinaries();
      scheduler.scheduleLoop();
      scheduler.enforceModeGuardrailsNow();
      scheduleAfterSave(true);
    }
    scheduler.emitState();
    return scheduler.getSnapshotPayload();
  });

  ipcMain.handle('dialog:pickDirectory', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择项目工作目录',
      properties: ['openDirectory'],
    });
    return res.canceled ? null : res.filePaths[0];
  });

  ipcMain.handle('dialog:pickFile', async (_, title) => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: title || '选择可执行文件',
      properties: ['openFile'],
    });
    return res.canceled ? null : res.filePaths[0];
  });

  ipcMain.handle('shell:openPath', async (_, targetPath) => {
    if (targetPath) await shell.openPath(targetPath);
  });
}

app.whenReady().then(async () => {
  const dataDir = path.join(app.getPath('userData'), 'data');
  store = new Store(dataDir);
  fs.writeFileSync(instanceFile, version);
  app.once('will-quit', () => {
    try { fs.unlinkSync(instanceFile); } catch {}
  });
  scheduler = new Scheduler(store);

  registerIpc();
  createTray();
  createWindow();

  scheduler.on('state', (payload) => {
    updateTray(payload);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('app:state', payload);
    }
  });

  scheduler.on('log', (data) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('queue:log', data);
    }
  });

  scheduler.on('notify', ({ title, body }) => {
    if (store.getSettings().desktopNotifications && Notification.isSupported()) {
      const n = new Notification({ title, body, icon: assetPath('icon.png') });
      n.on('click', () => showMainWindow());
      n.show();
    }
  });

  setInterval(() => {
    if (scheduler) updateTray(scheduler.getSnapshotPayload());
  }, 30000);

  await scheduler.start();
});

app.on('before-quit', () => {
  isQuitting = true;
  if (scheduler) scheduler.stop();
});

app.on('window-all-closed', () => {
  if (!store || !store.getSettings().minimizeToTray) {
    app.quit();
  }
});
