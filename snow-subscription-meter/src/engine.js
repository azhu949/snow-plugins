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
import { DEFAULT_SETTINGS } from "./constants.js";

// 站点公开配置与计划列表变化很少：分别缓存 1 小时 / 5 分钟，减少每次刷新的请求数。
const STATUS_TTL_MS = 60 * 60 * 1000;
const PLANS_TTL_MS = 5 * 60 * 1000;

export function createEngine({ store, fetchFn, now = () => Date.now() }) {
  let state = initial();
  let timer = 0;
  // 请求代次：只有最新代次的响应允许写回 state 与缓存。
  // 退出登录、切换账号或服务地址时递增，使在途请求作废。
  let epoch = 0;
  let inflightKey = "";
  let connecting = false;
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

  function restartTimer() {
    if (timer) {
      clearInterval(timer);
      timer = 0;
    }
    const seconds = Math.max(30, Number(state.settings.refreshSec) || DEFAULT_SETTINGS.refreshSec);
    if (!state.hasToken) return;
    timer = setInterval(() => {
      void refresh({ silent: true });
    }, seconds * 1000);
  }

  /** 拉取一次；从不 reject，失败信息放进返回值与 state.error。 */
  async function refresh({ silent = false, supersede = false } = {}) {
    const token = state.token;
    if (!token) {
      setState({ phase: state.snapshot ? "ready" : "idle" });
      return { ok: false, error: null };
    }
    // 登录独占：登录验证期间不让定时刷新抢占。
    if (connecting) return { ok: false, error: null };
    const serverUrl = state.settings.serverUrl;
    const key = targetKey(serverUrl, token);
    // 同一目标已在刷新时合并请求；目标变化（换账号或换地址）则抢占旧请求。
    if (!supersede && state.refreshing && inflightKey === key) return { ok: false, error: null };
    const myEpoch = ++epoch;
    inflightKey = key;
    setState({
      refreshing: true,
      error: silent ? state.error : null,
      lastAttemptAt: now(),
    });
    try {
      const snapshot = await fetchSubscription(fetchFn, { serverUrl, token });
      if (myEpoch !== epoch) return { ok: false, error: null };
      const aux = await loadAux(serverUrl, token);
      if (myEpoch !== epoch) return { ok: false, error: null };
      attachPlan(snapshot, aux.plans, aux);
      store.writeCache(snapshot);
      setState({
        phase: "ready",
        snapshot,
        cachedAt: now(),
        refreshing: false,
        error: null,
      });
      return { ok: true, snapshot };
    } catch (error) {
      // 已被更新的请求作废：不覆盖当前状态，也不停掉最新的转圈。
      if (myEpoch !== epoch) return { ok: false, error: null };
      const normalized =
        error instanceof SubscriptionError
          ? error
          : new SubscriptionError("network", error instanceof Error ? error.message : String(error));
      setState({
        phase: state.snapshot ? "ready" : "error",
        refreshing: false,
        error: normalized,
      });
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
    } catch (error) {
      const normalizedError =
        myEpoch !== epoch
          ? supersededError()
          : error instanceof SubscriptionError
            ? error
            : new SubscriptionError("network", error instanceof Error ? error.message : String(error));
      // 被退出登录或新登录作废时，不再写回状态。
      if (myEpoch === epoch) setState({ refreshing: false, error: normalizedError });
      throw normalizedError;
    } finally {
      connecting = false;
    }
    store.writeToken(cleanToken);
    const settings = store.writeSettings({ serverUrl: normalized });
    store.writeCache(snapshot);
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
    store.clearToken();
    store.clearCache();
    if (timer) {
      clearInterval(timer);
      timer = 0;
    }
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
    restartTimer();
    return next;
  }

  function start() {
    if (state.hasToken) void refresh({ silent: Boolean(state.snapshot) });
    restartTimer();
  }

  function dispose() {
    if (timer) clearInterval(timer);
    timer = 0;
    listeners.clear();
  }

  return { getState, subscribe, refresh, connect, clearToken, saveSettings, start, dispose };
}
