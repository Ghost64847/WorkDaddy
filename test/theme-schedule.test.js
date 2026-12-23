'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  DEFAULT_THEME_SCHEDULE,
  parseHHMM,
  formatHHMM,
  computeSunTimes,
  normalizeThemeSchedule,
  validateThemeScheduleInput,
  resolveScheduledTheme,
  createThemeSchedule,
} = require('../scripts/theme-schedule.js');

function atTime(hh, mm, month = 11, day = 23) {
  return new Date(2026, month, day, hh, mm, 0, 0);
}

function atLocalMinute(totalMinutes, month = 11, day = 23) {
  const wrapped = ((Math.round(totalMinutes) % 1440) + 1440) % 1440;
  return atTime(Math.floor(wrapped / 60), wrapped % 60, month, day);
}

test('parseHHMM and formatHHMM validate and wrap 24-hour times', () => {
  assert.equal(parseHHMM('00:00'), 0);
  assert.equal(parseHHMM('07:30'), 450);
  assert.equal(parseHHMM('23:59'), 1439);
  assert.equal(parseHHMM('24:00'), null);
  assert.equal(parseHHMM('12:60'), null);
  assert.equal(parseHHMM('7:00'), null);
  assert.equal(formatHHMM(421), '07:01');
  assert.equal(formatHHMM(-10), '23:50');
  assert.equal(formatHHMM(1445), '00:05');
});

test('system mode maps OS light/dark appearance to custom day/night themes', () => {
  const cfg = { enabled: true, mode: 'system', dayTheme: 'eye-care', nightTheme: 'nebula' };
  assert.deepEqual(
    resolveScheduledTheme(cfg, atTime(17, 23), 'dark'),
    { mode: 'system', period: 'night', systemTheme: 'dark', themeId: 'nebula' }
  );
  assert.deepEqual(
    resolveScheduledTheme(cfg, atTime(17, 23), 'default'),
    { mode: 'system', period: 'day', systemTheme: 'default', themeId: 'eye-care' }
  );
});

test('sun mode computes realistic winter solstice sunrise/sunset and switches accurately', () => {
  const cfg = { enabled: true, mode: 'sun', dayTheme: 'eye-care', nightTheme: 'dark', lat: 32.06, lon: 118.80, sunriseOffsetMin: 0, sunsetOffsetMin: 0 };
  const now = atTime(12, 0);
  const tzOffsetMin = -now.getTimezoneOffset();
  const sun = computeSunTimes(now, 32.06, 118.80);
  assert.equal(sun.polar, null);
  // Daylight length at Nanjing on the winter solstice is about 10 hours, independent of the runtime timezone.
  const dayLengthMin = sun.sunsetMin - sun.sunriseMin;
  assert.ok(dayLengthMin > 540 && dayLengthMin < 660, `unexpected dayLengthMin=${dayLengthMin}`);
  // Local solar noon is ~12:04 at longitude 118.8, shifted by the runtime timezone offset.
  const solarNoonMin = (sun.sunriseMin + sun.sunsetMin) / 2;
  const expectedSolarNoonMin = 720 - 4 * 118.80 + tzOffsetMin;
  assert.ok(
    Math.abs(solarNoonMin - expectedSolarNoonMin) < 20,
    `unexpected solarNoonMin=${solarNoonMin} for tzOffsetMin=${tzOffsetMin}`
  );

  const noon = resolveScheduledTheme(cfg, atLocalMinute(solarNoonMin));
  assert.equal(noon.mode, 'sun');
  assert.equal(noon.period, 'day');
  assert.equal(noon.themeId, 'eye-care');
  assert.equal(noon.coordSource, 'custom');
  assert.equal(noon.sunrise, formatHHMM(sun.sunriseMin));
  assert.equal(noon.sunset, formatHHMM(sun.sunsetMin));
  const midnight = resolveScheduledTheme(cfg, atLocalMinute(solarNoonMin + 720));
  assert.equal(midnight.period, 'night');
  assert.equal(midnight.themeId, 'dark');

  const firstDayMinute = Math.ceil(sun.sunriseMin);
  const firstNightMinute = Math.ceil(sun.sunsetMin);
  assert.equal(resolveScheduledTheme(cfg, atLocalMinute(firstDayMinute - 1)).period, 'night');
  assert.equal(resolveScheduledTheme(cfg, atLocalMinute(firstDayMinute)).period, 'day');
  assert.equal(resolveScheduledTheme(cfg, atLocalMinute(firstNightMinute - 1)).period, 'day');
  assert.equal(resolveScheduledTheme(cfg, atLocalMinute(firstNightMinute)).period, 'night');
});

