const fs = require('fs');
const { StringDecoder } = require('string_decoder');

const BLOCK_SIZE = 256 * 1024;
const MAX_LINE = 4 * 1024 * 1024;
const TURN_STARTED = '原回合已启动，等待指令回执。';
const QUOTA_ERROR = /\b429\b|usage[\s_-]*limit|out of credits|rate[\s_-]*limit|quota[\s_-]*(exceeded|exhausted|reached|limit)|out\s+of\s+(its\s+)?allowance|not\s+asked\s+again\s+before|insufficient[_\s-]*quota|too\s+many\s+requests|resource[_\s-]*exhausted|额度用尽|已达上限|已达到使用上限|限流/i;

function isQuotaErrorText(text) {
  return QUOTA_ERROR.test(String(text || ''));
}

function messageText(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => typeof part === 'string' ? part : part?.text || part?.output_text)
    .filter((text) => typeof text === 'string')
    .join('\n')
    .trim();
}

function parseRecord(line) {
  try {
    const record = JSON.parse(line);
    const event = record.type === 'event_msg' ? record.payload : record;
    if (!event) return null;
    const item = record.type === 'response_item' ? record.payload : event.item || (event.type === 'agent_message' ? event : null);
    const turnId = event.turn_id || item?.turn_id || item?.internal_chat_message_metadata_passthrough?.turn_id;
    return { event, item, turnId, timestamp: record.timestamp };
  } catch {
    return null;
  }
}

function assistantText(item, phase) {
  if (item?.phase !== phase) return '';
  if (item.type !== 'AgentMessage' && item.type !== 'agent_message' && item.role !== 'assistant') return '';
  return messageText(item.content || item.text || item.message);
}

function commandProgress(count) {
  return `本轮已执行 ${count} 条命令`;
}

// Verify the session itself, including for queues restored from an older version.
function rolloutSize(file, threadId) {
  const fd = fs.openSync(file, 'r');
  try {
    const header = Buffer.alloc(BLOCK_SIZE);
    const length = fs.readSync(fd, header, 0, header.length, 0);
    const newline = header.subarray(0, length).indexOf(10);
    const record = parseRecord(header.toString('utf8', 0, newline < 0 ? length : newline));
    if (record?.event.type !== 'session_meta' || record.event.payload?.id !== threadId) {
      throw new Error('对话与记录文件不匹配，请刷新对话列表。');
    }
    return fs.fstatSync(fd).size;
  } finally {
    fs.closeSync(fd);
  }
}

// Read only as far back as needed. Skip oversized tool records without
// accidentally treating a partial record as an independent JSON event.
async function* readBackwards(file, end, includeAnswers = false) {
  const handle = await fs.promises.open(file, 'r');
  let tail = Buffer.alloc(0);
  let skipping = false;
  let blockSize = 32768;
  try {
    while (end > 0) {
      const length = Math.min(blockSize, end);
      blockSize = BLOCK_SIZE;
      end -= length;
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, end);
      if (bytesRead !== length) return;
      const block = Buffer.concat([buffer, tail]);
      let right = block.length;
      while (right > 0) {
        const newline = block.lastIndexOf(10, right - 1);
        if (newline < 0 && end > 0) break;
        const line = block.subarray(newline + 1, right);
        right = Math.max(0, newline);
        if (skipping) {
          skipping = false;
          continue;
        }
        if (!line.length || line.length > MAX_LINE || line[0] !== 123) continue;
        const prefix = line.toString('utf8', 0, 240);
        if (!/task_complete|task_started|turn_aborted/.test(prefix) &&
            !(includeAnswers && /item_completed|response_item|agent_message|compacted/.test(prefix))) continue;
        const record = parseRecord(line);
        if (record) yield { ...record, offset: end + newline + 1 };
      }
      skipping ||= right > MAX_LINE;
      tail = skipping ? Buffer.alloc(0) : Buffer.from(block.subarray(0, right));
    }
  } finally {
    await handle.close();
  }
}

