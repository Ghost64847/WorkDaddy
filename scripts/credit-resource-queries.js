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

module.exports = { buildCreditResourceBody };
