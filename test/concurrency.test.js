const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { Store } = require('../src/main/store');
const conversations = require('../src/main/conversations');
const executors = require('../src/main/executors');

const flush = () => new Promise(setImmediate);

function fixture(t) {
  const output = path.resolve(__dirname, '../dist');
  fs.mkdirSync(output, { recursive: true });
  const dir = fs.mkdtempSync(path.join(output, 'parallel-'));
  const store = new Store(dir);
  store.updateSettings({
    operatingMode: 'drain',
    drainMode: { cutoffAt: new Date(Date.now() + 3600000).toISOString() },
  });
  const calls = [];
  t.mock.method(conversations, 'isConversationExternallyBusy', async () => false);
  t.mock.method(executors, 'executeTask', (options) => {
    const run = { ...options, stops: 0 };
    calls.push(run);
    options.onTransport(options.task.desktopOverride || !options.task.sessionId ? 'cli' : 'desktop');
    return {
      promise: new Promise((resolve) => { run.finish = resolve; }),
      cancel() { run.stops++; },
    };
  });
  const { Scheduler } = require('../src/main/scheduler');
  delete require.cache[require.resolve('../src/main/scheduler')];
  const scheduler = new Scheduler(store);
  scheduler.quotaSnapshot = { codex: { hasQuota: true, activeCount: 1 } };
  scheduler.refreshQuota = async () => scheduler.quotaSnapshot;
  scheduler.refreshConversations = async () => {};
  scheduler.schedulePrecisionWake = () => {};
  scheduler.scheduleModeBoundary = () => {};
  t.after(() => {
    scheduler.stop();
    fs.rmSync(dir, { recursive: true });
  });
  function add(name, patch) {
    const key = 'codex:' + name;
    store.enqueuePrompt({ key, executor: 'codex', threadId: name, ...patch }, name);
    return key;
  }
  const head = (key) => store.getQueue(key).items.find((item) => item.status !== 'done');
  return { scheduler, store, calls, add, head };
}

test('release after Enter re-ranks the next window while a previous receipt is still pending', async (t) => {
  const { scheduler, store, calls, add, head } = fixture(t);
  const a = add('first');
  const b = add('second');
  const c = add('third');
  store.enqueuePrompt(store.getQueue(a), 'next in first');
  scheduler.started = true;
  await scheduler.tick();
  assert.equal(calls.length, 1);
  assert.equal(scheduler.getSnapshotPayload().queues[b].waitingForWindow, true);
  assert.equal(head(b).attemptCount, 0);
  store.updateQueue(c, { weight: 9 });
  await scheduler.tick();
  assert.equal(calls.length, 1);
  calls[0].onPending('A', 'compacting');
  calls[0].onWindowReleased();
  await flush();
  assert.deepEqual(calls.map((run) => run.promptText), ['first', 'third']);
  calls[1].onWindowReleased();
  await flush();
  assert.equal(calls[2].promptText, 'second');
  calls[2].onWindowReleased();
  await flush();
  scheduler.started = false;
  assert.equal(scheduler.getSummaryStatus().runningCount, 3);
  assert.equal(head(a).pendingTurnId, 'A');
  calls[2].onAccepted('B');
  calls[0].onAccepted('A');
  calls[1].onAccepted('C');
  calls[2].onProgress('B progress');
  calls[0].onProgress('A progress');
  assert.equal(head(a).lastProgress, 'A progress');
  assert.equal(head(b).lastProgress, 'B progress');
  assert.equal(store.getQueue(a).items[1].attemptCount, 0);
  scheduler.cancelQueueRun(c);
  assert.deepEqual(calls.map((run) => run.stops), [0, 1, 0]);
  calls[1].finish({ aborted: true });
  calls[0].finish({ ok: true, lastMessage: 'A final' });
  await flush();
  await scheduler.tick();
  assert.equal(store.getQueue(a).items[0].lastSummary, 'A final');
  assert.equal(store.getQueue(c).paused, true);
  assert.equal(calls[3].promptText, 'next in first');
  calls[0].onProgress('old event');
  assert.equal(head(a).lastProgress, '');
  assert.equal(head(b).status, 'running');
  assert.equal(head(b).turnId, 'B');
});

test('a virtual queue and its newly discovered native thread never run together', async (t) => {
  const { scheduler, calls, add, head } = fixture(t);
  add('new', { isVirtualNew: true, threadId: null });
  await scheduler.tick();
  calls[0].onSessionId('native');
  const alias = add('native', { weight: 9 });
  add('free');
  await scheduler.tick();
  assert.equal(head(alias).status, 'waiting_idle');
  assert.equal(head(alias).attemptCount, 0);
  assert.deepEqual(calls.map((run) => run.promptText), ['new', 'free']);
});

test('a 429 in one loop resumes its own head while the other keeps generating', async (t) => {
  const { scheduler, store, calls, add, head } = fixture(t);
  const a = add('first');
  const b = add('second');
  for (const key of [a, b]) store.updateQueue(key, { continuousMode: true, maxAutoRounds: 0 });
  await scheduler.tick();
  calls[0].onWindowReleased();
  await scheduler.tick();
  calls[1].onWindowReleased();
  calls[0].onAccepted('A');
  calls[1].onAccepted('B');
  const id = head(a).id;
  scheduler.quotaSnapshot.codex.hasQuota = false;
  calls[0].finish({ quotaExhausted: true, accepted: true });
  await flush();
  await scheduler.tick();
  assert.equal(head(a).status, 'waiting_quota');
  calls[1].onProgress('in progress');
  scheduler.quotaSnapshot.codex.hasQuota = true;
  await scheduler.tick();
  assert.equal(head(a).id, id);
  assert.equal(calls[2].task.sessionId, 'first');
  assert.equal(calls[2].promptText, store.getSettings().resumePrompt);
  assert.equal(head(b).lastProgress, 'in progress');
  assert.equal(head(b).attemptCount, 1);
  assert.equal(calls.length, 3);
});

for (const action of ['global pause', 'emergency', 'cutoff']) {
  test(action + ' cancels every concurrent turn and holds each until its own receipt', async (t) => {
    const { scheduler, store, calls, add, head } = fixture(t);
    const keys = [add('first'), add('second'), add('cli', { model: 'override' })];
    await scheduler.tick();
    calls[0].onWindowReleased();
    await scheduler.tick();
    assert.equal(calls.length, 3);
    for (const run of calls) run.onAccepted('turn-' + run.task.sessionId);
    if (action === 'global pause') await scheduler.setEnabled(false);
    if (action === 'emergency') assert.equal(scheduler.emergencyStopAll().stoppedCount, 3);
    if (action === 'cutoff') {
      store.updateSettings({ drainMode: { cutoffAt: new Date(Date.now() - 1).toISOString() } });
      scheduler.enforceModeGuardrailsNow();
      assert.equal(store.getSettings().operatingMode, 'workday');
    }
    assert.deepEqual(calls.map((run) => run.stops), [1, 1, 1]);
    assert.ok(keys.every((key) => head(key).stopState === 'pending'));
    for (const [index, run] of calls.entries()) {
      assert.equal(run.canSubmit(), false);
      run.finish(run.task.desktopOverride ? { cancelled: true } : { aborted: true });
      await flush();
      assert.equal(scheduler.activeRuns.size, 2 - index);
    }
    await scheduler.tick();
    assert.equal(calls.length, 3);
    assert.ok(keys.every((key) => head(key).status === 'queued' && !head(key).stopState));
  });
}