test('time mode handles standard and overnight daytime ranges', () => {
  const std = { enabled: true, mode: 'time', dayTheme: 'eye-care', nightTheme: 'dark', dayStart: '07:00', nightStart: '18:30' };
  assert.equal(resolveScheduledTheme(std, atTime(6, 59)).period, 'night');
  assert.equal(resolveScheduledTheme(std, atTime(7, 0)).period, 'day');
  assert.equal(resolveScheduledTheme(std, atTime(18, 29)).period, 'day');
  assert.equal(resolveScheduledTheme(std, atTime(18, 30)).period, 'night');

  const overnight = { enabled: true, mode: 'time', dayTheme: 'default', nightTheme: 'cyber-purple', dayStart: '22:00', nightStart: '06:00' };
  assert.equal(resolveScheduledTheme(overnight, atTime(21, 59)).period, 'night');
  assert.equal(resolveScheduledTheme(overnight, atTime(22, 0)).period, 'day');
  assert.equal(resolveScheduledTheme(overnight, atTime(2, 30)).period, 'day');
  assert.equal(resolveScheduledTheme(overnight, atTime(6, 0)).period, 'night');
});

test('normalizeThemeSchedule defaults to system mode and keeps backwards compatibility', () => {
  assert.equal(DEFAULT_THEME_SCHEDULE.mode, 'system');
  assert.deepEqual(normalizeThemeSchedule(null).mode, 'system');
  // Legacy config without mode falls back to time mode when dayStart/nightStart present.
  assert.equal(normalizeThemeSchedule({ enabled: true, dayTheme: 'eye-care', nightTheme: 'dark', dayStart: '07:00', nightStart: '20:30' }).mode, 'time');
  assert.equal(
    normalizeThemeSchedule({ enabled: true, mode: 'time', dayStart: '08:00', nightStart: '08:00' }).enabled,
    false
  );
  assert.equal(
    normalizeThemeSchedule({ enabled: true, mode: 'system', dayTheme: 'nebula', nightTheme: 'system' }, { nativeOnly: true }).dayTheme,
    'default'
  );
});

test('validateThemeScheduleInput rejects bad inputs and persists cleanly', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-theme-sched-'));
  try {
    const file = path.join(dir, 'theme-schedule.json');
    const store = createThemeSchedule(file);
    assert.deepEqual(store.read(), DEFAULT_THEME_SCHEDULE);

    assert.throws(() => validateThemeScheduleInput({ enabled: 'yes' }), /布尔值/);
    assert.throws(() => store.save({ enabled: true, mode: 'bad', dayTheme: 'default', nightTheme: 'dark' }), /不支持的切换模式/);
    assert.throws(() => store.save({ enabled: true, mode: 'sun', dayTheme: 'default', nightTheme: 'dark', lat: 32 }), /同时填写/);
    assert.throws(() => store.save({ enabled: true, mode: 'sun', dayTheme: 'default', nightTheme: 'dark', lat: 99, lon: 118 }), /经纬度范围无效/);
    assert.throws(() => store.save({ enabled: true, mode: 'time', dayTheme: 'default', nightTheme: 'dark', dayStart: '07:00', nightStart: '07:00' }), /不能相同/);
    assert.throws(() => store.save({ enabled: true, mode: 'system', dayTheme: 'system', nightTheme: 'dark' }), /不支持定时切换/);
    assert.throws(() => createThemeSchedule(file, { nativeOnly: true }).save({ enabled: true, mode: 'system', dayTheme: 'eye-care', nightTheme: 'dark' }), /不支持定时切换/);

    const saved = store.save({
      enabled: true,
      mode: 'system',
      dayTheme: 'eye-care',
      nightTheme: 'dark',
      dayStart: '07:00',
      nightStart: '20:30',
      lat: null,
      lon: null,
      sunriseOffsetMin: 0,
      sunsetOffsetMin: 0,
    });
    assert.equal(saved.mode, 'system');
    assert.deepEqual(store.read(), saved);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('daemon and UI wire system, sun, and time schedule modes with i18n keys', () => {
  const daemon = fs.readFileSync(path.join(__dirname, '../scripts/daemon.js'), 'utf8');
  const inject = fs.readFileSync(path.join(__dirname, '../scripts/inject.js'), 'utf8');
  assert.match(daemon, /require\('\.\/theme-schedule\.js'\)/);
  assert.match(daemon, /if \(req\.method === 'GET' && p === '\/api\/theme-schedule'\)/);
  assert.match(daemon, /if \(req\.method === 'POST' && p === '\/api\/theme-schedule'\)/);
  assert.match(daemon, /resolveScheduledThemeWithSystem/);
  assert.match(daemon, /themeScheduleOverridePeriod/);
  assert.match(inject, /id="wbs-theme-schedule-enabled"/);
  assert.match(inject, /name="wbs-theme-schedule-mode"/);
  assert.match(inject, /id="wbs-theme-schedule-status"/);
  assert.match(inject, /id="wbs-theme-schedule-lat"/);
  assert.match(inject, /id="wbs-theme-schedule-lon"/);
  assert.match(inject, /id="wbs-theme-schedule-day-start"/);
  assert.match(inject, /id="wbs-theme-schedule-night-start"/);
});
