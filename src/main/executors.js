const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { createCodexDesktopTask } = require('./codex-desktop');

const os = require('os');
const { randomUUID } = require('crypto');
const { isQuotaErrorText, messageText } = require('./codex-rollout');

const WRITER_CONFLICT_RE = /thread-store conflict|already has an active writer/i;

function isWriterConflictText(text) {
  if (!text) return false;
  return WRITER_CONFLICT_RE.test(text);
}

function killProcessTree(child, onLog) {
  if (process.platform !== 'win32') {
    child.kill('SIGTERM');
    return;
  }

  // Killing cmd.exe alone can orphan the actual CLI and its subprocesses.
  // Leave the handle available for another stop attempt if taskkill fails.
  const failed = () => onLog('warn', '无法确认进程树已终止，等待 CLI 退出回执。');
  try {
    const killer = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 1200,
    });
    killer.once('error', failed);
    killer.once('close', (code) => {
      if (code && child.exitCode === null) failed();
    });
  } catch {
    failed();
  }
}

function quoteCmdArg(arg) {
  const str = String(arg);
  if (!/[\s"&|<>^()]/.test(str)) return str;
  return `"${str.replace(/"/g, '\\"')}"`;
}

function spawnCli(binPath, args, options) {
  const isCmdScript = /\.(cmd|bat)$/i.test(binPath);
  if (process.platform === 'win32' && isCmdScript) {
    const cmdLine = `"${binPath}" ${args.map(quoteCmdArg).join(' ')}`;
    return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${cmdLine}"`], {
      ...options,
      windowsVerbatimArguments: true,
      windowsHide: true,
    });
  }
  return spawn(binPath, args, {
    ...options,
    windowsHide: true,
  });
}

function extractSessionIdFromJson(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const candidates = [
    obj.thread_id,
    obj.session_id,
    obj.conversation_id,
    obj.conversationId,
    obj.sessionId,
    obj.threadId,
    obj.thread && obj.thread.id,
    obj.session && obj.session.id,
    obj.conversation && obj.conversation.id,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim().length >= 8) return c.trim();
  }
  return null;
}

function agyErrorMessage(error) {
  if (typeof error === 'string') return error;
  return error?.message || error?.status || 'Antigravity 执行失败';
}

function buildCodexArgs(task, settings, useResumeSession, outputFile) {
  const model = task.model || (!useResumeSession && settings.defaultCodexModel);
  const perm = task.permissionMode || settings.defaultCodexPermission || 'approve-for-me';

  const args = ['exec'];
  // Sandbox and approval options belong to exec, before the resume subcommand.
  if (perm === 'bypass') {
    args.push('--dangerously-bypass-approvals-and-sandbox');
  } else if (perm === 'read-only' || perm === 'workspace-write') {
    args.push('-s', perm);
  } else if (!useResumeSession || task.permissionMode === 'approve-for-me') {
    args.push('--approve-for-me');
  }

  if (useResumeSession && task.sessionId) args.push('resume');
  else if (task.workDir) args.push('-C', task.workDir);
  args.push('--json', '--skip-git-repo-check', '--output-last-message', outputFile);
  if (model) args.push('-m', model);
  if (task.reasoningEffort) args.push('-c', `model_reasoning_effort=${task.reasoningEffort}`);
  if (useResumeSession && task.sessionId) args.push(task.sessionId);
  args.push('-');
  return args;
}

function buildAntigravityArgs(task, settings, useResumeSession) {
  const model = task.model || (!useResumeSession && settings.defaultAgyModel);
  const mode = task.permissionMode || settings.defaultAgyMode || 'auto';
  // Keep the language server in this process tree so stopping the CLI stops its work.
  const args = ['--no-server', '--input-format', 'stream-json', '--output-format', 'stream-json'];

  if (useResumeSession && task.sessionId) {
    args.push('--conversation', task.sessionId);
  }
  if (model) args.push('--model', model);
  if (task.reasoningEffort) args.push('--effort', task.reasoningEffort);

  if (mode === 'bypass') {
    args.push('--dangerously-skip-permissions');
  } else if (['plan', 'accept-edits', 'auto'].includes(mode)) {
    args.push('--mode', mode);
  }

  return args;
}

function agyInput(promptText) {
  return JSON.stringify({ event: 'user', message: { content: String(promptText) } });
}

