const { execFile, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { weeklyReservePercent, isWeeklyWindow } = require('./modes');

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

function percent(value) {
  if (typeof value === 'string' && value.trim()) value = Number(value);
  return Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
}

function normalizeWindows(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map((window) => {
    let used = percent(window?.used);
    let remaining = percent(window?.remaining);
    // Either field may be absent. If they disagree, honor the lower balance.
    if (remaining !== null && (used === null || remaining < 100 - used)) {
      used = 100 - remaining;
    } else if (used !== null) {
      remaining = 100 - used;
    }
    return {
      name: window?.name,
      used,
      remaining,
      resetsAt: window?.resetsAt || null,
      aside: Boolean(window?.aside),
    };
  });
}

function analyzeQuota(rawEntries, settings) {
  const nowMs = Date.now();
  const ignoreFree = settings.ignoreFreeAccounts !== false;
  const disabledSet = new Set(Array.isArray(settings.disabledPins) ? settings.disabledPins : []);
  const weeklyReserve = weeklyReservePercent(settings);

  const codexAccounts = [];
  const geminiAccounts = [];
  const otherProviders = [];

  for (const item of rawEntries) {
    if (!item?.provider) continue;
    const prov = String(item.provider || '').toLowerCase();
    if (prov === 'antigravity' || prov === 'gemini' || prov === 'google') {
      geminiAccounts.push({
        provider: item.provider,
        pin: item.pin || item.user || prov,
        user: item.user || item.name || prov,
        plan: item.plan || '',
        windows: normalizeWindows(item.windows),
        readAt: item.readAt || null,
      });
      continue;
    }
    if (prov !== 'codex') {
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
    const isFree = /(?:^|[\s_-])free(?:$|[\s_-])/.test(plan);
    const isDisabledByUser = item.pin ? disabledSet.has(item.pin) : false;
    const isExpired = item.until ? Date.parse(item.until) <= nowMs : false;

    const windows = normalizeWindows(item.windows);
    const blockingWindows = windows.filter((w) => !w.aside);
    const incomplete = Boolean(item.error) || !blockingWindows.length ||
      blockingWindows.some((w) => w.remaining === null);
    const exhaustedWindows = [];
    let weeklyReserved = false;

    for (const w of blockingWindows) {
      const { remaining } = w;
      if (remaining === null) continue;
      const resetMs = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
      const hitReserve = isWeeklyWindow(w.name) && weeklyReserve > 0 && remaining <= weeklyReserve;
      const exhausted = remaining <= 0 || hitReserve;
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

    const available = !ignored && !isExpired && !incomplete && exhaustedWindows.length === 0;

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
      incomplete,
      available,
      until: item.until || null,
      readAt: item.readAt || null,
      lastServedAt: item.lastServedAt || null,
      blockedUntil: blockedUntilMs ? new Date(blockedUntilMs).toISOString() : null,
      blockedUntilMs,
      windows,
    });
  }

  const activePaid = codexAccounts.filter((a) => !a.ignored && !a.isExpired);
  const availableAccounts = activePaid.filter((a) => a.available);
  const incomplete = !availableAccounts.length && activePaid.some((account) => account.incomplete);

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
      incomplete,
      reason: incomplete ? 'Codex 额度数据不完整，等待重新查询。' : '',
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

// Usage CSV can include quoted commas, newlines and escaped quotes in error fields.
function* usageRows(csv) {
  let row = [];
  let value = '';
  let quoted = false;
  for (let i = 0; i < csv.length; i++) {
    const ch = csv[i];
    if (ch === '"') {
      if (quoted && csv[i + 1] === '"') {
        value += '"';
        i++;
      } else {
        quoted = !quoted;
      }
    } else if (!quoted && (ch === ',' || ch === '\n')) {
      row.push(value);
      value = '';
      if (ch === '\n') {
        yield row;
        row = [];
      }
    } else if (ch !== '\r') {
      value += ch;
    }
  }
  if (!quoted && (row.length || value)) yield [...row, value];
}

function codexActivityFromCsv(csv, threadId, sinceMs) {
  if (!threadId || !Number.isFinite(sinceMs)) return null;
  const rows = usageRows(csv.replace(/^\uFEFF/, ''));
  const header = rows.next().value;
  if (!header) return null;
  const column = Object.fromEntries(header.map((name, index) => [name, index]));
  let latest = null;
  for (const row of rows) {
    if (row.length !== header.length || row[column.agent] !== 'codex' ||
        row[column.session] !== threadId || !/^2\d\d$/.test(row[column.status])) continue;
    const time = Date.parse(row[column.time]);
    // Magpie reports the request start to the second, including for long compactions.
    if (!Number.isFinite(time) || time < Math.floor(sinceMs / 1000) * 1000 ||
        time > Date.now() || (latest && time <= latest.time)) continue;
    const input = Number(row[column.input_tokens]);
    const output = Number(row[column.output_tokens]);
    if (!(input > 0 || output > 0)) continue;
    latest = { time, compact: row[column.kind] === 'compact' };
  }
  return latest;
}

// Usage is optional corroboration. Never write raw rows (which can identify accounts) to logs.
function fetchCodexActivity(magpiePath, threadId, sinceMs) {
  if (!magpiePath || !threadId || !Number.isFinite(sinceMs)) return Promise.resolve(null);
  const seconds = Math.max(60, Math.ceil((Date.now() - sinceMs) / 1000) + 2);
  const args = ['usage', '--csv', '--agent', 'codex', '--last', seconds + 's'];
  return new Promise((resolve) => {
    execFile(magpiePath, args, { windowsHide: true, timeout: 5000, maxBuffer: 2 * 1024 * 1024 }, (error, csv) => {
      resolve(error ? null : codexActivityFromCsv(csv, threadId, sinceMs));
    });
  });
}

module.exports = {
  fetchMagpieSnapshot,
  codexActivityFromCsv,
  fetchCodexActivity,
  analyzeQuota,
  checkBinaryAvailable,
};
