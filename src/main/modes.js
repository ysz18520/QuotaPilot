const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const SAFETY_MARGIN_MS = 3 * 60 * 1000; // 3-minute safety buffer before workStart

function weeklyReservePercent(settings) {
  if (settings.operatingMode === 'drain') return 0;
  const config = settings.operatingMode === 'custom' ? settings.guardrails : settings.workdayMode;
  return Math.max(0, Math.min(95, Number(config?.weeklyReservePercent) || 0));
}

function isWeeklyWindow(name) {
  return /week|(?:^|\D)7\s*(?:d|天)|周/i.test(name);
}

function fiveHourWindow(account) {
  return account.windows?.find((window) => !window.aside && /^5\s*(?:h|hours?|小时)$/i.test(String(window.name).trim()));
}

function parseTimeHM(hm, fallbackMin) {
  const m = String(hm || '').match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return fallbackMin;
  const h = Math.max(0, Math.min(23, Number(m[1])));
  const min = Math.max(0, Math.min(59, Number(m[2])));
  return h * 60 + min;
}

function atLocalDayMinutes(baseDate, dayOffset, totalMinutes) {
  return new Date(
    baseDate.getFullYear(),
    baseDate.getMonth(),
    baseDate.getDate() + dayOffset,
    Math.floor(totalMinutes / 60),
    totalMinutes % 60,
    0,
    0
  ).getTime();
}

