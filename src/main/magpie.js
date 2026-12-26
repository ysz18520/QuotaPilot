const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

function runMagpieJson(magpiePath, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, PYTHONIOENCODING: 'utf-8' };
    const child = spawn(magpiePath, ['quota', '--json'], {
      windowsHide: true,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill();
      } catch (_) {}
      reject(new Error(`调用 magpie quota 超时 (${timeoutMs}ms)`));
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`无法启动 Magpie CLI (${magpiePath}): ${err.message}`));
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`magpie quota 退出码 ${code}: ${(stderr || stdout).trim().slice(0, 300)}`));
        return;
      }
      const start = stdout.indexOf('[');
      const end = stdout.lastIndexOf(']');
      if (start === -1 || end === -1 || end <= start) {
        reject(new Error(`Magpie 输出中未找到有效 JSON 数组: ${stdout.slice(0, 200)}`));
        return;
      }
      try {
        const parsed = JSON.parse(stdout.slice(start, end + 1));
        resolve(parsed);
      } catch (err) {
        reject(new Error(`解析 Magpie JSON 失败: ${err.message}`));
      }
    });
  });
}

function analyzeQuota(rawEntries, settings) {
  const nowMs = Date.now();
  const ignoreFree = settings.ignoreFreeAccounts !== false;
  const disabledSet = new Set(Array.isArray(settings.disabledPins) ? settings.disabledPins : []);
  const mode = settings.operatingMode || 'workday';
  const rawReserve =
    mode === 'drain'
      ? 0
      : mode === 'workday'
        ? Number(settings.workdayMode?.weeklyReservePercent) || 0
        : Number(settings.guardrails?.weeklyReservePercent) || 0;
  const weeklyReserve = Math.max(0, Math.min(95, rawReserve));

  const codexAccounts = [];
  const geminiAccounts = [];
  const otherProviders = [];

  for (const item of rawEntries) {
    const prov = String(item.provider || '').toLowerCase();
    if (prov === 'antigravity' || prov === 'gemini' || prov === 'google') {
      geminiAccounts.push({
        provider: item.provider,
        pin: item.pin || item.user || prov,
        user: item.user || item.name || prov,
        plan: item.plan || '',
        windows: (item.windows || []).map((w) => ({
          name: w.name,
          used: Number(w.used) || 0,
          remaining: typeof w.remaining === 'number' ? w.remaining : Math.max(0, 100 - (Number(w.used) || 0)),
          resetsAt: w.resetsAt || null,
          aside: Boolean(w.aside),
        })),
        readAt: item.readAt || null,
      });
      continue;
    }
    if (item.provider !== 'codex') {
      otherProviders.push({
        provider: item.provider,
        name: item.name || item.provider,
        plan: item.plan || '',
        user: item.user || '',
        balance: item.balance || null,
        windows: item.windows || [],
        readAt: item.readAt || null,
      });
      continue;
    }

    const plan = String(item.plan || '').toLowerCase().trim();
    const isFree = /(?:^|\s)free(?:$|\s)/.test(plan);
    const isDisabledByUser = item.pin ? disabledSet.has(item.pin) : false;
    const isExpired = item.until ? Date.parse(item.until) <= nowMs : false;

    const windows = Array.isArray(item.windows) ? item.windows : [];
    const blockingWindows = windows.filter((w) => !w.aside);
    const exhaustedWindows = [];
    let weeklyReserved = false;

    for (const w of blockingWindows) {
      const remaining = typeof w.remaining === 'number' ? w.remaining : 100 - (Number(w.used) || 0);
      const resetMs = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
      const isWeekly = /7\s*day/i.test(String(w.name || ''));
      const hitReserve = isWeekly && weeklyReserve > 0 && remaining <= weeklyReserve;
      const exhausted = remaining <= 0 || Number(w.used) >= 100 || hitReserve;
      if (hitReserve && remaining > 0) {
        weeklyReserved = true;
      }
      if (exhausted) {
        exhaustedWindows.push({
          name: w.name,
          resetsAt: w.resetsAt || null,
          resetMs: Number.isFinite(resetMs) ? resetMs : null,
          hitReserve,
        });
      }
    }

    let blockedUntilMs = null;
    if (exhaustedWindows.length > 0) {
      const validResets = exhaustedWindows.map((w) => w.resetMs).filter((ms) => ms !== null);
      if (validResets.length > 0) {
        blockedUntilMs = Math.max(...validResets);
      }
    }

    let ignored = false;
    let ignoreReason = null;
    if (isFree && ignoreFree) {
      ignored = true;
      ignoreReason = 'Free 主账号（已忽略以保护上下文不切号）';
    } else if (isDisabledByUser) {
      ignored = true;
      ignoreReason = '已手动停用';
    }

    const available = !ignored && !isExpired && !item.error && blockingWindows.length > 0 && exhaustedWindows.length === 0;

    codexAccounts.push({
      pin: item.pin || item.user || `codex-${codexAccounts.length}`,
      hasAccountPin: Boolean(item.pin),
      user: item.user || '未知账号',
      plan: item.plan || 'unknown',
      isFree,
      ignored,
      ignoreReason,
      isDisabledByUser,
      isExpired,
      weeklyReserved,
      available,
      until: item.until || null,
      readAt: item.readAt || null,
      lastServedAt: item.lastServedAt || null,
      blockedUntil: blockedUntilMs ? new Date(blockedUntilMs).toISOString() : null,
      blockedUntilMs,
      windows: windows.map((w) => ({
        name: w.name,
        used: Number(w.used) || 0,
        remaining: typeof w.remaining === 'number' ? w.remaining : Math.max(0, 100 - (Number(w.used) || 0)),
        resetsAt: w.resetsAt || null,
        aside: Boolean(w.aside),
      })),
    });
  }

  const activePaid = codexAccounts.filter((a) => !a.ignored && !a.isExpired);
  const availableAccounts = activePaid.filter((a) => a.available);

  let nextResetMs = null;
  let nextResetAccount = null;
  if (availableAccounts.length === 0) {
    for (const acc of activePaid) {
      if (acc.blockedUntilMs !== null) {
        if (nextResetMs === null || acc.blockedUntilMs < nextResetMs) {
          nextResetMs = acc.blockedUntilMs;
          nextResetAccount = acc.user;
        }
      }
    }
  }

  return {
    fetchedAt: new Date(nowMs).toISOString(),
    error: null,
    codex: {
      totalAccounts: codexAccounts.length,
      activeCount: activePaid.length,
      availableCount: availableAccounts.length,
      hasQuota: availableAccounts.length > 0,
      weeklyReservePercent: weeklyReserve,
      nextResetAt: nextResetMs ? new Date(nextResetMs).toISOString() : null,
      nextResetMs,
      nextResetAccount,
      accounts: codexAccounts,
    },
    gemini: {
      connected: geminiAccounts.length > 0,
      accounts: geminiAccounts,
    },
    otherProviders,
  };
}

function checkBinaryAvailable(binPath) {
  if (!binPath) return false;
  if (path.isAbsolute(binPath)) {
    return fs.existsSync(binPath);
  }
  const pathEnv = (process.env.PATH || '').split(path.delimiter);
  for (const dir of pathEnv) {
    if (!dir) continue;
    if (fs.existsSync(path.join(dir, binPath))) return true;
  }
  return false;
}

async function fetchMagpieSnapshot(settings) {
  const raw = await runMagpieJson(settings.magpiePath);
  return analyzeQuota(raw, settings);
}

module.exports = {
  fetchMagpieSnapshot,
  analyzeQuota,
  checkBinaryAvailable,
};
