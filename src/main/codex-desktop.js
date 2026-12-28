const path = require('path');
const { spawn } = require('child_process');
const { findCodexConversation, matchesCodexPaste } = require('./conversations');
const { monitorRollout, reconnectRollout } = require('./codex-rollout');
const { fetchCodexActivity } = require('./magpie');

const DESKTOP_DETECT_SCRIPT = String.raw`
$process = Get-Process -Name ChatGPT,Codex -ErrorAction SilentlyContinue |
  Where-Object {
    $_.Path -match 'OpenAI\.Codex_' -and
      ($_.MainWindowHandle -ne 0 -or $_.ProcessName -eq 'ChatGPT' -or $_.Path -match '\\app\\Codex\.exe$')
  } |
  Select-Object -First 1
if ($process) { Write-Output 'READY' } else { Write-Output 'CLOSED' }
`;

const COMPOSER_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class QuotaPilotWindow {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr SetActiveWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, ref uint processId);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber();
  [DllImport("wtsapi32.dll", CharSet=CharSet.Unicode)] static extern bool WTSQuerySessionInformation(IntPtr server, int sessionId, int info, out IntPtr data, out int length);
  [DllImport("wtsapi32.dll")] static extern void WTSFreeMemory(IntPtr data);
  public static bool IsInteractiveSession() {
    int session = System.Diagnostics.Process.GetCurrentProcess().SessionId;
    IntPtr data;
    int length;
    if (!WTSQuerySessionInformation(IntPtr.Zero, session, 25, out data, out length)) return false;
    try {
      // WTSINFOEX level 1, active connection, unlocked session.
      return length >= 20 && Marshal.ReadInt32(data) == 1 && Marshal.ReadInt32(data, 8) == session &&
        Marshal.ReadInt32(data, 12) == 0 && Marshal.ReadInt32(data, 16) == 1;
    } finally { WTSFreeMemory(data); }
  }
}
'@

function Get-Controls($parent, $type) {
  $condition = [System.Windows.Automation.PropertyCondition]::new(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty, $type
  )
  $parent.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition)
}

function Get-ComposerText($edit) {
  $pattern = $null
  if ($edit.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$pattern)) {
    $value = $pattern.DocumentRange.GetText(-1)
    # Chromium can expose the accessible name as the text of an empty editor.
    if ($value.Trim() -ceq $edit.Current.Name -and $edit.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pattern)) {
      $value = $pattern.Current.Value
    }
  } else {
    $value = $edit.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).Current.Value
  }
  ($value.Replace([string][char]0x200B, '') -replace '\r\n?', [char]10).Trim()
}

function Test-ThreadDocument($candidate) {
  if ($candidate.Current.IsOffscreen) { return $false }
  $url = $candidate.GetCurrentPropertyValue([System.Windows.Automation.ValuePattern]::ValueProperty)
  if ($url -match '/(?:threads?|local)/([0-9a-f-]{36})(?:[/?#]|$)') {
    return $Matches[1] -eq $env:QUOTAPILOT_THREAD_ID
  }
  $name = $candidate.Current.Name.Trim()
  return $name -ceq $env:QUOTAPILOT_TITLE -or $name -ceq ($env:QUOTAPILOT_TITLE + ' - Codex')
}

function Test-Target {
  return [QuotaPilotWindow]::GetForegroundWindow() -eq $hwnd -and (Test-ThreadDocument $document)
}

function Test-WindowControl {
  if (-not $direct) { return Test-Target }
  return [QuotaPilotWindow]::IsInteractiveSession() -and (Test-ThreadDocument $document)
}

function Get-SubmitButton {
  $label = '^(?:发送(?:消息|提示词|指令|提示)?|提交(?:消息|提示词|指令)?|Send(?: message| prompt)?|Submit(?: message| prompt)?)\s*(?:[（(]?\s*(?:Enter|Return|↵)\s*[）)]?)?$'
  Get-Controls $document ([System.Windows.Automation.ControlType]::Button) |
    Where-Object { ([string]$_.Current.Name).Trim() -match $label -and $_.Current.IsEnabled -and -not $_.Current.IsOffscreen }
}

