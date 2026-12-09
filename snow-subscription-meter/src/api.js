// 订阅接口：地址归一化、请求与响应解析。
// 接口返回 `{ success, message, data }`，data 里同时给出 subscriptions 与 all_subscriptions
// （同一订阅会重复出现），解析时按订阅 id 去重。

import { DEFAULT_SERVER_URL, SUBSCRIPTION_PATH } from "./constants.js";
import { parseWindowKey, toNumber } from "./format.js";

export class SubscriptionError extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.name = "SubscriptionError";
    this.code = code;
    this.status = options.status || 0;
    this.detail = options.detail || "";
  }
}

// 携带 access token 的请求只允许 https；本机回环地址放行 http，便于本地调试。
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

// snow.fetch 会沿用应用会话 Cookie：只接受公开域名，IP 字面量、内网后缀与
// 单标签主机一律拒绝，避免把凭据请求发往内网或任意裸地址。
const BLOCKED_HOST_SUFFIXES = Object.freeze([
  ".localhost",
  ".local",
  ".internal",
  ".lan",
  ".localdomain",
  ".home.arpa",
]);

// IPv4 字面量：WHATWG URL 已把十六进制 / 十进制整数 / 缺段简写 / 尾点等等价写法归一成点分四段。
const IPV4_LITERAL = /^\d{1,3}(?:\.\d{1,3}){3}$/;

function normalizedHostname(url) {
  return String(url.hostname || "")
    .toLowerCase()
    .replace(/\.$/, "");
}

function isLoopbackHost(url) {
  return LOOPBACK_HOSTS.has(normalizedHostname(url));
}

/** 站点根地址：补协议、去掉查询串与尾部 `/v1`；只接受 https，回环地址允许 http。 */
export function normalizeServerUrl(raw) {
  const input = String(raw || "").trim() || DEFAULT_SERVER_URL;
  const withScheme = input.includes("://") ? input : `https://${input}`;
  let url;
  try {
    url = new URL(withScheme);
  } catch {
    throw new SubscriptionError("invalid-url", "Invalid server URL");
  }
  const loopback = isLoopbackHost(url);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new SubscriptionError("invalid-url", "Server URL must use https");
  }
  if (url.username || url.password) {
    throw new SubscriptionError("invalid-url", "Server URL must not contain credentials");
  }
  const host = normalizedHostname(url);
  if (!host) {
    throw new SubscriptionError("invalid-url", "Server URL is missing a host");
  }
  if (!loopback) {
    if (host.includes(":") || IPV4_LITERAL.test(host)) {
      throw new SubscriptionError("invalid-url", "IP addresses are not allowed");
    }
    if (!host.includes(".")) {
      throw new SubscriptionError("invalid-url", "Single-label hosts are not allowed");
    }
    if (BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
      throw new SubscriptionError("invalid-url", "Internal hosts are not allowed");
    }
  }
  url.search = "";
  url.hash = "";
  const path = url.pathname.replace(/\/+$/, "").replace(/\/v1$/i, "");
  const port = url.port ? `:${url.port}` : "";
  return `${url.protocol}//${host}${port}${path}`;
}

export function subscriptionEndpoint(serverUrl) {
  return `${normalizeServerUrl(serverUrl)}${SUBSCRIPTION_PATH}`;
}

function assertTokenTransport(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    // 非法地址交给后续网络层报错，避免掩盖 invalid-url 语义。
    return;
  }
  if (parsed.protocol === "https:") return;
  if (LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return;
  throw new SubscriptionError("insecure-url", "Refusing to send an access token over plain http");
}

/** 统一请求 JSON：解析 `{ success, message, data }` 包装，401/403 归为 unauthorized。 */
async function requestJson(fetchFn, url, { token } = {}) {
  const headers = { Accept: "application/json" };
  const cleanToken = String(token || "").trim();
  if (cleanToken) {
    assertTokenTransport(url);
    headers.Authorization = `Bearer ${cleanToken}`;
  }
  let response;
  try {
    response = await fetchFn(url, { method: "GET", headers });
  } catch (error) {
    throw new SubscriptionError("network", error instanceof Error ? error.message : String(error));
  }
  const status = toNumber(response?.status);
  let text = "";
  try {
    text = await response.text();
  } catch {
    text = "";
  }
  let body = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  }
  if (status === 401 || status === 403) {
    throw new SubscriptionError("unauthorized", "Unauthorized", { status, detail: text.slice(0, 240) });
  }
  if (status === 429) {
    // 限流单独归类：界面提示「会自动延后重试」，不显示成普通 HTTP 错误。
    throw new SubscriptionError("rate-limit", "Too many requests", { status, detail: text.slice(0, 240) });
  }
  if (status < 200 || status >= 300) {
    throw new SubscriptionError("http", `HTTP ${status}`, { status, detail: text.slice(0, 240) });
  }
  if (!body || typeof body !== "object") {
    throw new SubscriptionError("shape", "Unrecognized response body", { status, detail: text.slice(0, 240) });
  }
  if (body.success === false) {
    const message =
      typeof body.message === "string" && body.message.trim() ? body.message.trim() : "Request failed";
    throw new SubscriptionError("api", message, { status });
  }
  return body.data ?? body;
}

