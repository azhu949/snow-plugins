// 引擎：登录态、快照缓存、定时刷新与状态订阅。
// 界面只通过 getState()/subscribe() 读取状态，不直接碰 GM_* 或网络。

import {
  SubscriptionError,
  attachPlan,
  fetchPlans,
  fetchSiteStatus,
  fetchSubscription,
  fetchUsageLogTotals,
  fetchUsageTotals,
  normalizeServerUrl,
} from "./api.js";
import { DEFAULT_SETTINGS, MIN_REFRESH_SEC } from "./constants.js";
import { annotateForecast, annotateTokenForecast, recordSamples } from "./forecast.js";
import {
  subscriptionUsageRange,
  windowPeriodSeconds,
  windowStartSeconds,
  windowUsageRange,
} from "./usage.js";

// 站点公开配置与计划列表变化很少：分别缓存 1 小时 / 5 分钟，减少每次刷新的请求数。
const STATUS_TTL_MS = 60 * 60 * 1000;
const PLANS_TTL_MS = 5 * 60 * 1000;
// 连续失败的最长退避：失败期间每小时最多重试两次，避免坏地址或失效令牌反复打接口。
const MAX_BACKOFF_MS = 30 * 60 * 1000;
// 余量偏低时的临时刷新间隔：只在低于 20% 或预测会提前耗尽时启用。
const URGENT_REFRESH_MS = 60 * 1000;
// 提速只用于短时观察：持续 30 分钟后回落到半速，避免长期把请求放大 5 倍。
const URGENT_MAX_HOLD_MS = 30 * 60 * 1000;
// 回落后的最小间隔：不低于 2 分钟，仍比常规间隔密但不至于触发限流。
const URGENT_RELAX_FLOOR_MS = 120 * 1000;
// 本机 token 的最小读取间隔：窗口与累计共用一批查询，默认 5 分钟一刷时每三次刷新更新一次，
// 低余量提速到 60 秒时也不会每轮都放大站点请求；手动刷新与登录仍然立即读取。
const LOCAL_USAGE_MIN_INTERVAL_MS = 15 * 60 * 1000;
// 站点用量接口的整批预算：窗口与订阅累计并发查询，10 秒墙钟用尽后不再发起新页并放弃等待。
// 登录后的回填与自动刷新共用这一预算，避免慢接口拖住主流程。
const LOCAL_USAGE_TIMEOUT_MS = 10 * 1000;
// 站点用量读取失败（含整批超时）后的短冷却：低余量提速到 60 秒时不再每轮重发整批查询。
// 一次采集是（窗口数 + 1）个区间：每个区间最多翻 10 页日志补齐首段，再查 1 次整点聚合，
// 最坏约（窗口数 + 1）× 11 个请求；失败后立即重试会逐轮放大请求量。
const LOCAL_USAGE_COOLDOWN_MS = 2 * 60 * 1000;
// 失败原因优先级：只列真正的读取失败。窗口区间缺失（no-window）不是读取失败，
// 只让该窗口留空，不参与失败汇总、不清空降频缓存、也不触发冷却。
const LOCAL_USAGE_FAILURE_ORDER = [
  "no-token",
  "unauthorized",
  "request-failed",
  "timeout",
  "shape",
  "missing",
];

