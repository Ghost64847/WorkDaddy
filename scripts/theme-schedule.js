'use strict';

const fs = require('node:fs');

const WORKBUDDY_SCHEDULE_THEMES = ['default', 'dark', 'eye-care', 'cyber-purple', 'nebula'];
const NATIVE_SCHEDULE_THEMES = ['default', 'dark'];
const SCHEDULE_MODES = ['system', 'sun', 'time'];

const DEFAULT_THEME_SCHEDULE = Object.freeze({
  enabled: false,
  mode: 'system',
  dayTheme: 'default',
  nightTheme: 'dark',
  dayStart: '07:00',
  nightStart: '18:30',
  lat: null,
  lon: null,
  sunriseOffsetMin: 0,
  sunsetOffsetMin: 0,
});

// Common IANA timezones -> approximate representative latitude/longitude (zero-network offline fallback).
const TIMEZONE_COORDS = Object.freeze({
  'Asia/Shanghai': [32.06, 118.80],
  'Asia/Chongqing': [29.56, 106.55],
  'Asia/Harbin': [45.80, 126.53],
  'Asia/Urumqi': [43.83, 87.62],
  'Asia/Hong_Kong': [22.32, 114.17],
  'Asia/Taipei': [25.03, 121.57],
  'Asia/Tokyo': [35.68, 139.65],
  'Asia/Seoul': [37.57, 126.98],
  'Asia/Singapore': [1.35, 103.82],
  'Europe/London': [51.51, -0.13],
  'Europe/Paris': [48.86, 2.35],
  'Europe/Berlin': [52.52, 13.41],
  'America/New_York': [40.71, -74.01],
  'America/Chicago': [41.88, -87.63],
  'America/Denver': [39.74, -104.99],
  'America/Los_Angeles': [34.05, -118.24],
  'Australia/Sydney': [-33.87, 151.21],
});

function allowedThemesFor(nativeOnly) {
  return nativeOnly ? NATIVE_SCHEDULE_THEMES : WORKBUDDY_SCHEDULE_THEMES;
}

function parseHHMM(value) {
  if (typeof value !== 'string') return null;
  const m = /^(\d{2}):(\d{2})$/.exec(value.trim());
  if (!m) return null;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return hour * 60 + minute;
}

function wrapMinutes(totalMinutes) {
  return ((totalMinutes % 1440) + 1440) % 1440;
}

function formatHHMM(totalMinutes) {
  const wrapped = wrapMinutes(Math.round(totalMinutes));
  const hh = String(Math.floor(wrapped / 60)).padStart(2, '0');
  const mm = String(wrapped % 60).padStart(2, '0');
  return hh + ':' + mm;
}

function parseOptionalCoord(value, min, max) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num < min || num > max) return null;
  return Math.round(num * 1000) / 1000;
}

function clampOffsetMin(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.max(-180, Math.min(180, Math.round(num)));
}

function formatUtcOffsetLabel(now = new Date()) {
  const offsetMin = -now.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  const hh = Math.floor(abs / 60);
  const mm = abs % 60;
  return mm ? `UTC${sign}${hh}:${String(mm).padStart(2, '0')}` : `UTC${sign}${hh}`;
}

function getEffectiveCoords(schedule, now = new Date()) {
  const lat = parseOptionalCoord(schedule && schedule.lat, -66, 66);
  const lon = parseOptionalCoord(schedule && schedule.lon, -180, 180);
  if (lat !== null && lon !== null) {
    return { lat, lon, source: 'custom', tzLabel: formatUtcOffsetLabel(now) };
  }
  let tz = '';
  try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (_) {}
  if (tz && TIMEZONE_COORDS[tz]) {
    return { lat: TIMEZONE_COORDS[tz][0], lon: TIMEZONE_COORDS[tz][1], source: 'timezone', tzLabel: tz };
  }
  // Fallback from UTC offset (e.g. Windows Node reporting "Etc/GMT-8" with offset -480 -> 120E).
  const offsetHours = -now.getTimezoneOffset() / 60;
  const estLon = Math.max(-180, Math.min(180, offsetHours * 15));
  const estLat = Math.abs(offsetHours - 8) <= 0.1 ? 32.0 : 35.0;
  return { lat: estLat, lon: estLon, source: 'timezone-offset', tzLabel: formatUtcOffsetLabel(now) };
}

