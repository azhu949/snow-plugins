// 订阅接口：地址归一化、请求与响应解析。
// 接口返回 `{ success, message, data }`，data 里同时给出 subscriptions 与 all_subscriptions
// （同一订阅会重复出现），解析时按订阅 id 去重。

import { DEFAULT_SERVER_URL, LOG_PAGE_SIZE, SUBSCRIPTION_PATH } from "./constants.js";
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

/**
 * 请求记录：按页读取 /api/log/self 的消费日志明细，type=2 与用量补齐口径一致。
 * startTime / endTime 用于按配额窗口筛选，成对出现才带上；只保留展示需要的字段，不写入本机存储。
 */
export async function fetchLogList(
  fetchFn,
  { serverUrl, token, page = 1, pageSize = LOG_PAGE_SIZE, startTime = 0, endTime = 0 },
) {
  const p = Math.max(1, Math.floor(toNumber(page, 1)));
  const size = Math.max(1, Math.min(100, Math.floor(toNumber(pageSize, LOG_PAGE_SIZE))));
  const start = Math.floor(toNumber(startTime));
  const end = Math.floor(toNumber(endTime));
  const range = start > 0 && end > start ? `&start_timestamp=${start}&end_timestamp=${end}` : "";
  const endpoint = `${normalizeServerUrl(serverUrl)}/api/log/self?p=${p}&page_size=${size}&type=2${range}`;
  const data = await requestJson(fetchFn, endpoint, { token });
  // 与用量补齐同口径：items 必须存在，结构变化时按失败处理，不静默当成空列表。
  if (!Array.isArray(data?.items)) {
    throw new SubscriptionError("shape", "Unrecognized log payload");
  }
  const items = [];
  for (const entry of data.items) {
    const item = normalizeLogItem(entry);
    if (item) items.push(item);
  }
  return {
    page: p,
    pageSize: size,
    total: Math.max(0, Math.floor(toNumber(data?.total))),
    items,
    // 站点返回的原始条数（归一化前）：非对象条目会被丢弃，分页必须按它判断是否满页，
    // 否则满页里恰好有一条结构异常时会被当成末页，后续数据静默不可达。
    rawCount: data.items.length,
  };
}

// 站点字段可能改名：时间、模型都做常见别名兜底，缺失时留空交给界面处理。
function normalizeLogItem(entry) {
  if (!entry || typeof entry !== "object") return null;
  const id = entry.id === undefined || entry.id === null ? "" : String(entry.id);
  const other = parseLogOther(entry.other);
  const promptTokens = toNumber(entry.prompt_tokens);
  const completionTokens = toNumber(entry.completion_tokens);
  const useTime = toNumber(entry.use_time);
  return {
    id,
    createdAt: normalizeLogTime(entry),
    model: String(entry.model_name || entry.model || "").trim(),
    promptTokens,
    completionTokens,
    quota: toNumber(entry.quota),
    // 明细字段：站点没返回时留空，界面只展示有值的项。
    useTime,
    // 首字时间（秒）：new-api 的 other.frt 是毫秒；其余别名按字段名判断单位。
    firstTokenTime: normalizeFirstToken(entry, other, useTime),
    // 生成速度（tokens/s）：站点若直接给速度就用它，否则按补全 tokens ÷ 耗时换算。
    speed: normalizeSpeed(entry, other, completionTokens, useTime),
    // 缓存命中 tokens、请求来源与计费倍率：站点没给就留空，界面据此决定整列是否展示。
    cacheTokens: normalizeCacheTokens(entry, other),
    userAgent: normalizeUserAgent(entry, other),
    billing: normalizeBilling(entry, other),
    // 订阅计费信息：令牌副行展示计划与折扣，详情列展示计费档位。
    planTitle: normalizeText(other && other.subscription_plan_title),
    discountRatio: toNumber(other && other.discount_ratio),
    tier: normalizeText(other && other.matched_tier),
    channel: toNumber(entry.channel),
    tokenName: String(entry.token_name || "").trim(),
    group: String(entry.group || "").trim(),
    // 站点可能把布尔值写成 "0" / "1" 字符串：Boolean("0") 为 true，必须按数值口径判断。
    isStream: entry.is_stream === true || toNumber(entry.is_stream) === 1,
  };
}

// other 在日志里是 JSON 字符串（也可能被网关改成对象），解析失败按空处理。
function parseLogOther(raw) {
  if (!raw) return null;
  if (typeof raw === "object") return raw;
  let parsed = null;
  try {
    parsed = JSON.parse(String(raw));
  } catch {
    return null;
  }
  // 有的网关会把 other 再编码一层：解出字符串后再解一次。
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return null;
    }
  }
  return parsed && typeof parsed === "object" ? parsed : null;
}