export function createEngine({ store, fetchFn, now = () => Date.now() }) {
  // 历史必须先于 state 初始化：启动时会用当前时间重算缓存快照里的预测。
  let history = store.readHistory();
  // 最近一次读取失败的原因：冷却期内新快照没有结果，仍要能继续提示读取失败。
  let localUsageLastError = "";
  // 上次成功的站点用量结果：按窗口与订阅签名降频复用，窗口重置或换账号后自动失效。
  let localUsageCache = { signature: "", at: 0, results: null };
  // 用量采集代次：并发采集时只允许最后一次结果写回，避免旧结果覆盖新结果。
  let localUsageSeq = 0;
  // 读取失败（含整批超时）后的冷却截止时间：手动刷新与登录不受它限制。
  let localUsageRetryUntil = 0;
  // 窗口起点所在小时的补充结果：整点后这段不再变化，按区间起点与末端缓存，避免每轮重翻日志。
  const localUsageHeadCache = new Map();
  let state = initial();
  let timer = 0;
  // 请求代次：只有最新代次的响应允许写回 state 与缓存。
  // 退出登录、切换账号或服务地址时递增，使在途请求作废。
  let epoch = 0;
  let inflightKey = "";
  let connecting = false;
  // 定时器与退避：失败次数越多间隔越长，成功后立即回到用户设置的间隔。
  let failures = 0;
  // 首次进入低余量提速的时间戳；0 表示当前不在提速窗口内。
  let urgentSince = 0;
  // 令牌失效（401/403）后暂停自动轮询：继续退避重试只会反复拿同样的失败，
  // 直到用户重新登录（connect 成功）或退出登录时解除。
  let authBlocked = false;
  let suspended = false;
  let lastSuccessAt = 0;
  const listeners = new Set();

  function targetKey(serverUrl, token) {
    return `${serverUrl}\u0000${token}`;
  }

  function supersededError() {
    return new SubscriptionError("superseded", "Login superseded");
  }

  // 给站点用量读取加本地超时：只放弃等待，不取消已经发出的请求。
  // 分页侧另有 deadline，在页边界停止后续请求，避免超时后继续翻页。
  function withTimeout(promise, ms, fallback) {
    let timer = 0;
    const guard = new Promise((resolve) => {
      timer = setTimeout(() => resolve(fallback), ms);
    });
    return Promise.race([promise, guard]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  function initial() {
    const settings = store.readSettings();
    const token = store.readToken();
    const cached = store.readCache();
    // 缓存里的预测是上次刷新时算出的相对时长，读回后按当前时间与历史样本重算。
    if (cached && cached.snapshot) {
      annotateForecast(cached.snapshot, history, now());
    }
    return {
      phase: cached ? "ready" : "idle",
      snapshot: cached ? cached.snapshot : null,
      cachedAt: cached ? cached.savedAt : 0,
      error: null,
      settings,
      token,
      hasToken: Boolean(token),
      refreshing: false,
      lastAttemptAt: 0,
    };
  }

  function getState() {
    return state;
  }

  function setState(patch) {
    state = { ...state, ...patch };
    for (const listener of listeners) {
      try {
        listener(state);
      } catch {
        // 单个订阅者出错不影响其它订阅者。
      }
    }
  }

  function subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  // quotaPerUnit 为 null 表示尚未从站点取得换算比例，不能用默认值冒充已知。
  let statusCache = { quotaPerUnit: null, quotaDisplayType: "", serverUrl: "", fetchedAt: 0 };
  let plansCache = { plans: [], serverUrl: "", fetchedAt: 0 };

  /**
   * 取计划上限与 quota 换算：失败只降级（>= 0 时不算致命），
   * 因为订阅本身仍能显示已用量与重置时间。
   * 换算比例未知时返回 null，界面据此不输出金额。
   */
  async function loadAux(serverUrl, token) {
    const stamp = now();
    const tasks = [];
    if (statusCache.serverUrl !== serverUrl || stamp - statusCache.fetchedAt > STATUS_TTL_MS) {
      tasks.push(
        fetchSiteStatus(fetchFn, serverUrl)
          .then((status) => {
            // 站点没给出换算比例时不写 fetchedAt，下一次刷新继续重试。
            statusCache = { ...status, serverUrl, fetchedAt: status.quotaPerUnit ? stamp : 0 };
          })
          .catch(() => undefined),
      );
    }
    if (plansCache.serverUrl !== serverUrl || stamp - plansCache.fetchedAt > PLANS_TTL_MS) {
      tasks.push(
        fetchPlans(fetchFn, { serverUrl, token })
          .then((plans) => {
            plansCache = { plans, serverUrl, fetchedAt: stamp };
          })
          .catch(() => undefined),
      );
    }
    if (tasks.length > 0) await Promise.all(tasks);
    const statusKnown = statusCache.serverUrl === serverUrl;
    return {
      quotaPerUnit: statusKnown ? statusCache.quotaPerUnit : null,
      quotaDisplayType: statusKnown ? statusCache.quotaDisplayType : "",
      plans: plansCache.serverUrl === serverUrl ? plansCache.plans : [],
    };
  }

  // token 的统计起点：窗口起点之后，站点可能提前把这个窗口的已用量清零
  //（周窗口重置时会连带清其它窗口），token 必须跟着站点实扣的口径重新统计。
  // 这是该站点的实测假设，不是通用规律：只有更长周期的窗口才能把短周期窗口的起点
  // 往后带，短周期窗口不得反过来截短长周期窗口的统计区间。
  // 判据只看当前快照：多个窗口的已用量完全相等时（含同步清零后的 0），
  // 它们的实扣起点相同，取其中最晚的长周期窗口起点。
  // 不用采样历史里的回退时刻：并发刷新或接口抖动也会让 used 短暂变小，会把统计截短。
  function tokenRangeStartMs(active, window) {
    let start = windowStartSeconds(window) * 1000;
    const used = Number(window.used);
    const period = windowPeriodSeconds(window);
    if (!Number.isFinite(used) || used < 0 || !(period > 0)) return start;
    // 已用量相等（含 0）且来源窗口周期更长时，说明本窗口可能在来源窗口重置时
    // 被同步清零，起点应后移到该重置时刻，避免把清零前的消耗算进来。
    for (const other of Array.isArray(active && active.windows) ? active.windows : []) {
      if (!other || other === window || Number(other.used) !== used) continue;
      // 周期未知（0）或更短的窗口不能作为对齐来源。
      if (!(windowPeriodSeconds(other) > period)) continue;
      const otherStart = windowStartSeconds(other) * 1000;
      if (otherStart > start) start = otherStart;
    }
    return start;
  }

  // 站点用量的判定签名：窗口起点与订阅标识决定查询口径，变化后不能复用旧数字。
  // 起点优先取 window_start；接口未返回时按窗口周期从 window_end 反推，
  // 窗口滚动后派生起点随之后移，仍能及时让缓存失效。
  function localUsageSignature(active) {
    const windows = Array.isArray(active.windows) ? active.windows : [];
    const parts = windows.map(
      (item) =>
        `${item.key}:${windowStartSeconds(item)}:${Math.floor(tokenRangeStartMs(active, item) / 1000)}`,
    );
    parts.push(`total:${String(active.id || "")}:${Number(active.startTime) || 0}`);
    return parts.join("|");
  }

  // 多个窗口或累计里挑一个最该提示的失败原因；窗口区间缺失（no-window）不是读取失败，直接跳过。
  function pickLocalUsageFailure(items) {
    let reason = "";
    let rank = LOCAL_USAGE_FAILURE_ORDER.length;
    for (const item of items) {
      if (!item || item.ok || item.reason === "no-window") continue;
      const index = LOCAL_USAGE_FAILURE_ORDER.indexOf(item.reason);
      const current = index === -1 ? LOCAL_USAGE_FAILURE_ORDER.length : index;
      if (current < rank) {
        reason = String(item.reason || "missing");
        rank = current;
      }
    }
    return reason;
  }

  // 把查询结果挂到快照并记录失败原因：任一窗口真正读取失败就整体提示，不显示半份数字。
  // 窗口区间缺失（no-window）不是读取失败：只让该窗口留空并保留旧值，不影响降频缓存与冷却。
  // 本次读取失败但窗口上已有上次成功的数字时保留旧值，由失败原因单独提示。
  function attachLocalTokens(snapshot, results, totalRange) {
    const active = snapshot.active;
    const failed = [];
    // 首段日志失败、整点聚合可用：数字是下界，与真正的读取失败分开提示。
    let degraded = false;
    active.windows = (Array.isArray(active.windows) ? active.windows : []).map((window) => {
      const local = results.get(window.key);
      if (!local) return window;
      // 区间无法定位只表示该窗口当前不可统计，不属于读取失败，不写入失败通道。
      if (!local.ok && local.reason === "no-window") return window;
      if (!local.ok && window.localTokens && window.localTokens.ok) {
        failed.push(local);
        return window;
      }
      if (local.ok && local.headFailed) degraded = true;
      return { ...window, localTokens: local };
    });
    if (totalRange) {
      const total = results.get("total") || { ok: false, reason: "missing" };
      if (!total.ok && active.localTokens && active.localTokens.ok) failed.push(total);
      else {
        if (total.ok && total.headFailed) degraded = true;
        active.localTokens = total;
      }
    }
    const failure = pickLocalUsageFailure([
      ...failed,
      active.localTokens,
      ...active.windows.map((item) => item.localTokens),
    ]);
    snapshot.localTokensError = failure;
    // 真正的读取失败优先；没有失败时才提示降级，保持既有失败提示与冷却的优先级。
    snapshot.localTokensPartial = !failure && degraded;
    localUsageLastError = failure;
  }

  function usageErrorReason(error) {
    return error instanceof SubscriptionError ? String(error.code || "request-failed") : "request-failed";
  }

  // 站点用量区间：/api/data/self 按整点聚合；窗口起点不在整点时，
  // 起点到下一个整点的不足一小时用消费日志补齐，整点后缓存这一段不再重拉。
  async function fetchUsageRange(serverUrl, token, range, deadline = 0) {
    const start = Math.floor(Number(range && range.startTime) || 0);
    const end = Math.floor(Number(range && range.endTime) || 0);
    if (!(start > 0) || !(end > start)) return { ok: false, reason: "no-window" };
    // 区间是秒、now() 是毫秒：先统一到秒，避免跨单位比较让守卫恒为真。
    const nowSec = Math.floor(now() / 1000);
    const hourEnd = Math.ceil(start / 3600) * 3600;
    const headEnd = Math.min(end, hourEnd);
    // 只有到达整点，或被已结束区间的终点截断时，首段日志才不再增长，可以复用。
    const headClosed = headEnd === hourEnd ? headEnd <= nowSec : headEnd < nowSec;
    let head = { used: 0, quota: 0, requests: 0 };
    // 首段日志补齐失败只记录原因、不立即放弃：起点常在整点之间，
    // 丢掉首段不该连带丢掉同一区间本可用的整点聚合。
    let headFailure = "";
    if (headEnd > start) {
      // 键包含末端：同一窗口起点在“进行中的半段”和“完整整点段”之间不得互相命中。
      const cacheKey = `${start}:${headEnd}`;
      const cached = headClosed ? localUsageHeadCache.get(cacheKey) : undefined;
      if (cached) {
        head = cached;
      } else {
        try {
          head = await fetchUsageLogTotals(fetchFn, {
            serverUrl,
            token,
            startTime: start,
            endTime: headEnd,
            deadline,
          });
        } catch (error) {
          // 限流、无权限、结构变化或超时：先记原因，整点聚合可用时本轮降级为下界。
          headFailure = usageErrorReason(error);
        }
        // 首段结束、没有被截断且读取成功才缓存：半段、不完整与失败都不固化。
        if (!headFailure && headClosed && !head.truncated) {
          localUsageHeadCache.set(cacheKey, head);
          if (localUsageHeadCache.size > 32) {
            localUsageHeadCache.delete(localUsageHeadCache.keys().next().value);
          }
        }
      }
    }
    // 整点聚合只在 end > headEnd 时有数据：区间整体落在首个不足一小时内时，首段是唯一来源。
    const hasMain = end > headEnd;
    if (headFailure && !hasMain) return { ok: false, reason: headFailure };
    let main = { used: 0, quota: 0, requests: 0 };
    if (hasMain) {
      // 整批预算已用尽就不再发聚合请求：本轮按超时处理，保留旧值。
      if (deadline > 0 && now() >= deadline) return { ok: false, reason: "timeout" };
      try {
        main = await fetchUsageTotals(fetchFn, { serverUrl, token, startTime: headEnd, endTime: end });
      } catch (error) {
        return { ok: false, reason: usageErrorReason(error) };
      }
    }
    return {
      ok: true,
      used: head.used + main.used,
      quota: head.quota + main.quota,
      requests: head.requests + main.requests,
      // 首段缺失时只剩整点聚合，数字是下界：沿用「不完整」语义标注并隐藏额度换算。
      truncated: Boolean(head.truncated || main.truncated || headFailure),
      // 首段日志补齐是否失败：只作状态标识，不进入 localTokensError 的失败通道。
      headFailed: Boolean(headFailure),
    };
  }

  // 额度跑满换算只依赖快照里的已用 token 与已用额度：不采样、不写存储。
  function syncTokenForecast(snapshot) {
    annotateTokenForecast(snapshot);
  }

  /**
   * 刷新拿到的是全新快照，不会携带上一份的 token 用量：发布前先把仍与当前口径一致的旧值挂上。
   * 这样采集期间数字不会消失，读取失败或超时时也能继续展示上一次成功的结果。
   * 窗口周期或订阅标识变化时不沿用，避免把旧口径的数字冒充当前值。
   */
  function carryOverLocalTokens(snapshot) {
    if (!snapshot || !snapshot.active) return;
    const active = snapshot.active;
    const totalRange = subscriptionUsageRange(active, now());
    // 降频缓存与当前口径一致时优先复用：这是定时刷新最常走的路径。
    if (
      localUsageCache.results &&
      localUsageCache.signature === localUsageSignature(active)
    ) {
      attachLocalTokens(snapshot, localUsageCache.results, totalRange);
      syncTokenForecast(snapshot);
      return;
    }
    const previous = state.snapshot && state.snapshot.active ? state.snapshot.active : null;
    if (!previous) return;
    // 累计 token 与窗口 token 都只在同一份订阅、同一有效期时才沿用。
    if (
      String(previous.id || "") !== String(active.id || "") ||
      Number(previous.startTime) !== Number(active.startTime)
    ) {
      return;
    }
    if (totalRange && previous.localTokens) active.localTokens = previous.localTokens;
    const previousWindows = new Map(
      (Array.isArray(previous.windows) ? previous.windows : []).map((item) => [
        `${item.key}:${Math.floor(tokenRangeStartMs(previous, item) / 1000)}`,
        item,
      ]),
    );
    active.windows = (Array.isArray(active.windows) ? active.windows : []).map((window) => {
      if (window.localTokens) return window;
      const old = previousWindows.get(
        `${window.key}:${Math.floor(tokenRangeStartMs(active, window) / 1000)}`,
      );
      return old && old.localTokens ? { ...window, localTokens: old.localTokens } : window;
    });
    if (previous.localTokensError) {
      snapshot.localTokensError = previous.localTokensError;
      localUsageLastError = previous.localTokensError;
    }
    // 上一份快照的降级标记在同一口径下沿用，避免刷新期间提示闪断。
    if (previous.localTokensPartial) snapshot.localTokensPartial = true;
    syncTokenForecast(snapshot);
  }

  /**
   * 回填站点 token 用量：按配额窗口的区间查询 token 合计，再按订阅开始时间统计订阅期内累计。
   * 结果挂到 active.windows[].localTokens 与 active.localTokens；任何失败都只降级，不抛出。
   * force 为 true（手动刷新、登录）时立即读取，其余情况 15 分钟内复用上次成功结果。
   * 返回是否已把结果写进快照。
   */
  async function collectLocalTokens(snapshot, { force = false } = {}) {
    if (!snapshot || !snapshot.active) return false;
    const token = state.token;
    if (!token) {
      snapshot.localTokensError = "no-token";
      return false;
    }
    const active = snapshot.active;
    const stamp = now();
    // 失败冷却只拦自动刷新：手动刷新与登录仍然立即重试。
    if (!force && stamp < localUsageRetryUntil) {
      if (localUsageLastError) snapshot.localTokensError = localUsageLastError;
      return false;
    }
    const windows = Array.isArray(active.windows) ? active.windows : [];
    const totalRange = subscriptionUsageRange(active, stamp);
    // 累计口径：当前订阅有效期内的站点用量。
    const signature = localUsageSignature(active);
    if (
      !force &&
      localUsageCache.results &&
      stamp - localUsageCache.at < LOCAL_USAGE_MIN_INTERVAL_MS &&
      localUsageCache.signature === signature
    ) {
      attachLocalTokens(snapshot, localUsageCache.results, totalRange);
      syncTokenForecast(snapshot);
      return true;
    }
    // 每次真正发起查询时递增代次：并发采集只让最后一次结果写回。
    const mySeq = ++localUsageSeq;
    const serverUrl = state.settings.serverUrl;
    // 整批共用一个截止时间：分页在页边界检查，用尽后不再发起新页。
    const deadline = stamp + LOCAL_USAGE_TIMEOUT_MS;
    const jobs = windows.map(async (window) => {
      const range = windowUsageRange(window, stamp, tokenRangeStartMs(active, window));
      if (!range) return [window.key, { ok: false, reason: "no-window" }];
      // 采集结果会被缓存复用最长 15 分钟：把发起查询这一刻的窗口已用一并记下，
      // 供「额度跑满」换算的比例守卫使用，避免之后用仍在增长的 used 比对旧 Σquota。
      const usedAtFetch = Number(window.used);
      const result = await fetchUsageRange(serverUrl, token, range, deadline);
      if (!result || !result.ok || !Number.isFinite(usedAtFetch) || usedAtFetch < 0) {
        return [window.key, result];
      }
      return [window.key, { ...result, usedAtFetch }];
    });
    if (totalRange) {
      jobs.push(
        fetchUsageRange(serverUrl, token, totalRange, deadline).then((result) => ["total", result]),
      );
    }
    let results;
    try {
      results = await withTimeout(Promise.all(jobs), LOCAL_USAGE_TIMEOUT_MS, null);
    } catch {
      if (mySeq !== localUsageSeq) return false;
      snapshot.localTokensError = "request-failed";
      localUsageLastError = "request-failed";
      localUsageRetryUntil = stamp + LOCAL_USAGE_COOLDOWN_MS;
      return false;
    }
    // 已被更晚的采集接管：丢弃本次结果，避免旧口径覆盖新口径。
    if (mySeq !== localUsageSeq) return false;
    // 超时只放弃等待：保留旧值并提示读取失败，下一轮自动刷新先跳过，避免反复放大查询。
    if (!results) {
      snapshot.localTokensError = "timeout";
      localUsageLastError = "timeout";
      localUsageRetryUntil = stamp + LOCAL_USAGE_COOLDOWN_MS;
      return false;
    }
    localUsageRetryUntil = 0;
    const byKey = new Map(results);
    attachLocalTokens(snapshot, byKey, totalRange);
    syncTokenForecast(snapshot);
    if (snapshot.localTokensError) {
      // 失败结果不参与降频：当作成功缓存 15 分钟会把失败掩盖成「没有用量」，所以清空缓存。
      localUsageCache = { signature: "", at: 0, results: null };
      // 读取失败（接口报错、结构异常、整批超时）统一短冷却：低余量时 60 秒一轮刷新，
      // 一次采集最坏约（窗口数 + 1）× 11 个请求，不冷却会逐轮重复放大请求量。
      // 手动刷新与登录走 force 路径，仍可立即重试，不牺牲可恢复性。
      localUsageRetryUntil = stamp + LOCAL_USAGE_COOLDOWN_MS;
    } else {
      localUsageCache = { signature, at: stamp, results: byKey };
    }
    return true;
  }

  /**
   * 登录后的站点用量回填：登录结果已发布，这里不阻塞登录返回，只在快照仍然有效时补一次。
   * 期间登出、换账号或已发生新一轮刷新时丢弃本次结果，避免旧口径覆盖新结果。
   */
  async function backfillLocalUsage(snapshot, myEpoch) {
    try {
      await collectLocalTokens(snapshot, { force: true });
    } catch {
      return;
    }
    if (myEpoch !== epoch || state.snapshot !== snapshot) return;
    store.writeCache(snapshot);
    setState({ snapshot, cachedAt: now() });
  }

  function baseDelayMs() {
    const seconds = Math.max(MIN_REFRESH_SEC, Number(state.settings.refreshSec) || DEFAULT_SETTINGS.refreshSec);
    return seconds * 1000;
  }

  function nextDelayMs() {
    if (failures <= 0) {
      const base = baseDelayMs();
      // 余量偏低或预测会提前耗尽时临时提速：设置页会说明这只是临时行为。
      if (!needsUrgentRefresh()) {
        // 恢复正常余量：清空提速计时，下次进入低余量时重新计算窗口。
        urgentSince = 0;
        return base;
      }
      const stamp = now();
      if (!urgentSince) urgentSince = stamp;
      // 提速窗口结束后回落到半速：最小 2 分钟，且不慢于用户设定的间隔。
      if (stamp - urgentSince >= URGENT_MAX_HOLD_MS) {
        return Math.min(base, Math.max(URGENT_RELAX_FLOOR_MS, Math.round(base / 2)));
      }
      return Math.min(base, URGENT_REFRESH_MS);
    }
    return Math.min(MAX_BACKOFF_MS, baseDelayMs() * 2 ** Math.min(failures, 5));
  }

  function needsUrgentRefresh() {
    const active = state.snapshot ? state.snapshot.active : null;
    if (!active || !Array.isArray(active.windows)) return false;
    return active.windows.some((item) => {
      if (!item || typeof item.remainingPercent !== "number") return false;
      if (item.remainingPercent <= 0.2) return true;
      return Boolean(item.forecast && item.forecast.beforeReset);
    });
  }

  function clearTimer() {
    if (timer) {
      clearTimeout(timer);
      timer = 0;
    }
  }

  // 用 setTimeout 链而不是 setInterval：每轮按当前失败次数决定下一次间隔。
  // 窗口隐藏或未登录时不排定时器，恢复可见时由 setActive 重新排。
  function scheduleNext(delay) {
    clearTimer();
    // 关闭自动刷新后不排定时器，手动刷新与打开浮层补拉仍然可用。
    // 令牌失效期间同样不排定时器，避免每 30 分钟重复一次必然失败的请求。
    if (!state.hasToken || suspended || !state.settings.autoRefresh) return;
    if (authBlocked) return;
    timer = setTimeout(() => {
      timer = 0;
      void tick();
    }, delay === undefined ? nextDelayMs() : delay);
  }

  async function tick() {
    // 令牌失效期间即使已有排队的定时器也不再发请求。
    if (authBlocked) return;
    const result = await refresh({ silent: true });
    // 真实失败累加退避；本轮被跳过（无 token、登录中、请求合并、代次被抢占）时
    // 同样要重排下一次：否则定时器链在这里静默中断，自动刷新只能等手动触发才恢复。
    // 成功路径已在 refresh 内重排，这里不重复排。
    if (result.error) failures += 1;
    if (!result.ok) scheduleNext();
  }

  function restartTimer() {
    failures = 0;
    scheduleNext();
  }

  /** 拉取一次；从不 reject，失败信息放进返回值与 state.error。 */
  async function refresh({ silent = false, supersede = false } = {}) {
    const token = state.token;
    if (!token) {
      setState({ phase: state.snapshot ? "ready" : "idle" });
      return { ok: false, error: null, skipped: "no-token" };
    }
    // 登录独占：登录验证期间不让定时刷新抢占。
    if (connecting) return { ok: false, error: null, skipped: "connecting" };
    const serverUrl = state.settings.serverUrl;
    const key = targetKey(serverUrl, token);
    // 同一目标已在刷新时合并请求；目标变化（换账号或换地址）则抢占旧请求。
    if (!supersede && state.refreshing && inflightKey === key) {
      return { ok: false, error: null, skipped: "merged" };
    }
    const myEpoch = ++epoch;
    inflightKey = key;
    setState({
      refreshing: true,
      error: silent ? state.error : null,
      lastAttemptAt: now(),
    });
    try {
      const snapshot = await fetchSubscription(fetchFn, { serverUrl, token });
      if (myEpoch !== epoch) return { ok: false, error: null, skipped: "superseded" };
      const aux = await loadAux(serverUrl, token);
      if (myEpoch !== epoch) return { ok: false, error: null, skipped: "superseded" };
      attachPlan(snapshot, aux.plans, aux);
      history = recordSamples(history, snapshot.active, now());
      store.writeHistory(history);
      annotateForecast(snapshot, history, now());
      // 新快照不带 token 用量：先挂上仍与当前口径一致的旧值，避免采集期间数字消失。
      carryOverLocalTokens(snapshot);
      // 先发布配额快照：token 用量只是附加信息，不能被用量接口拖住刷新。
      setState({
        phase: "ready",
        snapshot,
        cachedAt: now(),
        refreshing: false,
        error: null,
      });
      // 回填 token 用量：带超时与降频，失败只影响 token 一行，不改变已发布的结果。
      await collectLocalTokens(snapshot, { force: !silent });
      if (myEpoch !== epoch) return { ok: false, error: null, skipped: "superseded" };
      store.writeCache(snapshot);
      failures = 0;
      authBlocked = false;
      lastSuccessAt = now();
      setState({ snapshot, cachedAt: now() });
      // 用最新快照重排下一轮：低余量或预测会提前耗尽时临时压到 60 秒
      //（最多持续 30 分钟，之后回落到半速），恢复后回到用户设定的间隔；
      // 失效暂停后手动刷新成功时也在这里恢复自动刷新。
      scheduleNext();
      return { ok: true, snapshot };
    } catch (error) {
      // 已被更新的请求作废：不覆盖当前状态，也不停掉最新的转圈。
      if (myEpoch !== epoch) return { ok: false, error: null, skipped: "superseded" };
      const normalized =
        error instanceof SubscriptionError
          ? error
          : new SubscriptionError("network", error instanceof Error ? error.message : String(error));
      setState({
        phase: state.snapshot ? "ready" : "error",
        refreshing: false,
        error: normalized,
      });
      // 令牌失效不再属于可重试的临时错误：暂停自动轮询，等用户重新登录。
      if (normalized.code === "unauthorized") authBlocked = true;
      return { ok: false, error: normalized };
    }
  }

  /** 登录：先请求验证 token，成功后才落盘；失败直接抛出，不写入任何凭据。 */
  async function connect({ token, serverUrl }) {
    const cleanToken = String(token || "").trim();
    if (!cleanToken) {
      throw new SubscriptionError("missing-token", "Access token is required");
    }
    const normalized = normalizeServerUrl(serverUrl);
    // 登录独占一个代次：同时作废先前在途的刷新，避免旧账号数据覆盖新账号。
    const myEpoch = ++epoch;
    inflightKey = targetKey(normalized, cleanToken);
    connecting = true;
    setState({ refreshing: true, error: null });
    let snapshot;
    try {
      snapshot = await fetchSubscription(fetchFn, { serverUrl: normalized, token: cleanToken });
      if (myEpoch !== epoch) throw supersededError();
      const aux = await loadAux(normalized, cleanToken);
      if (myEpoch !== epoch) throw supersededError();
      attachPlan(snapshot, aux.plans, aux);
      // 换了账号或站点：采样与提醒记录都属于旧账号，必须在写入本次样本前丢弃，
      // 否则旧样本会参与新账号的耗尽预测，旧提醒还会压制新账号的首次提醒。
      if (targetKey(normalized, cleanToken) !== targetKey(state.settings.serverUrl, state.token)) {
        store.clearHistory();
        store.clearAlerts();
        history = { updatedAt: 0, windows: {} };
        // 用量的失败冷却与降频结果同样属于旧账号，换账号后重新探测。
        localUsageLastError = "";
        localUsageCache = { signature: "", at: 0, results: null };
        localUsageRetryUntil = 0;
        localUsageSeq += 1;
        localUsageHeadCache.clear();
      }
      history = recordSamples(history, snapshot.active, now());
      store.writeHistory(history);
      annotateForecast(snapshot, history, now());
    } catch (error) {
      const normalizedError =
        myEpoch !== epoch
          ? supersededError()
          : error instanceof SubscriptionError
            ? error
            : new SubscriptionError("network", error instanceof Error ? error.message : String(error));
      // 登录失败只反馈给登录表单（错误通过 throw 交给调用方展示），不写入 state.error：
      // 该字段表示「刷新失败」，写进去会让顶栏与入口误报「刷新失败，显示上次数据」。
      if (myEpoch === epoch) setState({ refreshing: false });
      throw normalizedError;
    } finally {
      connecting = false;
    }
    store.writeToken(cleanToken);
    // 重新登录成功即解除失效暂停，恢复用户设定的刷新间隔。
    authBlocked = false;
    // 换了账号或站点，旧的提速计时不再有效。
    urgentSince = 0;
    const settings = store.writeSettings({ serverUrl: normalized });
    // 同一账号重新登录时沿用旧数字；换账号时订阅标识不同，不会写进新快照。
    carryOverLocalTokens(snapshot);
    store.writeCache(snapshot);
    lastSuccessAt = now();
    setState({
      phase: "ready",
      snapshot,
      cachedAt: now(),
      settings,
      token: cleanToken,
      hasToken: true,
      refreshing: false,
      error: null,
    });
    restartTimer();
    // 登录已完成、token 已落盘：token 用量改为后台回填，不再阻塞登录视图切换。
    // 回填自带超时与失败降级，过期结果由 backfillLocalUsage 内的代次校验丢弃。
    void backfillLocalUsage(snapshot, myEpoch);
    return snapshot;
  }

  function clearToken() {
    // 递增代次：退出登录后，在途刷新/登录的响应一律作废，不再写回快照与缓存。
    epoch += 1;
    inflightKey = "";
    authBlocked = false;
    store.clearToken();
    store.clearCache();
    // 采样属于旧账号的消耗曲线：换账号或换站点后必须丢弃，否则会算出错误速率。
    store.clearHistory();
    history = { updatedAt: 0, windows: {} };
    localUsageLastError = "";
    localUsageCache = { signature: "", at: 0, results: null };
    localUsageRetryUntil = 0;
    localUsageSeq += 1;
    localUsageHeadCache.clear();
    // 提醒记录同样带账号性质，不清掉会压制下一个账号的首次提醒。
    store.clearAlerts();
    clearTimer();
    failures = 0;
    urgentSince = 0;
    lastSuccessAt = 0;
    setState({
      token: "",
      hasToken: false,
      snapshot: null,
      cachedAt: 0,
      phase: "idle",
      refreshing: false,
      error: null,
    });
  }

  function saveSettings(patch) {
    const before = state.settings;
    const nextPatch = patch && typeof patch === "object" ? { ...patch } : {};
    // 引擎层再归一一次：任何调用方都不能绕过服务地址白名单。
    if (nextPatch.serverUrl !== undefined) nextPatch.serverUrl = normalizeServerUrl(nextPatch.serverUrl);
    const next = store.writeSettings(nextPatch);
    const serverChanged = next.serverUrl !== before.serverUrl;
    if (serverChanged && state.hasToken) {
      // 地址已变：旧 token 只属于旧站点，先清空凭据与缓存并要求重新登录，
      // 绝不能用旧 token 请求新主机。
      clearToken();
      setState({ settings: next });
      return next;
    }
    setState({ settings: next });
    // 自动刷新暂停期间的时长不计入提速窗口：重新开启时重新开始计时。
    if (!before.autoRefresh && next.autoRefresh) urgentSince = 0;
    restartTimer();
    return next;
  }

  function start() {
    // 启动时窗口已隐藏（例如最小化启动）就不发请求，等恢复可见时由 setActive 补一次。
    if (state.hasToken && !suspended) void refresh({ silent: Boolean(state.snapshot) });
    restartTimer();
  }

  /**
   * 应用前后台切换：隐藏时停掉定时刷新，恢复可见时若数据已过期立即补一次。
   * 由脚本层监听 document.visibilityState 调用；引擎本身不访问 document。
   */
  function setActive(visible) {
    const active = visible !== false;
    if (suspended === !active) return;
    suspended = !active;
    if (suspended) {
      clearTimer();
      return;
    }
    if (!state.hasToken || !state.settings.autoRefresh) return;
    // 令牌失效期间回到前台也不自动补拉，避免再拿一次 401。
    if (authBlocked) return;
    if (!lastSuccessAt || now() - lastSuccessAt >= baseDelayMs()) void tick();
    else scheduleNext();
  }

  function dispose() {
    clearTimer();
    listeners.clear();
  }

  return { getState, subscribe, refresh, connect, clearToken, saveSettings, start, setActive, dispose };
}