/** 请求 /api/subscription/self；fetchFn 由脚本层注入（沙箱档的 snow.fetch）。 */
export async function fetchSubscription(fetchFn, { serverUrl, token }) {
  const endpoint = subscriptionEndpoint(serverUrl);
  const snapshot = normalizePayload(await requestJson(fetchFn, endpoint, { token }));
  snapshot.fetchedAt = Date.now();
  snapshot.endpoint = endpoint;
  return snapshot;
}

/** 站点公开配置：quota_per_unit（多少个 quota 记 1 个货币单位）与计价展示方式。 */
export async function fetchSiteStatus(fetchFn, serverUrl) {
  const endpoint = `${normalizeServerUrl(serverUrl)}/api/status`;
  const data = await requestJson(fetchFn, endpoint);
  const quotaPerUnit = toNumber(data?.quota_per_unit);
  return {
    // 只有站点明确给出正数才算已知；缺失或非法时留空，由界面决定展示方式。
    quotaPerUnit: quotaPerUnit > 0 ? quotaPerUnit : null,
    quotaDisplayType: String(data?.quota_display_type || "").trim().toUpperCase(),
  };
}

/** 订阅计划列表：quota_limits 给出每个窗口的额度上限。 */
export async function fetchPlans(fetchFn, { serverUrl, token }) {
  const endpoint = `${normalizeServerUrl(serverUrl)}/api/subscription/plans`;
  return normalizePlans(await requestJson(fetchFn, endpoint, { token }));
}

/**
 * 站点用量聚合：/api/data/self 按小时返回 token_used / quota / count，
 * 直接求和就是区间内的 token 与额度消耗，不需要逐条翻消费日志。
 * 口径属于账号维度（含其它设备与网页端），与订阅额度同源。
 */
export async function fetchUsageTotals(fetchFn, { serverUrl, token, startTime, endTime }) {
  const start = Math.floor(Number(startTime) || 0);
  const end = Math.floor(Number(endTime) || 0);
  if (!(start > 0) || !(end > start)) {
    throw new SubscriptionError("no-window", "Usage range is not available");
  }
  const endpoint =
    `${normalizeServerUrl(serverUrl)}/api/data/self` +
    `?start_timestamp=${start}&end_timestamp=${end}&default_time=hour`;
  const data = await requestJson(fetchFn, endpoint, { token });
  // 只接受已知的行数组形态；空数组是合法结果（区间内没有消耗），结构不符则按失败处理，
  // 不能回退成 0 后写进降频缓存，否则接口变更会被静默掩盖。
  const rows = Array.isArray(data) ? data : Array.isArray(data?.data) ? data.data : null;
  if (!rows) {
    throw new SubscriptionError("shape", "Unrecognized usage payload");
  }
  let tokens = 0;
  let quota = 0;
  let requests = 0;
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    tokens += toNumber(row.token_used);
    quota += toNumber(row.quota);
    requests += toNumber(row.count);
  }
  return {
    ok: true,
    used: Math.max(0, Math.floor(tokens)),
    quota: Math.max(0, Math.floor(quota)),
    requests: Math.max(0, Math.floor(requests)),
  };
}

/**
 * 消费日志合计：/api/data/self 按整点聚合，窗口起点不在整点时，
 * 起点到下一个整点的不足一小时要用日志补齐（page_size 上限 100，逐页汇总）。
 * 只读顶层 prompt_tokens / completion_tokens / quota，不解析其它字段。
 * deadline 为整批查询的绝对毫秒截止时间：用尽后不再发起新页，直接按超时失败，
 * 避免整批超时后剩余分页继续发送。命中页数上限时返回 truncated 标记，界面据此提示数字不完整。
 */
