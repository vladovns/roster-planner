import { getDateKey, check11HourRest, calculateShiftDuration, getEmploymentPercentageForDate, getMonthlyEmploymentFraction, getStaffingTarget, isWeekendS3 } from './helpers.js';

const PREFERRED_STREAK = 5;
const MAX_STREAK = 6;
const isOptionalB = shift => String(shift.name || '').trim().toUpperCase() === 'B';

/** Fill the higher-priority slots first, reassigning earlier matches when needed. */
function matchSlots(slots) {
  const memberAtSlot = new Map();
  const slotForMember = new Map();

  function augment(slot, seen, allowSixthDay) {
    const candidates = allowSixthDay && !isOptionalB(slot.shift)
      ? [...slot.regular, ...slot.reserve]
      : slot.regular;
    // Keep the previous assignment if an eligible unused person is available.
    for (const member of candidates) {
      if (!seen.has(member.id) && !slotForMember.has(member.id)) {
        memberAtSlot.set(slot, member);
        slotForMember.set(member.id, slot);
        return true;
      }
    }
    for (const member of candidates) {
      if (seen.has(member.id)) continue;
      seen.add(member.id);
      if (augment(slotForMember.get(member.id), seen, allowSixthDay)) {
        memberAtSlot.set(slot, member);
        slotForMember.set(member.id, slot);
        return true;
      }
    }
    return false;
  }

  // Try ordinary workers first. Only try a sixth day when a position is still
  // unfilled, and never use that exception to add low-priority B coverage.
  for (const slot of slots) {
    if (!isOptionalB(slot.shift)) augment(slot, new Set(), false);
  }
  for (const slot of slots) {
    if (!memberAtSlot.has(slot) && !isOptionalB(slot.shift)) augment(slot, new Set(), true);
  }
  for (const slot of slots) {
    if (isOptionalB(slot.shift)) augment(slot, new Set(), false);
  }
  return memberAtSlot;
}

/**
 * Parses shift start hour from a time string like "08:00 - 16:00".
 * Returns fractional hours (e.g. 8.5 for "08:30").
 */
function getShiftStartHour(timeStr) {
  if (!timeStr) return 12;
  const parts = timeStr.split(' - ');
  if (parts.length < 2) return 12;
  const [h, m] = parts[0].split(':').map(Number);
  if (isNaN(h)) return 12;
  return h + (isNaN(m) ? 0 : m / 60);
}

/** Returns the contract fraction in effect on a particular roster date. */
function getEmploymentFraction(member, dateKey) {
  return getEmploymentPercentageForDate(member, dateKey) / 100;
}

/**
 * Scales the full-time work-day target implied by maxDaysOff to the member's
 * contract. The setting remains a full-time baseline; part-time members receive
 * a proportionally smaller work-day target.
 */
function getEffectiveMaxDaysOff(member, daysCount, monthlyEmploymentFraction = 1) {
  if (
    member?.maxDaysOff === null ||
    member?.maxDaysOff === undefined ||
    String(member.maxDaysOff).trim() === ''
  ) return null;

  const maxDaysOff = Number.parseInt(member.maxDaysOff, 10);
  if (!Number.isFinite(maxDaysOff)) return null;

  const fullTimeRequiredWorkDays = Math.max(0, daysCount - maxDaysOff);
  const contractRequiredWorkDays = Math.ceil(fullTimeRequiredWorkDays * monthlyEmploymentFraction);
  return Math.max(0, daysCount - contractRequiredWorkDays);
}

