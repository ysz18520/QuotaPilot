function parseTimeHM(hm, fallbackMin) {
  const m = String(hm || '').match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return fallbackMin;
  const h = Math.max(0, Math.min(23, Number(m[1])));
  const min = Math.max(0, Math.min(59, Number(m[2])));
  return h * 60 + min;
}

function atLocalDayMinutes(baseDate, dayOffset, totalMinutes) {
  const d = new Date(
    baseDate.getFullYear(),
    baseDate.getMonth(),
    baseDate.getDate() + dayOffset,
    Math.floor(totalMinutes / 60),
    totalMinutes % 60,
    0,
    0
  );
  return d.getTime();
}

function formatShortTime(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  return d.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function evaluateGuardrails(guardrails, nowMs = Date.now()) {
  const g = guardrails || {};
  const now = new Date(nowMs);

  let hardStopMs = null;
  if (g.hardStopEnabled && g.hardStopAt) {
    const parsed = Date.parse(g.hardStopAt);
    if (Number.isFinite(parsed)) {
      hardStopMs = parsed;
      if (nowMs >= parsed) {
        return {
          blocked: true,
          reasonKind: 'hard_stop',
          reason: `已到达单次截止时间 (${formatShortTime(parsed)})，已停止自动调度以保护工作额度`,
          resumeAt: null,
          resumeMs: null,
          nextStopAt: null,
          nextStopMs: null,
          forceKillOnStop: g.forceKillOnStop !== false,
        };
      }
    }
  }

  let scheduleNextStopMs = null;
  if (g.scheduleEnabled) {
    const days = new Set(Array.isArray(g.protectedDays) ? g.protectedDays.map(Number) : [1, 2, 3, 4, 5]);
    const startMin = parseTimeHM(g.protectedStart, 5 * 60);
    const endMin = parseTimeHM(g.protectedEnd, 22 * 60);
    const todayDow = now.getDay();
    const yesterdayDow = (todayDow + 6) % 7;
    const curMin = now.getHours() * 60 + now.getMinutes();

    if (days.size > 0 && startMin !== endMin) {
      if (startMin < endMin) {
        // Daytime protected window (e.g. 05:00 -> 22:00)
        if (days.has(todayDow) && curMin >= startMin && curMin < endMin) {
          const resumeMs = atLocalDayMinutes(now, 0, endMin);
          return {
            blocked: true,
            reasonKind: 'work_window',
            reason: `当前处于工作保护时段 (${g.protectedStart}–${g.protectedEnd})，将于 ${g.protectedEnd} 自动恢复调度`,
            resumeAt: new Date(resumeMs).toISOString(),
            resumeMs,
            nextStopAt: null,
            nextStopMs: null,
            forceKillOnStop: g.forceKillOnStop !== false,
          };
        }
        // Find next start of protected window within next 7 days
        for (let offset = 0; offset <= 7; offset++) {
          const dow = (todayDow + offset) % 7;
          if (!days.has(dow)) continue;
          const candidateMs = atLocalDayMinutes(now, offset, startMin);
          if (candidateMs > nowMs) {
            scheduleNextStopMs = candidateMs;
            break;
          }
        }
      } else {
        // Overnight protected window (e.g. 22:00 -> 06:00)
        if (days.has(todayDow) && curMin >= startMin) {
          const resumeMs = atLocalDayMinutes(now, 1, endMin);
          return {
            blocked: true,
            reasonKind: 'work_window',
            reason: `当前处于保护时段 (${g.protectedStart}–次日${g.protectedEnd})，将于 ${g.protectedEnd} 自动恢复调度`,
            resumeAt: new Date(resumeMs).toISOString(),
            resumeMs,
            nextStopAt: null,
            nextStopMs: null,
            forceKillOnStop: g.forceKillOnStop !== false,
          };
        }
        if (days.has(yesterdayDow) && curMin < endMin) {
          const resumeMs = atLocalDayMinutes(now, 0, endMin);
          return {
            blocked: true,
            reasonKind: 'work_window',
            reason: `当前处于保护时段 (${g.protectedStart}–${g.protectedEnd})，将于 ${g.protectedEnd} 自动恢复调度`,
            resumeAt: new Date(resumeMs).toISOString(),
            resumeMs,
            nextStopAt: null,
            nextStopMs: null,
            forceKillOnStop: g.forceKillOnStop !== false,
          };
        }
        for (let offset = 0; offset <= 7; offset++) {
          const dow = (todayDow + offset) % 7;
          if (!days.has(dow)) continue;
          const candidateMs = atLocalDayMinutes(now, offset, startMin);
          if (candidateMs > nowMs) {
            scheduleNextStopMs = candidateMs;
            break;
          }
        }
      }
    }
  }

  const stopCandidates = [hardStopMs, scheduleNextStopMs].filter((ms) => Number.isFinite(ms) && ms > nowMs);
  const nextStopMs = stopCandidates.length > 0 ? Math.min(...stopCandidates) : null;

  return {
    blocked: false,
    reasonKind: null,
    reason: null,
    resumeAt: null,
    resumeMs: null,
    nextStopAt: nextStopMs ? new Date(nextStopMs).toISOString() : null,
    nextStopMs,
    nextStopKind: nextStopMs === hardStopMs ? 'hard_stop' : nextStopMs ? 'work_window' : null,
    forceKillOnStop: g.forceKillOnStop !== false,
  };
}

module.exports = { evaluateGuardrails };