// 首字时间的合理上限（秒）：没有 use_time 可校对时，超过它的无单位别名按毫秒折算。
// 首字超过一分钟已极罕见，而站点用毫秒返回 350 时按秒解释会显示成 350 秒。
const FIRST_TOKEN_SECONDS_LIMIT = 60;

// 首字时间归一成秒：new-api 的 other.frt 与所有 *_ms 字段都是毫秒，
// 不带 _ms 的别名（first_token_time / first_response_time / ttft）按秒解释。
// use_time 是整段耗时（整数秒）：站点混用单位时用它做上界校验，允许 1 秒取整误差。
function normalizeFirstToken(entry, other, useTime = 0) {
  // 先读带明确毫秒单位的字段，避免同时存在 *_time 与 *_ms 时被前者的歧义单位抢先。
  const candidates = [
    [entry.first_token_ms, "ms"],
    // 顶层 frt 没有单位约定（README 只承诺 new-api 的 other.frt 是毫秒）：
    // 按无单位别名处理，用 use_time 与 60 秒上限校验，避免站点写秒时被当成毫秒显示成 0.0 秒。
    [entry.frt, "s"],
    [other && other.frt, "ms"],
    [other && other.first_token_ms, "ms"],
    [other && other.first_response_ms, "ms"],
    [other && other.ttft_ms, "ms"],
    [entry.first_token_time, "s"],
    [other && other.first_token_time, "s"],
    [other && other.first_response_time, "s"],
    [other && other.ttft, "s"],
  ];
  const total = Math.max(0, Number(useTime) || 0);
  for (const [candidate, unit] of candidates) {
    const raw = toNumber(candidate);
    if (!(raw > 0)) continue;
    if (unit === "ms") return raw / 1000;
    // 不带单位后缀的别名按秒解释；只有总耗时明确更短时，才按毫秒再试一次。
    if (total > 0 && raw > total + 1) {
      const asMilliseconds = raw / 1000;
      if (asMilliseconds <= total + 1) return asMilliseconds;
    }
    // 没有总耗时可校对时用合理性上限兜底：超过一分钟的值按毫秒折算，
    // 避免站点用毫秒返回 ttft / first_response_time 时显示成几分钟甚至几十分钟。
    if (!(total > 0) && raw > FIRST_TOKEN_SECONDS_LIMIT) return raw / 1000;
    return raw;
  }
  return 0;
}

// 生成速度（tokens/s）：优先用站点字段，缺失时按补全 tokens ÷ 耗时估算。
function normalizeSpeed(entry, other, completionTokens, useTime) {
  const raw =
    toNumber(entry.tps) ||
    toNumber(entry.speed) ||
    toNumber(other && other.tps) ||
    toNumber(other && other.speed);
  if (raw > 0) return raw;
  if (!(completionTokens > 0) || !(useTime > 0)) return 0;
  return completionTokens / useTime;
}

// 缓存命中的 tokens：不同站点叫法不同，取第一个有效值，缺失时为 0。
function normalizeCacheTokens(entry, other) {
  const raw =
    toNumber(entry.cache_tokens) ||
    toNumber(entry.cached_tokens) ||
    toNumber(other && other.cache_tokens) ||
    toNumber(other && other.cached_tokens) ||
    toNumber(other && other.cache_read_tokens);
  return Math.max(0, Math.floor(raw));
}

// 只保留字符串字段（站点有些字段会返回数字或 null）。
function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

// 请求来源（客户端 UA）：站点可能放在顶层或 other 里，只接受字符串。
function normalizeUserAgent(entry, other) {
  const raw =
    entry.user_agent ||
    entry.ua ||
    (other && (other.user_agent || other.ua || other.request_origin || other.origin));
  return normalizeText(raw).slice(0, 160);
}

// 计费倍率：模型 / 补全 / 分组三项，全部缺失时返回 null，界面据此省略整列。
function normalizeBilling(entry, other) {
  const pick = (key) => toNumber(entry[key]) || toNumber(other && other[key]);
  const billing = {
    modelRatio: pick("model_ratio"),
    completionRatio: pick("completion_ratio"),
    groupRatio: pick("group_ratio"),
  };
  if (!(billing.modelRatio > 0) && !(billing.completionRatio > 0) && !(billing.groupRatio > 0)) {
    return null;
  }
  return billing;
}

// 时间字段兼容秒与毫秒：超过 1e12 视为毫秒并折算成秒，缺失或非法时为 0。
function normalizeLogTime(entry) {
  const raw =
    toNumber(entry.created_at) || toNumber(entry.create_time) || toNumber(entry.timestamp);
  if (!(raw > 0)) return 0;
  return raw > 1e12 ? Math.floor(raw / 1000) : Math.floor(raw);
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
