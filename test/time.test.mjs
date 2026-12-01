import assert from 'node:assert/strict'
import test from 'node:test'
import { loadPlugin } from './harness.mjs'

const { internals } = loadPlugin()
const { beijingClock, bandAt, msUntilBandChange, expandSpans, parseHolidayDays } = internals

/** Beijing wall-clock instant helper: `beijing(2026, 7, 6, 9, 30)`. */
function beijing(year, month, day, hour, minute) {
  return Date.UTC(year, month - 1, day, hour, minute) - 8 * 3600000
}

test('beijingClock reports the Beijing wall clock, not the host zone', () => {
  const clock = beijingClock(beijing(2026, 7, 6, 9, 30))
  assert.equal(clock.date, '2026-07-06')
  assert.equal(clock.weekday, 1, '2026-07-06 is a Monday')
  assert.equal(clock.hour, 9)
  assert.equal(clock.minuteOfDay, 570)
})

test('beijingClock survives an unreadable instant', () => {
  const clock = beijingClock(new Date('nonsense'))
  assert.equal(Number.isNaN(clock.minuteOfDay), true)
  assert.equal(clock.date, '')
})

test('bandAt follows the two weekday windows', () => {
  const none = new Set()
  assert.equal(bandAt(none, beijing(2026, 7, 6, 8, 59)), 'offPeak')
  assert.equal(bandAt(none, beijing(2026, 7, 6, 9, 0)), 'peak')
  assert.equal(bandAt(none, beijing(2026, 7, 6, 11, 59)), 'peak')
  assert.equal(bandAt(none, beijing(2026, 7, 6, 12, 0)), 'offPeak')
  assert.equal(bandAt(none, beijing(2026, 7, 6, 14, 0)), 'peak')
  assert.equal(bandAt(none, beijing(2026, 7, 6, 17, 59)), 'peak')
  assert.equal(bandAt(none, beijing(2026, 7, 6, 18, 0)), 'offPeak')
})

test('bandAt treats weekends and statutory holidays as off-peak all day', () => {
  assert.equal(bandAt(new Set(), beijing(2026, 7, 4, 10, 0)), 'offPeak', 'Saturday')
  assert.equal(bandAt(new Set(), beijing(2026, 7, 5, 10, 0)), 'offPeak', 'Sunday')
  const holiday = new Set(['2026-10-01'])
  assert.equal(bandAt(holiday, beijing(2026, 10, 1, 10, 0)), 'offPeak')
  assert.equal(bandAt(holiday, beijing(2026, 10, 2, 10, 0)), 'peak', 'a normal Friday after the holiday')
})

test('msUntilBandChange lands exactly on the next edge', () => {
  const working = () => false
  assert.equal(msUntilBandChange(beijing(2026, 7, 6, 8, 59), working), 60000)
  assert.equal(msUntilBandChange(beijing(2026, 7, 6, 9, 0), working), 180 * 60000, 'morning peak ends at 12:00')
  assert.equal(msUntilBandChange(beijing(2026, 7, 6, 12, 30), working), 90 * 60000, 'lunch break ends at 14:00')
  assert.equal(msUntilBandChange(beijing(2026, 7, 6, 17, 0), working), 60 * 60000)
})

test('msUntilBandChange skips weekends and holidays to the next 09:00', () => {
  const working = () => false
  // Friday 18:30 -> Monday 09:00 (2 days 14.5 hours).
  assert.equal(msUntilBandChange(beijing(2026, 7, 3, 18, 30), working), (2 * 24 + 14.5) * 3600000)
  // A holiday on the next weekday pushes to the one after.
  const holiday = (date) => date === '2026-07-06'
  assert.equal(msUntilBandChange(beijing(2026, 7, 3, 18, 30), holiday), (3 * 24 + 14.5) * 3600000)
})

test('expandSpans expands inclusive ranges and ignores broken ones', () => {
  const dates = expandSpans([['2026-01-01', '2026-01-03'], ['2026-02-01', '2026-01-01'], ['nope', '2026-01-01']])
  assert.deepEqual(Array.from(dates).sort(), ['2026-01-01', '2026-01-02', '2026-01-03'])
})

test('parseHolidayDays keeps only off-days of the requested year', () => {
  const body = {
    days: [
      { date: '2026-10-01', isOffDay: true },
      { date: '2026-10-02', isOffDay: true },
      { date: '2026-10-03', isOffDay: false },
      { date: '2027-01-01', isOffDay: true },
      { date: '2026-13-40', isOffDay: true },
      'junk',
      null,
    ],
  }
  assert.deepEqual(parseHolidayDays(2026, body), ['2026-10-01', '2026-10-02'])
  assert.deepEqual(parseHolidayDays(2027, body), ['2027-01-01'], 'the requested year decides which rows count')
  assert.equal(parseHolidayDays(2028, body), null, 'a year with no rows keeps the built-in table')
  assert.equal(parseHolidayDays(2026, null), null)
  assert.equal(parseHolidayDays(2026, { days: {} }), null)
})

test('parseHolidayDays rejects an implausibly large year', () => {
  const days = []
  for (let index = 0; index < 61; index++) {
    days.push({ date: new Date(Date.UTC(2026, 0, 1 + index)).toISOString().slice(0, 10), isOffDay: true })
  }
  assert.equal(parseHolidayDays(2026, { days }), null)
})