function createCliTask({
  task,
  settings,
  useResumeSession,
  promptText,
  turnLabel,
  onLog,
  onSessionId,
  onAccepted,
  onProgress,
  onStopUnconfirmed,
}) {
  const workDir = task.workDir && fs.existsSync(task.workDir) ? task.workDir : process.cwd();
  const isCodex = task.executor === 'codex';
  const binPath = isCodex ? settings.codexPath : settings.agyPath;
  const outputFile = isCodex ? path.join(os.tmpdir(), 'quotapilot-' + randomUUID() + '.txt') : null;
  const args = isCodex
    ? buildCodexArgs(task, settings, useResumeSession, outputFile)
    : buildAntigravityArgs(task, settings, useResumeSession);

  let child = null;
  let cancelled = false;
  let detectedQuotaError = false;
  let detectedWriterConflict = false;
  let lastErrorText = '';
  let lastAssistantText = '';
  let capturedSessionId = task.sessionId || null;
  let wrongThread = false;
  let turnFailed = false;
  let turnStarted = false;
  let settled = false;
  let cancelTimer = null;
  let resolvePromise = null;

  const finish = (result) => {
    if (settled) return;
    settled = true;
    if (cancelTimer) clearTimeout(cancelTimer);
    if (outputFile) {
      try {
        fs.unlinkSync(outputFile);
      } catch (error) {
        if (error.code !== 'ENOENT') onLog('warn', '未能移除临时结果文件');
      }
    }
    resolvePromise(result);
  };

  onLog('info', `启动命令: ${path.basename(binPath)} ${args.join(' ')}`);
  onLog('info', `工作目录: ${workDir}${turnLabel ? ` · ${turnLabel}` : ''}`);
  onLog('dim', `发送指令: ${String(promptText).slice(0, 220)}${String(promptText).length > 220 ? '...' : ''}`);

  const promise = new Promise((resolve) => {
    resolvePromise = resolve;
    try {
      child = spawnCli(binPath, args, {
        cwd: workDir,
        env: {
          ...process.env,
          PYTHONIOENCODING: 'utf-8',
          FORCE_COLOR: '0',
          NO_COLOR: '1',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      const msg = `启动执行器失败: ${err.message}`;
      onLog('error', msg);
      finish({
        ok: false,
        cancelled: false,
        quotaExhausted: false,
        exitCode: -1,
        sessionId: capturedSessionId,
        lastError: msg,
        lastMessage: lastAssistantText,
      });
      return;
    }

    let stdoutBuf = '';
    let stderrBuf = '';

    const handleCodexEvent = (obj) => {
      if (obj.type === 'thread.started') {
        const sid = extractSessionIdFromJson(obj);
        if (sid && capturedSessionId && sid !== capturedSessionId) {
          wrongThread = true;
        } else if (sid && !capturedSessionId) {
          capturedSessionId = sid;
          onSessionId(sid);
        }
      } else if (obj.type === 'turn.started' && !wrongThread) {
        turnStarted = true;
        onAccepted(obj.turn_id);
      } else if (obj.type === 'error' || obj.type === 'turn.failed') {
        const error = obj.error || obj;
        lastErrorText = typeof error === 'string' ? error : error.message || 'Codex 执行失败';
        detectedQuotaError ||= isQuotaErrorText(lastErrorText) || isQuotaErrorText(JSON.stringify(error.codex_error_info));
        detectedWriterConflict ||= isWriterConflictText(lastErrorText);
        turnFailed ||= obj.type === 'turn.failed';
      } else if (turnStarted && !wrongThread && obj.type === 'item.completed' && obj.item?.type === 'agent_message') {
        const text = messageText(obj.item.text || obj.item.content);
        if (obj.item.phase === 'final_answer') lastAssistantText = text;
        else if (text && (!obj.item.phase || obj.item.phase === 'commentary')) onProgress?.(text, obj.timestamp);
      }
    };

    let responseStep;
    let responseText = '';
    let lastUpdate = 0;
    let completedTools = 0;

    const handleAgyEvent = (obj) => {
      const step = obj.step_update;
      const result = obj.result;
    const sid = extractSessionIdFromJson(obj) || extractSessionIdFromJson(obj.init) ||
      extractSessionIdFromJson(step) || extractSessionIdFromJson(result);
      if (sid && capturedSessionId && sid !== capturedSessionId) wrongThread = true;
      if (wrongThread) return;
      if (sid && !capturedSessionId) {
        capturedSessionId = sid;
        onSessionId(sid);
      }

      const failure = obj.error || result?.error || (result?.status && result.status !== 'SUCCESS' && result.status);
      if (failure || obj.event === 'error' || obj.type === 'error') {
        turnFailed = true;
        lastErrorText = agyErrorMessage(failure || obj.message);
        detectedQuotaError ||= isQuotaErrorText(lastErrorText) || isQuotaErrorText(failure?.code);
        onLog('error', lastErrorText);
        return;
      }
      if (step && !turnStarted && capturedSessionId &&
          (step.step_type !== 'user_input' || step.state === 'DONE')) {
        turnStarted = true;
        onAccepted?.(capturedSessionId);
      }
      if (step?.step_type === 'agent_response') {
        if (responseStep !== step.step_index) {
          responseStep = step.step_index;
          responseText = '';
        }
        responseText += step.text_delta || '';
        if (responseText && (step.state === 'DONE' || Date.now() - lastUpdate >= 500)) {
          lastUpdate = Date.now();
          onProgress?.(responseText.trim(), obj.timestamp);
        }
      } else if (step?.step_type === 'tool' && step.state === 'DONE') {
        completedTools++;
        onProgress?.('本轮已完成 ' + completedTools + ' 次工具调用', obj.timestamp);
      }

      const answer = typeof result === 'string' ? result : result?.response;
      if (typeof answer === 'string') {
        lastAssistantText = answer.trim();
      } else if (!obj.event && obj.item?.type === 'agent_message') {
        const text = messageText(obj.item.text || obj.item.content);
        if (obj.item.phase === 'final_answer') lastAssistantText = text;
        else if (text) onProgress?.(text, obj.timestamp);
      }
    };

    const handleStdoutLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        let obj;
        try { obj = JSON.parse(trimmed); } catch { return; }
        if (isCodex) handleCodexEvent(obj);
        else handleAgyEvent(obj);
        return;
      }
      if (isQuotaErrorText(trimmed)) {
        detectedQuotaError = true;
        lastErrorText = trimmed;
      }
      if (isWriterConflictText(trimmed)) {
        detectedWriterConflict = true;
        lastErrorText = trimmed;
      }
    };

    const handleStderrLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      if (!isCodex) onLog('stderr', trimmed);
      if (isQuotaErrorText(trimmed)) {
        detectedQuotaError = true;
        lastErrorText = trimmed;
      } else if (isWriterConflictText(trimmed)) {
        detectedWriterConflict = true;
        lastErrorText = trimmed;
      } else if (!lastErrorText && /error|failed|exception/i.test(trimmed)) {
        lastErrorText = trimmed;
      }
    };

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdin.on('error', (error) => {
      if (!cancelled) lastErrorText = error.message;
    });
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk;
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() || '';
      for (const l of lines) handleStdoutLine(l);
    });

    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk;
      const lines = stderrBuf.split(/\r?\n/);
      stderrBuf = lines.pop() || '';
      for (const l of lines) handleStderrLine(l);
    });

    child.on('error', (err) => {
      const msg = `子进程错误 (${binPath}): ${err.message}`;
      lastErrorText = msg;
      onLog('error', msg);
    });

    child.on('close', (code) => {
      if (stdoutBuf.trim()) handleStdoutLine(stdoutBuf);
      if (stderrBuf.trim()) handleStderrLine(stderrBuf);

      if (isCodex && !cancelled && code === 0 && !turnFailed) {
        // CLI JSON can contain unlabelled commentary. The output file is the final reply only.
        try {
          lastAssistantText = fs.readFileSync(outputFile, 'utf8').trim() || lastAssistantText;
        } catch (error) {
          if (error.code !== 'ENOENT') lastErrorText = '无法读取 Codex 最终回复';
        }
        if (lastAssistantText) detectedQuotaError = false;
        else if (!lastErrorText) lastErrorText = 'Codex 未返回最终回复，请查看原对话。';
      }
      if (!isCodex && !cancelled && code === 0 && !turnFailed) {
        if (lastAssistantText) detectedQuotaError = false;
        else if (!lastErrorText) lastErrorText = 'Antigravity 未返回最终回复，请核对原对话。';
      }
      // A new queue needs an ID to resume. Starting the next prompt without
      // one would silently create another conversation.
      const missingSession = !capturedSessionId && (turnStarted || Boolean(lastAssistantText));
      const unverifiedSession = wrongThread || missingSession;
      if (unverifiedSession) {
        lastErrorText = wrongThread
          ? 'CLI 返回了不同的对话，请在原对话核对。'
          : 'CLI 未返回新对话 ID，请核对客户端中的执行结果。';
        detectedQuotaError = false;
        detectedWriterConflict = false;
      }
      const ok = !cancelled && code === 0 && !detectedQuotaError && !detectedWriterConflict &&
        !turnFailed && !unverifiedSession && Boolean(lastAssistantText);
      if (!ok && !cancelled && !lastErrorText) {
        lastErrorText = detectedQuotaError
          ? '触发限流或额度耗尽 (429)'
          : `进程非正常退出，退出码: ${code}`;
      }

      finish({
        ok,
        cancelled,
        quotaExhausted: detectedQuotaError,
        writerConflict: detectedWriterConflict,
        needsConfirmation: unverifiedSession || (!cancelled && !ok && !detectedQuotaError && turnStarted),
        accepted: turnStarted,
        exitCode: code,
        sessionId: capturedSessionId,
        lastError: ok ? null : lastErrorText,
        lastMessage: lastAssistantText,
      });
    });

    try {
      const input = isCodex ? String(promptText) : agyInput(promptText);
      child.stdin.write(input + '\n', 'utf8');
      child.stdin.end();
    } catch (err) {
      onLog('error', `写入提示词到 stdin 失败: ${err.message}`);
    }
  });

  return {
    promise,
    cancel() {
      if (settled || cancelTimer) return;
      cancelled = true;
      if (child?.pid && child.exitCode === null) {
        onLog('warn', '正在终止任务进程树...');
        killProcessTree(child, onLog);
        cancelTimer = setTimeout(() => {
          cancelTimer = null;
          if (!settled) onStopUnconfirmed?.();
        }, 1500);
      }
    },
  };
}

