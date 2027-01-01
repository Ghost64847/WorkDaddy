'use strict';

// The billing API has used several names for the same values over time.
const REMAINING_FIELDS = [
  'SlicePeriodCapacityRemainPrecise',
  'SlicePeriodCapacityRemain',
  'CycleCapacityRemainPrecise',
  'CycleCapacityRemain',
  'CapacityRemainPrecise',
  'CapacityRemain',
  'RemainPrecise',
  'Remain',
  'Remaining',
  'Balance',
];
const TOTAL_FIELDS = [
  'SlicePeriodCapacitySizePrecise',
  'SlicePeriodCapacitySize',
  'CycleCapacitySizePrecise',
  'CycleCapacitySize',
  'CycleCapacityPrecise',
  'CycleCapacity',
  'CapacityPrecise',
  'Capacity',
  'TotalCapacityPrecise',
  'TotalCapacity',
  'PackageCapacity',
  'Quota',
  'Amount',
];
const EXPIRY_FIELDS = [
  'DeductionEndTime',
  'ExpiredTime',
  'SlicePeriodEndTime',
  'PackageEndTime',
  'EndTime',
  'CycleEndTime',
  'ExpireTime',
  'ExpirationTime',
  'ValidEndTime',
  'ValidPeriodEndTime',
  'EndAt',
  'ExpireAt',
];
const LABEL_FIELDS = [
  'PackageName',
  'PackageTypeName',
  'AccountName',
  'ProductName',
  'Name',
  'RuleName',
  'Description',
];
// Official WorkBuddy resolves CapacityType === 4 resources from the current
// slice only; the package-level CycleCapacityRemainPrecise carries the whole
// cycle total (for example 15,000) and overstates an account with 2,100 left.
const SLICE_CAPACITY_TYPE = 4;
const SLICE_REMAINING_FIELDS = ['SlicePeriodCapacityRemainPrecise', 'SlicePeriodCapacityRemain'];

function isSliceCapacityResource(account) {
  return Number(account && account.CapacityType) === SLICE_CAPACITY_TYPE;
}

function currentSliceDetail(account) {
  if (!isSliceCapacityResource(account)) return null;
  const details = Array.isArray(account.SlicePeriodUsageDetails) ? account.SlicePeriodUsageDetails : [];
  return details.length && details[0] && typeof details[0] === 'object' ? details[0] : null;
}

function resolveAccountCreditRemaining(account) {
  if (!account || typeof account !== 'object') return null;
  if (isSliceCapacityResource(account)) {
    const detail = currentSliceDetail(account);
    if (detail) {
      const remaining = firstNumber(detail, SLICE_REMAINING_FIELDS);
      return remaining === null ? 0 : remaining;
    }
  }
  return firstNumber(account, REMAINING_FIELDS);
}

function firstNumber(value, fields) {
  for (const field of fields) {
    const raw = value && value[field];
    if (raw === undefined || raw === null || raw === '') continue;
    const number = Number(raw);
    if (Number.isFinite(number)) return number;
  }
  return null;
}

function parseTimestamp(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'number' || /^\d+(?:\.\d+)?$/.test(String(value).trim())) {
    const number = Number(value);
    if (!Number.isFinite(number)) return null;
    return number < 1e12 ? Math.round(number * 1000) : Math.round(number);
  }
  const parsed = Date.parse(String(value).replace(/^(\d{4}-\d\d-\d\d)\s+/, '$1T'));
  return Number.isFinite(parsed) ? parsed : null;
}

function firstTimestamp(value, fields) {
  for (const field of fields) {
    const parsed = parseTimestamp(value && value[field]);
    if (parsed !== null) return parsed;
  }
  return null;
}

// [积分段到期修正] 月度套餐基础包（如套餐基础500）同时携带两类时间：
//   DeductionEndTime = 长期扣费有效期（如 2034，真正的权益期）
//   CycleEndTime     = 本计费周期结束（月底 23:59:59，额度每月重发）
// firstTimestamp 按字段优先级取值会把这类包判成 2034 年才过期，导致
// 「即将过期」统计漏掉月底清零的额度。积分只在「扣费窗口 ∩ 计费周期」内可用，
// 因此到期点应取候选字段中最早的非空值：月度包取到本周期 CycleEndTime，
// 裂变包/一次性包两类字段相等（取最早无影响）。
function earliestTimestamp(value, fields) {
  let earliest = null;
  for (const field of fields) {
    const parsed = parseTimestamp(value && value[field]);
    if (parsed === null) continue;
    if (earliest === null || parsed < earliest) earliest = parsed;
  }
  return earliest;
}

function firstText(value, fields) {
  for (const field of fields) {
    const text = value && value[field];
    if (typeof text === 'string' && text.trim()) return text.trim();
  }
  return '';
}