function Test-PromptText {
  $actual = Get-ComposerText $edit
  if ($actual -ceq $expected) { return $true }
  # An embedded paste can be exposed as a single object by TextPattern.
  if ($actual -and $actual -cne [string][char]0xFFFC) { return $false }
  $value = $edit.GetCurrentPropertyValue([System.Windows.Automation.ValuePattern]::ValueProperty)
  return ($value -is [string] -and ($value -replace '\r\n?', [char]10).Trim() -ceq $expected)
}

function Write-TextMismatch {
  $actual = Get-ComposerText $edit
  $value = [string]$edit.GetCurrentPropertyValue([System.Windows.Automation.ValuePattern]::ValueProperty)
  [Console]::WriteLine("MISMATCH $($expected.Length) $($actual.Length) $($value.Length)")
}

function Confirm-Action($action) {
  [Console]::WriteLine($action)
  return [Console]::ReadLine() -ceq 'OK'
}

function Get-StopButtons($document) {
  $stopLabel = '^(?:停止(?:生成|回复|响应|本轮对话|当前任务|当前回合)?|中断(?:当前回合|本轮对话)?|Stop(?: generating| response| task| turn| streaming)?|Interrupt(?: turn)?)\s*(?:[（(]?\s*(?:Esc(?:ape)?|⎋)\s*[）)]?)?$'
  Get-Controls $document ([System.Windows.Automation.ControlType]::Button) |
    Where-Object { ([string]$_.Current.Name).Trim() -match $stopLabel -and $_.Current.IsEnabled -and -not $_.Current.IsOffscreen }
}

function Activate-CodexWindow($window, $processId) {
  if ([QuotaPilotWindow]::IsIconic($window)) { [QuotaPilotWindow]::ShowWindow($window, 9) | Out-Null }
  if ([QuotaPilotWindow]::GetForegroundWindow() -eq $window) { return $true }

  [QuotaPilotWindow]::SetForegroundWindow($window) | Out-Null
  if ([QuotaPilotWindow]::GetForegroundWindow() -eq $window) { return $true }
  try { $script:windowShell.AppActivate($processId) | Out-Null } catch {}

  $currentThread = [QuotaPilotWindow]::GetCurrentThreadId()
  $foreground = [QuotaPilotWindow]::GetForegroundWindow()
  if ($foreground -eq $window) { return $true }
  [uint32]$foregroundPid = 0
  [uint32]$targetPid = 0
  $foregroundThread = if ($foreground -ne [IntPtr]::Zero) {
    [QuotaPilotWindow]::GetWindowThreadProcessId($foreground, [ref]$foregroundPid)
  } else { 0 }
  $targetThread = [QuotaPilotWindow]::GetWindowThreadProcessId($window, [ref]$targetPid)
  $attachedThreads = @()
  try {
    foreach ($thread in @($foregroundThread, $targetThread)) {
      if ($thread -and $thread -ne $currentThread -and $attachedThreads -notcontains $thread) {
        if ([QuotaPilotWindow]::AttachThreadInput($currentThread, $thread, $true)) {
          $attachedThreads += $thread
        }
      }
    }
    [QuotaPilotWindow]::BringWindowToTop($window) | Out-Null
    [QuotaPilotWindow]::SetActiveWindow($window) | Out-Null
    [QuotaPilotWindow]::SetForegroundWindow($window) | Out-Null
  } finally {
    foreach ($thread in $attachedThreads) {
      [QuotaPilotWindow]::AttachThreadInput($currentThread, $thread, $false) | Out-Null
    }
  }
  return [QuotaPilotWindow]::GetForegroundWindow() -eq $window
}

$process = Get-Process -Name ChatGPT,Codex -ErrorAction SilentlyContinue |
  Where-Object { $_.MainWindowHandle -ne 0 -and $_.Path -match 'OpenAI\.Codex_' } |
  Select-Object -First 1