function cancelledTaskResult(sessionId) {
  return {
    ok: false,
    cancelled: true,
    quotaExhausted: false,
    writerConflict: false,
    exitCode: null,
    sessionId: sessionId || null,
    lastError: '已停止当前指令',
    lastMessage: '',
  };
}

function executeTask(options) {
  const {
    task,
    useResumeSession,
    promptText,
    onLog,
    onAccepted,
    onTransport,
  } = options;

  let cancelled = false;
  let currentHandle = null;

  const promise = (async () => {
    const canUseResumeThread =
      task.executor === 'codex' &&
      useResumeSession &&
      Boolean(task.sessionId);
    const canUseDesktop = canUseResumeThread && (!task.desktopOverride || options.reconnect);

    if (canUseDesktop) {
      const desktopHandle = createCodexDesktopTask({
        threadId: task.sessionId,
        title: task.title,
        promptText,
        confirmedDraft: options.confirmedDraft,
        reconnect: options.reconnect,
        magpiePath: options.settings?.magpiePath,
        onPending: options.onPending,
        onLog,
        onAccepted,
        onTransport,
        onProgress: options.onProgress,
        onStopUnconfirmed: options.onStopUnconfirmed,
        canSubmit: options.canSubmit,
        onWindowReleased: options.onWindowReleased,
      });
      currentHandle = desktopHandle;
      if (cancelled) desktopHandle.cancel();
      const desktopResult = await desktopHandle.promise;

      if (desktopResult.mode === 'result') {
        return desktopResult.result;
      }
      if (cancelled || options.canSubmit?.() === false) return cancelledTaskResult(task.sessionId);
      onLog('warn', 'Codex 桌面端已关闭，使用 CLI 继续原对话。');
    }

    if (canUseResumeThread && task.desktopOverride) {
      onLog('info', '本条指令设置了模型或权限覆盖，使用 CLI resume 写入原对话。');
    }

    if (cancelled || options.canSubmit?.() === false) return cancelledTaskResult(task.sessionId);
    onTransport?.('cli');
    const cliHandle = createCliTask(options);
    currentHandle = cliHandle;
    if (cancelled) cliHandle.cancel();
    return cliHandle.promise;
  })();

  return {
    promise,
    cancel() {
      cancelled = true;
      if (currentHandle) currentHandle.cancel();
    },
  };
}

module.exports = {
  executeTask,
  isQuotaErrorText,
  isWriterConflictText,
};