function extractCreditSegments(accounts, source) {
  return (Array.isArray(accounts) ? accounts : [])
    .flatMap((account) => {
      const slice = isSliceCapacityResource(account);
      const details = Array.isArray(account && account.SlicePeriodUsageDetails) && account.SlicePeriodUsageDetails.length
        ? (slice ? account.SlicePeriodUsageDetails.slice(0, 1) : account.SlicePeriodUsageDetails)
        : [null];
      return details.map((detail) => {
        const item = detail && typeof detail === 'object' ? Object.assign({}, account, detail) : account;
        const remaining = slice && detail && typeof detail === 'object'
          ? firstNumber(detail, SLICE_REMAINING_FIELDS)
          : firstNumber(item, REMAINING_FIELDS);
        if (remaining === null || remaining <= 0) return null;
        const total = firstNumber(item, TOTAL_FIELDS);
        return {
          remaining: Number(remaining.toFixed(2)),
          total: Number((total === null ? remaining : Math.max(total, remaining)).toFixed(2)),
          expiresAt: earliestTimestamp(item, EXPIRY_FIELDS),
          source: firstText(item, LABEL_FIELDS) || source || '积分',
          packageCode: item && item.PackageCode ? String(item.PackageCode) : '',
        };
      });
    })
    .filter(Boolean);
}

function sortCreditSegments(segments) {
  return (Array.isArray(segments) ? segments : [])
    .filter((segment) => segment && Number(segment.remaining) > 0)
    .map((segment) => ({
      remaining: Number(Number(segment.remaining).toFixed(2)),
      total: Number(Number(segment.total || segment.remaining).toFixed(2)),
      expiresAt: segment.expiresAt === null || segment.expiresAt === undefined ? null : Number(segment.expiresAt),
      source: String(segment.source || '积分'),
      packageCode: String(segment.packageCode || ''),
    }))
    .sort((a, b) => {
      if (a.expiresAt === null && b.expiresAt !== null) return 1;
      if (a.expiresAt !== null && b.expiresAt === null) return -1;
      return (a.expiresAt || 0) - (b.expiresAt || 0);
    });
}

function mergeCreditSegments(segments) {
  const merged = new Map();
  for (const segment of Array.isArray(segments) ? segments : []) {
    if (!segment || Number(segment.remaining) <= 0) continue;
    // Multiple records can represent one grant package (for example ten 500-credit
    // records that the account page renders as one 5000-credit gift quota).
    const key = [segment.packageCode || segment.source || '积分', segment.expiresAt ?? 'unknown'].join('|');
    const previous = merged.get(key);
    if (previous) {
      previous.remaining += Number(segment.remaining) || 0;
      previous.total += Number(segment.total || segment.remaining) || 0;
    } else {
      merged.set(key, {
        remaining: Number(segment.remaining) || 0,
        total: Number(segment.total || segment.remaining) || 0,
        expiresAt: segment.expiresAt === undefined ? null : segment.expiresAt,
        source: String(segment.source || '积分'),
        packageCode: String(segment.packageCode || ''),
      });
    }
  }
  return sortCreditSegments(Array.from(merged.values()));
}

// 官方企业版判定（agent-ui hooks 的 ENTERPRISE_EDITIONS）：enterpriseId 之外的兜底类型判断
const ENTERPRISE_EDITIONS = ['ultimate', 'exclusive'];

/**
 * 解析企业积分接口（POST /v2/billing/meter/get-enterprise-user-usage）返回值。
 * 官方实现（WorkBuddy 主进程 AuthProductCoordinator.getEnterpriseUsage）响应结构：
 *   { code, msg, data: { credit, limitNum, cycleResetTime, cycleStartTime, cycleEndTime } }
 * - limitNum === -1 表示企业无限量（UI 显示「不限量」）
 * - 否则剩余 = limitNum - credit，cycleResetTime 为下个权益周期重置时间
 * 兼容 data 直接传入（payload 就是 data 对象）或带 { data: {...} } 包装。
 */
function parseEnterpriseUsage(payload, source) {
  if (!payload || typeof payload !== 'object') return null;
  // 兼容三种形态：直接传 data / { data: {...} } / { data: { data: {...} } }
  let data = payload;
  if (payload.data && typeof payload.data === 'object') {
    if ('limitNum' in payload.data) data = payload.data;
    else if (payload.data.data && typeof payload.data.data === 'object') data = payload.data.data;
  }
  const limitNum = Number(data.limitNum);
  if (!Number.isFinite(limitNum)) return null;
  const reset = firstTimestamp(data, ['CycleResetTime', 'cycleResetTime', 'CycleResetTimeMs']);
  if (limitNum === -1) {
    return { unlimited: true, credits: 0, total: 0, count: 0, segments: [], cycleResetTime: reset };
  }
  const credit = Number.isFinite(Number(data.credit)) ? Number(data.credit) : 0;
  const credits = Math.max(0, limitNum - credit);
  const segments = sortCreditSegments([{
    remaining: credits,
    total: limitNum,
    expiresAt: reset,
    source: source || '企业配额',
    packageCode: '',
  }]).filter((segment) => Number(segment.remaining) > 0);
  return {
    unlimited: false,
    credits: Number(credits.toFixed(2)),
    total: Number(limitNum.toFixed(2)),
    count: 1,
    segments,
    cycleResetTime: reset,
  };
}


