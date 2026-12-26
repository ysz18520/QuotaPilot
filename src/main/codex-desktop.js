const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { listCodexConversations } = require('./conversations');

const POLL_INTERVAL_MS = 2000;
const START_TIMEOUT_MS = 45000;
const POWERSHELL_TIMEOUT_MS = 15000;
const QUOTA_ERROR_RE = /\b429\b|usage\s+limit|rate[\s_-]*limit|quota[\s_-]*(exceeded|exhausted|reached|limit)|out\s+of\s+(its\s+)?allowance|too\s+many\s+requests|resource[\s_-]*exhausted|额度用尽|已达上限|限流/i;

const DESKTOP_DETECT_SCRIPT = String.raw`
$found = $false
try {
  $processes = Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 }
  foreach ($process in $processes) {
    try {
      if ($process.Path -and $process.Path -match 'OpenAI\.Codex') {
        $found = $true
        break
      }
    } catch {}
  }
} catch {}

if (-not $found) {
  try {
    $process = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
      Where-Object { $_.ExecutablePath -and $_.ExecutablePath -match 'OpenAI\.Codex' } |
      Select-Object -First 1
    if ($process) {
      $windowProcess = Get-Process -Id $process.ProcessId -ErrorAction SilentlyContinue
      $found = $windowProcess -and $windowProcess.MainWindowHandle -ne 0
    }
  } catch {}
}

if ($found) { Write-Output 'QUOTAPILOT_CODEX_DESKTOP_READY' }
else { Write-Output 'QUOTAPILOT_CODEX_DESKTOP_NOT_FOUND' }
`;

const SEND_PROMPT_SCRIPT = String.raw`
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class QuotaPilotUser32 {
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extraInfo);
  [DllImport("user32.dll")] public static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extraInfo);
}
'@

$threadId = $env:QUOTAPILOT_THREAD_ID
$promptBytes = [Convert]::FromBase64String($env:QUOTAPILOT_PROMPT_B64)
$prompt = [Text.Encoding]::UTF8.GetString($promptBytes)
$vkControl = 0x11
$vkA = 0x41
$vkV = 0x56
$vkEnter = 0x0D
$keyUp = 0x0002
$mouseLeftDown = 0x0002
$mouseLeftUp = 0x0004

$process = $null
try {
  $process = Get-Process -ErrorAction SilentlyContinue |
    Where-Object {
      $_.MainWindowHandle -ne 0 -and $_.Path -and $_.Path -match 'OpenAI\.Codex'
    } |
    Select-Object -First 1
} catch {}

if (-not $process) {
  try {
    $cimProcess = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
      Where-Object { $_.ExecutablePath -and $_.ExecutablePath -match 'OpenAI\.Codex' } |
      Select-Object -First 1
    if ($cimProcess) {
      $process = Get-Process -Id $cimProcess.ProcessId -ErrorAction SilentlyContinue
    }
  } catch {}
}

if (-not $process -or $process.MainWindowHandle -eq 0) {
  [Console]::Error.WriteLine('CODEX_DESKTOP_NOT_FOUND')
  exit 10
}

$hwnd = [IntPtr]$process.MainWindowHandle
[QuotaPilotUser32]::ShowWindow($hwnd, 9) | Out-Null
[QuotaPilotUser32]::SetForegroundWindow($hwnd) | Out-Null
Start-Sleep -Milliseconds 250

$window = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
if (-not $window) {
  [Console]::Error.WriteLine('CODEX_DESKTOP_WINDOW_NOT_FOUND')
  exit 11
}

$editCondition = [System.Windows.Automation.PropertyCondition]::new(
  [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
  [System.Windows.Automation.ControlType]::Edit
)
$edits = $window.FindAll([System.Windows.Automation.TreeScope]::Descendants, $editCondition)
$edit = $null
for ($index = 0; $index -lt $edits.Count; $index++) {
  $candidate = $edits.Item($index)
  try {
    if ($candidate.Current.ClassName -eq 'ProseMirror' -or $candidate.Current.Name -eq '和 Codex 一起工作') {
      $edit = $candidate
      break
    }
  } catch {}
}
if (-not $edit -and $edits.Count -eq 1) {
  $edit = $edits.Item(0)
}
if (-not $edit) {
  [Console]::Error.WriteLine('CODEX_DESKTOP_INPUT_NOT_FOUND')
  exit 12
}

$originalClipboard = $null
$hadTextClipboard = $false
try {
  if ([System.Windows.Forms.Clipboard]::ContainsText()) {
    $originalClipboard = [System.Windows.Forms.Clipboard]::GetText()
    $hadTextClipboard = $true
  }
} catch {}

try {
  $edit.SetFocus()
} catch {}

try {
  $rect = $edit.Current.BoundingRectangle
  if ($rect.Width -gt 0 -and $rect.Height -gt 0) {
    [QuotaPilotUser32]::SetCursorPos(
      [int]($rect.Left + ($rect.Width / 2)),
      [int]($rect.Top + ($rect.Height / 2))
    ) | Out-Null
    [QuotaPilotUser32]::mouse_event($mouseLeftDown, 0, 0, 0, [UIntPtr]::Zero)
    [QuotaPilotUser32]::mouse_event($mouseLeftUp, 0, 0, 0, [UIntPtr]::Zero)
  }
} catch {}

Start-Sleep -Milliseconds 100
[QuotaPilotUser32]::SetForegroundWindow($hwnd) | Out-Null
[QuotaPilotUser32]::keybd_event($vkControl, 0, 0, [UIntPtr]::Zero)
[QuotaPilotUser32]::keybd_event($vkA, 0, 0, [UIntPtr]::Zero)
[QuotaPilotUser32]::keybd_event($vkA, 0, $keyUp, [UIntPtr]::Zero)
[QuotaPilotUser32]::keybd_event($vkControl, 0, $keyUp, [UIntPtr]::Zero)

[System.Windows.Forms.Clipboard]::SetText($prompt)
[QuotaPilotUser32]::keybd_event($vkControl, 0, 0, [UIntPtr]::Zero)
[QuotaPilotUser32]::keybd_event($vkV, 0, 0, [UIntPtr]::Zero)
[QuotaPilotUser32]::keybd_event($vkV, 0, $keyUp, [UIntPtr]::Zero)
[QuotaPilotUser32]::keybd_event($vkControl, 0, $keyUp, [UIntPtr]::Zero)
Start-Sleep -Milliseconds 250
[QuotaPilotUser32]::keybd_event($vkEnter, 0, 0, [UIntPtr]::Zero)
[QuotaPilotUser32]::keybd_event($vkEnter, 0, $keyUp, [UIntPtr]::Zero)
Start-Sleep -Milliseconds 150

try {
  if ($hadTextClipboard) {
    [System.Windows.Forms.Clipboard]::SetText($originalClipboard)
  } else {
    [System.Windows.Forms.Clipboard]::Clear()
  }
} catch {}

Write-Output ('QUOTAPILOT_CODEX_PROMPT_SENT ' + $threadId)
`;