export async function fetchUsageLogTotals(fetchFn, { serverUrl, token, startTime, endTime, deadline = 0 }) {
  const start = Math.floor(Number(startTime) || 0);
  const end = Math.floor(Number(endTime) || 0);
  if (!(start > 0) || !(end > start)) {
    throw new SubscriptionError("no-window", "Usage range is not available");
  }
  const base = `${normalizeServerUrl(serverUrl)}/api/log/self`;
  // 首段最多一小时，正常几十到几百条；最多翻 10 页（1000 条）防止异常时无限请求。
  // 该接口的页码从 1 开始（p=0 与 p=1 都返回第一页），并按 id 去重兜底跨页重复。
  const maxPages = 10;
  const pageSize = 100;
  const seen = new Set();
  let tokens = 0;
  let quota = 0;
  let requests = 0;
  let truncated = false;
  for (let page = 1; page <= maxPages; page += 1) {
    if (deadline > 0 && Date.now() >= deadline) {
      throw new SubscriptionError("timeout", "Usage log pagination exceeded the batch budget");
    }
    const endpoint = `${base}?p=${page}&page_size=${pageSize}&type=2&start_timestamp=${start}&end_timestamp=${end}`;
    const data = await requestJson(fetchFn, endpoint, { token });
    // 只接受已知的 items 数组形态：缺失或改名说明接口结构变了，不能回退成空数组，
    // 否则会被当成「没有用量」写进降频缓存，接口变更被静默掩盖。
    if (!Array.isArray(data?.items)) {
      throw new SubscriptionError("shape", "Unrecognized usage log payload");
    }
    const items = data.items;
    const total = toNumber(data?.total);
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const id = item.id === undefined || item.id === null ? "" : String(item.id);
      if (id) {
        if (seen.has(id)) continue;
        seen.add(id);
      }
      tokens += toNumber(item.prompt_tokens) + toNumber(item.completion_tokens);
      quota += toNumber(item.quota);
      requests += 1;
    }
    // total 缺失（0）不能当作「已取满」：继续翻页直到出现不满页或命中页数上限，
    // 命中上限时由下一行置 truncated，避免数字长期偏小且不标注不完整。
    if (items.length < pageSize || (total > 0 && page * pageSize >= total)) break;
    // 本页是满页且仍有下一页：到页数上限时记录截断，不再静默丢弃剩余日志。
    if (page === maxPages) truncated = true;
  }
  return {
    used: Math.max(0, Math.floor(tokens)),
    quota: Math.max(0, Math.floor(quota)),
    requests: Math.max(0, requests),
    truncated,
  };
}

// 计划侧 period 可能返回别名（week/day/hour/month）或自定义窗口的 `custom:<秒>`：
// 统一归一成 parseWindowKey 的 canonical kind，与窗口 key 的比较口径保持一致。
function normalizeQuotaPeriod(rawPeriod, rawCustomSeconds) {
  const period = String(rawPeriod || "").trim().toLowerCase();
  const customSeconds = toNumber(rawCustomSeconds);
  const parsed = parseWindowKey(period);
  if (parsed.kind === "custom") return { period: "custom", customSeconds: parsed.seconds };
  if (period === "custom") return { period: "custom", customSeconds };
  return { period: parsed.kind === "other" ? period : parsed.kind, customSeconds };
}

function normalizePlans(data) {
  const list = Array.isArray(data) ? data : Array.isArray(data?.plans) ? data.plans : [];
  const result = [];
  for (const entry of list) {
    const record = entry && typeof entry === "object" ? entry.plan ?? entry : null;
    if (!record || typeof record !== "object" || record.id === undefined || record.id === null) continue;
    result.push({
      id: record.id,
      title: String(record.title || "").trim().replace(/\s+/g, " "),
      // 副标题通常直接写着「每 5h 重置 X 刀、每周重置 Y 刀」，套餐列表要展示它。
      subtitle: String(record.subtitle || "").trim().replace(/\s+/g, " "),
      currency: String(record.currency || "").trim(),
      priceAmount: toNumber(record.price_amount),
      stockTotal: toNumber(record.stock_total),
      stockSold: toNumber(record.stock_sold),
      enabled: record.enabled !== false,
      quotaLimits: Array.isArray(record.quota_limits)
        ? record.quota_limits.map((item) => {
            const normalized = normalizeQuotaPeriod(item?.period, item?.custom_seconds);
            return {
              period: normalized.period,
              customSeconds: normalized.customSeconds,
              amount: toNumber(item?.amount),
            };
          })
        : [],
    });
  }
  return result;
}

/** 把计划与站点展示口径挂到订阅快照上，并为每条订阅补算窗口上限与剩余比例。 */
export function attachPlan(snapshot, plans, aux = {}) {
  const quotaPerUnit = toNumber(aux.quotaPerUnit);
  snapshot.quotaPerUnit = quotaPerUnit > 0 ? quotaPerUnit : null;
  snapshot.quotaDisplayType = String(aux.quotaDisplayType || "").trim().toUpperCase();
  const planList = Array.isArray(plans) ? plans : [];
  // 其它订阅（待生效 / 已过期 / 其它分组）也要能显示计划名，因此保留完整计划表。
  snapshot.plans = planList;
  // 所有订阅都补算上限：切换查看时不需要重新请求，也不用担心口径不一致。
  snapshot.subscriptions = snapshot.subscriptions.map((subscription) => {
    const subscriptionPlan =
      planList.find((item) => String(item.id) === String(subscription.planId)) || null;
    const windows = subscription.windows.map((window) => {
      const limit = findQuotaLimit(subscriptionPlan, window.key);
      const percentUsed = limit > 0 ? Math.min(1, window.used / limit) : null;
      return {
        ...window,
        limit,
        percentUsed,
        remainingPercent: percentUsed === null ? null : 1 - percentUsed,
      };
    });
    return { ...subscription, plan: subscriptionPlan, windows };
  });
  if (!snapshot.active) {
    snapshot.plan = null;
    return snapshot;
  }
  const planId = snapshot.active.planId;
  snapshot.plan = planList.find((item) => String(item.id) === String(planId)) || null;
  // active 必须指向补算后的对象：预测与采样都读这一份。
  const activeId = String(snapshot.active.id);
  snapshot.active =
    snapshot.subscriptions.find((item) => String(item.id) === activeId) || snapshot.active;
  return snapshot;
}