async function lastTurnEvent(file, size) {
  for await (const { event } of readBackwards(file, size)) {
    if (['task_started', 'turn_aborted', 'task_complete'].includes(event.type)) return event;
  }
  return null;
}

async function latestConclusion(file, threadId) {
  let completion = null;
  for await (const { event, turnId, item, timestamp } of readBackwards(file, rolloutSize(file, threadId), true)) {
    if (event.thread_id && event.thread_id !== threadId) continue;
    if (event.type === 'task_complete') {
      completion = event.error ? null : { turnId, timestamp };
      if (completion) {
        const text = messageText(event.last_agent_message);
        if (text) return { text, timestamp, turnId };
      }
    } else if (event.type === 'task_started' || event.type === 'turn_aborted' ||
               event.type === 'compacted' || item?.type === 'ContextCompaction') {
      completion = null;
    } else if (completion && (!turnId || turnId === completion.turnId)) {
      const text = assistantText(item, 'final_answer');
      if (text) return { ...completion, text };
    }
  }
  return null;
}

// A pending or interrupted turn can have progress without a final answer.
// Never cross a turn boundary to fill in an empty progress report.
async function latestProgress(file, threadId, targetTurnId) {
  if (!targetTurnId) return null;
  let commands = 0;
  let lastCommandAt;
  let crossedCompaction = false;
  for await (const { event, turnId, item, timestamp } of readBackwards(file, rolloutSize(file, threadId), true)) {
    if (event.thread_id && event.thread_id !== threadId) continue;
    if (event.type === 'task_started') {
      if (turnId !== targetTurnId || !commands) return null;
      return { text: commandProgress(commands), timestamp: lastCommandAt, turnId };
    }
    if (turnId && turnId !== targetTurnId) continue;
    if (event.type === 'task_complete' && !event.error && messageText(event.last_agent_message)) return null;
    if (event.type === 'compacted' || item?.type === 'ContextCompaction') crossedCompaction = true;
    if (!crossedCompaction && assistantText(item, 'final_answer')) return null;
    const text = assistantText(item, 'commentary');
    if (text) return { text, timestamp, turnId: targetTurnId };
    if (event.type === 'item_completed' && item?.type === 'CommandExecution') {
      commands++;
      lastCommandAt ||= timestamp;
    }
  }
  return null;
}

// Re-read the original turn from its exact byte boundary. A newer turn, a
// rewritten file or a missing receipt must never trigger a fresh submission.
async function reconnectRollout(file, options) {
  const { threadId, expectedTurnId } = options;
  const size = rolloutSize(file, threadId);
  for await (const { event, turnId, offset } of readBackwards(file, size)) {
    if (!['task_started', 'turn_aborted', 'task_complete'].includes(event.type)) continue;
    if (turnId !== expectedTurnId || (event.thread_id && event.thread_id !== threadId)) break;
    if (event.type !== 'task_started') continue;
    return monitorRollout(file, { ...options, startOffset: offset });
  }
  throw new Error('无法核对之前执行的 Codex 回合，请检查原对话。');
}

