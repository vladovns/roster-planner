import test from 'node:test';
import assert from 'node:assert/strict';
import { generateRoster } from '../src/utils/autoScheduler.js';
import { getStaffingTarget, getMonthlyEmploymentFraction, check11HourRest } from '../src/utils/helpers.js';

const a = { id: 'A', role: 'flex' };
const b = { id: 'B', role: 'flex' };
const flex = { name: 'flex', preferenceType: 'flexible' };
const s3 = { id: 'S3', name: 'S3', time: '20:00 - 04:15' };
const s1 = { id: 'S1', name: 'S1', time: '16:00 - 23:00' };
const early = { id: 'D', name: 'D', time: '10:00 - 17:00' };
const optional = { ...early, id: 'B-shift', name: 'B' };
const decLast = n => `2026-12-${31 - n}`;
const jan = n => `2027-01-${String(n).padStart(2,'0')}`;
const feb = n => `2027-02-${String(n).padStart(2,'0')}`;
const previousStreak = n => Object.fromEntries(Array.from({ length: n }, (_, i) => [decLast(i), { S3: ['A'] }]));
const plan = (overrides = {}) => generateRoster({
  members:[a], shifts:[s3], roles:[flex], assignments:{}, timeOff:{},
  minTwoDaysOff:false, currentYear:2027, currentMonth:0, daysCount:31, ...overrides,
});
const working = (roster, key, id='A') => Object.values(roster[key] || {}).some(ids => ids.includes(id));

test('sixth day can fill a real gap, then a seventh is blocked through the month', () => {
  const roster = plan();
  let consecutive = 0;
  let maximum = 0;
  for (let day = 1; day <= 31; day++) {
    consecutive = working(roster, jan(day)) ? consecutive + 1 : 0;
    maximum = Math.max(maximum, consecutive);
  }
  assert.equal(maximum, 6);
  assert.equal(working(roster, jan(6)), true);
  assert.equal(working(roster, jan(7)), false);
});
test('after five shifts use a rested person when one can cover', () => {
  const roster = plan({ assignments:previousStreak(5), members:[a,b] });
  assert.deepEqual(roster[jan(1)].S3, ['B']);
});
test('a sixth shift can cross a month boundary, but a seventh cannot', () => {
  assert.deepEqual(plan({ assignments:previousStreak(5) })[jan(1)].S3, ['A']);
  assert.deepEqual(plan({ assignments:previousStreak(6) })[jan(1)].S3, []);
});
test('adjacent months keep the 11-hour rest in either direction', () => {
  const assignments = { [decLast(0)]:{S3:['A']}, [feb(1)]:{D:['A']} };
  const roster = plan({
    assignments,
    shifts:[{...early,requirements:{0:0,1:0,2:0,3:0,4:0,5:1,6:0}}, {...s3,requirements:{0:1,1:0,2:0,3:0,4:0,5:1,6:1}}],
  });
  assert.equal(check11HourRest(s3.time, early.time), false);
  assert.deepEqual(roster[jan(1)].D, []);
  assert.deepEqual(roster[jan(31)].S3, []);
  assert.deepEqual(roster[feb(1)], {D:['A']});
  assert.deepEqual(assignments, { [decLast(0)]:{S3:['A']}, [feb(1)]:{D:['A']} });
});
test('preserved shifts next month count toward the six-day maximum', () => {
  const assignments = Object.fromEntries(Array.from({length: 5}, (_, i) => [feb(i+1), {S3:['A']}]));
  const roster = plan({ assignments });
  let combined = 5;
  for (let day=31; working(roster, jan(day)); day--) combined++;
  assert.ok(combined <= 6);
  assert.deepEqual(roster[feb(5)], {S3:['A']});
});
test('augmenting a match covers S1 and S3 when a two-person assignment exists', () => {
  const roster = plan({ members:[a,{...b,role:'late'}], shifts:[s1,s3],
    roles:[flex,{name:'late',excludedShiftIds:['S1']}] });
  assert.deepEqual(roster[jan(1)].S1,['A']);
  assert.deepEqual(roster[jan(1)].S3,['B']);
});
test('S3 wins on Fridays and Saturdays and the coverage target cannot be set to zero', () => {
  const weekendS3 = {...s3,requirements:{5:0,6:0}};
  assert.equal(getStaffingTarget(weekendS3, 5), 1);
  assert.equal(getStaffingTarget(weekendS3, 6), 1);
  const roster = plan({ shifts:[s1,weekendS3] });
  for (const day of [1,2]) {
    assert.deepEqual(roster[jan(day)].S3,['A']);
    assert.deepEqual(roster[jan(day)].S1,[]);
  }
});
test('B does not force a sixth day or take the only qualified person from a required shift', () => {
  const aB = {...a,role:'early-only'};
  const assignments = Object.fromEntries(Array.from({length:5},(_,i)=>[decLast(i),{'B-shift':['A']}]));
  const roster = plan({members:[aB],assignments,shifts:[optional],roles:[{name:'early-only',preferenceType:'only',preferredShiftId:optional.id}]});
  assert.deepEqual(roster[jan(1)][optional.id],[]);
  const other = plan({shifts:[optional,s1,{...s3,requirements:{5:1}}],members:[a,{...b,role:'onlyB'}],
    roles:[flex,{name:'onlyB',preferenceType:'only',preferredShiftId:optional.id}],timeOff:{[jan(1)]:{B:'holiday'}}});
  assert.deepEqual(other[jan(1)].S3,['A']);
  assert.deepEqual(other[jan(1)][optional.id],[]);
});
test('when two days off is on, the second rest day stays free across the month boundary', () => {
  const assignments = {[decLast(1)]:{S3:['A']}};
  const roster = plan({ assignments, minTwoDaysOff:true });
  assert.equal(working(roster,jan(1)),false);
  assert.equal(working(roster,jan(2)),true);
});
test('leave and fixed days off stay protected; contract history keeps the January rate', () => {
  const roster = plan({ roles:[{...flex,fixedDaysOff:['5']}], timeOff:{[jan(2)]:{A:'holiday'}} });
  assert.equal(working(roster,jan(1)),false);
  assert.equal(working(roster,jan(2)),false);
  const member={employmentHistory:[{effectiveFrom:'2026-01-01',percentage:100},{effectiveFrom:'2027-01-01',percentage:80}]};
  assert.equal(getMonthlyEmploymentFraction(member,2026,11),1);
  assert.ok(Math.abs(getMonthlyEmploymentFraction(member,2027,0) - 0.8) < 1e-9);
});
test('regular rematching avoids an available sixth-day exception', () => {
  const c = {id:'C',role:'onlyEarly'};
  const assignments = previousStreak(5);
  const roster = plan({
    members:[a,b,c], assignments, shifts:[s3,s1],
    roles:[flex,{name:'onlyEarly',preferenceType:'only',preferredShiftId:'S1'}],
  });
  assert.equal(working(roster, jan(1), 'A'), false);
  assert.deepEqual(roster[jan(1)].S3,['B']);
  assert.deepEqual(roster[jan(1)].S1,['C']);
});
test('only the first of two uncovered required positions can use the same reserve worker', () => {
  const roster = plan({assignments:previousStreak(5),shifts:[s3,s1]});
  assert.deepEqual(roster[jan(1)].S3,['A']);
  assert.deepEqual(roster[jan(1)].S1,[]);
  assert.equal(working(roster,jan(2)),false);
});
