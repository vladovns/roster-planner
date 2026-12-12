import { useCallback } from 'react';
import { useRoster } from '../context/RosterContext';
import { generateRoster } from '../utils/autoScheduler';

export function useAutoScheduler() {
  const {
    members, shifts, roles, setAssignments, timeOff,
    minTwoDaysOff, currentYear, currentMonth, daysCount,
  } = useRoster();

  return useCallback(() => {
    setAssignments(assignments => generateRoster({
      members, shifts, roles, assignments, timeOff,
      minTwoDaysOff, currentYear, currentMonth, daysCount,
    }));
  }, [members, shifts, roles, setAssignments, timeOff, minTwoDaysOff, currentYear, currentMonth, daysCount]);
}