// Offline NOAA-simplified sunrise/sunset calculation (returns local minutes since midnight).
function computeSunTimes(now, lat, lon) {
  const start = new Date(now.getFullYear(), 0, 0);
  const dayOfYear = Math.floor((now - start) / 86400000);
  const gamma = (2 * Math.PI / 365) * (dayOfYear - 1);
  const eqtime = 229.18 * (
    0.000075 +
    0.001868 * Math.cos(gamma) -
    0.032077 * Math.sin(gamma) -
    0.014615 * Math.cos(2 * gamma) -
    0.040849 * Math.sin(2 * gamma)
  );
  const decl = (
    0.006918 -
    0.399912 * Math.cos(gamma) +
    0.070257 * Math.sin(gamma) -
    0.006758 * Math.cos(2 * gamma) +
    0.000907 * Math.sin(2 * gamma) -
    0.002697 * Math.cos(3 * gamma) +
    0.00148 * Math.sin(3 * gamma)
  );
  const latRad = (lat * Math.PI) / 180;
  const zenithRad = (90.833 * Math.PI) / 180;
  const cosHa = (Math.cos(zenithRad) / (Math.cos(latRad) * Math.cos(decl))) - Math.tan(latRad) * Math.tan(decl);
  if (cosHa <= -1) return { polar: 'day', sunriseMin: 0, sunsetMin: 1440 };
  if (cosHa >= 1) return { polar: 'night', sunriseMin: 720, sunsetMin: 720 };
  const haDeg = (Math.acos(cosHa) * 180) / Math.PI;
  const tzOffsetMin = -now.getTimezoneOffset();
  const sunriseMin = 720 - 4 * (lon + haDeg) - eqtime + tzOffsetMin;
  const sunsetMin = 720 - 4 * (lon - haDeg) - eqtime + tzOffsetMin;
  return { polar: null, sunriseMin, sunsetMin };
}

function normalizeThemeSchedule(raw, options = {}) {
  const nativeOnly = options.nativeOnly === true;
  const allowed = allowedThemesFor(nativeOnly);
  const src = raw && typeof raw === 'object' ? raw : {};
  const enabled = src.enabled === true;
  const mode = SCHEDULE_MODES.includes(src.mode)
    ? src.mode
    : (src.dayStart || src.nightStart ? 'time' : DEFAULT_THEME_SCHEDULE.mode);
  const dayStart = parseHHMM(src.dayStart) !== null ? src.dayStart.trim() : DEFAULT_THEME_SCHEDULE.dayStart;
  const nightStart = parseHHMM(src.nightStart) !== null ? src.nightStart.trim() : DEFAULT_THEME_SCHEDULE.nightStart;
  const dayTheme = allowed.includes(src.dayTheme) ? src.dayTheme : DEFAULT_THEME_SCHEDULE.dayTheme;
  const nightTheme = allowed.includes(src.nightTheme) ? src.nightTheme : DEFAULT_THEME_SCHEDULE.nightTheme;
  const lat = parseOptionalCoord(src.lat, -66, 66);
  const lon = parseOptionalCoord(src.lon, -180, 180);
  const sunriseOffsetMin = clampOffsetMin(src.sunriseOffsetMin);
  const sunsetOffsetMin = clampOffsetMin(src.sunsetOffsetMin);
  if (mode === 'time' && dayStart === nightStart) {
    return {
      enabled: false,
      mode,
      dayTheme,
      nightTheme,
      dayStart: DEFAULT_THEME_SCHEDULE.dayStart,
      nightStart: DEFAULT_THEME_SCHEDULE.nightStart,
      lat,
      lon,
      sunriseOffsetMin,
      sunsetOffsetMin,
    };
  }
  return {
    enabled,
    mode,
    dayTheme,
    nightTheme,
    dayStart,
    nightStart,
    lat,
    lon,
    sunriseOffsetMin,
    sunsetOffsetMin,
  };
}

function validateThemeScheduleInput(raw, options = {}) {
  if (!raw || typeof raw !== 'object') throw new Error('定时主题配置无效');
  if (typeof raw.enabled !== 'boolean') throw new Error('定时开关必须是布尔值');
  const nativeOnly = options.nativeOnly === true;
  const allowed = allowedThemesFor(nativeOnly);
  const mode = raw.mode === undefined ? 'system' : String(raw.mode);
  if (!SCHEDULE_MODES.includes(mode)) throw new Error('不支持的切换模式');
  const dayStart = typeof raw.dayStart === 'string' && raw.dayStart.trim() ? raw.dayStart.trim() : DEFAULT_THEME_SCHEDULE.dayStart;
  const nightStart = typeof raw.nightStart === 'string' && raw.nightStart.trim() ? raw.nightStart.trim() : DEFAULT_THEME_SCHEDULE.nightStart;
  const dayMin = parseHHMM(dayStart);
  const nightMin = parseHHMM(nightStart);
  if (mode === 'time') {
    if (dayMin === null || nightMin === null) throw new Error('时间格式必须是 HH:MM');
    if (dayMin === nightMin) throw new Error('白天与夜晚的开始时间不能相同');
  } else if (dayMin === null || nightMin === null) {
    throw new Error('时间格式必须是 HH:MM');
  }
  const dayTheme = String(raw.dayTheme || '');
  const nightTheme = String(raw.nightTheme || '');
  if (!allowed.includes(dayTheme) || !allowed.includes(nightTheme)) {
    throw new Error('所选主题不支持定时切换');
  }
  const hasLat = raw.lat !== undefined && raw.lat !== null && String(raw.lat).trim() !== '';
  const hasLon = raw.lon !== undefined && raw.lon !== null && String(raw.lon).trim() !== '';
  let lat = null;
  let lon = null;
  if (hasLat !== hasLon) throw new Error('纬度与经度需同时填写或同时留空');
  if (hasLat && hasLon) {
    lat = parseOptionalCoord(raw.lat, -66, 66);
    lon = parseOptionalCoord(raw.lon, -180, 180);
    if (lat === null || lon === null) throw new Error('经纬度范围无效');
  }
  const sunriseOffsetMin = clampOffsetMin(raw.sunriseOffsetMin);
  const sunsetOffsetMin = clampOffsetMin(raw.sunsetOffsetMin);
  return {
    enabled: raw.enabled,
    mode,
    dayTheme,
    nightTheme,
    dayStart,
    nightStart,
    lat,
    lon,
    sunriseOffsetMin,
    sunsetOffsetMin,
  };
}

