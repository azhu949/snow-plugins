// 本机 token 用量：只读 snow.metadata 的 usage 域（需元数据头声明 @snow-privacy usage）。
// usage 域只覆盖本机 Snow App 发出的请求：多设备、其它客户端与站点网页端的消耗不计入。
// 任何读取失败都降级为「不可用」，绝不影响订阅余量的主流程。

import { parseWindowKey } from "./format.js";

const USAGE_DOMAIN = "usage";
// 多档案查询的并发上限：宿主每次 usage 查询内部还要跑多条 SQL，同时扇出会把 IO 峰值放大。
const PROFILE_QUERY_CONCURRENCY = 2;

function toCount(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return 0;
  return Math.floor(number);
}

function pad2(value) {
  return String(value).padStart(2, "0");
}

/**
 * 秒级时间戳 → usage 接口要求的本地时间文本 `YYYY-MM-DD HH:MM:SS`。
 * usage_records.created_at 由 SQLite 按本地时间写入，这里必须用本地时间，
 * 不能用 toISOString（UTC 会整体偏掉时区差）。
 */
export function formatUsageTime(seconds) {
  const value = Number(seconds);
  if (!Number.isFinite(value) || value <= 0) return "";
  const date = new Date(value * 1000);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(
    date.getHours(),
  )}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

/** 配额窗口起点（秒）：优先用接口给的 window_start，缺失时按窗口周期从结束时间反推。 */
export function windowStartSeconds(window) {
  const start = Number(window && window.startTime);
  if (Number.isFinite(start) && start > 0) return start;
  const end = Number(window && window.endTime);
  if (!Number.isFinite(end) || end <= 0) return 0;
  const parsed = parseWindowKey(window.key);
  if (!(parsed.seconds > 0)) return 0;
  return Math.max(0, end - parsed.seconds);
}

/** 窗口的 usage 查询区间：窗口起点到当前时间（已结束的窗口截到结束时间），两端都是本地时间文本。 */
export function windowUsageRange(window, nowMs = Date.now()) {
  const start = windowStartSeconds(window);
  if (!(start > 0)) return null;
  const nowSeconds = Math.floor(nowMs / 1000);
  const end = Number(window && window.endTime);
  // 窗口已结束就截到结束时间，否则会把下一个窗口的消耗算进这一行。
  const untilSeconds = Math.max(start, end > 0 ? Math.min(nowSeconds, end) : nowSeconds);
  return { since: formatUsageTime(start), until: formatUsageTime(untilSeconds) };
}

/** 订阅的 usage 查询区间：从这份订阅的开始时间起算（已过期则截到结束时间）。 */
export function subscriptionUsageRange(subscription, nowMs = Date.now()) {
  const start = Number(subscription && subscription.startTime);
  if (!(start > 0)) return null;
  const nowSeconds = Math.floor(nowMs / 1000);
  const end = Number(subscription && subscription.endTime);
  const untilSeconds = Math.max(start, end > 0 ? Math.min(nowSeconds, end) : nowSeconds);
  return { since: formatUsageTime(start), until: formatUsageTime(untilSeconds) };
}

/** 把宿主返回的 usage 域归一成本机 token 合计；结构不符时给出原因，不抛错。 */
export function normalizeUsageTokens(response) {
  if (!response || typeof response !== "object") return { ok: false, reason: "shape" };
  // 未声明 @snow-privacy usage 时宿主把域放进 denied，读不到数据。
  if (response.denied && response.denied[USAGE_DOMAIN]) {
    return { ok: false, reason: "privacy-declaration-missing" };
  }
  // 隐私过滤按字段剥离时 withheld 非空：拿到的数字不完整，不做估算。
  const withheld = response.withheld && response.withheld[USAGE_DOMAIN];
  if (Array.isArray(withheld) && withheld.length > 0) return { ok: false, reason: "withheld" };
  const domain =
    response.domains && response.domains[USAGE_DOMAIN] ? response.domains[USAGE_DOMAIN] : response;
  const summary = domain && domain.summary;
  if (!summary || typeof summary !== "object") return { ok: false, reason: "no-summary" };
  const input = toCount(summary.totalInputTokens);
  const output = toCount(summary.totalOutputTokens);
  // 口径与宿主用量页一致：totalTokens = input + output；
  // cache read / cache creation 是 input 的子集，不重复计入。
  // profileNames 是该查询范围内有用量记录的档案名，用于设置页的档案多选。
  const profileNames = Array.isArray(domain.profileNames)
    ? domain.profileNames.map((name) => String(name || "").trim()).filter(Boolean)
    : [];
  return {
    ok: true,
    used: input + output,
    input,
    output,
    requests: toCount(summary.totalRequests),
    profileNames,
  };
}

