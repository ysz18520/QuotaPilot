const { spawn } = require('child_process');
const http = require('http');
const https = require('https');
const { randomUUID } = require('crypto');
const { parseTimeHM, atLocalDayMinutes, findNextWorkStart, fiveHourWindow, FIVE_HOURS_MS } = require('./modes');

function runMagpieCmd(magpiePath, args, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const child = spawn(magpiePath, args, {
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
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
    child.stderr.resume();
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
      if (code !== 0) reject(new Error(`Magpie ${args[0]} 调用失败，退出码 ${code}`));
      else resolve(stdout);
    });
  });
}

function parseJsonObjectFromOutput(text) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    throw new Error('Magpie 返回了无效的网关信息');
  }
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    throw new Error('Magpie 网关信息解析失败');
  }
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
  const out = await runMagpieCmd(magpiePath, ['codex', 'model'], 8000);
  // Magpie may print "Codex model codex/<model>" instead of a bare model ID.
  const model = out.trim().match(/(?:^|\s)(codex\/[\w.-]+)(?=\s|$)/i)?.[1];
  if (model) return model;
  if (/^[\w.-]+$/.test(out.trim())) return 'codex/' + out.trim();
  throw new Error('无法读取 Magpie 的 Codex 模型');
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
      `qp-ping-${randomUUID().slice(0, 12)}`,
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
      if (res.body.trim().startsWith('{')) {
        const response = parseJsonObjectFromOutput(res.body);
        if (response.error || response.status === 'failed') throw new Error('网关返回打点失败');
      }
      return { ok: true, model, status: res.status };
    }
    throw new Error(`打点请求失败，HTTP ${res.status}`);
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

function workdaySchedule(settings, now) {
  const wd = settings.workdayMode || {};
  const days = new Set((wd.workDays || [1, 2, 3, 4, 5]).map(Number));
  const begin = parseTimeHM(wd.pingStartTime || wd.workStart, 600);
  const end = atLocalDayMinutes(now, 0, parseTimeHM(wd.offWork, 1080));
  const enabled = settings.operatingMode === 'workday' && wd.autoPingEnabled !== false;
  return {
    enabled,
    days,
    begin,
    end,
    active: enabled && days.has(now.getDay()) && now >= atLocalDayMinutes(now, 0, begin) && now < end,
    delay: Math.max(1, Number(wd.pingAfterResetMinutes) || 1) * 60000,
    secondRound: wd.pingSecondRound !== false,
  };
}

function pingAccounts(snapshot) {
  if (!snapshot || snapshot.error) return [];
  return (snapshot.codex?.accounts || []).filter((account) =>
    account.pin && account.hasAccountPin !== false && !account.isFree && !account.isExpired &&
    !account.ignored && !account.isDisabledByUser && !account.incomplete && fiveHourWindow(account)
  );
}

function setSecondRound(record, resetMs, schedule) {
  record.firstResetMs = resetMs;
  const target = resetMs + schedule.delay;
  record.round2TargetAt = schedule.secondRound && target < schedule.end ? new Date(target).toISOString() : null;
}

function nextRound(record, account, schedule, now, manual) {
  const window = fiveHourWindow(account);
  const resetMs = Date.parse(window.resetsAt);
  const used = Number(window.used);
  const canPing = used === 0 && account.available !== false && !account.weeklyReserved;

  if (!record.round1At) {
    if (used > 0 && resetMs > now) {
      record.round1At = new Date(now).toISOString();
      record.round1Status = 'active';
      record.lastError = null;
      setSecondRound(record, resetMs, schedule);
    } else if (canPing) return 1;
    return 0;
  }

  if (record.round2At || (!manual && !schedule.secondRound)) return 0;
  // A zero-usage window may report a moving "now + 5h" estimate. Keep the
  // first target across these updates and restarts until Magpie sees usage.
  let firstReset = record.firstResetMs || Date.parse(record.round1At) + FIVE_HOURS_MS;
  if (used > 0 && resetMs > now) {
    if (now >= firstReset - 60000 && resetMs > firstReset + 3600000) {
      record.round2Status = 'active';
      record.round2At = new Date(now).toISOString();
      record.lastError = null;
      return 0;
    }
    firstReset = resetMs;
  }
  setSecondRound(record, firstReset, schedule);
  // A manual check can run outside scheduled hours, but a stale zero-usage
  // reading must not turn the same window into another successful round.
  const due = manual ? firstReset + schedule.delay : Date.parse(record.round2TargetAt);
  return canPing && now >= due ? 2 : 0;
}

