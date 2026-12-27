const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { Store } = require('../src/main/store');
const executors = require('../src/main/executors');

const noFocus = {
  ok: false,
  retryBeforePaste: true,
  desktopNotReady: true,
  lastError: 'Codex 原对话未保持在前台。',
};
const success = { ok: true, accepted: true, lastMessage: 'finished' };

function createFixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quotapilot-desktop-retry-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const store = new Store(directory);
  store.updateSettings({
    operatingMode: 'drain',
    drainMode: { cutoffAt: new Date(now + 3600000).toISOString() },
    resumePrompt: 'resume interrupted work',
  });
  const key = 'codex:original';
  store.enqueuePrompt({
    key,
    executor: 'codex',
    threadId: 'original',
    rolloutPath: path.join(directory, 'rollout-original.jsonl'),
  }, 'first task');

  const calls = [];
  const quota = { hasQuota: true, activeCount: 1 };
  let outcome;
  t.mock.method(executors, 'executeTask', (options) => {
    assert.ok(outcome, 'unexpected dispatch');
    assert.equal(options.task.sessionId, 'original');
    assert.equal(options.useResumeSession, true);
    assert.equal(options.task.desktopOverride, false);
    calls.push(options.promptText);
    options.onTransport('desktop');
    if (outcome.accepted) options.onAccepted('turn-' + calls.length);
    if (outcome.quotaExhausted) {
      options.onProgress('partial progress');
      quota.hasQuota = false;
      quota.nextResetMs = now + 600000;
    }
    return { promise: Promise.resolve(outcome), cancel() {} };
  });
  // Scheduler captures executeTask at module load time.
  const { Scheduler } = require('../src/main/scheduler');
  delete require.cache[require.resolve('../src/main/scheduler')];
  const scheduler = new Scheduler(store);
  scheduler.quotaSnapshot = { codex: quota };
  scheduler.refreshQuota = async () => scheduler.quotaSnapshot;
  scheduler.refreshConversations = async () => {};
  scheduler.schedulePrecisionWake = () => {};

  async function tick(elapsed, result) {
    now += elapsed;
    outcome = result;
    const previous = calls.length;
    await scheduler.tick();
    await new Promise(setImmediate);
    assert.equal(calls.length - previous, result ? 1 : 0);
  }

  return { store, key, scheduler, quota, calls, tick, queue: () => store.getQueue(key) };
}

test('unlimited follow-ups resume the interrupted task in its original thread before appending another round', async (t) => {
  const { store, key, queue, quota, calls, tick } = createFixture(t);
  store.updateQueue(key, {
    continuousMode: true, maxAutoRounds: 0, autoRoundsDone: 200, continuePrompt: 'next round',
  });
  await tick(0, success);
  await tick(2000, { ok: false, accepted: true, quotaExhausted: true });
  const interrupted = queue().items[1];
  assert.equal(interrupted.status, 'waiting_quota');
  assert.equal(interrupted.wasInterrupted, true);
  assert.equal(interrupted.isAutoLoop, true);
  await tick(30000);
  assert.equal(queue().autoRoundsDone, 200);

  quota.hasQuota = true;
  const delays = [0, 15000, 15000, 60000];
  for (const [index, delay] of delays.entries()) {
    await tick(delay, noFocus);
    const waiting = queue().items[1];
    assert.equal(queue().items.length, 2);
    assert.equal(waiting.id, interrupted.id);
    assert.equal(waiting.status, 'waiting_desktop');
    assert.equal(waiting.lastProgress, 'partial progress');
    assert.equal(waiting.turnAccepted, false);
    assert.equal(calls.at(-1), 'resume interrupted work');
    assert.equal(waiting.desktopRetries, index + 1);
    const backoff = index < 2 ? 15000 : 60000;
    assert.equal(Date.parse(waiting.nextRetryAt) - Date.now(), backoff);
  }
  assert.match(queue().items[1].lastError, /60 秒后自动复查/);
  await tick(59999);
  await tick(1, success);
  const completed = queue().items[1];
  assert.equal(completed.id, interrupted.id);
  assert.equal(completed.desktopRetries, 0);
  assert.equal(completed.status, 'done');
  assert.equal(completed.lastSummary, 'finished');
  assert.equal(completed.resultThreadId, 'original');
  assert.equal(queue().autoRoundsDone, 201);
  assert.equal(calls.at(-1), 'resume interrupted work');
  await tick(2000, success);
  assert.equal(calls.at(-1), 'next round');
  assert.equal(queue().autoRoundsDone, 202);
});

test('pause and drain cutoff block the pending desktop recheck', async (t) => {
  const { store, key, scheduler, queue, tick } = createFixture(t);
  store.updateSettings({ desktopMaxAttempts: 1 });
  await tick(0, noFocus);
  assert.equal(Date.parse(queue().items[0].nextRetryAt) - Date.now(), 60000);
  scheduler.cancelQueueRun(key);
  await tick(60000);
  store.updateQueue(key, { paused: false });
  await tick(3600000);
  assert.equal(store.getSettings().operatingMode, 'workday');
  assert.equal(queue().paused, true);
  await tick(60000);
});

test('drafts, uncertain receipts and unverified targets never enter repeated window checks', async (t) => {
  const { store, key, queue, tick } = createFixture(t);
  store.updateSettings({ desktopMaxAttempts: 1 });
  for (const result of [
    { ok: false, retryBeforePaste: false, lastError: 'draft' },
    { ...noFocus, needsConfirmation: true },
    { ...noFocus, accepted: true },
    { ok: false, retryBeforePaste: true, lastError: 'unknown target' },
  ]) {
    store.updateItem(key, queue().items[0].id, { status: 'queued', needsConfirmation: false });
    await tick(0, result);
    assert.equal(queue().items[0].status, 'failed');
    assert.equal(Boolean(queue().items[0].needsConfirmation), Boolean(result.needsConfirmation));
    assert.equal(queue().items[0].nextRetryAt, null);
    await tick(120000);
  }
});