/**
 * 按固定并发执行任务并保持结果顺序。任务自身不抛错（requestTokens 已降级为 { ok: false }），
 * 因此某个档案失败不会打断同一批的其它查询。
 */
async function runWithConcurrency(tasks, limit) {
  const results = new Array(tasks.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, tasks.length) }, async () => {
    while (next < tasks.length) {
      const index = next;
      next += 1;
      results[index] = await tasks[index]();
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * 多档案查询需要串行的轮次数：每个窗口按并发上限分批查询，供刷新侧估算整批超时预算。
 * 空数组与单档案都只需一轮（一次查询）。
 */
export function usageQueryRounds(profiles) {
  const count = Array.isArray(profiles)
    ? profiles.map((name) => String(name || "").trim()).filter(Boolean).length
    : 0;
  return Math.max(1, Math.ceil(count / PROFILE_QUERY_CONCURRENCY));
}

/**
 * 本机用量数据源：api 由脚本层注入（带 metadata 的宿主适配对象）。
 * 每次都重新取一次 metadata：脚本挂载可能早于宿主桥接对象就绪，
 * 不能在构造时把「不可用」固化下来。
 * profiles 为空时统计全部档案；多选时每个档案各查一次再汇总
 * （usage 域只接受单个 profileName，没有批量参数）。
 */
export function createLocalUsageSource(api) {
  const readMetadata = () => {
    const metadata = api && api.metadata;
    if (!metadata || typeof metadata.get !== "function") return null;
    return metadata;
  };

  // 单次查询：limit=1 让宿主不要顺带返回大页逐条记录，只要聚合 summary。
  async function requestTokens(metadata, { since, until, profileName } = {}) {
    const params = { limit: 1, offset: 0 };
    if (since) params.since = String(since);
    if (until) params.until = String(until);
    if (profileName) params.profileName = String(profileName);
    let response;
    try {
      response = await metadata.get([USAGE_DOMAIN], { params });
    } catch {
      return { ok: false, reason: "request-failed" };
    }
    return normalizeUsageTokens(response);
  }

  // 当前存在的 API 档案名（apiProfiles 域）：只读档案名，不读密钥字段。
  // 用它做设置页候选项，已删除的档案不会出现；usage 域的 profileNames 是历史存档，
  // 会把删掉的档案也列出来，所以不能用它做候选来源。
  async function fetchProfileNames() {
    const metadata = readMetadata();
    if (!metadata) return [];
    let response;
    try {
      response = await metadata.get(["apiProfiles"], {});
    } catch {
      return [];
    }
    const domain = response && response.domains ? response.domains.apiProfiles : null;
    const list = Array.isArray(domain)
      ? domain
      : Array.isArray(response && response.apiProfiles)
        ? response.apiProfiles
        : Array.isArray(response)
          ? response
          : [];
    const names = [];
    for (const item of list) {
      const name = String((item && (item.profileName ?? item.name)) || "").trim();
      if (name && !names.includes(name)) names.push(name);
    }
    return names;
  }

  return {
    get supported() {
      return Boolean(readMetadata());
    },
    /** 返回 { ok: true, used, ... } 或 { ok: false, reason }。 */
    async fetchTokens({ since, until, profiles } = {}) {
      const metadata = readMetadata();
      if (!metadata) return { ok: false, reason: "host-missing" };
      const list = Array.isArray(profiles)
        ? profiles.map((name) => String(name || "").trim()).filter(Boolean)
        : [];
      if (list.length <= 1) {
        return requestTokens(metadata, { since, until, profileName: list[0] || "" });
      }
      // 并发上限：档案多时成对查询，避免一次刷新同时压出大量 usage 查询。
      const parts = await runWithConcurrency(
        list.map((profileName) => () => requestTokens(metadata, { since, until, profileName })),
        PROFILE_QUERY_CONCURRENCY,
      );
      // 任一档案读取失败就整体失败：不拿半份数字冒充总量。
      const failed = parts.find((part) => !part.ok);
      if (failed) return { ok: false, reason: failed.reason };
      const merged = { ok: true, used: 0, input: 0, output: 0, requests: 0, profileNames: [] };
      for (const part of parts) {
        merged.used += part.used;
        merged.input += part.input;
        merged.output += part.output;
        merged.requests += part.requests;
        for (const name of part.profileNames || []) {
          if (!merged.profileNames.includes(name)) merged.profileNames.push(name);
        }
      }
      return merged;
    },
    fetchProfileNames,
  };
}