if (-not $process) { exit 10 }
$hwnd = [IntPtr]$process.MainWindowHandle
$script:windowShell = $null
try { $script:windowShell = New-Object -ComObject WScript.Shell } catch {}
[System.Windows.Forms.Application]::DoEvents()
[void](Activate-CodexWindow $hwnd $process.Id)
$root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
$deadline = [DateTime]::UtcNow.AddSeconds(7)
$focusDeadline = [DateTime]::UtcNow.AddSeconds(2)
$direct = $false
$failure = 11
do {
  try {
    $failure = 11
    $documents = @(Get-Controls $root ([System.Windows.Automation.ControlType]::Document) |
      Where-Object { Test-ThreadDocument $_ })
    if ($documents.Count -eq 1) {
      $document = $documents[0]
      $edits = @()
      if ($env:QUOTAPILOT_ACTION -ne 'stop') {
        $edits = @(Get-Controls $document ([System.Windows.Automation.ControlType]::Edit) |
          Where-Object { $_.Current.ClassName -match '(^|\s)ProseMirror(\s|$)' -and $_.Current.IsEnabled -and -not $_.Current.IsOffscreen })
      }
      if ($edits.Count -gt 1) { exit 18 }
      if ($env:QUOTAPILOT_ACTION -ne 'stop' -and $edits.Count -eq 0) { $failure = 17 }
      elseif (-not (Activate-CodexWindow $hwnd $process.Id)) {
        $failure = 16
        if ([DateTime]::UtcNow -ge $focusDeadline -and (Test-ThreadDocument $document)) {
          if (-not [QuotaPilotWindow]::IsInteractiveSession()) { exit 20 }
          if ($edits.Count -eq 1) {
            try { $edits[0].SetFocus() } catch {}
            Start-Sleep -Milliseconds 150
          }
          if (-not (Test-ThreadDocument $document)) { exit 11 }
          $direct = -not (Test-Target)
          $failure = 0
          break
        }
      }
      elseif (Test-Target) { $failure = 0; break }
    }
  } catch [System.Windows.Automation.ElementNotAvailableException] {
    # The original document may have been replaced during navigation.
    $failure = 11
  }
  Start-Sleep -Milliseconds 200
} while ([DateTime]::UtcNow -lt $deadline)
if ($failure) { exit $failure }

$stopButtons = @(Get-StopButtons $document)
if ($env:QUOTAPILOT_ACTION -eq 'stop') {
  # The document can become visible before the run controls have mounted.
  if ($stopButtons.Count -eq 0) {
    Start-Sleep -Milliseconds 300
    if (-not (Test-WindowControl)) { exit 11 }
    $stopButtons = @(Get-StopButtons $document)
  }
  if ($stopButtons.Count -eq 1) {
    $invoke = $null
    if ($stopButtons[0].TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$invoke)) {
      if (-not (Confirm-Action 'STOP') -or -not (Test-WindowControl)) { exit 12 }
      try {
        $invoke.Invoke()
        if (-not (Confirm-Action 'CLICKED')) { exit 0 }
        Start-Sleep -Milliseconds 1100
      } catch {}
    }
  }

  # Only use Escape inside the verified, focused composer of the same turn.
  if ($direct) { exit 16 }
  if (-not (Confirm-Action 'CHECK') -or -not (Test-Target)) { exit 12 }
  $edits = @(Get-Controls $document ([System.Windows.Automation.ControlType]::Edit) |
    Where-Object { $_.Current.ClassName -match '(^|\s)ProseMirror(\s|$)' -and $_.Current.IsEnabled -and -not $_.Current.IsOffscreen })
  if ($edits.Count -ne 1 -or (Get-ComposerText $edits[0])) { exit 13 }
  $edits[0].SetFocus()
  Start-Sleep -Milliseconds 80
  if (-not (Confirm-Action 'ESCAPE') -or -not (Test-Target) -or -not $edits[0].Current.HasKeyboardFocus -or (Get-ComposerText $edits[0])) { exit 14 }
  [System.Windows.Forms.SendKeys]::SendWait('{ESC}')
  Write-Output 'ESCAPED'
  exit 0
}
if ($stopButtons.Count) { exit 12 }
if (-not (Test-WindowControl)) { exit 16 }