function findQuotaLimit(plan, usageKey) {
  if (!plan || !Array.isArray(plan.quotaLimits)) return 0;
  const parsed = parseWindowKey(usageKey);
  if (parsed.kind === "custom") {
    const match = plan.quotaLimits.find(
      (item) => item.period === "custom" && item.customSeconds === parsed.seconds,
    );
    return match ? match.amount : 0;
  }
  if (parsed.kind === "other") {
    // 非标准周期（如 yearly）在计划侧保留的是小写原串（normalizeQuotaPeriod），
    // 因此这里按同一口径比较，不能用解析结果的字面量 "other"。
    const raw = String(parsed.raw || "").trim().toLowerCase();
    if (!raw) return 0;
    const match = plan.quotaLimits.find((item) => String(item.period || "").toLowerCase() === raw);
    return match ? match.amount : 0;
  }
  const match = plan.quotaLimits.find((item) => item.period === parsed.kind);
  return match ? match.amount : 0;
}

/** 把接口 data 归一化为展示模型；结构不符时抛 shape 错误。 */
export function normalizePayload(data) {
  if (!data || typeof data !== "object") {
    throw new SubscriptionError("shape", "Missing data object");
  }
  const subscriptions = collectSubscriptions(data).map(normalizeSubscription);
  const active = pickActive(subscriptions);
  return {
    billingPreference: typeof data.billing_preference === "string" ? data.billing_preference : "",
    subscriptions,
    active,
  };
}

function collectSubscriptions(data) {
  const direct = Array.isArray(data.subscriptions) ? data.subscriptions : [];
  const all = Array.isArray(data.all_subscriptions) ? data.all_subscriptions : [];
  const seen = new Set();
  const result = [];
  for (const entry of [...direct, ...all]) {
    const record = entry && typeof entry === "object" ? entry.subscription ?? entry : null;
    if (!record || typeof record !== "object") continue;
    const id = record.id === undefined || record.id === null ? "" : String(record.id);
    const dedupeKey = id || JSON.stringify(record).slice(0, 120);
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    result.push(record);
  }
  return result;
}

function normalizeSubscription(record) {
  const total = toNumber(record.amount_total);
  const used = toNumber(record.amount_used);
  const limited = total > 0;
  const remaining = limited ? Math.max(0, total - used) : 0;
  const percentUsed = limited ? Math.min(1, used / total) : 0;
  const startTime = toNumber(record.start_time);
  const endTime = toNumber(record.end_time);
  return {
    id: record.id ?? "",
    planId: record.plan_id ?? "",
    status: String(record.status || "").trim(),
    source: String(record.source || "").trim(),
    group: String(record.upgrade_group || "").trim(),
    total,
    used,
    remaining,
    limited,
    percentUsed,
    startTime,
    endTime,
    secondsLeft: endTime > 0 ? endTime - Math.floor(Date.now() / 1000) : 0,
    windows: normalizeWindows(record.quota_limit_usage),
  };
}

function normalizeWindows(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((item) => item && typeof item === "object")
    .map((item) => {
      const windowEnd = toNumber(item.window_end);
      return {
        key: String(item.key || "").trim(),
        used: toNumber(item.used),
        startTime: toNumber(item.window_start),
        endTime: windowEnd,
        millisecondsLeft: windowEnd > 0 ? windowEnd * 1000 - Date.now() : 0,
      };
    });
}

/** 优先取 status=active 且未过期的订阅；都没有时取结束时间最晚的一条。 */
function pickActive(subscriptions) {
  if (subscriptions.length === 0) return null;
  const nowSeconds = Math.floor(Date.now() / 1000);
  const active = subscriptions.filter((item) => item.status === "active");
  const alive = active.filter((item) => item.endTime === 0 || item.endTime > nowSeconds);
  const pool = alive.length > 0 ? alive : active.length > 0 ? active : subscriptions;
  return pool.reduce((best, current) => (current.endTime > best.endTime ? current : best), pool[0]);
}