const STOP_PROMPT_SCRIPT = String.raw`
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class QuotaPilotStopUser32 {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extraInfo);
}
'@

$process = $null
try {
  $process = Get-Process -ErrorAction SilentlyContinue |
    Where-Object {
      $_.MainWindowHandle -ne 0 -and $_.Path -and $_.Path -match 'OpenAI\.Codex'
    } |
    Select-Object -First 1
} catch {}
if (-not $process) { exit 0 }

[QuotaPilotStopUser32]::SetForegroundWindow([IntPtr]$process.MainWindowHandle) | Out-Null
Start-Sleep -Milliseconds 50
[QuotaPilotStopUser32]::keybd_event(0x1B, 0, 0, [UIntPtr]::Zero)
[QuotaPilotStopUser32]::keybd_event(0x1B, 0, 0x0002, [UIntPtr]::Zero)
Write-Output 'QUOTAPILOT_CODEX_PROMPT_STOP_SENT'
`;

function getPowerShellPath() {
  if (process.platform !== 'win32') return null;
  return process.env.SystemRoot
    ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : 'powershell.exe';
}

function encodePowerShell(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

function runPowerShell(script, env = {}, timeoutMs = POWERSHELL_TIMEOUT_MS) {
  const executable = getPowerShellPath();
  if (!executable) {
    return Promise.resolve({ code: -1, stdout: '', stderr: 'Windows PowerShell is unavailable' });
  }

  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let stdout = '';
    let stderr = '';
    let child = null;

    const finish = (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ code, stdout, stderr });
    };

    try {
      child = spawn(
        executable,
        [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-Sta',
          '-EncodedCommand',
          encodePowerShell(script),
        ],
        {
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, ...env },
        }
      );
    } catch (error) {
      finish(-1);
      return;
    }

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.once('error', () => finish(-1));
    child.once('close', (code) => finish(code));

    timer = setTimeout(() => {
      try {
        child.kill();
      } catch (_) {}
      finish(-1);
    }, timeoutMs);
  });
}

async function isCodexDesktopRunning() {
  if (process.platform !== 'win32') return false;
  const result = await runPowerShell(DESKTOP_DETECT_SCRIPT);
  return result.code === 0 && result.stdout.includes('QUOTAPILOT_CODEX_DESKTOP_READY');
}