// 官方个人中心当前套餐用量同源接口：POST /billing/meter/get-user-resource-summary。
// 官方 billing()/getCurrentPlan() 用这里返回的 Packages CycleRemainCapacity 汇总可用积分，
// 因此对“体验版资源点包”等仅资源明细里出现、官方不计入可用余额的权益，以该汇总为准。
function parseCreditResourceSummary(payload) {
  if (!payload || typeof payload !== 'object') return null;
  let data = payload;
  if (payload.data && typeof payload.data === 'object') {
    data = payload.data.data && typeof payload.data.data === 'object' && !Array.isArray(payload.data.data)
      ? payload.data.data
      : payload.data;
  }
  const packages = Array.isArray(data.Packages) ? data.Packages
    : (Array.isArray(data.packages) ? data.packages : null);
  if (!packages) return null;
  let credits = 0;
  const packageCodes = new Set();
  for (const pkg of packages) {
    if (!pkg || typeof pkg !== 'object') continue;
    const code = String(pkg.PackageCode ?? pkg.packageCode ?? '').trim();
    if (code) packageCodes.add(code);
    const remaining = Number(pkg.CycleRemainCapacity ?? pkg.cycleRemainCapacity ?? pkg.cycleRemain ?? 0);
    if (Number.isFinite(remaining) && remaining > 0) credits += remaining;
  }
  return {
    credits: parseFloat(credits.toFixed(2)),
    packageCodes: Array.from(packageCodes),
    packageCount: packages.length,
    subscriptionPackageCode: String(data.SubscriptionPackageCode ?? data.subscriptionPackageCode ?? ''),
    subscriptionPackageName: String(data.SubscriptionPackageName ?? data.subscriptionPackageName ?? ''),
    isPaidUser: data.IsPaidUser === true || data.isPaidUser === true,
  };
}

const EXPIRED_STATUS = 2;
// 过期关闭后 Cycle*Remain 与 Cycle*Used 会被周期侧清零/结清，作废前真正未用完的余额保留在套餐级 CapacityRemain* 中。
const EXPIRED_REMAINING_FIELDS = ['CapacityRemainPrecise', 'CapacityRemain', 'CycleCapacityRemainPrecise', 'CycleCapacityRemain'];

/**
 * 提取「已过期作废且未用完」的积分段（不含已用完关闭的 Status=3 记录）。
 * 时间取已过期的候选时间点中最晚者（兼容月度包 DeductionEndTime 为长期窗口、CycleEndTime 才是本周期失效点），
 * 只保留 [now - days*86400000, now] 窗口内的段，并按到期时刻升序排列（最久远在左、刚过期在右）。
 */
function extractExpiredCreditSegments(accounts, options) {
  const opts = options || {};
  let days = Number(opts.days);
  if (!Number.isFinite(days) || days <= 0) days = 30;
  let now = Number(opts.now);
  if (!Number.isFinite(now)) now = Date.now();
  const cutoff = now - days * 86400000;
  const tolerance = 60000;
  const segments = [];
  for (const item of Array.isArray(accounts) ? accounts : []) {
    if (!item || typeof item !== 'object' || Number(item.Status) !== EXPIRED_STATUS) continue;
    const remaining = firstNumber(item, EXPIRED_REMAINING_FIELDS);
    if (remaining === null || remaining <= 0) continue;
    const candidates = [];
    for (const field of EXPIRY_FIELDS) {
      const parsed = parseTimestamp(item[field]);
      if (parsed !== null) candidates.push(parsed);
    }
    if (!candidates.length) continue;
    const pastCandidates = candidates.filter((value) => value <= now + tolerance);
    const expiresAt = pastCandidates.length ? Math.max(...pastCandidates) : Math.min(...candidates);
    if (expiresAt < cutoff || expiresAt > now + tolerance) continue;
    const total = firstNumber(item, TOTAL_FIELDS);
    segments.push({
      remaining: Number(remaining.toFixed(2)),
      total: Number((total === null ? remaining : Math.max(total, remaining)).toFixed(2)),
      expiresAt,
      source: firstText(item, LABEL_FIELDS) || '积分',
      packageCode: item && item.PackageCode ? String(item.PackageCode) : '',
    });
  }
  return mergeCreditSegments(segments);
}

module.exports = { extractCreditSegments, extractExpiredCreditSegments, sortCreditSegments, mergeCreditSegments, parseEnterpriseUsage, parseCreditResourceSummary, resolveAccountCreditRemaining, ENTERPRISE_EDITIONS };
