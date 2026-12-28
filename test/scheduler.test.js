const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { Store } = require('../src/main/store');
const { Scheduler } = require('../src/main/scheduler');
const { monitorRollout, reconnectRollout } = require('../src/main/codex-rollout');
const { matchesCodexPaste } = require('../src/main/conversations');
const { codexActivityFromCsv } = require('../src/main/magpie');
const { normalizeAgyUsageJson } = require('../src/main/agy-usage');

function setup(t, executor = 'codex') {
  const output = path.resolve(__dirname, '../dist');
  fs.mkdirSync(output, { recursive: true });
  const dir = fs.mkdtempSync(path.join(output, 'test-'));
  t.after(() => {
    assert.equal(path.dirname(dir), output);
    fs.rmSync(dir, { recursive: true });
  });
  const store = new Store(dir);
  store.updateSettings({
    operatingMode: 'drain',
    drainMode: { cutoffAt: new Date(Date.now() + 3600000).toISOString() },
    agyPath: process.execPath,
  });
  const key = executor + ':original';
  const rolloutPath = path.join(dir, 'rollout-original.jsonl');
  function append(type, fields = {}) {
    const payload = { type, turn_id: 'turn', ...fields };
    fs.appendFileSync(rolloutPath, JSON.stringify({ type: 'event_msg', payload }) + '\n');
  }
  fs.writeFileSync(rolloutPath, JSON.stringify({ type: 'session_meta', payload: { id: 'original' } }) + '\n');
  const { item } = store.enqueuePrompt({ key, executor, threadId: 'original', rolloutPath }, 'test prompt');
  const scheduler = new Scheduler(store);
  scheduler.quotaSnapshot = { codex: { hasQuota: true, activeCount: 1 } };
  scheduler.refreshQuota = async () => scheduler.quotaSnapshot;
  scheduler.schedulePrecisionWake = () => {};
  const sends = [];
  scheduler.startItemRun = (queue, head) => {
    sends.push([queue.threadId, head.id]);
    store.updateItem(queue.key, head.id, { status: 'running' });
  };
  const runNow = () => scheduler.runItemNow(key, item.id);
  const head = () => store.getQueue(key).items[0];
  return { scheduler, store, key, item, runNow, head, sends, append, rolloutPath };
}

test('manual send checks quota and waits for the original conversation', async (t) => {
  const { scheduler, runNow, head, sends, append, item } = setup(t);
  scheduler.quotaSnapshot.codex.hasQuota = false;
  assert.equal((await runNow()).ok, false);
  assert.equal(head().status, 'waiting_quota');
  scheduler.quotaSnapshot.codex.hasQuota = true;
  append('task_started');
  assert.equal((await runNow()).ok, false);
  assert.equal(head().status, 'waiting_idle');
  assert.equal(head().attemptCount, 0);
  assert.deepEqual(sends, []);
  append('task_complete', { last_agent_message: 'finished' });
  assert.equal((await runNow()).ok, true);
  assert.deepEqual(sends, [['original', item.id]]);
});

test('an emergency stop invalidates a manual send during the quota check', async (t) => {
  const { scheduler, runNow, sends } = setup(t);
  await scheduler.setEnabled(false);
  const pending = runNow();
  scheduler.emergencyStopAll();
  assert.equal((await pending).ok, false);
  assert.deepEqual(sends, []);
});

test('double click and a concurrent automatic tick start only one send', async (t) => {
  const { scheduler, runNow, sends, item } = setup(t);
  await Promise.all([runNow(), runNow(), scheduler.tick()]);
  assert.deepEqual(sends, [['original', item.id]]);
});

test('recovered quota dispatches another thread while the first is still running', async (t) => {
  const { scheduler, store, key, item, sends } = setup(t);
  store.updateItem(key, item.id, {
    status: 'waiting_quota', waitingForPool: true,
    nextRetryAt: new Date(Date.now() + 60000).toISOString(),
  });
  scheduler.activeRuns.set('codex:other', { queueKey: 'codex:other', executor: 'codex', threadId: 'other' });
  await scheduler.tick();
  assert.deepEqual(sends, [['original', item.id]]);
});