function formatShortTime(ms) {
  if (!ms) return '';
  return new Date(ms).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function formatHM(ms) {
  if (!ms) return '';
  return new Date(ms).toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function findNextWorkStart(now, workDaysSet, workStartMin) {
  const todayDow = now.getDay();
  const nowMs = now.getTime();
  for (let offset = 0; offset <= 7; offset++) {
    const dow = (todayDow + offset) % 7;
    if (!workDaysSet.has(dow)) continue;
    const candidateMs = atLocalDayMinutes(now, offset, workStartMin);
    if (candidateMs > nowMs) return candidateMs;
  }
  return null;
}

/**
 * Evaluate active operating mode:
 * - 'drain': Turbo Drain mode (zero reserve, fast wake, ignores workday rules until drainCutoffAt, then auto-exits)
 * - 'workday': Smart Workday mode (blocks during work hours; during pre-work 5h window ensures NO fresh/overlapping paid account gets touched; enables auto-ping)
 * - 'custom': Free mode using custom guardrails
 */
function evaluateOperatingMode(settings, quotaSnapshot, nowMs = Date.now(), agyQuota = null) {
  const mode = settings.operatingMode || 'workday';
  const now = new Date(nowMs);

  // ==========================================================
  // 1. TURBO DRAIN MODE ("疯狂榨干模式")
  // ==========================================================
  if (mode === 'drain') {
    const drain = settings.drainMode || {};
    const cutoffMs = drain.cutoffAt ? Date.parse(drain.cutoffAt) : NaN;
    if (!Number.isFinite(cutoffMs) || nowMs >= cutoffMs) {
      return {
        mode: 'drain',
        blocked: true,
        drainExpired: true,
        reasonKind: 'drain_cutoff',
        reason: '榨干已截止或截止时间无效，剩余队列已暂停。',
        bannerTone: 'blocked',
        bannerText: '榨干已停止',
        forceKillOnStop: true,
        nextTransitionMs: null,
        nextTransitionAt: null,
        effectiveWeeklyReserve: 0,
        effectiveResetBufferSeconds: 15,
      };
    }

    return {
      mode: 'drain',
      blocked: false,
      drainExpired: false,
      reasonKind: null,
      reason: null,
      bannerTone: 'drain',
      bannerText: `疯狂榨干中 · ${formatShortTime(cutoffMs)} 暂停剩余队列`,
      forceKillOnStop: true,
      nextTransitionMs: cutoffMs,
      nextTransitionAt: new Date(cutoffMs).toISOString(),
      nextTransitionKind: 'drain_cutoff',
      effectiveWeeklyReserve: 0,
      effectiveResetBufferSeconds: Math.min(15, Number(settings.resetBufferSeconds) || 15),
    };
  }

  // ==========================================================
  // 2. WORKDAY MODE ("工作日模式": 智能 5h 控窗 + 自动打点)
  // ==========================================================
  if (mode === 'workday') {
    const wd = settings.workdayMode || {};
    const workDaysSet = new Set(Array.isArray(wd.workDays) ? wd.workDays.map(Number) : [1, 2, 3, 4, 5]);
    const workStartMin = parseTimeHM(wd.workStart, 10 * 60);
    const offWorkMin = parseTimeHM(wd.offWork, 18 * 60);
    const forceKill = wd.forceKillOnProtect !== false;
    const weeklyReserve = weeklyReservePercent(settings);

    const todayDow = now.getDay();
    const curMin = now.getHours() * 60 + now.getMinutes();

    // A) Currently inside daytime work hours (e.g. Mon-Fri 10:00 -> 18:00)
    if (workDaysSet.has(todayDow) && workStartMin < offWorkMin && curMin >= workStartMin && curMin < offWorkMin) {
      const offWorkMs = atLocalDayMinutes(now, 0, offWorkMin);
      return {
        mode: 'workday',
        blocked: true,
        inWorkHours: true,
        inPreWorkGuard: false,
        reasonKind: 'workday_hours',
        reason: `工作日上班时段 (${wd.workStart || '10:00'}–${wd.offWork || '18:00'})：后台自动任务已暂停，全部额度专供白天工作`,
        bannerTone: 'workday_protected',
        bannerText: `工作日模式 · 上班保护中（${wd.workStart || '10:00'}–${wd.offWork || '18:00'}）· 下班 ${wd.offWork || '18:00'} 自动开始消化排队`,
        forceKillOnStop: forceKill,
        nextTransitionMs: offWorkMs,
        nextTransitionAt: new Date(offWorkMs).toISOString(),
        nextTransitionKind: 'off_work',
        effectiveWeeklyReserve: weeklyReserve,
        effectiveResetBufferSeconds: Number(settings.resetBufferSeconds) || 30,
      };
    }

    // B) Outside work hours: check distance to the NEXT workday start (e.g., tomorrow 10:00)
    const nextWorkStartMs = findNextWorkStart(now, workDaysSet, workStartMin);
    if (nextWorkStartMs) {
      const safeDeadlineMs = nextWorkStartMs - SAFETY_MARGIN_MS;
      const dangerZoneStartMs = safeDeadlineMs - FIVE_HOURS_MS; // e.g., 04:57 for 10:00 work start

      // Inside the 5-hour pre-work danger zone (e.g., 04:57 -> 10:00)!
      if (nowMs >= dangerZoneStartMs && nowMs < nextWorkStartMs) {
        // Magpie chooses the routing account. Stop before even an exhausted
        // account resets and becomes eligible for rotation into a new window.
        const paid = agyQuota
          ? [{ available: agyQuota.hasQuota, windows: agyQuota.fiveHour ? [{ ...agyQuota.fiveHour, name: '5h' }] : [] }]
          : (quotaSnapshot?.codex?.accounts || []).filter((a) => !a.ignored && !a.isExpired && !a.isFree);
        const stopBufferMs = Math.max(30000, Number(settings.resetBufferSeconds || 30) * 1000);
        let stopAt = nextWorkStartMs;
        let usable = false;
        let unsafe = !paid.length || (agyQuota ? !agyQuota.hasQuota : Boolean(quotaSnapshot?.error));
        for (const account of paid) {
          const window = fiveHourWindow(account);
          const resetMs = Date.parse(window?.resetsAt);
          const blockedUntil = Number(account.blockedUntilMs);
          if (!account.available && blockedUntil > nowMs) {
            stopAt = Math.min(stopAt, blockedUntil - stopBufferMs);
            continue;
          }
          if (!window || !Number.isFinite(resetMs) || resetMs <= nowMs ||
              !(Number(window.used) > 0) || resetMs > safeDeadlineMs) {
            unsafe = true;
            break;
          }
          stopAt = Math.min(stopAt, resetMs - stopBufferMs);
          if (Number(window.used) < 100 && account.available !== false) usable = true;
        }

        if (unsafe || !usable || stopAt <= nowMs) {
          return {
            mode: 'workday',
            blocked: true,
            inWorkHours: false,
            inPreWorkGuard: true,
            reasonKind: 'workday_prewindow',
            reason: '已进入上班前保护时段，暂停后台任务，预留工作额度。',
            bannerTone: 'workday_protected',
            bannerText: `工作日保护中 · 为 ${formatHM(nextWorkStartMs)} 预留额度`,
            forceKillOnStop: forceKill,
            nextTransitionMs: nextWorkStartMs,
            nextTransitionAt: new Date(nextWorkStartMs).toISOString(),
            nextTransitionKind: 'work_start',
            effectiveWeeklyReserve: weeklyReserve,
            effectiveResetBufferSeconds: Number(settings.resetBufferSeconds) || 30,
          };
        }

        return {
          mode: 'workday',
          blocked: false,
          inWorkHours: false,
          inPreWorkGuard: true,
          reasonKind: null,
          reason: null,
          bannerTone: 'workday_active',
          bannerText: `工作日保护 · 仅用当前余量，${formatHM(stopAt)} 停止`,
          forceKillOnStop: forceKill,
          nextTransitionMs: stopAt,
          nextTransitionAt: new Date(stopAt).toISOString(),
          nextTransitionKind: 'prewindow_lock',
          effectiveWeeklyReserve: weeklyReserve,
          effectiveResetBufferSeconds: Number(settings.resetBufferSeconds) || 30,
        };
      }

      // Safely before dangerZoneStartMs (e.g. 18:00 -> 04:57, or weekend!)
      return {
        mode: 'workday',
        blocked: false,
        inWorkHours: false,
        inPreWorkGuard: false,
        reasonKind: null,
        reason: null,
        bannerTone: 'workday_active',
        bannerText: `工作日模式 · 下班自由消化队列（${formatShortTime(dangerZoneStartMs)} 进入 5h 控窗保护，为 ${wd.workStart || '10:00'} 预留额度）`,
        forceKillOnStop: forceKill,
        nextTransitionMs: dangerZoneStartMs,
        nextTransitionAt: new Date(dangerZoneStartMs).toISOString(),
        nextTransitionKind: 'prewindow_start',
        effectiveWeeklyReserve: weeklyReserve,
        effectiveResetBufferSeconds: Number(settings.resetBufferSeconds) || 30,
      };
    }

    // No workdays selected
    return {
      mode: 'workday',
      blocked: false,
      reasonKind: null,
      reason: null,
      bannerTone: 'workday_active',
      bannerText: '工作日模式（未勾选工作日，全天允许自动运行）',
      forceKillOnStop: forceKill,
      nextTransitionMs: null,
      nextTransitionAt: null,
      effectiveWeeklyReserve: weeklyReserve,
      effectiveResetBufferSeconds: Number(settings.resetBufferSeconds) || 30,
    };
  }

  // ==========================================================
  // 3. CUSTOM / FREE MODE (uses custom guardrails)
  // ==========================================================
  const { evaluateGuardrails } = require('./guardrails');
  const gs = evaluateGuardrails(settings.guardrails, nowMs);
  const reserve = weeklyReservePercent(settings);

  let bannerTone = 'neutral';
  let bannerText = '自由模式 · 未设置时间截止护栏';
  if (gs.blocked) {
    bannerTone = 'blocked';
    bannerText = `自由模式护栏生效：${gs.reason}`;
  } else if (gs.nextStopMs) {
    bannerTone = 'armed';
    bannerText = `自由模式 · 将于 ${formatShortTime(gs.nextStopMs)} 停止自动运行`;
  } else if (reserve > 0) {
    bannerTone = 'armed';
    bannerText = `自由模式 · 7 天周额度保底 ${reserve}%`;
  }

  return {
    mode: 'custom',
    blocked: gs.blocked,
    reasonKind: gs.reasonKind,
    reason: gs.reason,
    bannerTone,
    bannerText,
    forceKillOnStop: gs.forceKillOnStop,
    nextTransitionMs: gs.blocked ? gs.resumeMs : gs.nextStopMs,
    nextTransitionAt: gs.blocked ? gs.resumeAt : gs.nextStopAt,
    nextTransitionKind: gs.blocked ? 'resume' : gs.nextStopKind,
    effectiveWeeklyReserve: reserve,
    effectiveResetBufferSeconds: Number(settings.resetBufferSeconds) || 30,
  };
}

module.exports = {
  weeklyReservePercent,
  isWeeklyWindow,
  fiveHourWindow,
  findNextWorkStart,
  evaluateOperatingMode,
  parseTimeHM,
  atLocalDayMinutes,
  FIVE_HOURS_MS,
};
