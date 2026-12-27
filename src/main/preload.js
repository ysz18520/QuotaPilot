const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('quotaPilot', {
  version: require('../../package.json').version,
  openCodexThread: (threadId) => ipcRenderer.invoke('codex:open', threadId),
  getCodexProgress: (threadId, turnId) => ipcRenderer.invoke('codex:progress', threadId, turnId),
  getCodexConclusion: (threadId) => ipcRenderer.invoke('codex:conclusion', threadId),
  getState: () => ipcRenderer.invoke('app:getState'),
  getDrafts: () => ipcRenderer.invoke('drafts:get'),
  writeDraft: (name, draft) => ipcRenderer.sendSync('drafts:write', { name, draft }),
  refreshQuota: () => ipcRenderer.invoke('quota:refresh'),
  refreshConversations: () => ipcRenderer.invoke('conv:refresh'),
  toggleAccountPin: (pin, enabled) => ipcRenderer.invoke('quota:togglePin', { pin, enabled }),
  toggleScheduler: (enabled) => ipcRenderer.invoke('scheduler:toggle', enabled),
  emergencyStopAll: () => ipcRenderer.invoke('scheduler:emergencyStop'),
  runPingNow: () => ipcRenderer.invoke('ping:runNow'),

  createConversation: (payload) => ipcRenderer.invoke('conv:create', payload),
  deleteVirtualConversation: (key) => ipcRenderer.invoke('conv:deleteVirtual', key),
  updateQueueSettings: (key, patch, meta) => ipcRenderer.invoke('queue:update', { key, patch, meta }),
  stopQueueRun: (key) => ipcRenderer.invoke('queue:stopRun', key),

  enqueuePrompt: (meta, text, fromComposer) => ipcRenderer.invoke('item:enqueue', { meta, text, fromComposer }),
  updateItem: (key, itemId, patch) => ipcRenderer.invoke('item:update', { key, itemId, patch }),
  removeItem: (key, itemId) => ipcRenderer.invoke('item:remove', { key, itemId }),
  moveItem: (key, itemId, direction) => ipcRenderer.invoke('item:move', { key, itemId, direction }),
  retryItem: (key, itemId) => ipcRenderer.invoke('item:retry', { key, itemId }),
  runItemNow: (key, itemId) => ipcRenderer.invoke('item:runNow', { key, itemId }),
  clearDoneItems: (key) => ipcRenderer.invoke('item:clearDone', key),
  getLogs: (key) => ipcRenderer.invoke('queue:logs', key),

  updateSettings: (patch) => ipcRenderer.invoke('settings:update', patch),
  defaultQuickChips: () => ipcRenderer.invoke('chips:defaults'),
  pickDirectory: () => ipcRenderer.invoke('dialog:pickDirectory'),
  pickFile: (title) => ipcRenderer.invoke('dialog:pickFile', title),
  openPath: (targetPath) => ipcRenderer.invoke('shell:openPath', targetPath),

  onState: (cb) => {
    const listener = (_, data) => cb(data);
    ipcRenderer.on('app:state', listener);
    return () => ipcRenderer.removeListener('app:state', listener);
  },
  onLog: (cb) => {
    const listener = (_, data) => cb(data);
    ipcRenderer.on('queue:log', listener);
    return () => ipcRenderer.removeListener('queue:log', listener);
  },
  onNotice: (cb) => {
    const listener = (_, data) => cb(data);
    ipcRenderer.on('app:notice', listener);
    return () => ipcRenderer.removeListener('app:notice', listener);
  },
});
