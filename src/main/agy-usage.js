const { spawn } = require('child_process');
const { checkBinaryAvailable } = require('./magpie');
const { isWeeklyWindow } = require('./modes');

const AGY_PING_REASON = '已跳过 Gemini 打点。当前 agy 无法确认发送后不保存会话。';

function runAgyCmd(agyPath, args, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const child = spawn(agyPath, args, {
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', NO_COLOR: '1' },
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
      reject(new Error('agy usage 超时'));
    }, timeoutMs);

    child.stdout.on('data', (c) => (stdout += c.toString('utf8')));
    child.stderr.on('data', (c) => (stderr += c.toString('utf8')));
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) reject(new Error((stderr || stdout).trim() || `exit ${code}`));
      else resolve(stdout);
    });
  });
}

function normalizeAgyUsageJson(parsed) {
  const windows = [];
  const plan =
    parsed.plan ||
    parsed.tier ||
    parsed.subscription?.plan ||
    parsed.account?.plan ||
    '';
  const user =
    parsed.email ||
    parsed.user ||
    parsed.account?.email ||
    'Antigravity';

  const rawList =
    collectGroupedBuckets(parsed) ||
    (Array.isArray(parsed.windows) && parsed.windows) ||
    (Array.isArray(parsed.quotas) && parsed.quotas) ||
    (Array.isArray(parsed.buckets) && parsed.buckets) ||
    (Array.isArray(parsed.models) && parsed.models) ||
    [];

  for (const w of rawList) {
    if (!w || typeof w !== 'object') continue;
    const rawName = w.name || w.label || w.window || w.model || w.id || '额度';
    const name = w.group ? `${w.group} · ${rawName}` : rawName;
    const percent = getRemainingPercent(w);
    const remaining = percent === null ? null : Math.max(0, Math.min(100, percent));

    windows.push({
      name: String(name),
      group: w.group || '',
      window: String(w.window || rawName),
      used: remaining === null ? null : 100 - remaining,
      remaining,
      resetsAt: w.resetsAt || w.resetAt || w.resetTime || w.reset_time || w.resets_at || null,
      display: w.display || w.summary || null,
    });
  }

  return {
    installed: true,
    connected: true,
    user,
    plan,
    windows,
    summaryText: parsed.summary || parsed.message || null,
    fetchedAt: new Date().toISOString(),
    error: null,
  };
}

function collectGroupedBuckets(parsed) {
  const groups = [
    parsed?.command?.data?.groups,
    parsed?.data?.groups,
    parsed?.groups,
  ].find((value) => Array.isArray(value));
  if (!groups) return null;

  const buckets = [];
  for (const group of groups) {
    if (!group || typeof group !== 'object' || !Array.isArray(group.buckets)) continue;
    for (const bucket of group.buckets) {
      if (bucket && typeof bucket === 'object') buckets.push({ ...bucket, group: group.name });
    }
  }
  return buckets.length ? buckets : null;
}

function getRemainingPercent(bucket) {
  if (typeof bucket.remaining_fraction === 'number') {
    return bucket.remaining_fraction <= 1
      ? bucket.remaining_fraction * 100
      : bucket.remaining_fraction;
  }
  if (typeof bucket.remainingPercent === 'number') {
    return bucket.remainingPercent;
  }
  if (typeof bucket.remaining === 'number') {
    return bucket.remaining <= 1 ? bucket.remaining * 100 : bucket.remaining;
  }
  if (typeof bucket.used === 'number') {
    const used = bucket.used <= 1 ? bucket.used * 100 : bucket.used;
    return 100 - used;
  }
  if (typeof bucket.percentUsed === 'number') {
    return 100 - bucket.percentUsed;
  }
  if (typeof bucket.usedPercent === 'number') {
    return 100 - bucket.usedPercent;
  }
  return null;
}

