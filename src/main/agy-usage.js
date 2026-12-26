const { spawn } = require('child_process');
const { checkBinaryAvailable } = require('./magpie');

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
    (Array.isArray(parsed.windows) && parsed.windows) ||
    (Array.isArray(parsed.quotas) && parsed.quotas) ||
    (Array.isArray(parsed.buckets) && parsed.buckets) ||
    (Array.isArray(parsed.models) && parsed.models) ||
    [];

  for (const w of rawList) {
    if (!w || typeof w !== 'object') continue;
    const name = w.name || w.label || w.window || w.model || w.id || '额度';
    let used = null;
    if (typeof w.used === 'number') used = w.used;
    else if (typeof w.percentUsed === 'number') used = w.percentUsed;
    else if (typeof w.usedPercent === 'number') used = w.usedPercent;
    else if (typeof w.remaining === 'number') used = Math.max(0, 100 - w.remaining);
    else if (typeof w.remainingPercent === 'number') used = Math.max(0, 100 - w.remainingPercent);

    if (used !== null && used <= 1 && used > 0 && w.remaining <= 1) {
      used = Math.round(used * 100);
    }

    windows.push({
      name: String(name),
      used: used !== null ? Math.round(Math.max(0, Math.min(100, used))) : 0,
      remaining: used !== null ? Math.round(Math.max(0, 100 - used)) : 100,
      resetsAt: w.resetsAt || w.resetAt || w.resetTime || w.resets_at || null,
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

module.exports = { fetchAgyUsageDirect };