$edit = $edits[0]
$promptText = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:QUOTAPILOT_PROMPT_B64))
$expected = ($promptText -replace '\r\n?', [char]10).Trim()
$reuse = $env:QUOTAPILOT_ACTION -eq 'retryDraft'
if ($direct) {
  # No global keystrokes or clipboard changes when Windows denies foreground.
  if (-not $reuse) {
    if (Get-ComposerText $edit) { exit 13 }
    $writer = $null
    if (-not $edit.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$writer) -or $writer.Current.IsReadOnly) { exit 21 }
    if (-not (Confirm-Action 'PASTE') -or -not (Test-WindowControl)) { exit 14 }
    if (Get-ComposerText $edit) { exit 13 }
    $writer.SetValue($promptText)
  }
  $readyBy = [DateTime]::UtcNow.AddSeconds(2)
  do {
    Start-Sleep -Milliseconds 120
    if (-not (Test-WindowControl)) { exit 14 }
    $send = @(Get-SubmitButton)
    if ((Test-PromptText) -and $send.Count -eq 1) { break }
  } while ([DateTime]::UtcNow -lt $readyBy)
  if (-not (Test-PromptText)) { exit 15 }
  $submit = $null
  if ($send.Count -ne 1 -or -not $send[0].TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$submit)) { exit 22 }
  if (@(Get-StopButtons $document).Count -or -not (Confirm-Action 'SEND')) { exit 14 }
  if (-not (Test-WindowControl) -or -not (Test-PromptText) -or -not $send[0].Current.IsEnabled -or $send[0].Current.IsOffscreen) { exit 14 }
  $submit.Invoke()
  Write-Output 'CONTROL_SENT'
  exit 0
}
if (-not $reuse) {
  if (Get-ComposerText $edit) { exit 13 }
  if (-not (Confirm-Action 'PASTE')) { exit 14 }
}
$edit.SetFocus()
Start-Sleep -Milliseconds 100
if (-not (Test-Target) -or -not $edit.Current.HasKeyboardFocus) { exit 16 }