// Antigravity reports separate model groups. Within a group both limits apply.
function getAgyQuota(usage, model = '', weeklyReserve = 0) {
  const otherGroup = /claude|gpt/i.test(model);
  const label = otherGroup ? 'Claude / GPT' : 'Gemini';
  const matchesGroup = otherGroup ? /claude|gpt/i : /gemini/i;
  const windows = (usage?.windows || []).filter((w) => !w.group || matchesGroup.test(w.group));
  const isFiveHour = (w) => /five[ _-]?hour|5\s*(?:h|小时)/i.test(w.window + ' ' + w.name);
  const isWeekly = (w) => isWeeklyWindow(w.window + ' ' + w.name);
  const fiveHour = windows.find(isFiveHour);
  const weekly = windows.filter(isWeekly).sort((a, b) => (a.remaining ?? -1) - (b.remaining ?? -1))[0];
  const known = windows.filter((w) => Number.isFinite(w.remaining));
  const incomplete = Boolean(usage?.error) || !usage?.connected || !known.length ||
    windows.some((w) => (isFiveHour(w) || isWeekly(w)) && !Number.isFinite(w.remaining));
  const exhausted = known.filter((w) => w.remaining <= (isWeekly(w) ? weeklyReserve : 0));
  const resets = exhausted.map((w) => Date.parse(w.resetsAt)).filter(Number.isFinite);
  const nextResetMs = resets.length ? Math.max(...resets) : null;
  let reason = '';
  if (usage?.error) reason = 'agy 额度查询失败，' + usage.error.slice(0, 160);
  else if (!usage?.connected || !known.length) reason = 'agy 未返回 ' + label + ' 可用额度，等待重新查询。';
  else if (incomplete) reason = label + ' 额度数据不完整，等待重新查询。';
  else if (exhausted.length) {
    const blockedWeek = exhausted.includes(weekly) ? weekly : null;
    const limit = blockedWeek ? '周额度' : '额度';
    reason = label + ' ' + limit + (blockedWeek?.remaining > 0 ? '已达预留值' : '已用尽');
  }
  return { label, fiveHour, weekly, incomplete, hasQuota: !reason, reason, nextResetMs };
}

/**
 * Fetch Antigravity / Gemini quota directly via official `agy usage --json` (no Magpie required!).
 */
async function fetchAgyUsageDirect(settings) {
  const agyPath = settings.agyPath;
  if (!checkBinaryAvailable(agyPath)) {
    return {
      installed: false,
      connected: false,
      user: 'Antigravity',
      plan: '',
      windows: [],
      summaryText: null,
      fetchedAt: new Date().toISOString(),
      error: null,
    };
  }

  try {
    const out = await runAgyCmd(agyPath, ['usage', '--json'], 15000);
    const sObj = out.indexOf('{');
    const eObj = out.lastIndexOf('}');
    if (sObj !== -1 && eObj > sObj) {
      const parsed = JSON.parse(out.slice(sObj, eObj + 1));
      return normalizeAgyUsageJson(parsed);
    }
    const plain = out.trim();
    return {
      installed: true,
      connected: Boolean(plain),
      user: 'Antigravity',
      plan: '',
      windows: [],
      summaryText: plain.slice(0, 400) || null,
      fetchedAt: new Date().toISOString(),
      error: null,
    };
  } catch (err) {
    // Fallback to plain `agy usage` if `--json` flag differs across CLI versions
    try {
      const plain = (await runAgyCmd(agyPath, ['usage'], 15000)).trim();
      if (plain) {
        return {
          installed: true,
          connected: true,
          user: 'Antigravity',
          plan: '',
          windows: [],
          summaryText: plain.slice(0, 400),
          fetchedAt: new Date().toISOString(),
          error: null,
        };
      }
    } catch (_) {}

    return {
      installed: true,
      connected: false,
      user: 'Antigravity',
      plan: '',
      windows: [],
      summaryText: null,
      fetchedAt: new Date().toISOString(),
      error: err.message,
    };
  }
}

module.exports = { fetchAgyUsageDirect, normalizeAgyUsageJson, getAgyQuota, AGY_PING_REASON };
