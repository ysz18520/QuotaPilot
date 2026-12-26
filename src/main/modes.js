const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const SAFETY_MARGIN_MS = 3 * 60 * 1000; // 3-minute safety buffer before workStart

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
function evaluateOperatingMode(settings, quotaSnapshot, nowMs = Date.now()) {
  const mode = settings.operatingMode || 'workday';
  const now = new Date(nowMs);

  // ==========================================================
  // 1. TURBO DRAIN MODE ("疯狂榨干模式")
  // ==========================================================
  if (mode === 'drain') {
    const drain = settings.drainMode || {};
    const cutoffMs = drain.cutoffAt ? Date.parse(drain.cutoffAt) : NaN;
    if (!Number.isFinite(cutoffMs)) {
      return {
        mode: 'drain',
        blocked: false,
        drainExpired: false,
        reasonKind: null,
        reason: null,
        bannerTone: 'drain',
        bannerText: '疯狂榨干模式运行中（未设置截止时间 · 0% 保底全速消耗）',
        forceKillOnStop: true,
        nextTransitionMs: null,
        nextTransitionAt: null,
        effectiveWeeklyReserve: 0,
        effectiveResetBufferSeconds: Math.min(15, Number(settings.resetBufferSeconds) || 15),
      };
    }

    if (nowMs >= cutoffMs) {
      return {
        mode: 'drain',
        blocked: true,
        drainExpired: true,
        reasonKind: 'drain_cutoff',
        reason: `疯狂榨干模式已到达截止时间 (${formatShortTime(cutoffMs)})，已自动停止任务并保护新重置额度`,
        bannerTone: 'blocked',
        bannerText: `疯狂榨干模式已到达 ${formatShortTime(cutoffMs)} 截止时间`,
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
      bannerText: `疯狂榨干模式运行中 · ${formatShortTime(cutoffMs)} 准时强制停止并切回${
        drain.afterAction === 'pause' ? '暂停状态' : '工作日模式'
      }`,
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
    const weeklyReserve = Math.max(0, Math.min(90, Number(wd.weeklyReservePercent) || 0));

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
        // Smart 5h-window inspection across all enabled paid accounts:
        // Safe ONLY IF there is at least one active paid account AND NO available paid account
        // is fresh (used===0, which would stamp a new 5h clock past 10:00!) or has resetsAt > safeDeadlineMs.
        const paidAccounts = (quotaSnapshot?.codex?.accounts || []).filter((a) => !a.ignored && !a.isExpired);
        const riskyAccounts = [];
        const safeUsableAccounts = [];

        for (const acc of paidAccounts) {
          const w5 = (acc.windows || []).find((w) => /5\s*hour/i.test(String(w.name || '')));
          if (!w5) continue;
          const used = Number(w5.used) || 0;
          const resetMs = w5.resetsAt ? Date.parse(w5.resetsAt) : NaN;

          if (used === 0) {
            // Fresh account! Starting it now (e.g. 06:00) would lock its reset to 11:00 > 10:00!
            riskyAccounts.push({ user: acc.user, why: '未计时满血号，此时使用将延后重置至上班后' });
          } else if (used < 100 && Number.isFinite(resetMs)) {
            if (resetMs <= safeDeadlineMs) {
              // Active window already started before 05:00 and resets BEFORE 10:00! Safe to use leftovers!
              safeUsableAccounts.push({ user: acc.user, resetMs });
            } else {
              // Active window spills past 10:00 — preserve every remaining token!
              riskyAccounts.push({ user: acc.user, why: `当前窗口 ${formatHM(resetMs)} 才重置（晚于上班时间）` });
            }
          }
        }

        // Because Magpie routes across available paid accounts, if ANY available account is risky (fresh or spills past 10:00),
        // running Codex now could drain/start a protected account! Block to guarantee 10:00 full tokens!
        if (paidAccounts.length === 0 || riskyAccounts.length > 0 || safeUsableAccounts.length === 0) {
          const offWorkAfterStartMs = atLocalDayMinutes(new Date(nextWorkStartMs), 0, offWorkMin);
          const whyDetail =
            riskyAccounts.length > 0
              ? `发现 ${riskyAccounts.length} 个账号若此时启动将影响 ${wd.workStart || '10:00'} 上班额度`
              : `已进入上班前 5 小时控窗区（${formatHM(dangerZoneStartMs)}–${wd.workStart || '10:00'}），预留满血额度给上班`;

          return {
            mode: 'workday',
            blocked: true,
            inWorkHours: false,
            inPreWorkGuard: true,
            reasonKind: 'workday_prewindow',
            reason: `工作日 5h 控窗保护：${whyDetail}，后台任务已暂停至下班 ${wd.offWork || '18:00'}`,
            bannerTone: 'workday_protected',
            bannerText: `工作日控窗保护中（${formatHM(dangerZoneStartMs)}–${wd.workStart || '10:00'}）· 确保 ${wd.workStart || '10:00'} 上班满血 · ${riskyAccounts.length} 个号已锁定保护`,
            forceKillOnStop: forceKill,
            nextTransitionMs: offWorkAfterStartMs,
            nextTransitionAt: new Date(offWorkAfterStartMs).toISOString(),
            nextTransitionKind: 'off_work',
            effectiveWeeklyReserve: weeklyReserve,
            effectiveResetBufferSeconds: Number(settings.resetBufferSeconds) || 30,
          };
        }

        // All currently usable accounts have active windows resetting BEFORE 10:00 (e.g. started at 04:30 -> resets at 09:30)!
        // Safe to finish using those leftovers until the earliest one resets!
        const earliestResetMs = Math.min(...safeUsableAccounts.map((a) => a.resetMs));
        return {
          mode: 'workday',
          blocked: false,
          inWorkHours: false,
          inPreWorkGuard: true,
          reasonKind: null,
          reason: null,
          bannerTone: 'workday_active',
          bannerText: `工作日智能控窗 · 可安全用完 ${formatHM(earliestResetMs)} 前重置的余量（重置后立即锁定留给 ${wd.workStart || '10:00'} 上班）`,
          forceKillOnStop: forceKill,
          nextTransitionMs: earliestResetMs,
          nextTransitionAt: new Date(earliestResetMs).toISOString(),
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
        bannerText: `工作日模式 · 下班自由消化队列（${formatShortTime(dangerZoneStartMs)} 进入 5h 控窗保护，保证 ${wd.workStart || '10:00'} 满血）`,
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
  const reserve = Math.max(0, Math.min(90, Number(settings.guardrails?.weeklyReservePercent) || 0));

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
  evaluateOperatingMode,
  parseTimeHM,
  atLocalDayMinutes,
  FIVE_HOURS_MS,
};
