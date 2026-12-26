const { spawn } = require('child_process');
const http = require('http');
const https = require('https');
const { parseTimeHM, atLocalDayMinutes } = require('./modes');

function runMagpieCmd(magpiePath, args, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const child = spawn(magpiePath, args, {
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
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
      reject(new Error(`magpie ${args[0]} 超时`));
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

function parseJsonObjectFromOutput(text) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    throw new Error(`未解析到有效 JSON: ${text.slice(0, 160)}`);
  }
  return JSON.parse(text.slice(start, end + 1));
}

function httpPostJson(urlStr, headers, bodyObj, timeoutMs = 45000) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const lib = u.protocol === 'https:' ? https : http;
    const payload = Buffer.from(JSON.stringify(bodyObj), 'utf8');

    const req = lib.request(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': payload.length,
          ...headers,
        },
        timeout: timeoutMs,
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c.toString('utf8')));
        res.on('end', () => {
          resolve({ status: res.statusCode || 0, body: data });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error(`请求超时 (${timeoutMs}ms)`));
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

async function getMagpieGatewayUrl(magpiePath) {
  try {
    const out = await runMagpieCmd(magpiePath, ['status', '--json'], 8000);
    const info = parseJsonObjectFromOutput(out);
    if (info.url) return info.url.replace(/\/+$/, '');
    if (info.addr) return `http://${info.addr}`;
  } catch (_) {}
  return 'http://127.0.0.1:3425';
}

async function getMagpieCodexModel(magpiePath, settings) {
  if (settings.defaultCodexModel) {
    return settings.defaultCodexModel.includes('/')
      ? settings.defaultCodexModel
      : `codex/${settings.defaultCodexModel}`;
  }
  try {
    const out = await runMagpieCmd(magpiePath, ['codex', 'model'], 8000);
    const m = out.trim().split(/\s+/)[0];
    if (m && m.length > 2) return m.includes('/') ? m : `codex/${m}`;
  } catch (_) {}
  return 'codex/gpt-6.3-astra';
}

/**
 * Send a tiny "你好" ping specifically to ONE paid Codex account via a 2-minute ephemeral Magpie gateway key.
 * Does NOT touch Codex Desktop login, does NOT create any desktop conversation!
 */
async function pingSinglePaidAccount(settings, account, promptText) {
  const magpiePath = settings.magpiePath;
  const gatewayUrl = await getMagpieGatewayUrl(magpiePath);
  const model = await getMagpieCodexModel(magpiePath, settings);

  // 1) Issue a 2-minute ephemeral key locked strictly to this ONE account pin
  const issueOut = await runMagpieCmd(
    magpiePath,
    [
      'gateway-key',
      'issue',
      '--ttl',
      '2m',
      '--name',
      `qp-ping-${Date.now().toString(36)}`,
      '--accounts',
      account.pin,
      '--json',
    ],
    12000
  );
  const issued = parseJsonObjectFromOutput(issueOut);
  if (!issued.key) {
    throw new Error('Magpie 未返回临时网关 Key');
  }

  try {
    const headers = { Authorization: `Bearer ${issued.key}` };

    // 2) Try /v1/responses first (Codex native Responses API)
    let res = await httpPostJson(
      `${gatewayUrl}/v1/responses`,
      headers,
      {
        model,
        input: promptText || '你好',
        max_output_tokens: 16,
      },
      45000
    );

    // Fallback to /v1/chat/completions if gateway expects chat API for that model
    if (res.status === 404 || res.status === 400) {
      res = await httpPostJson(
        `${gatewayUrl}/v1/chat/completions`,
        headers,
        {
          model,
          messages: [{ role: 'user', content: promptText || '你好' }],
          max_tokens: 16,
        },
        45000
      );
    }

    if (res.status >= 200 && res.status < 300) {
      return { ok: true, model, status: res.status };
    }
    throw new Error(`HTTP ${res.status}: ${res.body.slice(0, 220)}`);
  } finally {
    // 3) Always remove the ephemeral key immediately so Magpie stays clean
    if (issued.id) {
      try {
        await runMagpieCmd(magpiePath, ['gateway-key', 'remove', issued.id], 8000);
      } catch (_) {}
    }
  }
}

function localDateKey(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

class WorkdayPinger {
  constructor(scheduler) {
    this.scheduler = scheduler;
    this.busy = false;
    // Today's per-pin state: { dateKey, accounts: { [pin]: { user, round1At, round1Status, round2TargetAt, round2At, round2Status, lastError } } }
    this.dayState = { dateKey: localDateKey(), accounts: {} };
    this.history = [];
  }

  ensureToday() {
    const today = localDateKey();
    if (this.dayState.dateKey !== today) {
      this.dayState = { dateKey: today, accounts: {} };
    }
  }

  addHistory(level, text) {
    this.history.unshift({ ts: new Date().toISOString(), level, text });
    if (this.history.length > 40) this.history.length = 40;
  }

  getStatusSnapshot() {
    this.ensureToday();
    return {
      dateKey: this.dayState.dateKey,
      busy: this.busy,
      accounts: { ...this.dayState.accounts },
      history: this.history.slice(0, 15),
    };
  }

  getNextPingWakeMs(settings, quotaSnapshot, nowMs = Date.now()) {
    if (settings.operatingMode !== 'workday') return null;
    const wd = settings.workdayMode || {};
    if (!wd.autoPingEnabled) return null;

    this.ensureToday();
    const now = new Date(nowMs);
    const workDays = new Set(Array.isArray(wd.workDays) ? wd.workDays.map(Number) : [1, 2, 3, 4, 5]);
    const pingStartMin = parseTimeHM(wd.pingStartTime || wd.workStart, 10 * 60);
    const pingMaxMin = parseTimeHM(wd.offWork, 18 * 60);
    const afterResetMs = Math.max(1, Number(wd.pingAfterResetMinutes) || 1) * 60 * 1000;

    const candidates = [];

    // Next Round 1 ping time
    if (workDays.has(now.getDay())) {
      const todayR1 = atLocalDayMinutes(now, 0, pingStartMin);
      if (todayR1 > nowMs) candidates.push(todayR1 + 2000);

      // Next Round 2 ping times for each enabled paid account
      const maxTodayMs = atLocalDayMinutes(now, 0, pingMaxMin);
      const paid = (quotaSnapshot?.codex?.accounts || []).filter((a) => !a.ignored && !a.isExpired);
      for (const acc of paid) {
        const rec = this.dayState.accounts[acc.pin];
        if (rec && rec.round2Status === 'done') continue;
        const w5 = (acc.windows || []).find((w) => /5\s*hour/i.test(String(w.name || '')));
        if (w5 && Number(w5.used) > 0 && w5.resetsAt) {
          const resetMs = Date.parse(w5.resetsAt);
          if (Number.isFinite(resetMs)) {
            const targetR2 = resetMs + afterResetMs;
            if (targetR2 > nowMs && targetR2 <= maxTodayMs) {
              candidates.push(targetR2 + 2000);
            }
          }
        }
      }
    }

    return candidates.length > 0 ? Math.min(...candidates) : null;
  }

  async checkAndPing({ manual = false } = {}) {
    if (this.busy) return { ok: false, error: '正在执行自动打点，请稍候' };
    const settings = this.scheduler.store.getSettings();
    const wd = settings.workdayMode || {};

    if (!manual && (settings.operatingMode !== 'workday' || !wd.autoPingEnabled)) {
      return { ok: true, pinged: 0 };
    }

    this.ensureToday();
    const now = new Date();
    const nowMs = now.getTime();
    const workDays = new Set(Array.isArray(wd.workDays) ? wd.workDays.map(Number) : [1, 2, 3, 4, 5]);
    const pingStartMin = parseTimeHM(wd.pingStartTime || wd.workStart, 10 * 60);
    const pingMaxMin = parseTimeHM(wd.offWork, 18 * 60);
    const afterResetMs = Math.max(1, Number(wd.pingAfterResetMinutes) || 1) * 60 * 1000;

    const todayR1Ms = atLocalDayMinutes(now, 0, pingStartMin);
    const todayMaxMs = atLocalDayMinutes(now, 0, pingMaxMin);

    if (!manual) {
      if (!workDays.has(now.getDay())) return { ok: true, pinged: 0 };
      if (nowMs < todayR1Ms || nowMs > todayMaxMs) return { ok: true, pinged: 0 };
    }

    const snap = await this.scheduler.refreshQuota(manual);
    const paidAccounts = (snap?.codex?.accounts || []).filter((a) => !a.ignored && !a.isExpired);
    if (paidAccounts.length === 0) return { ok: true, pinged: 0 };

    const toPing = [];

    for (const acc of paidAccounts) {
      if (!this.dayState.accounts[acc.pin]) {
        this.dayState.accounts[acc.pin] = {
          user: acc.user,
          round1At: null,
          round1Status: 'pending',
          round2TargetAt: null,
          round2At: null,
          round2Status: 'pending',
          lastError: null,
          lastAttemptMs: 0,
        };
      }
      const rec = this.dayState.accounts[acc.pin];
      rec.user = acc.user;

      const w5 = (acc.windows || []).find((w) => /5\s*hour/i.test(String(w.name || '')));
      const used = w5 ? Number(w5.used) || 0 : 0;
      const resetMs = w5?.resetsAt ? Date.parse(w5.resetsAt) : NaN;

      // Retry backoff (avoid spamming if a ping errored < 2 min ago)
      if (!manual && rec.lastAttemptMs && nowMs - rec.lastAttemptMs < 120000) {
        continue;
      }

      if (manual) {
        if (used === 0) {
          toPing.push({ acc, round: rec.round1Status === 'done' ? 2 : 1 });
        }
        continue;
      }

      // Round 1 (at workStart e.g. 10:00)
      if (rec.round1Status !== 'done') {
        if (used > 0) {
          // Already active (user started working on this account already)
          rec.round1Status = 'done';
          rec.round1At = new Date(nowMs).toISOString();
          if (Number.isFinite(resetMs) && resetMs + afterResetMs <= todayMaxMs) {
            rec.round2TargetAt = new Date(resetMs + afterResetMs).toISOString();
          }
        } else {
          toPing.push({ acc, round: 1 });
        }
        continue;
      }

      // Round 2 (at resetsAt + 1 min e.g. 15:01, if enabled and before offWork)
      if (wd.pingSecondRound !== false && rec.round2Status !== 'done') {
        // Keep round2TargetAt synced to the real Magpie resetsAt!
        if (used > 0 && Number.isFinite(resetMs)) {
          const targetMs = resetMs + afterResetMs;
          if (targetMs <= todayMaxMs) {
            rec.round2TargetAt = new Date(targetMs).toISOString();
          }
        }

        const targetMs = rec.round2TargetAt ? Date.parse(rec.round2TargetAt) : NaN;
        if (Number.isFinite(targetMs) && nowMs >= targetMs && nowMs <= todayMaxMs) {
          if (used === 0) {
            toPing.push({ acc, round: 2 });
          } else if (Number.isFinite(resetMs) && resetMs > targetMs + 60 * 60 * 1000) {
            // Window already rolled over to a brand new 5h cycle (user already sent a message!)
            rec.round2Status = 'done';
            rec.round2At = new Date(nowMs).toISOString();
          }
        }
      }
    }

    if (toPing.length === 0) {
      this.scheduler.emitState();
      return { ok: true, pinged: 0 };
    }

    this.busy = true;
    this.scheduler.emitState();

    let pingedCount = 0;
    const promptText = wd.pingPrompt || '你好';

    try {
      for (const { acc, round } of toPing) {
        const rec = this.dayState.accounts[acc.pin];
        rec.lastAttemptMs = Date.now();
        try {
          this.addHistory('info', `[第 ${round} 轮打点] 正在向 ${acc.user} 发送「${promptText}」触发 5h 计时...`);
          await pingSinglePaidAccount(settings, acc, promptText);
          pingedCount++;
          const tsIso = new Date().toISOString();
          if (round === 1) {
            rec.round1Status = 'done';
            rec.round1At = tsIso;
          } else {
            rec.round2Status = 'done';
            rec.round2At = tsIso;
          }
          rec.lastError = null;
          this.addHistory('success', `[第 ${round} 轮打点成功] ${acc.user} 已激活 5h 窗口`);
        } catch (err) {
          rec.lastError = err.message;
          this.addHistory('error', `[第 ${round} 轮打点失败] ${acc.user}: ${err.message}`);
        }
      }
    } finally {
      this.busy = false;
    }

    // Refresh Magpie quota ~4 seconds later so we immediately capture the newly stamped resetsAt (e.g. 15:01)
    if (pingedCount > 0) {
      this.scheduler.emit('notify', {
        title: `工作日自动打点完成（${pingedCount} 个账号）`,
        body: `已向未计时付费账号发送「${promptText}」，正在同步下一轮 5h 刷新时间。`,
      });
      setTimeout(async () => {
        const refreshed = await this.scheduler.refreshQuota(true);
        const paid = (refreshed?.codex?.accounts || []).filter((a) => !a.ignored && !a.isExpired);
        for (const acc of paid) {
          const rec = this.dayState.accounts[acc.pin];
          if (!rec || rec.round2Status === 'done') continue;
          const w5 = (acc.windows || []).find((w) => /5\s*hour/i.test(String(w.name || '')));
          if (w5 && Number(w5.used) > 0 && w5.resetsAt) {
            const resetMs = Date.parse(w5.resetsAt);
            if (Number.isFinite(resetMs) && resetMs + afterResetMs <= todayMaxMs) {
              rec.round2TargetAt = new Date(resetMs + afterResetMs).toISOString();
            }
          }
        }
        this.scheduler.updatePrecisionWakeFromState();
        this.scheduler.emitState();
      }, 4500);
    }

    this.scheduler.emitState();
    return { ok: true, pinged: pingedCount };
  }
}

module.exports = {
  WorkdayPinger,
  pingSinglePaidAccount,
};
