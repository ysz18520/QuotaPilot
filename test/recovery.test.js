const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { Store } = require('../src/main/store');
const magpie = require('../src/main/magpie');
const agy = require('../src/main/agy-usage');
const executors = require('../src/main/executors');
const conversations = require('../src/main/conversations');
const { WorkdayPinger } = require('../src/main/pinger');
const { evaluateOperatingMode } = require('../src/main/modes');

const flush = () => new Promise(setImmediate);
const reset = () => new Date(Date.now() + 3600000).toISOString();
const paid = (pin) => ({
  provider: 'codex', user: pin, pin, plan: 'plus',
  windows: [{ name: '5h', used: 0, resetsAt: reset() }],
});

function fixture(t, fetchQuota, fetchAgy) {
  const root = path.resolve(__dirname, '../dist');
  fs.mkdirSync(root, { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, 'recovery-'));
  const store = new Store(dir);
  store.updateSettings({ operatingMode: 'drain', drainMode: { cutoffAt: reset() } });
  const runs = [];
  t.mock.method(magpie, 'fetchMagpieSnapshot', fetchQuota || (async settings => magpie.analyzeQuota([paid('a')], settings)));
  t.mock.method(agy, 'fetchAgyUsageDirect', fetchAgy || (async () => ({
    connected: true, windows: [{ name: 'weekly', remaining: 5, resetsAt: reset() }],
  })));
  t.mock.method(conversations, 'isConversationExternallyBusy', async () => false);
  t.mock.method(executors, 'executeTask', options => {
    const { promise, resolve } = Promise.withResolvers();
    runs.push({ ...options, finish: resolve });
    options.onTransport('desktop');
    return { promise, cancel() {} };
  });
  delete require.cache[require.resolve('../src/main/scheduler')];
  const { Scheduler } = require('../src/main/scheduler');
  const scheduler = new Scheduler(store);
  scheduler.refreshBinaries = () => { scheduler.binaries.agy = true; };
  scheduler.refreshConversations = async () => {};
  scheduler.schedulePrecisionWake = () => {};
  scheduler.scheduleModeBoundary = () => {};
  const add = (executor = 'codex') => {
    const key = executor + ':test';
    return store.enqueuePrompt({ key, executor, threadId: 'test' }, 'job').item;
  };
  t.after(() => {
    scheduler.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { store, scheduler, runs, add, dir };
}

test('the first 15s poll after a slow quota read releases the original queue exactly once', async t => {
  const start = Date.now();
  let now = start;
  let polls = 0;
  let poll;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'setInterval', (callback, ms) => {
    assert.equal(ms, 15000);
    poll = callback;
  });
  const { store, scheduler, runs, add } = fixture(t, async settings => {
    polls++;
    now += 350;
    const account = paid('a');
    if (polls === 1) account.windows[0].used = 100;
    return magpie.analyzeQuota([account], settings);
  });
  store.updateSettings({ pollIntervalSeconds: 15 });
  const original = add();
  scheduler.scheduleLoop();
  await scheduler.tick();
  assert.equal(store.getQueue('codex:test').items[0].status, 'waiting_quota');
  assert.equal(polls, 1);
  now = start + 15000;
  await poll();
  assert.equal(polls, 2);
  assert.equal(runs.length, 1);
  assert.equal(scheduler.activeRuns.get('codex:test').itemId, original.id);
  await Promise.all(Array.from({ length: 20 }, () => scheduler.refreshQuota(false)));
  assert.equal(polls, 2);
  now = start + 30000;
  await poll();
  assert.equal(polls, 3);
  assert.equal(runs.length, 1);
});

test('an overlapping scheduled poll and manual refresh share the in-flight provider request', async t => {
  let poll;
  let reads = 0;
  const gate = Promise.withResolvers();
  t.mock.method(globalThis, 'setInterval', (callback, ms) => {
    assert.equal(ms, 25000);
    poll = callback;
  });
  const { scheduler, runs, add } = fixture(t, async settings => {
    reads++;
    await gate.promise;
    return magpie.analyzeQuota([paid('a')], settings);
  });
  add();
  scheduler.scheduleLoop();
  const requests = [scheduler.refreshQuota(true), poll(), scheduler.tick()];
  assert.equal(reads, 1);
  gate.resolve();
  await Promise.all(requests);
  assert.equal(reads, 1);
  assert.equal(runs.length, 1);
});

test('disabling the last paid account during window navigation holds the unsent original for recovery', async t => {
  const { store, scheduler, runs, add } = fixture(t);
  const original = add();
  await scheduler.tick();
  assert.equal(runs[0].canSubmit(), true);
  store.updateSettings({ disabledPins: ['a'] });
  assert.equal(runs[0].canSubmit(), false);
  await scheduler.refreshQuota(true);
  runs[0].finish({ cancelled: true });
  await flush();
  await scheduler.tick();
  const held = store.getQueue('codex:test');
  assert.equal(held.paused, false);
  assert.equal(held.items[0].status, 'waiting_quota');
  assert.equal(held.items[0].attemptCount, 0);
  assert.equal(held.items[0].id, original.id);
  assert.equal(runs.length, 1);
  store.updateSettings({ disabledPins: [] });
  await scheduler.refreshQuota(true);
  await scheduler.tick();
  assert.equal(runs.length, 2);
  assert.equal(runs[1].promptText, 'job');
  assert.equal(runs[1].canSubmit(), true);
});

test('depletion before paste waits without a desktop failure, a possible paste still needs review', async t => {
  let exhausted = false;
  const { store, scheduler, runs, add } = fixture(t, async settings => {
    const account = paid('a');
    if (exhausted) account.windows[0].used = 100;
    return magpie.analyzeQuota([account], settings);
  });
  add();
  const head = () => store.getQueue('codex:test').items[0];
  await scheduler.tick();
  for (const run of [0, 1]) {
    exhausted = true;
    await scheduler.refreshQuota(true);
    assert.equal(runs[run].canSubmit(), false);
    runs[run].finish(run === 0
      ? { retryBeforePaste: true, lastError: 'cancelled before paste' }
      : { needsConfirmation: true, lastError: 'possible paste' });
    await flush();
    if (run === 0) {
      assert.equal(head().status, 'waiting_quota');
      assert.equal(head().desktopRetries || 0, 0);
    } else {
      assert.equal(head().status, 'failed');
      assert.equal(head().needsConfirmation, true);
    }
    exhausted = false;
    await scheduler.refreshQuota(true);
    await scheduler.tick();
    assert.equal(runs.length, 2);
  }
});

test('stopping during Codex preflight prevents the subsequent Gemini pass and late ticks', async t => {
  const gate = Promise.withResolvers();
  const { scheduler, runs, add } = fixture(t, async settings => {
    await gate.promise;
    return magpie.analyzeQuota([paid('a')], settings);
  });
  add();
  add('antigravity');
  scheduler.started = true;
  const dispatch = scheduler.tick();
  assert.equal(scheduler.pendingDispatches.size, 1);
  scheduler.stop();
  gate.resolve();
  await dispatch;
  assert.deepEqual(runs.map(run => run.task.executor), []);
  await scheduler.tick();
  assert.equal(runs.length, 0);
});

test('disabling the last paid account during a query invalidates the previous result before dispatch', async t => {
  const gate = Promise.withResolvers();
  const { store, scheduler, runs, add } = fixture(t, async settings => {
    await gate.promise;
    return magpie.analyzeQuota([paid('a')], settings);
  });
  add();
  const dispatch = scheduler.tick();
  store.updateSettings({ disabledPins: ['a'] });
  const refresh = scheduler.refreshQuota(true);
  gate.resolve();
  await Promise.all([dispatch, refresh]);
  assert.equal(runs.length, 0);
  assert.equal(scheduler.quotaSnapshot.codex.availableCount, 0);
  assert.equal(store.getQueue('codex:test').items[0].status, 'waiting_quota');
  store.updateSettings({ disabledPins: [] });
  await scheduler.refreshQuota(true);
  await scheduler.tick();
  assert.equal(runs.length, 1);
});

test('Gemini honors a custom weekly reserve, and drain explicitly releases it', async t => {
  const { store, scheduler, runs, add } = fixture(t);
  store.updateSettings({ operatingMode: 'custom', guardrails: { weeklyReservePercent: 10 } });
  add('antigravity');
  await scheduler.tick();
  assert.equal(runs.length, 0);
  const waiting = store.getQueue('antigravity:test').items[0];
  assert.equal(waiting.status, 'waiting_quota');
  assert.match(waiting.lastError, /预留/);
  store.updateSettings({ operatingMode: 'drain' });
  await scheduler.tick();
  assert.equal(runs.length, 1);
});

test('Codex reserves weekly quota using the same week labels as Gemini, skipping aside windows', () => {
  const settings = { operatingMode: 'workday', workdayMode: { weeklyReservePercent: 10 } };
  for (const name of ['7 days', '7d', 'Weekly Limit', '7天', '周额度']) {
    const account = paid('a');
    account.windows.push({ name, remaining: 10, resetsAt: reset() });
    assert.equal(magpie.analyzeQuota([account], settings).codex.hasQuota, false, name);
    account.windows[1].aside = true;
    assert.equal(magpie.analyzeQuota([account], settings).codex.hasQuota, true);
  }
});

test('remaining-only Codex windows agree with used values in the pre-work guard and UI', () => {
  const now = new Date(2026, 11, 28, 6).getTime();
  const resetsAt = new Date(2026, 11, 28, 9).toISOString();
  const settings = { operatingMode: 'workday' };
  const analyze = fields => magpie.analyzeQuota([{
    ...paid('a'), windows: [{ name: '5h', resetsAt, ...fields }],
  }], settings);
  for (const fields of [{ remaining: 30 }, { remaining: '30' }, { used: 70 }, { used: '70' }]) {
    const snapshot = analyze(fields);
    const window = snapshot.codex.accounts[0].windows[0];
    assert.equal(window.used, 70);
    assert.equal(window.remaining, 30);
    assert.equal(evaluateOperatingMode(settings, snapshot, now).blocked, false);
  }
  assert.equal(analyze({ remaining: '0' }).codex.hasQuota, false);
  assert.equal(analyze({ used: 100, remaining: 50 }).codex.hasQuota, false);
  assert.equal(analyze({ used: 0, remaining: 0 }).codex.hasQuota, false);
});

test('workday pings skip active and unreadable balances, then use the actual per-account reset', async t => {
  const now = new Date(2026, 11, 28, 10).getTime();
  t.mock.timers.enable({ apis: ['Date'], now });
  const resetMs = now + 2 * 3600000;
  const accounts = [paid('active'), paid('unknown'), paid('fresh'), paid('error')];
  const amounts = [{ remaining: 30 }, { used: null }, { remaining: 100 }, { used: 15 }];
  accounts.forEach((account, index) => {
    account.windows = [{ name: '5h', resetsAt: new Date(resetMs).toISOString(), ...amounts[index] }];
  });
  accounts[3].error = 'offline';
  const { scheduler, store } = fixture(t, async settings => magpie.analyzeQuota(accounts, settings));
  store.updateSettings({ operatingMode: 'workday' });
  const sent = [];
  const pinger = new WorkdayPinger(scheduler, async (_, account) => sent.push(account.pin));
  await pinger.checkAndPing();
  assert.deepEqual(sent, ['fresh']);
  const records = store.getWorkdayPings().accounts;
  assert.equal(records.active.round1Status, 'active');
  assert.equal(Date.parse(records.active.round2TargetAt), resetMs + 60000);
  assert.equal(records.error?.round1At, undefined);
  t.mock.timers.setTime(resetMs + 60000);
  accounts[0].windows[0].remaining = 100;
  await pinger.checkAndPing();
  assert.deepEqual(sent, ['fresh', 'active']);
});

test('unreadable Codex limits never imply 100% or disable an independent healthy account', async t => {
  const unknown = paid('unreadable');
  const healthy = paid('healthy');
  for (const raw of [null, '', 'invalid', false, undefined]) {
    unknown.windows[0].used = raw;
    const { codex } = magpie.analyzeQuota([unknown, healthy], {});
    assert.equal(codex.availableCount, 1);
    assert.equal(codex.accounts[0].windows[0].remaining, null);
    assert.equal(codex.hasQuota, true);
  }
  const { scheduler, store, runs, add } = fixture(t, async settings => magpie.analyzeQuota([unknown], settings));
  add();
  await scheduler.tick();
  assert.equal(runs.length, 0);
  assert.equal(store.getQueue('codex:test').items[0].status, 'waiting_quota');
  assert.match(store.getQueue('codex:test').items[0].lastError, /不完整|未同步/);
  unknown.windows[0].remaining = 5;
  await scheduler.refreshQuota(true);
  await scheduler.tick();
  assert.equal(runs.length, 1);
});

test('an incomplete Gemini 5h or weekly limit holds only that model group', () => {
  for (const missing of ['5 hours', 'weekly']) {
    const buckets = ['5 hours', 'weekly'].map(name => ({
      name, remainingPercent: name === missing ? null : 80,
    }));
    const usage = agy.normalizeAgyUsageJson({ groups: [
      { name: 'Gemini', buckets },
      { name: 'Claude / GPT', buckets: [{ name: 'weekly', remainingPercent: 20 }] },
    ] });
    const quota = agy.getAgyQuota(usage);
    assert.equal(quota.hasQuota, false);
    assert.match(quota.reason, /不完整|未同步/);
    assert.equal(agy.getAgyQuota(usage, 'claude').hasQuota, true);
  }
});

test('an unusable row cannot conceal a healthy pin and a Free-tier entry is excluded', () => {
  const { codex } = magpie.analyzeQuota([null, {}, { ...paid('free'), plan: 'Free-tier' }, paid('paid')], {});
  assert.equal(codex.activeCount, 1);
  assert.equal(codex.availableCount, 1);
  assert.deepEqual(codex.accounts.filter(account => account.available).map(account => account.pin), ['paid']);
});

test('a failed Magpie read after 429 does not release the same job on stale usage', async t => {
  let reading = 'available';
  const { scheduler, runs, add, store } = fixture(t, async settings => {
    if (reading === 'offline') throw new Error('fixture offline');
    const account = paid('p');
    account.windows[0].used = reading === 'empty' ? 100 : 10;
    return magpie.analyzeQuota([account], settings);
  });
  add();
  await scheduler.tick();
  runs[0].onAccepted('original');
  reading = 'offline';
  runs[0].finish({ quotaExhausted: true, accepted: true });
  await flush();
  const head = () => store.getQueue('codex:test').items[0];
  assert.equal(head().waitingForPool, false);
  assert.match(head().lastError, /查询失败/);
  for (const next of ['available', 'empty', 'offline', 'available']) {
    reading = next;
    await scheduler.refreshQuota(true);
    await scheduler.tick();
    if (reading === 'empty') assert.equal(head().waitingForPool, true);
    if (reading === 'offline') assert.equal(runs.length, 1);
  }
  assert.equal(runs.length, 2);
  assert.equal(runs[1].promptText, store.getSettings().resumePrompt);
});

test('all weekly buckets in a Gemini model group honor the same reserve', () => {
  const usage = agy.normalizeAgyUsageJson({ groups: [
    { name: 'Gemini', buckets: [{ name: 'weekly', remainingPercent: 85 }, { name: '7 days', remainingPercent: 5 }] },
  ] });
  const held = agy.getAgyQuota(usage, 'gemini', 10);
  assert.equal(held.hasQuota, false);
  assert.equal(held.weekly.remaining, 5);
  assert.match(held.reason, /周额度已达预留值/);
  assert.equal(agy.getAgyQuota(usage, 'gemini', 0).hasQuota, true);
});

test('an unreadable post-429 query and a stale positive reading do not prove recovery', async t => {
  let remaining = 30;
  const { scheduler, runs, add, store } = fixture(t, undefined, async () => ({
    connected: true, windows: [{ name: '5 hours', remaining, resetsAt: reset() }],
  }));
  add('antigravity');
  await scheduler.tick();
  runs[0].onAccepted('turn-1');
  remaining = null;
  runs[0].finish({ quotaExhausted: true, accepted: true });
  await flush();
  const head = () => store.getQueue('antigravity:test').items[0];
  assert.equal(head().status, 'waiting_quota');
  assert.equal(head().waitingForPool, false);
  for (const value of [30, null, 30, 0, null, 60]) {
    remaining = value;
    await scheduler.refreshQuota(true);
    await scheduler.tick();
    assert.equal(runs.length, value === 60 ? 2 : 1);
  }
  assert.equal(runs[1].promptText, store.getSettings().resumePrompt);
});

test('a locked primary file keeps the final answer and draft, then recovers without sending twice', async t => {
  const { store, scheduler, runs, add, dir } = fixture(t);
  add();
  await scheduler.tick();
  runs[0].onAccepted('first');
  const rename = fs.renameSync;
  const lock = t.mock.method(fs, 'renameSync', (src, dest) => {
    if (dest === store.stateFile) throw Object.assign(new Error('state.json locked'), { code: 'EPERM' });
    rename(src, dest);
  });
  store.writeDraft('composer:codex:test', { text: 'draft' });
  runs[0].finish({ ok: true, accepted: true, lastMessage: 'final' });
  await flush();
  assert.equal(store.getQueue('codex:test').items[0].status, 'done');
  const reload = new Store(dir);
  assert.equal(reload.getQueue('codex:test').items[0].lastSummary, 'final');
  assert.equal(reload.getDrafts()['composer:codex:test'].text, 'draft');
  lock.mock.restore();
  reload.updateSettings({ pollIntervalSeconds: 45 });
  const disk = JSON.parse(fs.readFileSync(store.stateFile, 'utf8'));
  assert.equal(disk.queues['codex:test'].items[0].status, 'done');
  assert.equal(disk.drafts['composer:codex:test'].text, 'draft');
  await scheduler.tick();
  assert.equal(runs.length, 1);
});

test('manual ping checks cannot double send while quota lags or after both rounds', async t => {
  const start = new Date(2026, 11, 28, 10).getTime();
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const { store, scheduler } = fixture(t);
  store.updateSettings({ operatingMode: 'workday' });
  const sends = [];
  const createPinger = () => new WorkdayPinger(scheduler, async (_, account) => sends.push(account.pin));
  const pinger = createPinger();
  await pinger.checkAndPing();
  await pinger.checkAndPing({ manual: true });
  assert.deepEqual(sends, ['a']);
  t.mock.timers.tick(5 * 3600000 + 59999);
  await createPinger().checkAndPing({ manual: true });
  assert.equal(sends.length, 1);
  t.mock.timers.tick(1);
  await createPinger().checkAndPing();
  await createPinger().checkAndPing({ manual: true });
  assert.deepEqual(sends, ['a', 'a']);
});

test('three paid accounts keep separate windows through one failure, restarts and midnight', async t => {
  const start = new Date(2026, 11, 28, 10).getTime();
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const advance = minutes => t.mock.timers.setTime(start + minutes * 60000);
  const active = ['one', 'two', 'three'].map(paid);
  const entries = [...active,
    { ...paid('free'), plan: 'Free' }, { ...paid('expired'), until: new Date(start - 1000).toISOString() },
    paid('disabled'), { ...paid('no-pin'), pin: '' }, { ...paid('invalid'), error: 'offline' },
  ];
  const { scheduler, store, dir } = fixture(t, async settings => magpie.analyzeQuota(entries, settings));
  store.updateSettings({ operatingMode: 'workday', disabledPins: ['disabled'] });
  const sends = [];
  let failOnce = true;
  const check = async () => {
    scheduler.store = new Store(dir);
    scheduler.pinger = new WorkdayPinger(scheduler, async (_, account, prompt) => {
      if (account.pin === 'two' && failOnce) {
        failOnce = false;
        throw new Error('fixture unavailable');
      }
      sends.push([account.pin, prompt, (Date.now() - start) / 60000]);
    });
    return scheduler.pinger.checkAndPing();
  };
  assert.equal((await check()).pinged, 2);
  assert.equal(scheduler.store.getWorkdayPings().accounts.two.lastError, 'fixture unavailable');
  advance(1);
  assert.equal((await check()).pinged, 0);
  advance(2);
  assert.equal((await check()).pinged, 1);
  const resets = [301, 304, 309];
  for (const [i, account] of active.entries()) {
    account.windows[0].used = 5;
    account.windows[0].resetsAt = new Date(start + resets[i] * 60000).toISOString();
  }
  advance(5);
  assert.equal((await check()).pinged, 0);
  for (const [i, resetMinute] of resets.entries()) {
    const target = start + (resetMinute + 1) * 60000;
    assert.equal(scheduler.pinger.getNextPingWakeMs(store.getSettings(), scheduler.quotaSnapshot), target);
    advance(resetMinute);
    active[i].windows[0].used = 0;
    active[i].windows[0].resetsAt = new Date(Date.now() + 5 * 3600000).toISOString();
    assert.equal((await check()).pinged, 0);
    advance(resetMinute + 1);
    assert.equal((await check()).pinged, 1);
  }
  assert.deepEqual(sends, [
    ['one', '你好', 0], ['three', '你好', 0], ['two', '你好', 2],
    ['one', '你好', 302], ['two', '你好', 305], ['three', '你好', 310],
  ]);
  advance(14 * 60);
  assert.equal((await check()).pinged, 0);
  advance(24 * 60);
  assert.equal((await check()).pinged, 3);
  assert.equal(scheduler.store.getWorkdayPings().dateKey, '2026-12-29');
});

test('late 429 lookup cannot recreate a deleted job or replace a newer queue head', async t => {
  const gate = Promise.withResolvers();
  let query = 0;
  const { store, scheduler, runs, add } = fixture(t, async settings => {
    if (++query === 2) await gate.promise;
    return magpie.analyzeQuota([paid('a')], settings);
  });
  const first = add();
  const key = 'codex:test';
  const next = store.enqueuePrompt(store.getQueue(key), 'second').item;
  await scheduler.tick();
  runs[0].onAccepted('one');
  runs[0].finish({ quotaExhausted: true, accepted: true });
  await flush();
  assert.equal(store.getQueue(key).items[0].status, 'waiting_quota');
  scheduler.cancelQueueRun(key);
  store.removeItem(key, first.id);
  gate.resolve();
  await flush();
  await scheduler.tick();
  assert.equal(runs.length, 1);
  assert.deepEqual(store.getQueue(key).items, [next]);
  store.updateQueue(key, { paused: false });
  await scheduler.tick();
  assert.equal(runs.length, 2);
  assert.equal(runs[1].promptText, 'second');
});

test('the latest draft revision wins across two file locks and a stale recovery copy', t => {
  const { store, dir } = fixture(t);
  const rename = fs.renameSync;
  let both = false;
  const lock = t.mock.method(fs, 'renameSync', (src, dest) => {
    if (dest === store.stateFile || (both && dest === store.stateRecoveryFile)) {
      throw Object.assign(new Error('fixture sharing violation'), { code: 'EBUSY' });
    }
    return rename(src, dest);
  });
  const names = ['composer:codex:test', 'chips', 'item:codex:test:one', 'loop:codex:test', 'resume'];
  for (const name of names) store.writeDraft(name, { text: 'old' });
  const stale = fs.readFileSync(store.stateRecoveryFile);
  both = true;
  for (const name of names) store.writeDraft(name, { text: 'latest-' + name });
  lock.mock.restore();
  const reopened = new Store(dir);
  for (const name of names) assert.equal(reopened.getDrafts()[name].text, 'latest-' + name);
  reopened.writeDraft('chips', null);
  fs.writeFileSync(store.stateRecoveryFile, stale);
  assert.deepEqual(new Store(dir).getDrafts(), reopened.getDrafts());
});

test('a Gemini 429 with stale usage recognizes a later empty-to-available transition during cooldown', async t => {
  const { store, scheduler, runs, add } = fixture(t);
  add('antigravity');
  const key = 'antigravity:test';
  const head = () => store.getQueue(key).items[0];
  await scheduler.tick();
  runs[0].onAccepted('turn-1');
  runs[0].finish({ accepted: true, quotaExhausted: true, lastError: '429' });
  await flush();
  assert.equal(head().status, 'waiting_quota');
  assert.ok(Date.parse(head().nextRetryAt) > Date.now() + 600000);
  await scheduler.tick();
  assert.equal(runs.length, 1);
  scheduler.agyUsage.windows[0].remaining = 0;
  await scheduler.tick();
  assert.equal(runs.length, 1);
  scheduler.agyUsage.windows[0].remaining = 30;
  await scheduler.tick();
  assert.equal(runs.length, 2);
  assert.equal(runs[1].promptText, store.getSettings().resumePrompt);
  assert.equal(runs[1].task.sessionId, 'test');
});

function blockStateWrites(t, store) {
  const original = fs.renameSync;
  return t.mock.method(fs, 'renameSync', (src, dest) => {
    if (dest === store.stateFile || dest === store.stateRecoveryFile) {
      throw Object.assign(new Error('both state files are locked'), { code: 'EBUSY' });
    }
    return original(src, dest);
  });
}

test('an emergency stop reaches both executors even if primary and recovery cannot be replaced', async t => {
  const { scheduler, runs, store, add, dir } = fixture(t);
  add();
  add('antigravity');
  await scheduler.tick();
  const stopped = [];
  for (const run of scheduler.activeRuns.values()) run.handle.cancel = () => stopped.push(run.executor);
  const lock = blockStateWrites(t, store);
  scheduler.emergencyStopAll();
  assert.deepEqual(stopped.sort(), ['antigravity', 'codex']);
  for (const run of runs) run.finish({ aborted: true, accepted: true });
  await flush();
  assert.equal(scheduler.activeRuns.size, 0);
  lock.mock.restore();
  await scheduler.tick();
  const reopened = new Store(dir);
  assert.equal(reopened.getSettings().schedulerEnabled, false);
  for (const queue of Object.values(reopened.getAllQueues())) {
    assert.equal(queue.paused, true);
    assert.equal(queue.items[0].status, 'queued');
    assert.equal(queue.items[0].stopState, null);
    assert.match(queue.items[0].lastError, /中断/);
  }
});

test('simultaneous locks keep live receipts in memory and block the next send until saved', async t => {
  const { store, scheduler, runs, add, dir } = fixture(t);
  const key = 'codex:test';
  add();
  store.enqueuePrompt(store.getQueue(key), 'second');
  await scheduler.tick();
  const lock = blockStateWrites(t, store);
  runs[0].onAccepted('first-turn');
  runs[0].onProgress('some progress');
  assert.equal(store.getQueue(key).items[0].lastProgress, 'some progress');
  runs[0].finish({ ok: true, accepted: true, lastMessage: 'first final' });
  await flush();
  assert.equal(store.getQueue(key).items[0].lastSummary, 'first final');
  await scheduler.tick();
  assert.equal(runs.length, 1);
  store.writeDraft('composer:' + key, { text: 'draft still here' });
  assert.throws(() => store.updateSettings({ resumePrompt: 'unsaved setting' }), /locked/);
  assert.notEqual(store.getSettings().resumePrompt, 'unsaved setting');
  lock.mock.restore();
  await scheduler.tick();
  assert.equal(runs.length, 2);
  assert.equal(runs[1].promptText, 'second');
  const disk = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  assert.equal(disk.queues[key].items[0].lastSummary, 'first final');
  assert.equal(disk.drafts['composer:' + key].text, 'draft still here');
});

test('one manual check with duplicate Magpie rows pings each eligible pin only once', async t => {
  const { scheduler } = fixture(t, async settings => magpie.analyzeQuota([paid('a'), paid('a'), paid('b')], settings));
  const sends = [];
  const pinger = new WorkdayPinger(scheduler, async (_, account) => sends.push(account.pin));
  await pinger.checkAndPing({ manual: true });
  assert.deepEqual(sends.sort(), ['a', 'b']);
});

test('a ping receipt during a write outage must survive until the next successful commit', async t => {
  const { scheduler, store, dir } = fixture(t);
  let lock;
  let sent = 0;
  const pinger = new WorkdayPinger(scheduler, async () => {
    sent++;
    lock = blockStateWrites(t, store);
  });
  assert.equal((await pinger.checkAndPing({ manual: true })).pinged, 1);
  assert.equal(store.pendingWrite, true);
  await pinger.checkAndPing({ manual: true });
  assert.equal(sent, 1);
  lock.mock.restore();
  await scheduler.tick();
  assert.equal(new Store(dir).getWorkdayPings().accounts.a.round1Status, 'done');
});

test('a failed write before the first attempt never starts a client', async t => {
  const { store, scheduler, add, runs } = fixture(t);
  let guardTick;
  t.mock.method(globalThis, 'setInterval', (callback, ms) => {
    assert.equal(ms, 5000);
    guardTick = callback;
  });
  scheduler.startGuardrailWatcher();
  add();
  const lock = blockStateWrites(t, store);
  await scheduler.tick();
  assert.equal(runs.length, 0);
  assert.equal(store.getQueue('codex:test').items[0].attemptCount, 0);
  assert.equal(scheduler.getSnapshotPayload().pendingWrite, true);
  await guardTick();
  assert.equal(runs.length, 0);
  lock.mock.restore();
  await guardTick();
  assert.equal(scheduler.getSnapshotPayload().pendingWrite, false);
  assert.equal(runs.length, 1);
  await scheduler.tick();
  assert.equal(runs.length, 1);
});

test('a finite loop counts final replies once across 429, restart, retries and concurrent ticks', async t => {
  let exhausted = false;
  const { store, scheduler, add, runs, dir } = fixture(t, async settings => {
    const account = paid('a');
    if (exhausted) account.windows[0].used = 100;
    return magpie.analyzeQuota([account], settings);
  });
  const key = 'codex:test';
  const empty = 'codex:empty';
  store.ensureQueue({ key: empty, executor: 'codex', threadId: 'empty' });
  store.updateQueue(empty, { continuousMode: true, maxAutoRounds: 0 });
  await scheduler.tick();
  assert.equal(runs.length, 0);
  add();
  store.updateQueue(key, { continuousMode: true, maxAutoRounds: 3, continuePrompt: 'next' });
  const burst = () => Promise.all(Array.from({ length: 32 }, () => scheduler.tick()));
  const finish = async index => {
    runs[index].onAccepted('turn-' + index);
    runs[index].finish({ ok: true, accepted: true, lastMessage: 'done-' + index });
    await flush();
  };
  await burst();
  await finish(0);
  await burst();
  exhausted = true;
  runs[1].onAccepted('quota-interruption');
  runs[1].finish({ quotaExhausted: true, accepted: true });
  await flush();
  await burst();
  assert.equal(runs.length, 2);
  scheduler.store = new Store(dir);
  assert.equal(scheduler.store.getQueue(key).autoRoundsDone, 0);
  exhausted = false;
  await scheduler.refreshQuota(true);
  await burst();
  assert.equal(runs[2].promptText, scheduler.store.getSettings().resumePrompt);
  for (let index = 2; index <= 4; index++) {
    await finish(index);
    await burst();
    assert.equal(scheduler.store.getQueue(key).autoRoundsDone, index - 1);
  }
  scheduler.store = new Store(dir);
  await burst();
  assert.equal(runs.length, 5);
  assert.equal(scheduler.store.getQueue(empty).items.length, 0);
  assert.deepEqual(scheduler.store.getQueue(key).items.map(item => item.attemptCount), [1, 2, 1, 1]);
});

test('an in-flight ping check cannot send after shutdown', async t => {
  const gate = Promise.withResolvers();
  const { scheduler } = fixture(t, async settings => {
    await gate.promise;
    return magpie.analyzeQuota([paid('a')], settings);
  });
  let sent = 0;
  const pinger = new WorkdayPinger(scheduler, async () => sent++);
  const pending = pinger.checkAndPing({ manual: true });
  scheduler.stop();
  gate.resolve();
  assert.equal((await pending).pinged, 0);
  assert.equal(sent, 0);
});