function resolveScheduledTheme(schedule, now = new Date(), systemTheme = null) {
  const norm = normalizeThemeSchedule(schedule);
  if (norm.mode === 'system') {
    const sysDark = systemTheme === 'dark';
    const period = sysDark ? 'night' : 'day';
    return {
      mode: 'system',
      period,
      systemTheme: sysDark ? 'dark' : 'default',
      themeId: sysDark ? norm.nightTheme : norm.dayTheme,
    };
  }
  if (norm.mode === 'sun') {
    const coords = getEffectiveCoords(norm, now);
    const sun = computeSunTimes(now, coords.lat, coords.lon);
    if (sun.polar === 'day') {
      return {
        mode: 'sun',
        period: 'day',
        themeId: norm.dayTheme,
        sunrise: '00:00',
        sunset: '23:59',
        tzLabel: coords.tzLabel,
        coordSource: coords.source,
        lat: coords.lat,
        lon: coords.lon,
      };
    }
    if (sun.polar === 'night') {
      return {
        mode: 'sun',
        period: 'night',
        themeId: norm.nightTheme,
        sunrise: '12:00',
        sunset: '12:00',
        tzLabel: coords.tzLabel,
        coordSource: coords.source,
        lat: coords.lat,
        lon: coords.lon,
      };
    }
    const sunriseMin = wrapMinutes(sun.sunriseMin + norm.sunriseOffsetMin);
    const sunsetMin = wrapMinutes(sun.sunsetMin + norm.sunsetOffsetMin);
    const currentMin = now.getHours() * 60 + now.getMinutes();
    const isDay = sunriseMin < sunsetMin
      ? (currentMin >= sunriseMin && currentMin < sunsetMin)
      : (currentMin >= sunriseMin || currentMin < sunsetMin);
    return {
      mode: 'sun',
      period: isDay ? 'day' : 'night',
      themeId: isDay ? norm.dayTheme : norm.nightTheme,
      sunrise: formatHHMM(sunriseMin),
      sunset: formatHHMM(sunsetMin),
      tzLabel: coords.tzLabel,
      coordSource: coords.source,
      lat: coords.lat,
      lon: coords.lon,
    };
  }
  const dayMin = parseHHMM(norm.dayStart);
  const nightMin = parseHHMM(norm.nightStart);
  const currentMin = now.getHours() * 60 + now.getMinutes();
  const isDay = dayMin < nightMin
    ? (currentMin >= dayMin && currentMin < nightMin)
    : (currentMin >= dayMin || currentMin < nightMin);
  return {
    mode: 'time',
    period: isDay ? 'day' : 'night',
    themeId: isDay ? norm.dayTheme : norm.nightTheme,
    dayStart: norm.dayStart,
    nightStart: norm.nightStart,
  };
}

function createThemeSchedule(file, options = {}) {
  return {
    read() {
      try {
        return normalizeThemeSchedule(JSON.parse(fs.readFileSync(file, 'utf8')), options);
      } catch (_) {
        return normalizeThemeSchedule(DEFAULT_THEME_SCHEDULE, options);
      }
    },
    save(raw) {
      const next = validateThemeScheduleInput(raw, options);
      fs.writeFileSync(file, JSON.stringify(next, null, 2));
      return next;
    },
  };
}

module.exports = {
  WORKBUDDY_SCHEDULE_THEMES,
  NATIVE_SCHEDULE_THEMES,
  SCHEDULE_MODES,
  DEFAULT_THEME_SCHEDULE,
  parseHHMM,
  formatHHMM,
  getEffectiveCoords,
  computeSunTimes,
  normalizeThemeSchedule,
  validateThemeScheduleInput,
  resolveScheduledTheme,
  createThemeSchedule,
};