function monitorRollout(file, {
  threadId, promptText, onAccepted, onProgress, onPending, onCompaction, checkActivity, checkDesktop,
  startTimeout = 45000, interval = 500, expectedTurnId, startOffset, awaitingReceipt = false,
}) {
  const size = rolloutSize(file, threadId);
  const submittedAt = Date.now();
  let activitySince = submittedAt;
  let routeActivity = null;
  let desktopClosed = false;
  let pendingHint = '';
  let reportedHint = '';
  let reportedTurnId = null;
  let offset = startOffset ?? size;
  const decoder = new StringDecoder('utf8');
  const expected = promptText.trim().replace(/\r\n/g, '\n');
  let turnId = null;
  let accepted = false;
  let finalAnswer = '';
  let lastProgress = '';
  let commands = 0;
  let pending = '';
  let skipLine = false;
  let settled = false;
  let resolve;
  const promise = new Promise((done) => { resolve = done; });

  function finish(result) {
    if (settled) return;
    settled = true;
    clearTimeout(timeout);
    clearInterval(timer);
    resolve({ sessionId: threadId, turnId, accepted, ...result });
  }

  function fail(lastError, quotaExhausted = false) {
    finish({ ok: false, lastError, quotaExhausted });
  }

  function reportPending() {
    if (accepted || settled || !pendingHint || (expectedTurnId && !awaitingReceipt)) return;
    if (reportedHint === pendingHint && reportedTurnId === turnId) return;
    reportedHint = pendingHint;
    reportedTurnId = turnId;
    onPending?.(turnId, pendingHint);
  }

  function consume(line) {
    const parsed = parseRecord(line);
    if (!parsed) return;
    const { event, item, timestamp, turnId: id } = parsed;
    if (event.thread_id && event.thread_id !== threadId) return;

    if (event.type === 'task_started') {
      if (!id || (expectedTurnId && id !== expectedTurnId) || (turnId && turnId !== id)) {
        fail('原对话回合发生变化，请核对发送结果。');
        return;
      }
      if (!turnId) {
        turnId = id;
        const startedAt = Date.parse(timestamp);
        if (Number.isFinite(startedAt)) activitySince = expectedTurnId ? startedAt : Math.max(startedAt, submittedAt);
        pendingHint = TURN_STARTED;
      }
      return;
    }
    if (!turnId || (id && id !== turnId)) return;

    // Context compaction can emit a final_answer for its summary mid-turn.
    // Only text after that boundary may stand in for an empty task_complete.
    if (event.type === 'compacted' || item?.type === 'ContextCompaction') {
      finalAnswer = '';
      if (!accepted) {
        pendingHint = event.type === 'item_started' ? '正在压缩上下文，等待指令回执。' : '上下文已压缩，等待指令回执。';
        if (event.type === 'item_completed') {
          const elapsed = event.completed_at_ms - event.started_at_ms;
          onCompaction?.(Number.isFinite(elapsed) && elapsed > 0 ? elapsed : null);
        }
      }
      return;
    }

    // Match the submitted prompt as well as the turn. Environment and tool
    // messages may also be represented as user-role response items.
    if (!accepted) {
      if ((event.type === 'token_count' || (event.type === 'token_usage_record' &&
          event.payload?.thread_id === threadId && event.payload.turn_id === turnId)) && pendingHint === TURN_STARTED) {
        pendingHint = '原回合已有用量记录，等待指令回执，可能正在压缩上下文。';
      }
      const isPrompt = item?.type === 'UserMessage' || item?.role === 'user' || event.type === 'user_message';
      if (isPrompt) {
        const text = messageText(item?.content || event.message).replace(/\r\n/g, '\n');
        if (text === expected) {
          accepted = true;
          clearTimeout(timeout);
          onAccepted?.(turnId);
        } else if (event.type === 'user_message' || (item?.type === 'UserMessage' && event.type === 'item_completed')) {
          fail('原对话收到的内容与排队指令不符，请核对后重试。');
        }
        return;
      }
    }

    if (event.type === 'turn_aborted') {
      finish({ ok: false, aborted: accepted, lastError: 'Codex 已中断本轮，后续指令已暂停。' });
      return;
    }
    if (event.type === 'error' || event.type === 'task_complete' && event.error) {
      const error = event.error || event;
      const detail = typeof error === 'string' ? error : error.message || 'Codex 执行失败';
      const quota = isQuotaErrorText(detail) || isQuotaErrorText(JSON.stringify(error.codex_error_info));
      fail(quota ? 'Codex 额度不足，等待恢复。' : detail, quota);
      return;
    }
    if (!accepted) {
      if (event.type === 'task_complete') fail('未能确认原对话收到本条指令，请核对后重试。');
      return;
    }
    if (event.type === 'task_complete') {
      const lastMessage = messageText(event.last_agent_message) || finalAnswer;
      if (lastMessage) finish({ ok: true, lastMessage });
      else fail('本轮结束时没有最终回复，请在原对话核对。');
      return;
    }
    finalAnswer = assistantText(item, 'final_answer') || finalAnswer;
    const progress = assistantText(item, 'commentary');
    if (progress && progress !== lastProgress) {
      finalAnswer = '';
      lastProgress = progress;
      onProgress?.(progress, timestamp);
    } else if (!lastProgress && !finalAnswer && event.type === 'item_completed' && item?.type === 'CommandExecution') {
      commands++;
      onProgress?.(commandProgress(commands), timestamp);
    }
  }

  function poll() {
    if (settled) return;
    let fd;
    try {
      const { size } = fs.statSync(file);
      if (size < offset) return fail('对话记录已重写，请在原对话核对本轮结果。');
      if (size === offset) return;
      fd = fs.openSync(file, 'r');
      const buffer = Buffer.alloc(Math.min(BLOCK_SIZE, size - offset));
      while (offset < size && !settled) {
        const read = fs.readSync(fd, buffer, 0, Math.min(buffer.length, size - offset), offset);
        if (!read) break;
        offset += read;
        const lines = (pending + decoder.write(buffer.subarray(0, read))).split('\n');
        pending = lines.pop();
        for (const line of lines) {
          if (!skipLine && line) consume(line);
          skipLine = false;
          if (settled) return;
        }
        if (pending.length > MAX_LINE || skipLine) {
          skipLine = true;
          pending = '';
        }
      }
      reportPending();
    } catch {
      fail('无法读取原对话记录，请核对本轮结果。');
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  // Codex can write task_started before compaction and the user message only
  // afterwards. A live turn or a matching route keeps the original watcher
  // for this thread. Only the prompt can authorize acceptance or stop.
  async function verifyActivity() {
    poll();
    if (accepted || settled) return;
    const before = offset;
    let activity;
    let closed = false;
    try {
      activity = await checkActivity?.(activitySince);
    } catch { /* Older Magpie versions may not expose per-session usage. */ }
    poll();
    if (accepted || settled) return;
    if (activity && (!routeActivity || activity.time > routeActivity.time)) {
      routeActivity = activity;
      pendingHint = activity.compact ? 'Magpie 已记录本对话的上下文压缩，等待指令回执。'
        : 'Magpie 已记录本对话的用量，等待指令回执。';
      reportPending();
      desktopClosed = false;
    } else if (!turnId && !routeActivity) {
      return fail('未收到原对话的发送回执，请核对后重试。');
    } else {
      try {
        closed = (await checkDesktop?.()) === false;
      } catch { /* An unavailable desktop check is not evidence of closure. */ }
      poll();
      if (accepted || settled) return;
      if (closed && desktopClosed && before === offset) {
        return fail('Codex 桌面端已关闭，未能核对指令回执，请检查原对话。');
      }
      desktopClosed = closed && before === offset;
    }
    timeout = setTimeout(verifyActivity, startTimeout);
  }

  const timer = setInterval(poll, interval);
  let timeout = setTimeout(verifyActivity, startTimeout);

  if (expectedTurnId) {
    poll();
    if (!accepted && !(awaitingReceipt && turnId === expectedTurnId)) {
      fail('无法核对之前发送的指令，请检查原对话。');
    }
  }

  return {
    promise,
    isActive() {
      poll();
      return accepted && !settled;
    },
    cancel() {
      poll();
      const shouldStop = accepted && !settled;
      finish({ ok: false, cancelled: true });
      return shouldStop;
    },
  };
}

module.exports = { lastTurnEvent, monitorRollout, reconnectRollout, latestConclusion, latestProgress, isQuotaErrorText, messageText };
