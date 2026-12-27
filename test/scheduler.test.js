const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { Store } = require('../src/main/store');
const { Scheduler } = require('../src/main/scheduler');
const { monitorRollout } = require('../src/main/codex-rollout');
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
  scheduler.startItemRun = (queue, head) => sends.push([queue.threadId, head.id]);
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