function Invoke-Paste {
  if (Get-ComposerText $edit) { exit 13 }
  $clipboard = [System.Windows.Forms.Clipboard]::GetDataObject()
  $backup = [System.Windows.Forms.DataObject]::new()
  if ($clipboard) {
    foreach ($format in $clipboard.GetFormats($false)) {
      $data = $clipboard.GetData($format, $false)
      if ($null -ne $data) { $backup.SetData($format, $false, $data) }
    }
  }
  [System.Windows.Forms.Clipboard]::SetText($promptText)
  $sequence = [QuotaPilotWindow]::GetClipboardSequenceNumber()
  try {
    if (-not (Test-Target) -or -not $edit.Current.HasKeyboardFocus -or (Get-ComposerText $edit)) { exit 14 }
    [System.Windows.Forms.SendKeys]::SendWait('^v')
    $deadline = [DateTime]::UtcNow.AddSeconds(2)
    do {
      Start-Sleep -Milliseconds 100
      if (-not (Test-Target) -or -not $edit.Current.HasKeyboardFocus) { exit 14 }
      if (Test-PromptText) { return }
    } while ([DateTime]::UtcNow -lt $deadline)
    Write-TextMismatch
    exit 15
  } finally {
    if ($sequence -eq [QuotaPilotWindow]::GetClipboardSequenceNumber()) {
      if ($clipboard) { [System.Windows.Forms.Clipboard]::SetDataObject($backup, $true, 5, 50) }
      else { [System.Windows.Forms.Clipboard]::Clear() }
    }
  }
}
if ($reuse) {
  if (-not (Test-PromptText)) { Write-TextMismatch; exit 19 }
} else {
  Invoke-Paste
}
if (-not (Confirm-Action 'SEND')) {
  if (-not $reuse -and (Test-Target) -and $edit.Current.HasKeyboardFocus -and (Test-PromptText)) {
    [System.Windows.Forms.SendKeys]::SendWait('^z')
  }
  exit 14
}
if (-not (Test-Target) -or -not $edit.Current.HasKeyboardFocus -or -not (Test-PromptText)) { exit 14 }
[System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
Write-Output 'SENT'
`;

function getPowerShellPath() {
  if (process.platform !== 'win32') return null;
  return process.env.SystemRoot
    ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : 'powershell.exe';
}

function runPowerShell(script, env = {}, confirmAction) {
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
          // spawn passes the fixed script directly to PowerShell. User text
          // stays in the environment, outside the command and its size limit.
          '-Command',
          script,
        ],
        {
          windowsHide: true,
          stdio: [confirmAction ? 'pipe' : 'ignore', 'pipe', 'pipe'],
          env: { ...process.env, ...env },
        }
      );
    } catch (error) {
      finish(-1);
      return;
    }

    // Even if the pipe breaks, hold the window until the helper exits.
    child.stdin?.on('error', () => child.kill());
    child.stdout.on('data', async (chunk) => {
      stdout += chunk.toString('utf8');
      if (!confirmAction || !/^(PASTE|SEND|STOP|CLICKED|CHECK|ESCAPE)\r?\n$/.test(stdout)) return;
      const action = stdout.trim();
      stdout = '';
      let ok = false;
      try {
        ok = await confirmAction(action);
      } catch {
        // Fail closed if the original thread can no longer be verified.
      }
      if (!settled) child.stdin.write(ok ? 'OK\n' : 'CANCEL\n');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.once('error', () => finish(-1));
    child.once('close', (code) => finish(code));

    timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        finish(-1);
      }
    }, 15000);
  });
}

async function isCodexDesktopRunning() {
  if (process.platform !== 'win32') return false;
  const result = await runPowerShell(DESKTOP_DETECT_SCRIPT);
  if (result.code !== 0 || !/^(CLOSED|READY)$/.test(result.stdout.trim())) {
    throw new Error('无法确认 Codex 桌面端状态，请核对后重试。');
  }
  return result.stdout.trim() === 'READY';
}

// The foreground window, keyboard and clipboard are shared by every thread.
// Serialize only UI operations. Rollout observation runs outside this chain.
let windowReady = Promise.resolve();
function withDesktopWindow(operation) {
  const result = windowReady.then(operation);
  windowReady = result.then(() => {}, () => {});
  return result;
}

function openCodexThread(threadId) {
  return withDesktopWindow(() => navigateToThread(threadId));
}

async function navigateToThread(threadId) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(threadId)) return false;
  try {
    const { shell } = require('electron');
    await shell.openExternal('codex://threads/' + threadId);
    return true;
  } catch {
    return false;
  }
}

async function sendPromptToCodexDesktop(threadId, title, promptText, reuseDraft, confirmAction) {
  const result = await runPowerShell(COMPOSER_SCRIPT, {
    QUOTAPILOT_ACTION: reuseDraft ? 'retryDraft' : 'send',
    QUOTAPILOT_THREAD_ID: threadId,
    QUOTAPILOT_TITLE: title,
    QUOTAPILOT_PROMPT_B64: Buffer.from(promptText, 'utf8').toString('base64'),
  }, confirmAction);
  if (result.code === 0 && result.stdout.includes('SENT')) return result.stdout.includes('CONTROL_SENT');
  const messages = {
    10: 'Codex 窗口已关闭，请重试。',
    11: '未能匹配唯一的 Codex 原对话，请核对对话标题。',
    12: '原对话仍在运行，请等它完成后重试。',
    13: '原对话有未发送的草稿，请处理后重试。',
    14: '输入焦点已改变，请核对原对话。',
    15: '粘贴内容与排队指令不符，请检查原对话输入框。',
    16: 'Codex 原对话未保持在前台。',
    17: '原对话输入框尚未就绪，请检查 Codex 窗口。',
    18: '检测到多个可用输入框，请在 Codex 中只保留目标输入框。',
    19: '原对话草稿已变更或无法核对，请检查输入框。',
    20: 'Windows 会话暂不可交互，等待桌面恢复。',
    21: '原窗口未取得焦点，输入框暂不支持直接写入。',
    22: '原窗口已填入指令，无法核对唯一的发送按钮，请检查草稿。',
  };
  const error = new Error(messages[result.code] || '桌面端发送结果待确认，请核对原对话后再试。');
  const lengths = result.stdout.trim().match(/^MISMATCH (\d+) (\d+) (\d+)$/);
  if (lengths) error.message += ' 指令长度 ' + lengths[1] + '，窗口文本长度 ' + lengths[2] + '，控件值长度 ' + lengths[3] + '。';
  // Only transient window conditions can keep polling after the fast attempts.
  error.desktopNotReady = [10, 12, 16, 17, 20, 21].includes(result.code);
  // Code 16 occurs after focus checks but always before clipboard access.
  if (result.code === 16) error.retryBeforePaste = true;
  if (result.code === 13) error.retryBeforePaste = false;
  throw error;
}

async function stopDesktopTurn(threadId, turnId, monitor, onLog) {
  const target = await findCodexConversation(threadId);
  if (!monitor.isActive() || target?.turnId !== turnId || target.turnType !== 'task_started') return;
  if (!(await navigateToThread(threadId))) return;
  const result = await runPowerShell(COMPOSER_SCRIPT, {
    QUOTAPILOT_ACTION: 'stop',
    QUOTAPILOT_THREAD_ID: threadId,
    QUOTAPILOT_TITLE: target.windowTitle || target.title,
  }, async (action) => {
    if (action === 'CLICKED') onLog('info', '已点击 Codex 停止按钮，等待回执。');
    if (!monitor.isActive()) return false;
    const current = await findCodexConversation(threadId);
    return current?.turnId === turnId && current.turnType === 'task_started' &&
      current.rolloutPath === target.rolloutPath && monitor.isActive();
  });
  if (result.stdout.includes('ESCAPED')) {
    onLog('info', '已在原对话发送 Esc，等待回执。');
  } else if (result.code && monitor.isActive()) {
    const reason = { 10: '未找到窗口', 11: '窗口或对话已切换', 12: '未能核对回合', 13: '输入框不可用或有草稿', 14: '焦点已改变', 16: '原对话未在前台' };
    onLog('warn', '停止请求未确认 · ' + (reason[result.code] || '窗口操作失败'));
  }
}

function createCodexDesktopTask({
  threadId, title, promptText, confirmedDraft, onLog, onAccepted, onTransport, onProgress,
  onStopUnconfirmed, canSubmit, onWindowReleased, reconnect, magpiePath, onPending,
}) {
  const controller = new AbortController();
  const { signal } = controller;
  let monitor;
  let targetTitle;
  let acceptedTurnId;
  let pasteAuthorized = false;
  let busyConversation;
  let stopping = false;

  // Keep the original watcher alive until Codex reports a terminal event.
  // UIA success alone does not prove the request interrupted the turn.
  async function stopIfActive() {
    if (stopping || !acceptedTurnId || !monitor?.isActive()) return;
    stopping = true;
    try {
      await withDesktopWindow(() => stopDesktopTurn(threadId, acceptedTurnId, monitor, onLog));
      if (monitor.isActive()) {
        await Promise.race([monitor.promise, new Promise((resolve) => setTimeout(resolve, 2500))]);
      }
    } catch {
      onLog('warn', '无法核对原对话的停止请求。');
    } finally {
      stopping = false;
      if (monitor.isActive()) onStopUnconfirmed?.();
    }
  }
  const stopped = { mode: 'result', result: { ok: false, cancelled: true, sessionId: threadId } };

  const watchOptions = {
    threadId, promptText, onProgress, onPending,
    checkActivity: (sinceMs) => fetchCodexActivity(magpiePath, threadId, sinceMs),
    checkDesktop: isCodexDesktopRunning,
    onCompaction: (elapsed) => {
      const duration = elapsed ? '，耗时 ' + (elapsed / 1000).toFixed(1) + ' 秒' : '';
      onLog('info', '原回合已完成上下文压缩' + duration + '。');
    },
    onAccepted: (turnId) => {
      acceptedTurnId = turnId;
      onAccepted?.(turnId);
      if (signal.aborted) return queueMicrotask(stopIfActive);
      if (!reconnect || reconnect.awaitingReceipt) onLog('info', 'Codex 原对话已收到指令，等待最终回复。');
    },
  };

  const watchResult = async () => {
    const result = await monitor.promise;
    const confirmedQuotaError = result.accepted && result.quotaExhausted;
    if (!result.ok && !result.aborted && !result.cancelled && !confirmedQuotaError) {
      result.needsConfirmation = true;
      result.quotaExhausted = false;
    }
    if (result.aborted) onLog('info', '已收到 Codex 原对话的中断回执。');
    return { mode: 'result', result };
  };

  async function submit() {
    if (signal.aborted || canSubmit?.() === false) return stopped;
    const running = await isCodexDesktopRunning();
    if (signal.aborted) return stopped;
    if (!running && confirmedDraft) throw new Error('请打开 Codex 桌面端并核对原对话草稿。');
    if (!running) return { mode: 'fallback', reason: 'Codex 桌面端未打开' };
    onTransport?.('desktop');

    const conversation = await findCodexConversation(threadId);
    if (signal.aborted) return stopped;
    if (!conversation?.rolloutPath) throw new Error('无法定位原对话的记录文件，请刷新对话列表。');
    if (confirmedDraft && (confirmedDraft.threadId !== threadId || confirmedDraft.promptText !== promptText ||
        confirmedDraft.rolloutPath !== conversation.rolloutPath || confirmedDraft.turnId !== conversation.turnId ||
        conversation.turnType === 'task_started')) {
      throw new Error('原对话或指令已变化，请重新核对。');
    }
    busyConversation = conversation.externalBusy || conversation.turnType === 'task_started';
    if (signal.aborted || canSubmit?.() === false) return stopped;
    if (busyConversation) throw new Error('Codex 正在生成回复。');
    targetTitle = conversation.windowTitle || conversation.title || title;
    onLog('info', '正在打开 Codex 原对话…');
    if (!(await navigateToThread(threadId))) throw new Error('打开 Codex 原对话失败。');
    await new Promise((resolve) => setTimeout(resolve, 800));
    if (signal.aborted) return stopped;

    const direct = await sendPromptToCodexDesktop(threadId, targetTitle, promptText, Boolean(confirmedDraft), async (action) => {
      if (signal.aborted || canSubmit?.() === false) return false;
      if (confirmedDraft && (action !== 'SEND' || !(await matchesCodexPaste(threadId, promptText)))) return false;
      const current = await findCodexConversation(threadId);
      busyConversation = current?.externalBusy || current?.turnType === 'task_started';
      if (signal.aborted || canSubmit?.() === false || !current || busyConversation ||
          current.rolloutPath !== conversation.rolloutPath || current.turnId !== conversation.turnId ||
          current.turnType !== conversation.turnType) return false;
      if (action === 'PASTE') {
        pasteAuthorized = true;
        return true;
      }
      // Take the offset just before Enter, after the paste and clipboard restore.
      monitor = monitorRollout(current.rolloutPath, watchOptions);
      return true;
    }).catch((error) => {
      // After authorizing Enter the helper can fail even though Codex received
      // the prompt. Keep reading this turn instead of submitting a second copy.
      if (!monitor) throw error;
      onLog('warn', '正在核对原对话的发送回执…');
    });
    if (direct) onLog('info', '已通过原窗口输入框和发送按钮提交，等待原回合回执。');
  }

  const promise = (async () => {
    if (reconnect) {
      monitor = await reconnectRollout(reconnect.file, {
        ...watchOptions, expectedTurnId: reconnect.expectedTurnId, awaitingReceipt: reconnect.awaitingReceipt,
      });
      if (monitor.isActive()) {
        onLog('info', '已核对原指令和回合，继续监控 Codex 原对话。');
        if (signal.aborted) stopIfActive();
      }
    } else {
      const outcome = await withDesktopWindow(submit).finally(onWindowReleased);
      if (outcome) return outcome;
    }
    return watchResult();
  })().catch((error) => {
    monitor?.cancel();
    if (reconnect) {
      return { mode: 'result', result: { ok: false, needsConfirmation: true, lastError: error.message } };
    }
    if (signal.aborted && !monitor) return stopped;
    if (busyConversation && !pasteAuthorized && !confirmedDraft) {
      return { mode: 'result', result: { ok: false, busyConversation } };
    }
    return {
      mode: 'result',
      result: {
        ok: false, sessionId: threadId, lastError: error.message,
        desktopNotReady: error.desktopNotReady,
        retryBeforePaste: !confirmedDraft && (error.retryBeforePaste ?? !pasteAuthorized),
        needsConfirmation: Boolean(confirmedDraft) || (pasteAuthorized && !error.retryBeforePaste),
      },
    };
  });

  return {
    promise,
    cancel() {
      controller.abort();
      // If Enter is in flight, onAccepted will stop only the verified turn.
      if (monitor && !acceptedTurnId) onStopUnconfirmed?.('正在等待原指令回执，核对后将停止该回合。也可直接在原对话停止。');
      stopIfActive();
    },
  };
}

module.exports = { createCodexDesktopTask, isCodexDesktopRunning, monitorRollout, openCodexThread };