test('an upgrade rechecks old executor waits immediately and leaves unrelated waits intact', (t) => {
  const { store, key, item } = setup(t);
  const other = addConversation(store, 'second');
  const retry = new Date(Date.now() + 3600000).toISOString();
  store.updateItem(key, item.id, {
    status: 'waiting_idle', waitingForExecutor: true, nextRetryAt: retry, lastError: '旧版等待',
  });
  store.updateItem(other.queue.key, other.item.id, { status: 'waiting_idle', nextRetryAt: retry });
  const fresh = new Store(store.dataDir);
  const head = fresh.getQueue(key).items[0];
  assert.equal(head.status, 'queued');
  assert.equal(head.lastError, null);
  assert.equal(head.nextRetryAt, null);
  assert.equal(fresh.getQueue(other.queue.key).items[0].nextRetryAt, retry);
});

function addConversation(store, name, extra = {}) {
  const key = 'codex:' + name;
  const rolloutPath = path.join(store.dataDir, 'rollout-' + name + '.jsonl');
  fs.writeFileSync(rolloutPath, JSON.stringify({ type: 'session_meta', payload: { id: name } }) + '\n');
  return store.enqueuePrompt({ key, executor: 'codex', title: name, threadId: name, rolloutPath }, name, extra);
}

test('same-weight heads follow original enqueue order, including a resumed head and same-millisecond ties', async (t) => {
  const { scheduler, store, key, item, sends } = setup(t);
  const other = addConversation(store, 'second', { wasInterrupted: true, createdAt: item.createdAt });
  assert.equal(store.getQueue(key).weight, 0);
  assert.equal((await scheduler.runItemNow(other.queue.key, other.item.id)).ok, false);
  await scheduler.tick();
  assert.deepEqual(sends, [['original', item.id], ['second', other.item.id]]);
  await scheduler.tick();
  assert.equal(sends.length, 2);
  assert.equal(scheduler.getPromptText(other.queue, other.item), store.getSettings().resumePrompt);
});

test('weight persists across restart, overrides age and respects the order within one conversation', async (t) => {
  const { scheduler, store, key, item, sends } = setup(t);
  const other = addConversation(store, 'second');
  const last = store.enqueuePrompt(other.queue, 'moved up');
  store.moveItem(other.queue.key, last.item.id, 'up');
  assert.equal(store.updateQueue(key, { weight: -1 }).weight, 0);
  assert.equal(store.updateQueue(other.queue.key, { weight: 15 }).weight, 9);
  const reloaded = new Store(store.dataDir);
  assert.equal(reloaded.getQueue(other.queue.key).weight, 9);
  assert.equal(reloaded.getQueue(key).weight, 0);
  await scheduler.tick();
  assert.deepEqual(sends, [['second', last.item.id], ['original', item.id]]);
  assert.equal(store.getQueue(other.queue.key).items[1].status, 'queued');
});

test('priority changes during quota lookup reselect the winner once, without preempting a running turn', async (t) => {
  const { scheduler, store, key, item, sends } = setup(t);
  const other = addConversation(store, 'second');
  let release;
  const checking = new Promise((resolve) => { release = resolve; });
  scheduler.refreshQuota = async () => { await checking; return scheduler.quotaSnapshot; };
  const tick = scheduler.tick();
  store.updateQueue(other.queue.key, { weight: 8 });
  await scheduler.tick();
  release();
  await tick;
  assert.deepEqual(sends, [['second', other.item.id], ['original', item.id]]);
  store.updateQueue(key, { weight: 9 });
  await scheduler.tick();
  assert.equal(sends.length, 2);
});

test('long manual turns only block their own head, even at highest weight', async (t) => {
  const { scheduler, store, key, item, sends, append, head, rolloutPath } = setup(t);
  const other = addConversation(store, 'other');
  store.updateQueue(key, { weight: 9 });
  append('task_started');
  const then = new Date(Date.now() - 3600000);
  fs.utimesSync(rolloutPath, then, then);
  await scheduler.tick();
  await scheduler.tick();
  assert.deepEqual(sends, [['other', other.item.id]]);
  assert.equal(head().status, 'waiting_idle');
  assert.equal(head().attemptCount, 0);
  assert.match(head().lastError, /原对话/);
  assert.equal(store.readLogs(key).length, 1);
  append('task_complete', { last_agent_message: 'finished' });
  store.updateItem(key, item.id, { nextRetryAt: null });
  await scheduler.tick();
  assert.deepEqual(sends[1], ['original', item.id]);
});