async function openCodexThread(threadId) {
  const uri = `codex://threads/${encodeURIComponent(String(threadId))}`;
  try {
    const { shell } = require('electron');
    if (shell && typeof shell.openExternal === 'function') {
      await shell.openExternal(uri);
      return true;
    }
  } catch (_) {}

  if (process.platform !== 'win32') return false;
  return new Promise((resolve) => {
    const child = spawn('cmd.exe', ['/d', '/s', '/c', `start "" "${uri}"`], {
      windowsHide: true,
      stdio: 'ignore',
    });
    child.once('error', () => resolve(false));
    child.once('close', (code) => resolve(code === 0));
  });
}

async function sendPromptToCodexDesktop(threadId, promptText) {
  if (process.platform !== 'win32') {
    return { ok: false, safeToFallback: true, error: 'Codex 桌面端直发仅支持 Windows' };
  }

  const env = {
    QUOTAPILOT_THREAD_ID: String(threadId),
    QUOTAPILOT_PROMPT_B64: Buffer.from(String(promptText), 'utf8').toString('base64'),
  };

  for (let attempt = 0; attempt < 3; attempt++) {
    const result = await runPowerShell(SEND_PROMPT_SCRIPT, env);
    if (result.code === 0 && result.stdout.includes('QUOTAPILOT_CODEX_PROMPT_SENT')) {
      return { ok: true };
    }
    if (attempt < 2) await delay(1000);

    const diagnostic = `${result.stdout}\n${result.stderr}`;
    if (/CODEX_DESKTOP_(NOT_FOUND|WINDOW_NOT_FOUND|INPUT_NOT_FOUND)/.test(diagnostic)) {
      return { ok: false, safeToFallback: true, error: '未能定位 Codex 桌面端原窗口的 ProseMirror 输入框' };
    }
  }

  return { ok: false, safeToFallback: false, error: 'Codex 桌面端发送结果不确定，为避免重复发送已停止本次任务' };
}

function sendStopToCodexDesktop() {
  if (process.platform !== 'win32') return;
  runPowerShell(STOP_PROMPT_SCRIPT, {}, 5000).catch(() => {});
}

async function resolveRolloutPath(threadId, currentPath) {
  if (currentPath) return currentPath;
  try {
    const conversations = await listCodexConversations(200);
    const conversation = conversations.find((entry) => entry.id === String(threadId));
    return conversation?.rolloutPath || '';
  } catch (_) {
    return '';
  }
}

function readRolloutChunk(rolloutPath, offset) {
  if (!rolloutPath || !fs.existsSync(rolloutPath)) return { text: '', offset };
  try {
    const data = fs.readFileSync(rolloutPath);
    const start = Math.min(Math.max(0, offset), data.length);
    return { text: data.subarray(start).toString('utf8'), offset: data.length };
  } catch (_) {
    return { text: '', offset };
  }
}

function extractEventPayload(obj) {
  if (!obj || typeof obj !== 'object') return null;
  if (obj.type === 'event_msg' && obj.payload && typeof obj.payload === 'object') return obj.payload;
  return obj;
}

