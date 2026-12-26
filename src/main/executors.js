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

function killProcessTree(pid) {
  if (!pid) return Promise.resolve();
  if (process.platform !== 'win32') {
    try {
      process.kill(pid, 'SIGTERM');
    } catch (_) {}
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve();
    };

    try {
      const killer = spawn('taskkill', ['/pid', String(pid), '/t', '/f'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.once('error', finish);
      killer.once('close', finish);
      timer = setTimeout(finish, 1200);
    } catch (_) {
      finish();
    }
  });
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

function summarizeJsonEvent(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const type = obj.type || obj.event || '';

  if (type === 'error' || obj.error) {
    const msg =
      typeof obj.error === 'string'
        ? obj.error
        : obj.error?.message || obj.message || JSON.stringify(obj);
    return { level: 'error', text: msg };
  }

  if (type === 'thread.started' || type === 'session.started') {
    const sid = extractSessionIdFromJson(obj);
    return { level: 'info', text: `会话已连接 (${sid || 'unknown'})` };
  }

  if (obj.item && typeof obj.item === 'object') {
    const item = obj.item;
    const itemType = item.type || '';
    if (itemType === 'agent_message' || itemType === 'assistant_message' || itemType === 'message') {
      const text = item.text || item.content || '';
      if (text) return { level: 'assistant', text: String(text) };
    }
    if (itemType === 'command_execution') {
      const cmd = item.command || '';
      const status = item.status || type;
      return { level: 'tool', text: `[命令 ${status}] ${cmd}`.trim() };
    }
    if (itemType === 'file_change' || itemType === 'patch_apply') {
      return { level: 'tool', text: `[文件修改] ${item.path || item.status || ''}`.trim() };
    }
    if (itemType === 'reasoning') {
      const t = item.text || '';
      if (t) return { level: 'dim', text: `[思考] ${String(t).slice(0, 260)}` };
    }
  }

  if (typeof obj.text === 'string' && obj.text.trim()) {
    return { level: 'assistant', text: obj.text.trim() };
  }
  if (typeof obj.message === 'string' && obj.message.trim()) {
    return { level: 'info', text: obj.message.trim() };
  }
  if (typeof obj.result === 'string' && obj.result.trim()) {
    return { level: 'assistant', text: obj.result.trim() };
  }
  if (type === 'turn.completed' || type === 'turn.failed') {
    return {
      level: type === 'turn.failed' ? 'error' : 'info',
      text: type === 'turn.failed' ? `回合失败: ${obj.error?.message || ''}` : '本回合执行完成',
    };
  }
  return null;
}

function buildCodexArgs(task, settings, useResumeSession, outputFile) {
  const model = task.model || settings.defaultCodexModel;
  const perm = task.permissionMode || settings.defaultCodexPermission || 'approve-for-me';

  const args = ['exec'];
  if (useResumeSession && task.sessionId) args.push('resume');
  args.push('--json', '--skip-git-repo-check', '--output-last-message', outputFile);

  if (useResumeSession && task.sessionId) {
    if (model) args.push('-m', model);
    if (task.reasoningEffort) args.push('-c', `model_reasoning_effort=${task.reasoningEffort}`);
    if (perm === 'bypass') {
      args.push('--dangerously-bypass-approvals-and-sandbox');
    }
    args.push(task.sessionId, '-');
    return args;
  }

  if (task.workDir) args.push('-C', task.workDir);
  if (model) args.push('-m', model);
  if (task.reasoningEffort) args.push('-c', `model_reasoning_effort=${task.reasoningEffort}`);

  if (perm === 'bypass') {
    args.push('--dangerously-bypass-approvals-and-sandbox');
  } else if (perm === 'read-only') {
    args.push('-s', 'read-only');
  } else if (perm === 'workspace-write') {
    args.push('-s', 'workspace-write');
  } else {
    args.push('--approve-for-me');
  }

  args.push('-');
  return args;
}

function buildAntigravityArgs(task, settings, useResumeSession) {
  const model = task.model || settings.defaultAgyModel;
  const mode = task.permissionMode || settings.defaultAgyMode || 'auto';
  const args = ['--output-format', 'stream-json'];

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

  args.push('-p', '-');
  return args;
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
  onAssistantMessage,
  onProgress,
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

    const handleStdoutLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;

      if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        try {
          const obj = JSON.parse(trimmed);
          if (isCodex) return handleCodexEvent(obj);
          const sid = extractSessionIdFromJson(obj);
          if (sid && sid !== capturedSessionId) {
            capturedSessionId = sid;
            onSessionId(sid);
          }
          const summary = summarizeJsonEvent(obj);
          if (summary) {
            onLog(summary.level, summary.text);
            if (summary.level === 'assistant') {
              lastAssistantText = summary.text;
              onAssistantMessage(summary.text);
            }
            if (summary.level === 'error') {
              lastErrorText = summary.text;
              if (isQuotaErrorText(summary.text)) detectedQuotaError = true;
            }
          }
          if (isQuotaErrorText(trimmed)) {
            detectedQuotaError = true;
          }
          if (isWriterConflictText(trimmed)) {
            detectedWriterConflict = true;
          }
          return;
        } catch (_) {}
      }

      if (!isCodex) onLog('stdout', trimmed);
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
      if (wrongThread) {
        lastErrorText = 'Codex CLI 返回了不同的对话，请在原对话核对。';
        detectedQuotaError = false;
      }
      const ok = !cancelled && code === 0 && !detectedQuotaError && !detectedWriterConflict &&
        !turnFailed && !wrongThread && (!isCodex || Boolean(lastAssistantText));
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
        accepted: turnStarted,
        exitCode: code,
        sessionId: capturedSessionId,
        lastError: ok ? null : lastErrorText,
        lastMessage: lastAssistantText,
      });
    });

    try {
      child.stdin.write(String(promptText) + '\n', 'utf8');
      child.stdin.end();
    } catch (err) {
      onLog('error', `写入提示词到 stdin 失败: ${err.message}`);
    }
  });

  return {
    promise,
    cancel() {
      if (cancelled) return;
      cancelled = true;
      if (child && child.pid) {
        onLog('warn', '正在终止任务进程树...');
        try {
          child.stdin?.destroy();
          child.stdout?.destroy();
          child.stderr?.destroy();
        } catch (_) {}
        killProcessTree(child.pid).finally(() => {
          try {
            child.kill('SIGKILL');
          } catch (_) {}
        });
        cancelTimer = setTimeout(() => {
          finish({
            ok: false,
            cancelled: true,
            quotaExhausted: false,
            writerConflict: false,
            exitCode: null,
            sessionId: capturedSessionId,
            lastError: '已停止，进程清理超时但调度状态已释放',
            lastMessage: lastAssistantText,
          });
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
    const canUseDesktop =
      task.executor === 'codex' &&
      useResumeSession &&
      Boolean(task.sessionId);

    if (canUseDesktop) {
      const desktopHandle = createCodexDesktopTask({
        threadId: task.sessionId,
        title: task.title,
        promptText,
        onLog,
        onAccepted,
        onTransport,
        onProgress: options.onProgress,
        onStopUnconfirmed: options.onStopUnconfirmed,
        canSubmit: options.canSubmit,
      });
      currentHandle = desktopHandle;
      if (cancelled) desktopHandle.cancel();
      const desktopResult = await desktopHandle.promise;

      if (desktopResult.mode === 'result') {
        return desktopResult.result;
      }
      if (cancelled || options.canSubmit?.() === false) return cancelledTaskResult(task.sessionId);
      onTransport?.('cli');
      onLog('warn', 'Codex 桌面端已关闭，使用 CLI 继续原对话。');
    }

    if (cancelled) return cancelledTaskResult(task.sessionId);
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