test('a new round can start while another unlimited loop is running, and deletion still ends the loop', async (t) => {
  const { scheduler, store, key, item, sends } = setup(t);
  const other = addConversation(store, 'second');
  for (const entry of [key, other.queue.key]) {
    store.updateQueue(entry, { continuousMode: true, maxAutoRounds: 0, continuePrompt: 'repeat' });
  }
  await scheduler.tick();
  assert.deepEqual(sends, [['original', item.id], ['second', other.item.id]]);
  store.updateItem(key, item.id, { status: 'done' });
  await scheduler.tick();
  const loop = store.getQueue(key).items.at(-1);
  assert.equal(loop.isAutoLoop, true);
  assert.deepEqual(sends[2], ['original', loop.id]);
  assert.equal(store.getQueue(other.queue.key).items[0].status, 'running');
  store.updateItem(key, loop.id, { status: 'queued' });
  store.removeItem(key, loop.id);
  await scheduler.tick();
  assert.equal(store.getQueue(key).continuousMode, false);
  assert.equal(store.getQueue(key).continuePrompt, 'repeat');
  assert.equal(sends.length, 3);
});

test('a confirmed draft belongs to just one dispatch of the exact queue item', async (t) => {
  const { scheduler, store, key, item, head } = setup(t);
  const received = [];
  scheduler.startItemRun = (queue, current, draft) => received.push(draft);
  const approval = { key, itemId: item.id, attempt: 0 };
  await scheduler.tick({ ...approval, key: 'codex:another' });
  await scheduler.tick({ ...approval, itemId: 'another' });
  await scheduler.tick({ ...approval, attempt: 1 });
  await scheduler.tick(approval);
  await scheduler.tick();
  assert.deepEqual(received, [undefined, undefined, undefined, approval, undefined]);
  scheduler.quotaSnapshot.codex.hasQuota = false;
  await scheduler.tick(approval);
  assert.equal(head().status, 'waiting_quota');
  scheduler.quotaSnapshot.codex.hasQuota = true;
  await scheduler.tick();
  assert.equal(received.length, 6);
  assert.equal(received.at(-1), undefined);
  assert.equal(JSON.stringify(store.getQueue(key)).includes('confirmedDraft'), false);
});

test('draft matching rejects edits, attachments, ambiguity and other conversations', async (t) => {
  const { DatabaseSync } = require('node:sqlite');
  const { rolloutPath } = setup(t);
  const home = path.dirname(rolloutPath);
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
  });
  const db = new DatabaseSync(path.join(home, '.codex-global-state.sqlite'));
  const part = { type: 'text', text: '继续', marks: [{ type: 'literalPaste' }] };
  const doc = { type: 'doc', content: [{ type: 'paragraph', content: [part] }] };
  const draft = { prompt: { document: doc }, pullRequestChecks: [] };
  const key = 'composer-prompt-drafts-v2';
  try {
    db.exec('CREATE TABLE settings (key TEXT, value TEXT)');
    const save = (value) => db.prepare('INSERT INTO settings VALUES (?, ?)').run(key, JSON.stringify({ 'local:original': value }));
    save(draft);
    assert.equal(await matchesCodexPaste('original', '继续'), true);
    assert.equal(await matchesCodexPaste('other', '继续'), false);
    assert.equal(await matchesCodexPaste('original', '继续！'), false);
    save(draft);
    assert.equal(await matchesCodexPaste('original', '继续'), false);
    db.exec('DELETE FROM settings');
    save({ ...draft, attachments: ['extra'] });
    assert.equal(await matchesCodexPaste('original', '继续'), false);
    db.exec('DELETE FROM settings');
    part.marks = [];
    save(draft);
    assert.equal(await matchesCodexPaste('original', '继续'), false);
  } finally {
    db.close();
  }
});

test('Antigravity uses the selected quota group for both display and dispatch', async (t) => {
  const { scheduler, store, runNow, key, head, sends } = setup(t, 'antigravity');
  scheduler.agyUsage = normalizeAgyUsageJson({ groups: [
    { name: 'Gemini', buckets: [{ name: '5 hours', remaining_fraction: 0.5 }] },
    { name: 'Claude / GPT', buckets: [{ name: '5 hours', remaining_fraction: 0 }] },
  ] });
  store.updateQueue(key, { model: 'claude-sonnet-5-5' });
  const state = scheduler.getSnapshotPayload();
  assert.equal(state.agyQuota.hasQuota, true);
  assert.equal(state.queues[key].agyQuota.hasQuota, false);
  assert.equal((await runNow()).ok, false);
  assert.equal(head().status, 'waiting_quota');
  assert.deepEqual(sends, []);
});