class WorkdayPinger {
  constructor(scheduler, sendPing = pingSinglePaidAccount) {
    this.scheduler = scheduler;
    this.sendPing = sendPing;
    this.busy = false;
    this.dayState = scheduler.store.getWorkdayPings();
    this.history = [];
    this.ensureToday();
  }

  ensureToday(now = new Date()) {
    const today = localDateKey(now);
    if (this.dayState?.dateKey !== today || !this.dayState.accounts) {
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
    const now = new Date(nowMs);
    const schedule = workdaySchedule(settings, now);
    if (!schedule.enabled) return null;
    this.ensureToday(now);
    let next = findNextWorkStart(now, schedule.days, schedule.begin);
    if (!schedule.active || !schedule.secondRound) return next;

    for (const account of pingAccounts(quotaSnapshot)) {
      const record = this.dayState.accounts[account.pin];
      const target = Date.parse(record?.round2TargetAt);
      if (!record?.round2At && target > nowMs && target < schedule.end && (!next || target < next)) next = target;
    }
    return next;
  }

  async checkAndPing({ manual = false } = {}) {
    if (this.scheduler.stopped) return { ok: true, pinged: 0 };
    if (this.scheduler.store.pendingWrite) return { ok: false, error: '正在重试保存运行状态' };
    if (this.busy) return { ok: false, error: '正在执行自动打点，请稍候' };
    const settings = this.scheduler.store.getSettings();
    if (!manual && !workdaySchedule(settings, new Date()).active) return { ok: true, pinged: 0 };

    // Claim the check before awaiting quota. The timer and a manual refresh can coincide.
    this.busy = true;
    try {
      const snapshot = await this.scheduler.refreshQuota(manual);
      if (this.scheduler.stopped) return { ok: true, pinged: 0 };
      if (this.scheduler.store.pendingWrite) return { ok: false, error: '正在重试保存运行状态' };
      const current = this.scheduler.store.getSettings();
      const now = new Date();
      const schedule = workdaySchedule(current, now);
      if (!manual && !schedule.active) return { ok: true, pinged: 0 };
      if (snapshot?.error) return { ok: false, error: 'Magpie 暂时无法读取额度' };
      this.ensureToday(now);
      const accounts = this.dayState.accounts;
      const toPing = new Map();
      for (const account of pingAccounts(snapshot)) {
        if (current.disabledPins?.includes(account.pin) || toPing.has(account.pin)) continue;
        const record = accounts[account.pin] ||= {};
        const round = nextRound(record, account, schedule, now.getTime(), manual);
        if (!round || (!manual && now - record.lastAttemptMs < 120000)) continue;
        record.lastAttemptMs = now.getTime();
        toPing.set(account.pin, { account, record, round });
      }
      this.scheduler.store.saveWorkdayPings(this.dayState);
      if (this.scheduler.store.pendingWrite) return { ok: false, error: '打点记录等待保存，稍后重试' };
      if (snapshot?.codex?.incomplete) return { ok: false, error: snapshot.codex.reason };
      if (!toPing.size) return { ok: true, pinged: 0 };

      this.scheduler.emitState();
      const prompt = current.workdayMode?.pingPrompt || '你好';
      let pinged = 0;
      await Promise.all(Array.from(toPing.values(), async ({ account, record, round }) => {
        try {
          this.addHistory('info', `第 ${round} 轮 · 正在向 ${account.user} 发送「${prompt}」`);
          await this.sendPing(current, account, prompt);
          const sent = Date.now();
          record['round' + round + 'Status'] = 'done';
          record['round' + round + 'At'] = new Date(sent).toISOString();
          if (round === 1) setSecondRound(record, sent + FIVE_HOURS_MS, schedule);
          record.lastError = null;
          pinged++;
          this.addHistory('success', `第 ${round} 轮 · ${account.user} 已发送`);
        } catch (err) {
          record.lastError = err.message;
          this.addHistory('error', `第 ${round} 轮 · ${account.user} 打点失败，${err.message}`);
        }
        this.scheduler.store.saveWorkdayPings(this.dayState);
      }));

      if (pinged) this.scheduler.emit('notify', {
        title: '工作日打点',
        body: `已向 ${pinged} 个付费账号发送「${prompt}」`,
      });
      return { ok: pinged > 0, pinged, error: pinged ? null : '打点失败，请查看打点记录' };
    } finally {
      this.busy = false;
      this.scheduler.updatePrecisionWakeFromState();
      this.scheduler.emitState();
    }
  }
}

module.exports = {
  WorkdayPinger,
  pingSinglePaidAccount,
};
