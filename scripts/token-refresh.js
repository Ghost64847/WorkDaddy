'use strict';

const DAY_MS = 24 * 60 * 60 * 1000;

function normalizeTimestamp(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return null;
  return Math.round(number < 1e11 ? number * 1000 : number);
}

function tokenValue(auth, camel, snake) {
  const camelValue = auth && auth[camel];
  const value = camelValue !== undefined && camelValue !== null && camelValue !== ''
    ? camelValue
    : auth && auth[snake];
  return String(value || '');
}

function hostOf(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
    return url.hostname.toLowerCase();
  } catch (_) {
    return '';
  }
}

function tokenIssuerHost(accessToken) {
  try {
    const part = String(accessToken || '').split('.')[1];
    if (!part) return '';
    const padded = part.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (part.length % 4)) % 4);
    const payload = JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
    return hostOf(payload && payload.iss);
  } catch (_) {
    return '';
  }
}

function shouldRefreshAccessToken(auth, now = Date.now(), thresholdMs = DAY_MS) {
  const expiresAt = normalizeTimestamp(auth && (auth.expiresAt ?? auth.expires_at));
  return expiresAt === null || expiresAt <= now || expiresAt - now < thresholdMs;
}

function responseMessage(payload, status) {
  if (payload && typeof payload === 'object') {
    const value = payload.message || payload.msg || payload.error;
    if (value) return String(value);
  }
  return status ? `HTTP ${status}` : '刷新请求失败';
}

/**
 * Exchange a stored refresh token for fresh credentials without mutating the input.
 * The upstream endpoint accepts the refresh token in X-Refresh-Token and returns
 * either camelCase or snake_case token fields.
 */
async function refreshAuthToken(auth, options = {}) {
  const original = auth && typeof auth === 'object' ? auth : {};
  const refreshToken = tokenValue(original, 'refreshToken', 'refresh_token');
  if (!refreshToken) return { ok: false, auth: original, error: '缺少 refresh token，无法刷新' };

  const apiHost = String(options.apiHost || '').replace(/\/$/, '');
  if (!apiHost) return { ok: false, auth: original, error: '缺少认证 API 地址，无法刷新' };
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') return { ok: false, auth: original, error: '当前运行时不支持 fetch' };

  const accessToken = tokenValue(original, 'accessToken', 'access_token');
  const apiHostName = hostOf(apiHost);
  const headers = { accept: 'application/json', 'content-type': 'application/json', 'X-Refresh-Token': refreshToken };
  if (accessToken) headers.authorization = `Bearer ${accessToken}`;
  if (apiHostName) {
    headers['X-Domain'] = apiHostName;
    headers['X-Auth-Refresh-Source'] = 'plugin';
  }

  let response;
  let payload;
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 15000;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    response = await fetchImpl(`${apiHost}/v2/plugin/auth/token/refresh`, {
      method: 'POST',
      headers,
      body: '{}',
      ...(controller ? { signal: controller.signal } : {}),
    });
    try {
      payload = await response.json();
    } catch (_) {
      payload = {};
    }
  } catch (error) {
    const timedOut = !!(controller && controller.signal.aborted);
    return { ok: false, auth: original, error: timedOut ? '刷新请求超时' : (error && error.message ? error.message : '刷新请求失败') };
  } finally {
    if (timer) clearTimeout(timer);
  }

  const code = payload && typeof payload.code === 'number' ? payload.code : null;
  if (!response || response.ok !== true || (code !== null && code !== 0 && code !== 200)) {
    return { ok: false, auth: original, error: responseMessage(payload, response && response.status) };
  }
  const data = payload && payload.data && typeof payload.data === 'object' ? payload.data : {};
  const nextAccessToken = tokenValue(data, 'accessToken', 'access_token');
  if (!nextAccessToken) return { ok: false, auth: original, error: '刷新响应缺少 accessToken' };

  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  const next = Object.assign({}, original, {
    accessToken: nextAccessToken,
    refreshToken: tokenValue(data, 'refreshToken', 'refresh_token') || refreshToken,
    lastRefreshTime: now,
  });
  const expiresAt = normalizeTimestamp(data.expiresAt ?? data.expires_at) ||
    (Number(data.expiresIn ?? data.expires_in) > 0 ? now + Number(data.expiresIn ?? data.expires_in) * 1000 : normalizeTimestamp(original.expiresAt ?? original.expires_at));
  const refreshExpiresAt = normalizeTimestamp(data.refreshExpiresAt ?? data.refresh_expires_at) ||
    (Number(data.refreshExpiresIn ?? data.refresh_expires_in) > 0 ? now + Number(data.refreshExpiresIn ?? data.refresh_expires_in) * 1000 : normalizeTimestamp(original.refreshExpiresAt ?? original.refresh_expires_at));
  if (expiresAt !== null) {
    next.expiresAt = expiresAt;
    next.expiresIn = Math.max(0, Math.round((expiresAt - now) / 1000));
  }
  if (refreshExpiresAt !== null) {
    next.refreshExpiresAt = refreshExpiresAt;
    next.refreshExpiresIn = Math.max(0, Math.round((refreshExpiresAt - now) / 1000));
  }
  for (const key of ['tokenType', 'domain', 'scope', 'sessionState', 'idToken']) {
    if (data[key] !== undefined) next[key] = data[key];
  }
  // 刷新请求可能把旧域名（如 www.codebuddy.cn）的令牌换成当前官方域名的令牌；
  // 优先采用响应/新 accessToken 的签发域，其次沿用当前 API endpoint 域名，避免
  // 继续把旧域名写入登录文件导致官方客户端活性检查判定过期。
  const nextDomain = hostOf(data.domain) || tokenIssuerHost(nextAccessToken) ||
    (hostOf(original.domain) ? apiHostName : '');
  if (nextDomain) next.domain = nextDomain;
  return { ok: true, auth: next };
}

module.exports = { DAY_MS, normalizeTimestamp, shouldRefreshAccessToken, refreshAuthToken };