test('a restarted scheduler reattaches to a matching desktop receipt with no new attempt or message', async (t) => {
  const { store, key, item, append, rolloutPath } = setup(t);
  append('task_started');
  append('user_message', { message: item.text });
  append('agent_message', { phase: 'commentary', message: 'working' });
  append('user_message', { message: 'later instructions' });
  fs.appendFileSync(rolloutPath, JSON.stringify({ type: 'tool_output', value: '汉'.repeat(110000) }) + '\n');
  const before = fs.statSync(rolloutPath).size;
  store.updateItem(key, item.id, {
    status: 'running', transport: 'desktop', turnAccepted: true, turnId: 'turn', attemptCount: 3,
  });
  const reloaded = new Store(store.dataDir);
  const scheduler = new Scheduler(reloaded);
  scheduler.refreshBinaries = () => {};
  scheduler.refreshConversations = async () => {};
  scheduler.refreshQuota = async () => {};
  scheduler.pinger.checkAndPing = async () => {};
  t.after(() => scheduler.stop());
  await scheduler.start();
  const run = scheduler.activeRuns.get(key);
  assert.equal(run.itemId, item.id);
  const head = () => reloaded.getQueue(key).items[0];
  for (let i = 0; i < 100 && !head().lastProgress; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(head().lastProgress, 'working');
  assert.equal(head().progressTurnId, 'turn');
  assert.equal(head().attemptCount, 3);
  assert.equal(fs.statSync(rolloutPath).size, before);
  append('task_complete', { last_agent_message: 'conclusion' });
  await run.handle.promise;
  await new Promise(setImmediate);
  assert.equal(head().status, 'done');
  assert.equal(head().lastSummary, 'conclusion');
  assert.equal(scheduler.activeRuns.size, 0);
});

test('reconnection catches a completion or quota error during downtime and rejects changed receipts', async (t) => {
  const { rolloutPath, append, item } = setup(t);
  const options = { threadId: 'original', expectedTurnId: 'turn', promptText: item.text };
  append('task_started');
  append('user_message', { message: item.text });
  append('task_complete', { last_agent_message: 'final' });
  const complete = await reconnectRollout(rolloutPath, options);
  assert.equal((await complete.promise).lastMessage, 'final');
  const mismatch = await reconnectRollout(rolloutPath, { ...options, promptText: 'different' });
  assert.equal((await mismatch.promise).accepted, false);
  await assert.rejects(reconnectRollout(rolloutPath, { ...options, threadId: 'other' }));
  append('task_started', { turn_id: 'second' });
  append('user_message', { turn_id: 'second', message: item.text });
  append('task_complete', { turn_id: 'second', error: { message: '429 quota exceeded' } });
  await assert.rejects(reconnectRollout(rolloutPath, options));
  const quota = await reconnectRollout(rolloutPath, { ...options, expectedTurnId: 'second' });
  const result = await quota.promise;
  assert.equal(result.accepted, true);
  assert.equal(result.quotaExhausted, true);
});

test('restart restores independent threads but pauses duplicate claims on the same thread', (t) => {
  const { store, item, key } = setup(t);
  const other = addConversation(store, 'second');
  const running = { status: 'running', transport: 'desktop', turnAccepted: true, turnId: 'A' };
  store.updateItem(key, item.id, running);
  store.updateItem(other.queue.key, other.item.id, {
    ...running, turnAccepted: false, turnId: null, pendingTurnId: 'B',
  });
  const before = new Store(store.dataDir);
  assert.equal(before.getQueue(key).items[0].status, 'running');
  assert.equal(before.getQueue(other.queue.key).items[0].status, 'running');
  const alias = store.enqueuePrompt({
    key: 'codex:virtual', executor: 'codex', threadId: 'original', isVirtualNew: true,
    rolloutPath: store.getQueue(key).rolloutPath,
  }, 'another pending item', running);
  const after = new Store(store.dataDir);
  for (const duplicate of [key, alias.queue.key]) {
    assert.equal(after.getQueue(duplicate).paused, true);
    assert.equal(after.getQueue(duplicate).items[0].status, 'queued');
  }
  assert.equal(after.getQueue(other.queue.key).items[0].status, 'running');
});

test('unknown, stopping, paused and CLI runs stay paused on startup', (t) => {
  const { store, key, item } = setup(t);
  for (const patch of [{ turnId: null }, { stopState: 'pending' }, { transport: 'cli' }, { turnAccepted: false }]) {
    store.updateItem(key, item.id, {
      status: 'running', transport: 'desktop', turnId: 'turn', turnAccepted: true, stopState: null, ...patch,
    });
    const queue = new Store(store.dataDir).getQueue(key);
    assert.equal(queue.paused, true);
    assert.equal(queue.items[0].status, 'queued');
  }
  store.updateQueue(key, { paused: true });
  store.updateItem(key, item.id, { status: 'running', turnAccepted: true });
  assert.equal(new Store(store.dataDir).getQueue(key).items[0].status, 'queued');
});

test('context compaction cannot supply a final reply or suppress later progress', async (t) => {
  const { rolloutPath, item, append } = setup(t);
  const updates = [];
  const monitor = monitorRollout(rolloutPath, {
    threadId: 'original',
    promptText: item.text,
    onProgress: (text) => updates.push(text),
  });
  t.after(() => monitor.cancel());
  append('task_started');
  append('user_message', { message: item.text });
  append('agent_message', { phase: 'final_answer', message: 'temporary summary' });
  fs.appendFileSync(rolloutPath, '{"type":"compacted"}\n');
  append('agent_message', { phase: 'commentary', message: 'working' });
  append('task_complete', { last_agent_message: null });
  assert.equal(monitor.isActive(), false);
  const result = await monitor.promise;
  assert.deepEqual(updates, ['working']);
  assert.equal(result.accepted, true);
  assert.equal(result.ok, false);
});

test('Magpie usage belongs to this exact Codex session and dispatch window, including across midnight', () => {
  const since = Date.parse('2025-01-01T23:59:59.348+08:00');
  const start = '2025-01-01T23:59:59+08:00';
  const csv = [
    'time,agent,session,error_message,kind,status,input_tokens,output_tokens',
    '2025-01-01T23:59:58+08:00,codex,original,,compact,200,5,1',
    start + ',codex,original-other,,compact,200,5,1',
    start + ',other,original,,compact,200,5,1',
    start + ',codex,original,"quoted, ""failure""\nsecond line",compact,499,5,1',
    start + ',codex,original,,compact,200,0,0',
  ].join('\r\n');
  assert.equal(codexActivityFromCsv(csv, 'original', since), null);
  assert.equal(codexActivityFromCsv('time,input_tokens\n' + start + ',123', 'original', since), null);
  const compact = csv + '\n' + start + ',codex,original,,compact,200,150,8';
  assert.deepEqual(codexActivityFromCsv(compact, 'original', since), { time: Date.parse(start), compact: true });
  const later = compact + '\n2025-01-02T00:00:03+08:00,codex,original,,,200,10,1';
  assert.equal(codexActivityFromCsv(later, 'original', since).compact, false);
});

test('a started turn survives long silent compaction and duplicate receipt formats, even without Magpie', async (t) => {
  const { rolloutPath, item, append } = setup(t);
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const receipts = [];
  const hints = [];
  const progress = [];
  const durations = [];
  const monitor = monitorRollout(rolloutPath, {
    threadId: 'original', promptText: item.text, interval: 10000,
    checkActivity: async () => { throw new Error('unavailable'); },
    checkDesktop: async () => true,
    onAccepted: (turnId) => receipts.push(turnId),
    onPending: (id, hint) => hints.push([id, hint]),
    onCompaction: (elapsed) => durations.push(elapsed),
    onProgress: (text) => progress.push(text),
  });
  t.after(() => monitor.cancel());
  append('task_started');
  append('token_count');
  for (let i = 0; i < 20; i++) {
    t.mock.timers.tick(45000);
    await new Promise(setImmediate);
  }
  assert.equal(monitor.isActive(), false);
  assert.deepEqual(receipts, []);
  assert.equal(hints.length, 1);
  assert.equal(hints[0][0], 'turn');
  assert.match(hints[0][1], /等待指令回执/);
  append('agent_message', { phase: 'final_answer', message: 'temporary summary' });
  fs.appendFileSync(rolloutPath, '{"type":"compacted"}\n');
  append('item_completed', { item: { type: 'ContextCompaction' }, started_at_ms: 1000, completed_at_ms: 105585 });
  fs.appendFileSync(rolloutPath, JSON.stringify({
    type: 'response_item', payload: { type: 'message', role: 'user', content: [{ text: item.text }] },
  }) + '\n');
  append('item_completed', { item: { type: 'UserMessage', content: [{ text: item.text }] } });
  assert.equal(monitor.isActive(), true);
  append('agent_message', { phase: 'commentary', message: 'working' });
  append('task_complete', { last_agent_message: 'real result' });
  assert.equal(monitor.isActive(), false);
  assert.equal((await monitor.promise).lastMessage, 'real result');
  assert.deepEqual(receipts, ['turn']);
  assert.deepEqual(durations, [104585]);
  assert.deepEqual(progress, ['working']);
});

test('a same-session Magpie charge keeps listening for a delayed rollout but never confirms the prompt', async (t) => {
  const { rolloutPath, item, append } = setup(t);
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const hints = [];
  const monitor = monitorRollout(rolloutPath, {
    threadId: 'original', promptText: item.text,
    checkActivity: async () => ({ time: Date.now(), compact: true }),
    onPending: (id, hint) => hints.push([id, hint]),
    onAccepted: () => assert.fail('unexpected acceptance'),
  });
  t.after(() => monitor.cancel());
  t.mock.timers.tick(45000);
  await new Promise(setImmediate);
  assert.equal(hints[0][0], null);
  assert.match(hints[0][1], /Magpie.*压缩/);
  append('task_started');
  append('user_message', { message: item.text, turn_id: 'other' });
  append('user_message', { message: 'manual prompt' });
  assert.equal(monitor.isActive(), false);
  const result = await monitor.promise;
  assert.equal(result.accepted, false);
  assert.match(result.lastError, /内容与排队指令不符/);
});

test('no evidence, changed turns and confirmed desktop closure require review without retry', async (t) => {
  const { rolloutPath, item, append } = setup(t);
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  for (const scenario of ['timeout', 'changed', 'closed']) {
    const monitor = monitorRollout(rolloutPath, {
      threadId: 'original', promptText: item.text, checkDesktop: async () => false,
    });
    if (scenario !== 'timeout') append('task_started');
    if (scenario === 'changed') append('task_started', { turn_id: 'other' });
    t.mock.timers.tick(45000);
    await new Promise(setImmediate);
    t.mock.timers.tick(45000);
    await new Promise(setImmediate);
    const result = await monitor.promise;
    assert.equal(result.accepted, false);
    assert.equal(result.ok, false);
    assert.match(result.lastError, { timeout: /未收到/, changed: /回合发生变化/, closed: /桌面端已关闭/ }[scenario]);
  }
});

test('restarting before the receipt keeps the original thread locked and honors a later manual abort', async (t) => {
  const { store, key, item, append } = setup(t);
  append('task_started');
  append('token_count');
  store.updateItem(key, item.id, {
    status: 'running', transport: 'desktop', turnAccepted: false, pendingTurnId: 'turn', attemptCount: 4,
  });
  const reloaded = new Store(store.dataDir);
  const scheduler = new Scheduler(reloaded);
  scheduler.refreshBinaries = () => {};
  scheduler.refreshConversations = async () => {};
  scheduler.refreshQuota = async () => {};
  scheduler.pinger.checkAndPing = async () => {};
  t.after(() => scheduler.stop());
  await scheduler.start();
  const head = () => reloaded.getQueue(key).items[0];
  for (let i = 0; i < 100 && !head().receiptHint; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(head().status, 'running');
  assert.equal(head().turnAccepted, false);
  assert.equal(head().pendingTurnId, 'turn');
  assert.match(head().receiptHint, /原回合/);
  const run = scheduler.activeRuns.get(key);
  await scheduler.tick();
  assert.equal(scheduler.activeRuns.get(key), run);
  append('user_message', { message: item.text });
  append('agent_message', { phase: 'commentary', message: 'progress' });
  append('turn_aborted', { reason: 'interrupted' });
  await run.handle.promise;
  await new Promise(setImmediate);
  assert.equal(reloaded.getQueue(key).paused, true);
  assert.equal(head().status, 'queued');
  assert.equal(head().turnAccepted, true);
  assert.equal(head().turnId, 'turn');
  assert.equal(head().pendingTurnId, null);
  assert.equal(head().lastProgress, 'progress');
  assert.equal(head().attemptCount, 4);
  assert.equal(scheduler.activeRuns.size, 0);
});
