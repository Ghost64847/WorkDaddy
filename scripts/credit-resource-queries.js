'use strict';

function formatLocalDateTime(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function buildCreditResourceBody(now = new Date()) {
  const end = new Date(now.getTime());
  end.setFullYear(end.getFullYear() + 101);
  const sliceStart = new Date(now.getTime());
  sliceStart.setHours(0, 0, 0, 0);
  const sliceEnd = new Date(now.getTime());
  sliceEnd.setHours(23, 59, 59, 0);
  return {
    PageNumber: 1,
    PageSize: 100,
    ProductCode: 'p_tcaca',
    Status: [0, 3],
    PackageEndTimeRangeBegin: formatLocalDateTime(now),
    PackageEndTimeRangeEnd: formatLocalDateTime(end),
    SlicePeriodStartTime: formatLocalDateTime(sliceStart),
    SlicePeriodEndTime: formatLocalDateTime(sliceEnd),
  };
}

// 已过期积分保留窗口：仅支持 0（不显示/不请求）、30 天、90 天，默认 30 天。
const EXPIRED_RETENTION_DAYS = [0, 30, 90];
const DEFAULT_EXPIRED_RETENTION_DAYS = 30;

function normalizeExpiredRetentionDays(value, fallback) {
  const defaultDays = EXPIRED_RETENTION_DAYS.includes(fallback) ? fallback : DEFAULT_EXPIRED_RETENTION_DAYS;
  if (value === undefined || value === null || value === '') return defaultDays;
  const days = Number(value);
  return EXPIRED_RETENTION_DAYS.includes(days) ? days : defaultDays;
}

// 官方个人中心「已过期」同源筛选：请求 Status:[2] 会同时返回已过期(响应 Status=2)与已用完(响应 Status=3)，
// 因此客户端解析时必须再按响应 Status === 2 过滤，避免把已用完的额度算作过期作废。
function buildExpiredCreditResourceBody(retentionDays, now = new Date()) {
  const days = normalizeExpiredRetentionDays(retentionDays);
  const end = new Date(now.getTime());
  const begin = new Date(end.getTime() - days * 24 * 60 * 60 * 1000);
  return {
    PageNumber: 1,
    PageSize: 200,
    ProductCode: 'p_tcaca',
    Status: [2],
    OnlyValidPeriod: false,
    OnlyExpiredPeriod: true,
    PackageEndTimeRangeBegin: formatLocalDateTime(begin),
    PackageEndTimeRangeEnd: formatLocalDateTime(end),
    SortBy: 'desc',
  };
}

module.exports = {
  buildCreditResourceBody,
  buildExpiredCreditResourceBody,
  normalizeExpiredRetentionDays,
  EXPIRED_RETENTION_DAYS,
  DEFAULT_EXPIRED_RETENTION_DAYS,
};
