// 引擎：登录态、快照缓存、定时刷新与状态订阅。
// 界面只通过 getState()/subscribe() 读取状态，不直接碰 GM_* 或网络。

import {
  SubscriptionError,
  attachPlan,
  fetchPlans,
  fetchSiteStatus,
  fetchSubscription,
  normalizeServerUrl,
} from "./api.js";
import { DEFAULT_SETTINGS, MIN_REFRESH_SEC } from "./constants.js";
import { annotateForecast, recordSamples } from "./forecast.js";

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

export function createEngine({ store, fetchFn, now = () => Date.now() }) {
  // 历史必须先于 state 初始化：启动时会用当前时间重算缓存快照里的预测。
  let history = store.readHistory();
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

  function initial() {
    const settings = store.readSettings();
    const token = store.readToken();
    const cached = store.readCache();
    // 缓存里的预测是上次刷新时算出的相对时长，读回后按当前时间与历史样本重算。
    if (cached && cached.snapshot) annotateForecast(cached.snapshot, history, now());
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
      store.writeCache(snapshot);
      failures = 0;
      authBlocked = false;
      lastSuccessAt = now();
      setState({
        phase: "ready",
        snapshot,
        cachedAt: now(),
        refreshing: false,
        error: null,
      });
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