export function generateRoster({
  members, shifts, roles, assignments, timeOff,
  minTwoDaysOff, currentYear, currentMonth, daysCount,
}) {
  const newAssignments = { ...assignments };
  const rolesByName = new Map(roles.map(role => [role.name, role]));
  const shiftsById = new Map(shifts.map(shift => [shift.id, shift]));
  const shiftStart = new Map(shifts.map(shift => [shift.id, getShiftStartHour(shift.time)]));
  const shiftDuration = new Map(shifts.map(shift => [shift.id, calculateShiftDuration(shift.time)]));
  const monthlyEmploymentFractions = Object.fromEntries(
    members.map(member => [member.id, getMonthlyEmploymentFraction(member, currentYear, currentMonth)])
  );
  const consecutiveDays = {};
  const mandatoryDaysOff = {};
  const currentStretchShift = {};
  const daysWorkedThisMonth = {};
  const contractAdjustedHours = {};
  const days = new Map();

  function getDay(offset) {
    if (!days.has(offset)) {
      const date = new Date(currentYear, currentMonth, offset);
      days.set(offset, {
        key: getDateKey(date.getFullYear(), date.getMonth(), date.getDate()),
        weekday: String(date.getDay()),
      });
    }
    return days.get(offset);
  }

  function shiftOnDay(offset, memberId) {
    const roster = newAssignments[getDay(offset).key];
    return roster && Object.keys(roster).find(id => roster[id].includes(memberId));
  }

  function isBookedOff(offset, member) {
    const { key, weekday } = getDay(offset);
    return Boolean(timeOff[key]?.[member.id])
      || Boolean(member.birthday && member.birthday.substring(5) === key.substring(5))
      || (rolesByName.get(member.role)?.fixedDaysOff || []).some(day => String(day) === weekday);
  }

  function willBeDayOff(offset, member, precedingStreak) {
    if (offset > daysCount) return !shiftOnDay(offset, member.id);
    return precedingStreak >= PREFERRED_STREAK || isBookedOff(offset, member);
  }

  function roleAllows(member, shift) {
    const role = rolesByName.get(member.role);
    return !role?.excludedShiftIds?.includes(shift.id)
      && (role?.preferenceType !== 'only' || role.preferredShiftId === shift.id);
  }

  function eligibility(member, shift, day) {
    if (!roleAllows(member, shift)) return null;
    const previousTime = shiftsById.get(shiftOnDay(day - 1, member.id))?.time;
    if (!check11HourRest(previousTime, shift.time)) return null;

    let projectedStreak = consecutiveDays[member.id] + 1;
    if (day === daysCount) {
      const nextShift = shiftOnDay(day + 1, member.id);
      if (!check11HourRest(shift.time, shiftsById.get(nextShift)?.time)) return null;
      if (minTwoDaysOff && !nextShift && shiftOnDay(day + 2, member.id)) return null;
      // Existing assignments in the following month are not regenerated.
      for (let follow = day + 1; projectedStreak <= MAX_STREAK && shiftOnDay(follow, member.id); follow++) {
        projectedStreak++;
      }
    }
    if (projectedStreak > MAX_STREAK) return null;
    return projectedStreak > PREFERRED_STREAK ? 'reserve' : 'regular';
  }

  for (const member of members) {
    const { id } = member;
    let streak = 0;
    while (streak < MAX_STREAK && shiftOnDay(-streak, id)) streak++;
    consecutiveDays[id] = streak;
    mandatoryDaysOff[id] = minTwoDaysOff && streak === 0 && shiftOnDay(-1, id) ? 1 : 0;
    currentStretchShift[id] = shiftOnDay(0, id);
    daysWorkedThisMonth[id] = 0;
    contractAdjustedHours[id] = 0;
  }

  for (let d = 1; d <= daysCount; d++) {
    const { key: dateKey, weekday } = getDay(d);
    const dayRoster = {};
    newAssignments[dateKey] = dayRoster;
    const available = members.filter(m => consecutiveDays[m.id] < MAX_STREAK
      && !mandatoryDaysOff[m.id] && !isBookedOff(d, m));
    const targets = new Map(shifts.map(s => [s.id, getStaffingTarget(s, weekday)]));
    const activeShifts = shifts.filter(s => targets.get(s.id) > 0);
    const demand = activeShifts.reduce((sum, s) => sum + targets.get(s.id), 0);
    const direction = available.length < demand ? -1 : 1;
    const fillOrder = [...activeShifts].sort((a, b) =>
      Number(isWeekendS3(b, weekday)) - Number(isWeekendS3(a, weekday))
      || Number(isOptionalB(a)) - Number(isOptionalB(b))
      || direction * (shiftStart.get(a.id) - shiftStart.get(b.id))
    );
    const activeStarts = activeShifts.map(s => shiftStart.get(s.id));
    const earliestActiveStart = Math.min(...activeStarts);
    const latestActiveStart = Math.max(...activeStarts);
    const slots = [];
    const assignedShiftToday = new Map();

    for (const shift of fillOrder) {
      const eligibilityById = new Map(available.map(m => [m.id, eligibility(m, shift, d)]));
      const eligible = available.filter(m => eligibilityById.get(m.id));
      const shiftStartHour = shiftStart.get(shift.id);
      const scored = eligible.map(m => {
        let score = 0;
        const mRole = rolesByName.get(m.role) || {};

        // Role preference scoring
        if (mRole.preferenceType === 'only' && mRole.preferredShiftId === shift.id) score -= 1000;
        else if (mRole.preferenceType === 'mainly') {
          if (mRole.preferredShiftId === shift.id) score -= 500;
          else {
            // Only penalize non-preferred shifts when the preferred shift
            // actually has demand today. E.g. "mainly B" should freely do S1
            // on weekends when B has 0 requirement.
            const preferredHasDemand = activeShifts.some(s => s.id === mRole.preferredShiftId);
            if (preferredHasDemand) score += 200;
          }
        }

        // Workload balance: compare net shift hours relative to contract percentage.
        // Lower contract-adjusted hours receive preference; this is a soft balance
        // factor and never removes required shift coverage or role restrictions.
        // Weight workload in full-time-equivalent hours so part-time staff
        // reach a proportionately lower actual-hours total. This should take
        // priority over stretch-shift preferences when the rota is tight.
        score += (contractAdjustedHours[m.id] || 0) * 20;
        score += ((daysWorkedThisMonth[m.id] || 0) / (monthlyEmploymentFractions[m.id] || 1)) * 15;

        // maxDaysOff pressure: strongly prefer members who are at risk of
        // exceeding their max days off limit. The tighter the budget, the
        // stronger the pull toward working today.
        const effectiveMaxOff = getEffectiveMaxDaysOff(m, daysCount, monthlyEmploymentFractions[m.id] || 1);
        if (effectiveMaxOff !== null) {
          const worked = daysWorkedThisMonth[m.id] || 0;
          const minWorkDays = daysCount - effectiveMaxOff;
          const remainingDays = daysCount - d + 1;
          const daysLeftToWork = minWorkDays - worked;
          // offBudget: how many rest days the member can still "afford"
          const offBudget = remainingDays - daysLeftToWork;
          if (offBudget <= 3) score -= (4 - offBudget) * 150; // tight → strong pull
        }

        const isNewStretch = (consecutiveDays[m.id] || 0) === 0;
        const currShift = currentStretchShift[m.id];
        const allocOption = m.allocationOption;

        // --- ALLOCATION OPTION SCORING ---
        if (allocOption === '2') {
          // Option 2: Consistent shifts — prefer same shift throughout stretch
          if (!isNewStretch && currShift === shift.id) score -= 80;
          else if (!isNewStretch && currShift !== shift.id) score += 80;
        } else if (allocOption === '1') {
          // Option 1: Maximize hours — late shifts at start of stretch,
          // early shifts at end. Creates a gradient across the work stretch.

          // Per-member eligible shifts (role-filtered) so B doesn't skew
          // scoring for members who can only do S1/ST1/S2.
          const eligibleActiveShifts = activeShifts.filter(s => roleAllows(m, s));
          const eligibleStarts = eligibleActiveShifts.map(s => shiftStart.get(s.id));
          const memEarliest = eligibleStarts.length > 0 ? Math.min(...eligibleStarts) : earliestActiveStart;
          const memLatest = eligibleStarts.length > 0 ? Math.max(...eligibleStarts) : latestActiveStart;

          const streakIncludingToday = (consecutiveDays[m.id] || 0) + 1;

          // Look-ahead: how many working days remain in this stretch (incl. today).
          // Uses 5-consecutive-day rule + upcoming forced off days.
          let daysLeftInStretch = 1;
          if (!isNewStretch) {
            for (let look = 1; look <= (5 - streakIncludingToday); look++) {
              if (willBeDayOff(d + look, m, streakIncludingToday + look - 1)) break;
              daysLeftInStretch++;
            }
          }

          if (isNewStretch) {
            // First day: strong bonus for latest eligible shift, penalty for others.
            // Weight (600) must exceed 5th-day penalty (500) so shift *choice*
            // is respected even when a member works their 5th consecutive day.
            if (shiftStartHour >= memLatest - 0.5) {
              score -= 600;
            } else {
              score += (memLatest - shiftStartHour) * 120;
            }
          } else if (daysLeftInStretch === 1) {
            // Last day: strong bonus for earliest eligible shift, penalty for others.
            if (shiftStartHour <= memEarliest + 0.5) {
              score -= 600;
            } else {
              score += (shiftStartHour - memEarliest) * 120;
            }
          } else if (daysLeftInStretch === 2) {
            // Second-to-last: moderate preference for earlier shifts
            // (starts the transition without full commitment)
            score += (shiftStartHour - memEarliest) * 40;
          } else {
            // Mid-stretch: strong consistency
            if (currShift === shift.id) score -= 80;
            else if (currShift !== shift.id) score += 80;
          }
        } else {
          // No preference: mild consistency bonus (original behavior)
          if (!isNewStretch && currShift === shift.id) score -= 80;
          else if (!isNewStretch && currShift !== shift.id) score += 80;
        }

        // Discourage assigning 5th consecutive day
        if (consecutiveDays[m.id] === PREFERRED_STREAK - 1) score += 500;

        // Penalty if day off is nearby (preserve buffer around time off)
        const isOffNearby = timeOff[getDay(d + 1).key]?.[m.id]
          || timeOff[getDay(d - 1).key]?.[m.id];
        if (isOffNearby) score += 400;

        return { member: m, score, consecutive: (consecutiveDays[m.id] || 0) };
      });
      scored.sort((a, b) => a.score - b.score || a.consecutive - b.consecutive);
      const regular = scored.map(x => x.member).filter(m => eligibilityById.get(m.id) === 'regular');
      const reserve = scored.map(x => x.member).filter(m => eligibilityById.get(m.id) === 'reserve');
      dayRoster[shift.id] = [];
      const possibleSlots = Math.min(targets.get(shift.id), regular.length + (isOptionalB(shift) ? 0 : reserve.length));
      for (let n = 0; n < possibleSlots; n++) slots.push({ shift, regular, reserve });
    }

    for (const [slot, member] of matchSlots(slots)) {
      const { shift } = slot;
      dayRoster[shift.id].push(member.id);
      assignedShiftToday.set(member.id, shift.id);
      contractAdjustedHours[member.id] += shiftDuration.get(shift.id) / getEmploymentFraction(member, dateKey);
    }

    for (const member of members) {
      const { id } = member;
      const assignedShift = assignedShiftToday.get(id);
      if (assignedShift) {
        daysWorkedThisMonth[id]++;
        currentStretchShift[id] = assignedShift;
        consecutiveDays[id]++;
      } else {
        mandatoryDaysOff[id] = minTwoDaysOff && consecutiveDays[id] > 0
          ? 1
          : Math.max(0, mandatoryDaysOff[id] - 1);
        consecutiveDays[id] = 0;
        currentStretchShift[id] = null;
      }
    }
  }
  return newAssignments;
}
