const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const test = require('node:test');
const conversations = require('../src/main/conversations');
const rollout = require('../src/main/codex-rollout');

test('two Codex windows serialize navigation, paste, enter and stop while both monitors stay live', {
  skip: process.platform !== 'win32', timeout: 15000,
}, async (t) => {
  const output = path.resolve(__dirname, '../dist');
  fs.mkdirSync(output, { recursive: true });
  const dir = fs.mkdtempSync(path.join(output, 'windows-'));
  const ids = ['10000000-1234-4321-9999-000000000001', '20000000-1234-4321-9999-000000000002'];
  const file = (id) => path.join(dir, 'rollout-' + id + '.jsonl');
  const append = (id, type, fields) => fs.appendFileSync(file(id), JSON.stringify({
    type: 'event_msg', payload: { type, turn_id: 'turn-' + id, ...fields },
  }) + '\n');
  for (const id of ids) {
    fs.writeFileSync(file(id), JSON.stringify({ type: 'session_meta', payload: { id } }) + '\n');
  }
  const active = new Set();
  const events = [];
  const monitors = [];
  const watch = rollout.monitorRollout;
  t.mock.method(rollout, 'monitorRollout', (name, options) => {
    const monitor = watch(name, { ...options, interval: 10 });
    monitors.push(monitor);
    return monitor;
  });
  t.after(() => {
    for (const monitor of monitors) monitor.cancel();
    fs.rmSync(dir, { recursive: true });
  });
  t.mock.method(conversations, 'findCodexConversation', async (id) => ({
    rolloutPath: file(id), title: id, turnId: active.has(id) ? 'turn-' + id : 'previous',
    turnType: active.has(id) ? 'task_started' : 'task_complete',
  }));

  // Mock only the OS boundary. The real desktop submit, stop and rollout paths run.
  const load = Module._load;
  t.mock.method(Module, '_load', function (name, ...args) {
    if (name !== 'electron') return load.call(this, name, ...args);
    return { shell: { openExternal: async (url) => events.push('open ' + url.split('/').at(-1)) } };
  });
  t.mock.method(require('node:child_process'), 'spawn', (_exe, _args, { env }) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    const close = () => setImmediate(() => child.emit('close', 0));
    const id = env.QUOTAPILOT_THREAD_ID;
    const action = env.QUOTAPILOT_ACTION;
    if (!action) {
      setImmediate(() => { child.stdout.write('READY\n'); close(); });
      return child;
    }
    let step = action === 'stop' ? 'STOP' : 'PASTE';
    const ask = () => setImmediate(() => child.stdout.write(step + '\n'));
    child.stdin.on('data', (answer) => {
      assert.equal(answer.toString(), 'OK\n');
      events.push(step + ' ' + id);
      if (step === 'PASTE') {
        step = 'SEND';
        return ask();
      }
      if (step === 'STOP') {
        append(id, 'turn_aborted');
      } else {
        active.add(id);
        append(id, 'task_started');
        // Delay the first receipt until the second thread has received Enter.
        if (id === ids[1]) {
          for (const thread of [ids[1], ids[0]]) append(thread, 'user_message', { message: thread });
        }
        child.stdout.write('SENT\n');
      }
      close();
    });
    ask();
    return child;
  });
  const { createCodexDesktopTask } = require('../src/main/codex-desktop');
  const received = [];
  const both = Promise.withResolvers();
  const tasks = ids.map((threadId) => createCodexDesktopTask({
    threadId, promptText: threadId, onLog() {},
    onAccepted(turnId) {
      received.push(turnId);
      if (received.length === 2) both.resolve();
    },
  }));
  const cancelled = createCodexDesktopTask({ threadId: ids[0], promptText: 'cancel', onLog() {} });
  cancelled.cancel();
  await both.promise;
  assert.equal((await cancelled.promise).result.cancelled, true);
  assert.deepEqual(received.sort(), ids.map((id) => 'turn-' + id));
  for (const task of tasks) task.cancel();
  const outcomes = await Promise.all(tasks.map((task) => task.promise));
  assert.ok(outcomes.every(({ result }) => result.accepted && result.aborted));
  assert.deepEqual(events, [
    ...ids.flatMap((id) => ['open ' + id, 'PASTE ' + id, 'SEND ' + id]),
    ...ids.flatMap((id) => ['open ' + id, 'STOP ' + id]),
  ]);
});