function extractAssistantText(obj, payload) {
  const candidates = [
    payload?.last_agent_message,
    obj?.last_agent_message,
    obj?.item?.text,
    obj?.item?.content,
    obj?.text,
    obj?.message,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return '';
}

function monitorRollout(rolloutPath, onLog, onAssistantMessage) {
  let offset = 0;
  try {
    if (rolloutPath && fs.existsSync(rolloutPath)) offset = fs.statSync(rolloutPath).size;
  } catch (_) {}

  let started = false;
  let cancelled = false;
  let settled = false;
  let timer = null;
  let startTimer = null;
  let resolvePromise = null;
  let lastError = '';
  let lastMessage = '';
  let pendingLine = '';

  const promise = new Promise((resolve) => {
    resolvePromise = resolve;
  });

  const finish = (result) => {
    if (settled) return;
    settled = true;
    if (timer) clearInterval(timer);
    if (startTimer) clearTimeout(startTimer);
    resolvePromise(result);
  };

  const poll = () => {
    const chunk = readRolloutChunk(rolloutPath, offset);
    offset = chunk.offset;
    if (!chunk.text) return;

    const lines = `${pendingLine}${chunk.text}`.split(/\r?\n/);
    pendingLine = lines.pop() || '';

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (QUOTA_ERROR_RE.test(trimmed)) {
        lastError = trimmed;
      }

      let obj = null;
      try {
        obj = JSON.parse(trimmed);
      } catch (_) {
        continue;
      }
      const payload = extractEventPayload(obj);
      if (!payload) continue;

      if (payload.type === 'task_started') {
        started = true;
        onLog('info', 'Codex 桌面端已确认接收原窗口指令');
      }

      const assistantText = extractAssistantText(obj, payload);
      if (assistantText) {
        lastMessage = assistantText;
        onAssistantMessage(assistantText);
      }

      if (payload.type === 'task_complete' && started) {
        const rawLastAgentMessage = payload.last_agent_message;
        const emptyLastAgentMessage =
          rawLastAgentMessage === null ||
          (typeof rawLastAgentMessage === 'string' && rawLastAgentMessage.trim() === '');
        const quotaExhausted = Boolean(lastError) || emptyLastAgentMessage;
        finish({
          ok: !quotaExhausted,
          cancelled: false,
          quotaExhausted,
          writerConflict: false,
          exitCode: 0,
          sessionId: null,
          lastError: quotaExhausted ? lastError || 'Codex 桌面端回合结束时未返回消息，可能触发 429 或额度上限' : null,
          lastMessage,
        });
        return;
      }
    }
  };

  timer = setInterval(poll, POLL_INTERVAL_MS);
  startTimer = setTimeout(() => {
    if (started || settled) return;
    finish({
      ok: false,
      cancelled: false,
      quotaExhausted: false,
      writerConflict: false,
      exitCode: -1,
      sessionId: null,
      lastError: '已提交到 Codex 桌面端，但 45 秒内没有观察到新的 task_started 事件',
      lastMessage,
    });
  }, START_TIMEOUT_MS);

  return {
    promise,
    cancel() {
      if (settled) return;
      cancelled = true;
      sendStopToCodexDesktop();
      finish({
        ok: false,
        cancelled: true,
        quotaExhausted: false,
        writerConflict: false,
        exitCode: null,
        sessionId: null,
        lastError: '已停止 Codex 桌面端当前指令',
        lastMessage,
      });
    },
  };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createCodexDesktopTask({
  threadId,
  rolloutPath,
  promptText,
  onLog,
  onAssistantMessage,
}) {
  let cancelled = false;
  let currentMonitor = null;
  let settled = false;
  let resolvePromise = null;

  const promise = new Promise((resolve) => {
    resolvePromise = resolve;
  });

  const finish = (result) => {
    if (settled) return;
    settled = true;
    resolvePromise(result);
  };

  (async () => {
    if (cancelled) {
      finish({ mode: 'result', result: { ok: false, cancelled: true, quotaExhausted: false, writerConflict: false, exitCode: null, sessionId: threadId, lastError: '已停止', lastMessage: '' } });
      return;
    }

    if (!threadId || !(await isCodexDesktopRunning())) {
      finish({ mode: 'fallback', reason: 'Codex 桌面端未打开或没有可用窗口' });
      return;
    }

    onLog('info', '检测到 Codex 桌面端，正在切换到原对话窗口...');
    await openCodexThread(threadId);
    await delay(800);
    if (cancelled) {
      finish({ mode: 'result', result: { ok: false, cancelled: true, quotaExhausted: false, writerConflict: false, exitCode: null, sessionId: threadId, lastError: '已停止', lastMessage: '' } });
      return;
    }

    const targetRolloutPath = await resolveRolloutPath(threadId, rolloutPath);
    if (!targetRolloutPath) {
      finish({ mode: 'fallback', reason: '无法定位该 Codex 对话的 rollout 文件，回退到 CLI' });
      return;
    }

    currentMonitor = monitorRollout(targetRolloutPath, onLog, onAssistantMessage);
    const sent = await sendPromptToCodexDesktop(threadId, promptText);
    if (!sent.ok) {
      currentMonitor.cancel();
      if (sent.safeToFallback) {
        finish({ mode: 'fallback', reason: sent.error || 'Codex 桌面端原窗口发送失败' });
      } else {
        finish({
          mode: 'result',
          result: {
            ok: false,
            cancelled: false,
            quotaExhausted: false,
            writerConflict: false,
            exitCode: -1,
            sessionId: threadId,
            lastError: sent.error || 'Codex 桌面端发送结果不确定，为避免重复发送已停止本次任务',
            lastMessage: '',
          },
        });
      }
      return;
    }

    onLog('info', '指令已粘贴并发送到 Codex 桌面端原窗口，等待 rollout 完成事件...');
    if (cancelled) currentMonitor.cancel();
    const result = await currentMonitor.promise;
    finish({ mode: 'result', result });
  })().catch((error) => {
    finish({ mode: 'fallback', reason: error.message || 'Codex 桌面端直发异常' });
  });

  return {
    promise,
    cancel() {
      cancelled = true;
      if (currentMonitor) {
        currentMonitor.cancel();
      } else if (!settled) {
        finish({ mode: 'result', result: { ok: false, cancelled: true, quotaExhausted: false, writerConflict: false, exitCode: null, sessionId: threadId, lastError: '已停止', lastMessage: '' } });
      }
    },
  };
}

module.exports = {
  createCodexDesktopTask,
  isCodexDesktopRunning,
  monitorRollout,
  sendPromptToCodexDesktop,
};
