// 浮层视图：主视图（订阅余量）/ 登录视图 / 设置视图。
// 纯展示组件：只接收引擎状态与动作，不直接读 GM_* 或发请求。
import { h } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { normalizeServerUrl } from "../api.js";
import { ALERT_THRESHOLDS, MAX_REFRESH_SEC, MIN_REFRESH_SEC, REFRESH_OPTIONS } from "../constants.js";
import {
  formatClock,
  formatDuration,
  formatMoney,
  formatSlashDateTime,
  formatSlashDateTimeShort,
  formatTokens,
  fullNumber,
  quotaToAmount,
  remainingTone,
  resolveCurrency,
  windowKeyLabel,
} from "../format.js";
import { durationSuffixes } from "../i18n.js";
import { Icon } from "./icons.js";

function statusLabel(t, status) {
  const key = `status.${String(status || "").toLowerCase()}`;
  const label = t(key);
  return label === key ? String(status || "") : label;
}

function errorMessage(t, error) {
  if (!error) return "";
  if (error.code === "unauthorized") return t("error.unauthorized");
  if (error.code === "rate-limit") return t("error.rateLimit");
  if (error.code === "http") return t("error.http", { status: error.status });
  if (error.code === "api") return t("error.api", { message: error.message });
  if (error.code === "network") return t("error.network", { message: error.message });
  if (error.code === "invalid-url") return t("login.invalidUrl");
  if (error.code === "insecure-url") return t("error.insecureUrl");
  if (error.code === "missing-token") return t("login.required");
  return error.message || t("error.shape");
}

function QuotaBar({ value, mode }) {
  const used = Math.max(0, Math.min(1, value));
  // 条长口径跟随设置：默认显示已用，可切换为显示剩余。
  const shown = mode === "remaining" ? 1 - used : used;
  const percent = Math.max(0, Math.min(100, shown * 100));
  // 颜色始终按剩余档位：充足绿、偏紧橙、告急红。
  const tone = remainingTone(1 - used);
  return h(
    "div",
    {
      class: "sq-bar",
      role: "progressbar",
      "aria-valuemin": "0",
      "aria-valuemax": "100",
      "aria-valuenow": String(Math.round(percent)),
    },
    h("span", { class: `sq-bar-fill ${tone}`, style: { width: `${percent}%` } }),
  );
}

function PanelHeader({ t, title, onBack, onClose, children }) {
  return h(
    "header",
    { class: "sq-head" },
    onBack
      ? h(
          "button",
          {
            type: "button",
            class: "sq-icon-btn",
            title: t("panel.back"),
            "aria-label": t("panel.back"),
            onClick: onBack,
          },
          h(Icon, { name: "ChevronLeft", size: 15 }),
        )
      : h("span", { class: "sq-head-icon" }, h(Icon, { name: "PieChart", size: 15 })),
    h("span", { class: "sq-head-title" }, title),
    children,
    h(
      "button",
      {
        type: "button",
        class: "sq-icon-btn",
        title: t("panel.close"),
        "aria-label": t("panel.close"),
        onClick: onClose,
      },
      h(Icon, { name: "X", size: 15 }),
    ),
  );
}

function MainView({ t, state, actions }) {
  // 打开浮层期间每 30 秒重算一次预测剩余时长，倒计时不会停在刷新那一刻。
  const [, setClockTick] = useState(0);
  const [copied, setCopied] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [selectedId, setSelectedId] = useState("");
  const copyTimer = useRef(0);
  useEffect(() => {
    const id = window.setInterval(() => setClockTick((value) => value + 1), 30000);
    return () => window.clearInterval(id);
  }, []);
  useEffect(
    () => () => {
      if (copyTimer.current) window.clearTimeout(copyTimer.current);
    },
    [],
  );

  const { snapshot, error, refreshing, cachedAt } = state;
  const active = snapshot ? snapshot.active : null;
  const subscriptions = snapshot && Array.isArray(snapshot.subscriptions) ? snapshot.subscriptions : [];
  // 选中的订阅：找不到时回退到当前生效的那条；预测数据只属于生效订阅。
  // 缓存恢复后 subscriptions 里的副本与 active 已不是同一对象，副本上的预测可能是旧值，
  // 因此选中当前生效订阅时直接以 active 作为展示对象。
  const selected =
    (selectedId && subscriptions.find((item) => String(item.id) === String(selectedId))) || null;
  const shown =
    selected && active && String(selected.id) === String(active.id) ? active : selected || active;
  const shownIsActive = Boolean(active && shown && String(shown.id) === String(active.id));
  const plan = shown && shown.plan ? shown.plan : null;
  // 展示口径：TOKENS 直接显示原始额度；其余按 quota_per_unit 换算成站点币种。
  const quotaPerUnit =
    snapshot && typeof snapshot.quotaPerUnit === "number" && snapshot.quotaPerUnit > 0
      ? snapshot.quotaPerUnit
      : null;
  const displayType = String((snapshot && snapshot.quotaDisplayType) || "").trim().toUpperCase();
  const tokensMode = displayType === "TOKENS";
  const currency = resolveCurrency(displayType, plan ? plan.currency : "");
  // 换算比例未知时不输出金额，避免按错误除数展示。
  const amountsUnknown = !tokensMode && quotaPerUnit === null;
  // 时长文案跟随界面语言：英文用 h/m，中文用「小时 / 分钟」。
  const durationUnits = durationSuffixes(t);
  function amountText(quota) {
    if (tokensMode) return t("panel.tokens", { amount: fullNumber(quota) });
    const value = quotaToAmount(quota, quotaPerUnit);
    return value === null ? "—" : formatMoney(value, currency);
  }
  // 快照可能来自几小时前的缓存：剩余天数与过期判断按当前时间重算，不直接用解析时的结果。
  const nowSeconds = Math.floor(Date.now() / 1000);
  const secondsLeft = shown && shown.endTime > 0 ? shown.endTime - nowSeconds : 0;
  const daysLeft = secondsLeft > 0 ? Math.ceil(secondsLeft / 86400) : 0;
  const expired = Boolean(shown && shown.endTime > 0 && secondsLeft <= 0);
  const updated = formatClock(cachedAt);

  // 令牌失效：即使还能展示旧快照，也要给一条直达重新登录的提示。
  const authExpired = Boolean(error && error.code === "unauthorized");
  // 超过两个刷新周期没有成功更新时，底部标注数据可能已过期。
  const refreshMs = Math.max(30, Number(state.settings.refreshSec) || 300) * 1000;
  const stale = Boolean(state.hasToken && cachedAt > 0 && Date.now() - cachedAt > refreshMs * 2);
  // 订阅列表共用同一份计划表；缺失时退回订阅分组或计划号。
  const knownPlans = snapshot && Array.isArray(snapshot.plans) ? snapshot.plans : [];
  // 入口只统计可购计划；已购但已停用的计划仍保留在 knownPlans 供计划名与额度匹配。
  const planList = knownPlans.filter((item) => item.enabled !== false);
  const shownIndex = shown
    ? subscriptions.findIndex((item) => String(item.id) === String(shown.id))
    : -1;

  function planTitleOf(subscription) {
    const matched = knownPlans.find((item) => String(item.id) === String(subscription.planId));
    if (matched && matched.title) return matched.title;
    if (subscription.group) return subscription.group;
    return t("panel.planFallback", { id: subscription.planId || subscription.id || "-" });
  }

  // 余量最低的窗口：顶部提示与复制摘要都以它为准。
  function lowestRemainingWindow(target) {
    if (!target || !Array.isArray(target.windows)) return null;
    let lowest = null;
    for (const item of target.windows) {
      if (!item || typeof item.remainingPercent !== "number") continue;
      if (!lowest || item.remainingPercent < lowest.remainingPercent) lowest = item;
    }
    return lowest;
  }

  const lowestWindow = lowestRemainingWindow(active);
  // 提醒阈值跟随设置：normal 20%/10%，strict 30%/15%，off 时不显示提示。
  const alertThresholds = ALERT_THRESHOLDS[state.settings.alertLevel];
  // 低于阈值时常驻一条提示，配合入口的跨阈值脉冲。
  const lowQuotaAlert =
    lowestWindow && alertThresholds && lowestWindow.remainingPercent <= alertThresholds[0]
      ? h(
          "div",
          { class: "sq-alert is-warn" },
          h(Icon, { name: "AlertTriangle", size: 14 }),
          h(
            "span",
            null,
            t("panel.lowQuota", {
              window: windowKeyLabel(t, lowestWindow.key, durationUnits),
              percent: Math.round(lowestWindow.remainingPercent * 100),
            }),
          ),
        )
      : null;

  function authAlert() {
    if (!authExpired) return null;
    return h(
      "div",
      { class: "sq-alert" },
      h(Icon, { name: "AlertTriangle", size: 14 }),
      h("span", null, t("panel.authExpired")),
      h(
        "button",
        { type: "button", class: "sq-text-btn", onClick: () => actions.setView("login") },
        t("panel.relogin"),
      ),
    );
  }

  // 复制摘要：各窗口剩余百分比 + 第一个带重置时间的窗口，方便贴给别人。
  function summaryText() {
    if (!shown) return "";
    const parts = shown.windows
      .map((item) => {
        if (typeof item.remainingPercent !== "number") return "";
        return `${windowKeyLabel(t, item.key, durationUnits)} ${Math.round(item.remainingPercent * 100)}%`;
      })
      .filter(Boolean);
    const resetWindow = shown.windows.find(
      (item) => item.endTime > 0 && typeof item.remainingPercent === "number",
    );
    if (resetWindow) {
      parts.push(
        t("panel.summaryReset", {
          window: windowKeyLabel(t, resetWindow.key, durationUnits),
          time: formatSlashDateTime(resetWindow.endTime),
        }),
      );
    }
    return parts.join(" · ");
  }

  async function copySummary() {
    const text = summaryText();
    if (!text) return;
    const ok = await actions.copySummary(text);
    if (!ok) return;
    setCopied(true);
    if (copyTimer.current) window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopied(false), 1600);
  }

  if (!snapshot) {
    return h(
      "div",
      { class: "sq-body" },
      refreshing
        ? h(
            "div",
            { class: "sq-placeholder" },
            h(Icon, { name: "RefreshCw", size: 16, className: "sq-spin" }),
            h("span", null, t("panel.loading")),
          )
        : h(
            "div",
            { class: "sq-error" },
            h(Icon, { name: "AlertTriangle", size: 15 }),
            h(
              "span",
              null,
              error ? errorMessage(t, error) : state.hasToken ? t("panel.empty") : t("panel.signedOut"),
            ),
            state.hasToken && !authExpired
              ? h(
                  "button",
                  { type: "button", class: "sq-text-btn", onClick: () => void actions.refresh() },
                  t("panel.refresh"),
                )
              : h(
                  "button",
                  { type: "button", class: "sq-text-btn", onClick: () => actions.setView("login") },
                  authExpired ? t("panel.relogin") : t("login.title"),
                ),
          ),
    );
  }

  if (!shown) {
    return h(
      "div",
      { class: "sq-body" },
      authAlert(),
      h(
        "div",
        { class: "sq-placeholder" },
        h(Icon, { name: "ShieldCheck", size: 16 }),
        h("span", null, t("panel.empty")),
      ),
      h(
        "div",
        { class: "sq-foot" },
        h("span", null, updated ? t("panel.updated", { time: updated }) : ""),
      ),
    );
  }

  const planTitle =
    (plan && plan.title) || shown.group || t("panel.planFallback", { id: shown.planId || shown.id || "-" });
  const totalUsedText = amountText(shown.used);
  // 当前订阅有效期内的本机 token 累计：只对生效订阅展示，切换查看其它订阅时不借用。
  const activeLocalTotal =
    shownIsActive && shown.localTokens && shown.localTokens.ok ? shown.localTokens : null;
  const totalTokenText = activeLocalTotal
    ? t("panel.totalTokens", { tokens: formatTokens(activeLocalTotal.used) })
    : "";
  // 本机 token 无法给出时按原因提示；no-window 只表示窗口区间缺失，不单独提示。
  const localTokensHint = shownIsActive
    ? localTokensHintKey(String(snapshot.localTokensError || ""))
    : "";
  // 到期前一周内给出续费引导：只跳转站点，不做任何写操作。
  const renewSoon = Boolean(shown.endTime > 0 && secondsLeft <= 7 * 86400);
  // 只有拿到剩余百分比才有可复制的摘要内容。
  const canCopySummary = shown.windows.some((item) => typeof item.remainingPercent === "number");

  return h(
    "div",
    { class: "sq-body" },
    authExpired ? authAlert() : lowQuotaAlert,
    h(
      "section",
      { class: `sq-hero${expired ? " is-expired" : ""}` },
      h(
        "div",
        { class: "sq-hero-head" },
        h("span", { class: "sq-dot", "aria-hidden": "true" }),
        h("strong", { class: "sq-plan" }, planTitle),
        h("span", { class: "sq-sub-id" }, `· ${t("panel.subscriptionId", { id: shown.id })}`),
        h("span", { class: "sq-badge" }, statusLabel(t, shown.status)),
        shown.endTime > 0
          ? h(
              "span",
              { class: "sq-days-left" },
              daysLeft > 0 ? t("panel.daysLeft", { days: daysLeft }) : t("panel.expired"),
            )
          : null,
      ),
      shown.endTime > 0
        ? h(
            "div",
            { class: "sq-period" },
            h(Icon, { name: "Clock", size: 12 }),
            h("span", null, t("panel.until", { time: formatSlashDateTime(shown.endTime) })),
          )
        : null,
    ),
    renewSoon
      ? h(
          "div",
          { class: `sq-renew${expired ? " is-expired" : ""}` },
          h(Icon, { name: "ExternalLink", size: 12 }),
          h(
            "span",
            null,
            expired ? t("panel.expiredHint") : t("panel.renewHint", { days: daysLeft }),
          ),
          h(
            "button",
            { type: "button", class: "sq-text-btn", onClick: () => actions.openSite() },
            t("panel.openSite"),
          ),
        )
      : null,
    subscriptions.length > 1
      ? h(
          "div",
          { class: "sq-sub-switch" },
          h(
            "button",
            {
              type: "button",
              class: "sq-sub-switch-btn",
              "aria-expanded": pickerOpen ? "true" : "false",
              onClick: () => setPickerOpen((value) => !value),
            },
            h(Icon, { name: "Layers", size: 13 }),
            h(
              "span",
              null,
              t("panel.switchSub", { current: shownIndex + 1, total: subscriptions.length }),
            ),
            h(Icon, { name: pickerOpen ? "ChevronUp" : "ChevronDown", size: 13 }),
          ),
          pickerOpen
            ? h(
                "div",
                { class: "sq-sub-list" },
                subscriptions.map((item, index) =>
                  h(
                    "button",
                    {
                      type: "button",
                      key: `${String(item.id) || "sub"}-${index}`,
                      class: `sq-sub-item${String(item.id) === String(shown.id) ? " is-current" : ""}`,
                      onClick: () => {
                        setSelectedId(String(item.id));
                        setPickerOpen(false);
                      },
                    },
                    h(
                      "span",
                      { class: "sq-sub-item-head" },
                      h("span", { class: "sq-sub-item-plan" }, planTitleOf(item)),
                      active && String(item.id) === String(active.id)
                        ? h("span", { class: "sq-sub-item-tag" }, t("panel.currentPlan"))
                        : null,
                      h("span", { class: "sq-sub-item-status" }, statusLabel(t, item.status)),
                    ),
                    item.endTime > 0
                      ? h(
                          "span",
                          { class: "sq-sub-item-meta" },
                          t("panel.otherPeriod", {
                            start: formatSlashDateTime(item.startTime) || "—",
                            end: formatSlashDateTime(item.endTime),
                          }),
                        )
                      : null,
                    h(
                      "span",
                      { class: "sq-sub-item-meta" },
                      t("panel.otherUsed", { amount: amountText(item.used) }),
                    ),
                  ),
                ),
              )
            : null,
        )
      : null,
    h(
      "section",
      { class: "sq-windows" },
      shown.windows.length === 0
        ? h("p", { class: "sq-muted" }, t("panel.windowNone"))
        : shown.windows.map((item) => {
            const usedText = amountText(item.used);
            const limitText = item.limit > 0 ? amountText(item.limit) : "";
            const remaining = item.remainingPercent === null ? null : Math.round(item.remainingPercent * 100);
            // 预测只对当前生效订阅有意义：其它订阅没有采样历史。
            const forecast = shownIsActive ? item.forecast || null : null;
            // 用当前时间重算剩余时长：浮层停留时倒计时也会走。
            const currentMs = Date.now();
            const resetDuration =
              item.endTime > 0 ? formatDuration(item.endTime * 1000 - currentMs, durationUnits) : "";
            let forecastNode = null;
            let forecastMeta = null;
            // 窗口内 token：只在当前生效订阅上展示；其它订阅没有 usage 口径。
            const localTokens =
              shownIsActive && item.localTokens && item.localTokens.ok ? item.localTokens : null;
            if (forecast) {
              if (forecast.exhausted) {
                forecastNode = h("div", { class: "sq-window-forecast is-low" }, t("panel.forecastExhausted"));
              } else if (typeof forecast.exhaustAt === "number" && forecast.exhaustAt > currentMs) {
                const duration = formatDuration(forecast.exhaustAt - currentMs, durationUnits);
                const time = formatSlashDateTimeShort(forecast.exhaustAt / 1000);
                if (duration && time) {
                  if (forecast.beforeReset) {
                    forecastNode = h(
                      "div",
                      { class: "sq-window-forecast is-warn" },
                      t("panel.forecastExhaust", { time, duration }),
                    );
                  } else if (forecast.resetKnown) {
                    forecastNode = h("div", { class: "sq-window-forecast is-safe" }, t("panel.forecastSafe"));
                  } else {
                    forecastNode = h(
                      "div",
                      { class: "sq-window-forecast" },
                      t("panel.forecastGeneric", { time }),
                    );
                  }
                }
              }
              if (
                forecastNode &&
                !amountsUnknown &&
                typeof forecast.ratePerHour === "number" &&
                forecast.ratePerHour > 0
              ) {
                forecastMeta = h(
                  "div",
                  { class: "sq-window-forecast-meta" },
                  t("panel.forecastMeta", {
                    amount: amountText(forecast.ratePerHour),
                    count: forecast.samples || 0,
                  }),
                );
              }
            }
            return h(
              "div",
              { class: "sq-window", key: `${item.key}-${item.startTime}` },
              h(
                "div",
                { class: "sq-window-head" },
                h("span", { class: "sq-window-name" }, windowKeyLabel(t, item.key, durationUnits)),
                h(
                  "span",
                  { class: "sq-window-amount" },
                  item.limit > 0 ? `${usedText}/${limitText}` : usedText,
                  // 窗口内本机 token 与金额同排，弱化颜色但不再单独占一行。
                  localTokens
                    ? h(
                        "span",
                        { class: "sq-window-tokens" },
                        ` · ${t("panel.windowTokens", { tokens: formatTokens(localTokens.used) })}`,
                      )
                    : null,
                ),
                remaining === null
                  ? null
                  : h(
                      "span",
                      { class: `sq-window-remaining ${remainingTone(item.remainingPercent)}` },
                      t("panel.remainingPercent", { percent: remaining }),
                    ),
              ),
              item.endTime > 0
                ? h(
                    "div",
                    { class: "sq-window-reset" },
                    resetDuration
                      ? t("panel.nextResetIn", {
                          time: formatSlashDateTime(item.endTime),
                          duration: resetDuration,
                        })
                      : t("panel.nextReset", { time: formatSlashDateTime(item.endTime) }),
                  )
                : null,
              forecastNode,
              forecastMeta,
              item.percentUsed === null
                ? null
                : h(QuotaBar, { value: item.percentUsed, mode: state.settings.barMode }),
            );
          }),
    ),
    planList.length > 0 || (shown.windows.length > 0 && canCopySummary)
      ? h(
          "div",
          { class: "sq-actions-row" },
          planList.length > 0
            ? h(
                "button",
                { type: "button", class: "sq-text-btn", onClick: () => actions.setView("plans") },
                t("panel.viewPlans", { count: planList.length }),
              )
            : null,
          shown.windows.length > 0 && canCopySummary
            ? h(
                "button",
                { type: "button", class: "sq-text-btn", onClick: () => void copySummary() },
                copied ? t("panel.copied") : t("panel.copySummary"),
              )
            : null,
        )
      : null,
    amountsUnknown ? h("p", { class: "sq-hint" }, t("panel.rateUnknown")) : null,
    // 本机 token 一列无法给出时按原因提示：未授权、宿主不支持、读取失败含义不同。
    localTokensHint ? h("p", { class: "sq-hint" }, t(localTokensHint)) : null,
    error ? h("p", { class: "sq-inline-error" }, errorMessage(t, error)) : null,
    h(
      "footer",
      { class: "sq-foot" },
      h("span", null, updated ? t("panel.updated", { time: updated }) : ""),
      stale ? h("span", { class: "sq-foot-warn" }, t("panel.stale")) : null,
      h(
        "span",
        { class: "sq-foot-tag" },
        t("panel.totalUsed", { amount: totalUsedText }),
        totalTokenText ? h("span", { class: "sq-foot-tokens" }, ` · ${totalTokenText}`) : "",
      ),
    ),
  );
}

// 所有套餐：展示 /api/subscription/plans 返回的全部可购买计划，与已购订阅无关。
function PlansView({ t, state }) {
  const snapshot = state.snapshot;
  const plans =
    snapshot && Array.isArray(snapshot.plans)
      ? snapshot.plans.filter((item) => item.enabled !== false)
      : [];
  const activePlanId = snapshot && snapshot.active ? String(snapshot.active.planId) : "";
  // 自定义窗口的时长单位跟随界面语言。
  const durationUnits = durationSuffixes(t);
  const [openId, setOpenId] = useState(plans[0] ? String(plans[0].id) : "");
  const quotaPerUnit =
    snapshot && typeof snapshot.quotaPerUnit === "number" && snapshot.quotaPerUnit > 0
      ? snapshot.quotaPerUnit
      : null;
  const displayType = String((snapshot && snapshot.quotaDisplayType) || "").trim().toUpperCase();
  const tokensMode = displayType === "TOKENS";

  function limitText(plan, quota) {
    if (tokensMode) return t("panel.tokens", { amount: fullNumber(quota) });
    const value = quotaToAmount(quota, quotaPerUnit);
    return value === null ? "—" : formatMoney(value, resolveCurrency(displayType, plan.currency));
  }

  function limitNode(plan, item, index) {
    const key = item.period === "custom" ? `custom:${item.customSeconds}` : item.period;
    return h(
      "span",
      { class: "sq-plan-limit", key: `${key}-${index}` },
      h("span", { class: "sq-plan-limit-name" }, windowKeyLabel(t, key, durationUnits)),
      h("span", { class: "sq-plan-limit-value" }, limitText(plan, item.amount)),
    );
  }

  if (plans.length === 0) {
    return h("div", { class: "sq-body" }, h("p", { class: "sq-muted" }, t("plans.empty")));
  }

  return h(
    "div",
    { class: "sq-body sq-plan-list" },
    plans.map((plan) => {
      const id = String(plan.id);
      const isCurrent = id === activePlanId;
      const open = id === openId;
      const soldOut = plan.stockTotal > 0 && plan.stockSold >= plan.stockTotal;
      // 价格缺失或为 0 时显示「—」，避免被误读成免费；币种与额度共用同一套兜底。
      const priceCurrency = resolveCurrency(displayType, plan.currency);
      const priceText = plan.priceAmount > 0 ? formatMoney(plan.priceAmount, priceCurrency) : "—";
      return h(
        "div",
        { class: `sq-plan-item${open ? " is-open" : ""}`, key: id },
        h(
          "button",
          {
            type: "button",
            class: "sq-plan-item-head",
            "aria-expanded": open ? "true" : "false",
            onClick: () => setOpenId(open ? "" : id),
          },
          h("span", { class: "sq-plan-item-title" }, plan.title || t("panel.planFallback", { id })),
          isCurrent ? h("span", { class: "sq-plan-item-tag" }, t("plans.current")) : null,
          soldOut ? h("span", { class: "sq-plan-item-sold" }, t("plans.soldOut")) : null,
          h("span", { class: "sq-plan-item-price" }, priceText),
          h(Icon, { name: open ? "ChevronUp" : "ChevronDown", size: 12 }),
        ),
        plan.subtitle ? h("p", { class: "sq-plan-item-subtitle" }, plan.subtitle) : null,
        open
          ? h(
              "div",
              { class: "sq-plan-item-limits" },
              (plan.quotaLimits || []).map((item, index) => limitNode(plan, item, index)),
            )
          : null,
      );
    }),
  );
}

function LoginView({ t, state, actions }) {
  const [token, setToken] = useState("");
  const [serverUrl, setServerUrl] = useState(state.settings.serverUrl);
  const [showToken, setShowToken] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [webCopied, setWebCopied] = useState(false);
  const [formError, setFormError] = useState("");
  const inputRef = useRef(null);
  const clearTimer = useRef(0);
  const copyTimer = useRef(0);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // 卸载时清掉二次确认与复制提示的计时器。
  useEffect(
    () => () => {
      if (clearTimer.current) window.clearTimeout(clearTimer.current);
      if (copyTimer.current) window.clearTimeout(copyTimer.current);
    },
    [],
  );

  function webLoginUrl() {
    try {
      return `${normalizeServerUrl(serverUrl)}/profile`;
    } catch {
      return "";
    }
  }

  // 主窗口的 window.open 由宿主转交系统浏览器（setWindowOpenHandler → shell.openExternal），
  // 返回值可能是 null，不能据此判断失败；打不开时用「复制链接」兜底。
  function openWebLogin() {
    const url = webLoginUrl();
    if (!url) {
      setFormError(t("login.invalidUrl"));
      return;
    }
    setFormError("");
    try {
      window.open(url, "_blank", "noopener,noreferrer");
    } catch {
      setFormError(t("login.openFailed"));
    }
  }

  async function copyWebLogin() {
    const url = webLoginUrl();
    if (!url) {
      setFormError(t("login.invalidUrl"));
      return;
    }
    try {
      if (typeof GM_setClipboard === "function") GM_setClipboard(url);
      else await navigator.clipboard.writeText(url);
      setFormError("");
      setWebCopied(true);
      if (copyTimer.current) window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setWebCopied(false), 1800);
    } catch {
      setFormError(t("login.copyFailed"));
    }
  }

  async function submit(event) {
    event.preventDefault();
    if (busy) return;
    if (!token.trim()) {
      setFormError(t("login.required"));
      return;
    }
    setBusy(true);
    setFormError("");
    try {
      await actions.connect({ token: token.trim(), serverUrl });
      actions.setView("main");
    } catch (error) {
      // 登录被退出登录或新登录作废时静默结束，不当作登录失败展示。
      if (error && error.code === "superseded") return;
      setFormError(errorMessage(t, error));
    } finally {
      setBusy(false);
    }
  }

  // 不用 window.confirm：Electron 渲染层的同步对话框在不同宿主版本行为不一致，
  // 改成按钮二次点击确认，4 秒未确认自动复位。
  function signOut() {
    if (!confirmClear) {
      setConfirmClear(true);
      if (clearTimer.current) window.clearTimeout(clearTimer.current);
      clearTimer.current = window.setTimeout(() => setConfirmClear(false), 4000);
      return;
    }
    if (clearTimer.current) window.clearTimeout(clearTimer.current);
    clearTimer.current = 0;
    setConfirmClear(false);
    actions.clearToken();
    setToken("");
    setFormError("");
  }

  return h(
    "form",
    { class: "sq-body sq-form", onSubmit: submit },
    h(
      "div",
      { class: "sq-web-actions" },
      h(
        "button",
        { type: "button", class: "sq-btn sq-btn-primary", onClick: openWebLogin },
        h(Icon, { name: "ExternalLink", size: 14 }),
        h("span", null, t("login.webLogin")),
      ),
      h(
        "button",
        { type: "button", class: "sq-btn sq-btn-secondary", onClick: () => void copyWebLogin() },
        h(Icon, { name: "Copy", size: 14 }),
        h("span", null, webCopied ? t("login.copied") : t("login.copyLink")),
      ),
    ),
    h("p", { class: "sq-hint" }, t("login.webLoginHint")),
    h("div", { class: "sq-sep" }, h("span", null, t("login.orManual"))),
    h("p", { class: "sq-hint" }, t("login.hint")),
    h(
      "label",
      { class: "sq-field" },
      h("span", null, t("login.token")),
      h(
        "div",
        { class: "sq-input-wrap" },
        h("input", {
          ref: inputRef,
          type: showToken ? "text" : "password",
          value: token,
          placeholder: t("login.tokenPlaceholder"),
          autocomplete: "off",
          spellcheck: false,
          onInput: (event) => setToken(event.currentTarget.value),
        }),
        h(
          "button",
          {
            type: "button",
            class: "sq-input-btn",
            title: showToken ? t("login.hide") : t("login.show"),
            "aria-label": showToken ? t("login.hide") : t("login.show"),
            onClick: () => setShowToken((value) => !value),
          },
          h(Icon, { name: showToken ? "EyeOff" : "Eye", size: 14 }),
        ),
      ),
    ),
    h(
      "label",
      { class: "sq-field" },
      h("span", null, t("login.server")),
      h("input", {
        type: "text",
        value: serverUrl,
        spellcheck: false,
        onInput: (event) => setServerUrl(event.currentTarget.value),
      }),
    ),
    formError ? h("p", { class: "sq-inline-error" }, formError) : null,
    h(
      "div",
      { class: "sq-form-actions" },
      state.hasToken
        ? h(
            "button",
            { type: "button", class: "sq-btn sq-btn-secondary", onClick: signOut, disabled: busy },
            h(Icon, { name: "LogOut", size: 14 }),
            h("span", null, confirmClear ? t("login.clearConfirmShort") : t("login.clear")),
          )
        : null,
      h(
        "button",
        { type: "submit", class: "sq-btn sq-btn-primary", disabled: busy },
        h(Icon, { name: busy ? "RefreshCw" : "LogIn", size: 14, className: busy ? "sq-spin" : "" }),
        h("span", null, busy ? t("login.verifying") : t("login.submit")),
      ),
    ),
  );
}

// 档案名列表：支持中英文逗号 / 分号分隔，去空、去重，保持输入顺序。
function splitProfiles(text) {
  const seen = new Set();
  const result = [];
  for (const part of String(text || "").split(/[,;，；]+/)) {
    const name = part.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    result.push(name);
  }
  return result;
}

// 本机 token 失败原因 → 提示文案：no-window 只表示窗口区间缺失，不提示。
function localTokensHintKey(reason) {
  if (reason === "privacy-declaration-missing" || reason === "withheld") return "panel.localTokensDenied";
  if (reason === "host-missing" || reason === "shape") return "panel.localTokensUnsupported";
  if (
    reason === "request-failed" ||
    reason === "timeout" ||
    reason === "no-summary" ||
    reason === "missing"
  ) {
    return "panel.localTokensFailed";
  }
  return "";
}

function SettingsView({ t, state, actions }) {
  const [serverUrl, setServerUrl] = useState(state.settings.serverUrl);
  const [refreshSec, setRefreshSec] = useState(state.settings.refreshSec);
  // 非预设值属于自定义间隔：回填到输入框，重进设置页时仍能看出当前间隔。
  const [customSec, setCustomSec] = useState(() =>
    REFRESH_OPTIONS.includes(state.settings.refreshSec) ? "" : String(state.settings.refreshSec),
  );
  const [autoRefresh, setAutoRefresh] = useState(state.settings.autoRefresh);
  const [alertLevel, setAlertLevel] = useState(state.settings.alertLevel);
  const [barMode, setBarMode] = useState(state.settings.barMode);
  const [profilesText, setProfilesText] = useState(() =>
    (state.settings.usageProfiles || []).join(", "),
  );
  const [customProfile, setCustomProfile] = useState("");
  // 引擎同步档案列表后（例如删掉了某个档案）把输入框回填成最新选择。
  useEffect(() => {
    setProfilesText((state.settings.usageProfiles || []).join(", "));
  }, [state.settings.usageProfiles]);
  const [formError, setFormError] = useState("");
  const [saved, setSaved] = useState(false);
  const [relogin, setRelogin] = useState(false);
  // 档案候选项来自 apiProfiles 域（当前存在的档案）；已选中的也显示，便于取消。
  const knownProfiles = state.usageProfileNames || [];
  const profileOptions = Array.from(new Set([...knownProfiles, ...splitProfiles(profilesText)]));
  const selectedProfiles = splitProfiles(profilesText);
  // 已保存但不在当前候选里的档案名：可能已改名或删除，标记出来由用户确认后移除。
  const missingProfiles =
    knownProfiles.length > 0
      ? selectedProfiles.filter((name) => !knownProfiles.includes(name))
      : [];
  const options = useMemo(() => {
    const values = new Set([...REFRESH_OPTIONS, state.settings.refreshSec]);
    return Array.from(values).sort((a, b) => a - b);
  }, [state.settings.refreshSec]);

  function toggleProfile(name) {
    const next = selectedProfiles.includes(name)
      ? selectedProfiles.filter((item) => item !== name)
      : [...selectedProfiles, name];
    setProfilesText(next.join(", "));
  }

  // 只改本地输入，仍需用户点「保存」才落盘：后台刷新不再改写过滤条件。
  function removeMissingProfiles() {
    setProfilesText(
      selectedProfiles.filter((name) => !missingProfiles.includes(name)).join(", "),
    );
  }

  // 候选项里没有的档案名可以手动补充，提交时与下拉选择合并成同一个数组。
  function addCustomProfile() {
    const name = customProfile.trim();
    if (!name) return;
    const next = selectedProfiles.includes(name) ? selectedProfiles : [...selectedProfiles, name];
    setProfilesText(next.join(", "));
    setCustomProfile("");
  }

  function submit(event) {
    event.preventDefault();
    let normalized;
    try {
      normalized = normalizeServerUrl(serverUrl);
    } catch {
      setFormError(t("login.invalidUrl"));
      return;
    }
    // 自定义间隔优先；留空时沿用下拉选项。
    let nextRefresh = refreshSec;
    if (customSec.trim()) {
      const parsed = Number(customSec);
      if (!Number.isFinite(parsed) || parsed < MIN_REFRESH_SEC || parsed > MAX_REFRESH_SEC) {
        setFormError(t("settings.invalidRefresh", { min: MIN_REFRESH_SEC, max: MAX_REFRESH_SEC }));
        return;
      }
      nextRefresh = Math.round(parsed);
    }
    setFormError("");
    // 地址变更会清空本机 token：保存后直接提示需要重新登录。
    const tokenWillClear = state.hasToken && normalized !== state.settings.serverUrl;
    actions.saveSettings({
      serverUrl: normalized,
      refreshSec: nextRefresh,
      autoRefresh,
      alertLevel,
      barMode,
      usageProfiles: splitProfiles(profilesText),
    });
    // 表单状态与生效值对齐：下拉回显新间隔，自定义框按是否预设值填充或清空。
    setRefreshSec(nextRefresh);
    setCustomSec(REFRESH_OPTIONS.includes(nextRefresh) ? "" : String(nextRefresh));
    setProfilesText(splitProfiles(profilesText).join(", "));
    setSaved(true);
    setRelogin(tokenWillClear);
    window.setTimeout(() => {
      setSaved(false);
      setRelogin(false);
    }, 1800);
  }

  return h(
    "form",
    { class: "sq-body sq-form", onSubmit: submit },
    h(
      "label",
      { class: "sq-field" },
      h("span", null, t("settings.server")),
      h("input", {
        type: "text",
        value: serverUrl,
        spellcheck: false,
        onInput: (event) => setServerUrl(event.currentTarget.value),
      }),
    ),
    h(
      "label",
      { class: "sq-check" },
      h("input", {
        type: "checkbox",
        checked: autoRefresh,
        onChange: (event) => setAutoRefresh(event.currentTarget.checked),
      }),
      h("span", null, t("settings.autoRefresh")),
    ),
    h(
      "label",
      { class: "sq-field" },
      h("span", null, t("settings.refresh")),
      h(
        "select",
        {
          value: String(refreshSec),
          disabled: !autoRefresh,
          onChange: (event) => {
            setRefreshSec(Number(event.currentTarget.value));
            // 改选预设即视为放弃自定义间隔：否则 submit 里旧的自定义秒数仍会覆盖下拉值。
            setCustomSec("");
          },
        },
        options.map((value) =>
          h("option", { value: String(value), key: value }, t("settings.refreshValue", { sec: value })),
        ),
      ),
    ),
    h(
      "label",
      { class: "sq-field" },
      h("span", null, t("settings.customRefresh")),
      h("input", {
        type: "number",
        min: String(MIN_REFRESH_SEC),
        max: String(MAX_REFRESH_SEC),
        step: "30",
        value: customSec,
        placeholder: t("settings.customRefreshPlaceholder"),
        disabled: !autoRefresh,
        onInput: (event) => setCustomSec(event.currentTarget.value),
      }),
    ),
    h(
      "label",
      { class: "sq-field" },
      h("span", null, t("settings.alertLevel")),
      h(
        "select",
        {
          value: alertLevel,
          onChange: (event) => setAlertLevel(event.currentTarget.value),
        },
        h("option", { value: "normal" }, t("settings.alertNormal")),
        h("option", { value: "strict" }, t("settings.alertStrict")),
        h("option", { value: "off" }, t("settings.alertOff")),
      ),
    ),
    h(
      "label",
      { class: "sq-field" },
      h("span", null, t("settings.barMode")),
      h(
        "select",
        {
          value: barMode,
          onChange: (event) => setBarMode(event.currentTarget.value),
        },
        h("option", { value: "used" }, t("settings.barUsed")),
        h("option", { value: "remaining" }, t("settings.barRemaining")),
      ),
    ),
    h("p", { class: "sq-hint" }, t("settings.barHint")),
    h(
      "div",
      { class: "sq-field" },
      h("span", null, t("settings.usageProfiles")),
      h(
        "details",
        { class: "sq-multiselect" },
        h(
          "summary",
          { class: "sq-select-trigger" },
          h(
            "span",
            { class: "sq-select-value" },
            selectedProfiles.length
              ? selectedProfiles.join("、")
              : t("settings.usageProfilesAll"),
          ),
          h(Icon, { name: "ChevronDown", size: 13, className: "sq-select-chevron" }),
        ),
        h(
          "div",
          { class: "sq-select-menu" },
          profileOptions.length > 0
            ? profileOptions.map((name) => {
                const missing = missingProfiles.includes(name);
                return h(
                  "label",
                  { class: `sq-select-option${missing ? " is-missing" : ""}`, key: name },
                  h("input", {
                    type: "checkbox",
                    checked: selectedProfiles.includes(name),
                    onChange: () => toggleProfile(name),
                  }),
                  h(
                    "span",
                    { title: name },
                    missing ? `${name} · ${t("settings.usageProfilesMissing")}` : name,
                  ),
                );
              })
            : h("p", { class: "sq-select-empty" }, t("settings.usageProfilesEmpty")),
          missingProfiles.length > 0
            ? h(
                "div",
                { class: "sq-select-missing" },
                h("p", { class: "sq-hint" }, t("settings.usageProfilesMissingHint")),
                h(
                  "button",
                  { type: "button", class: "sq-text-btn", onClick: removeMissingProfiles },
                  t("settings.usageProfilesRemoveMissing", { count: missingProfiles.length }),
                ),
              )
            : null,
          h(
            "div",
            { class: "sq-select-custom" },
            h("input", {
              type: "text",
              value: customProfile,
              spellcheck: false,
              placeholder: t("settings.usageProfilesCustomPlaceholder"),
              onInput: (event) => setCustomProfile(event.currentTarget.value),
              onKeyDown: (event) => {
                if (event.key !== "Enter") return;
                event.preventDefault();
                addCustomProfile();
              },
            }),
            h(
              "button",
              { type: "button", class: "sq-select-add", onClick: addCustomProfile },
              t("settings.usageProfilesAdd"),
            ),
          ),
        ),
      ),
    ),
    h("p", { class: "sq-hint" }, t("settings.usageProfilesHint")),
    h("p", { class: "sq-hint" }, t("settings.localTokensHint")),
    h("p", { class: "sq-hint" }, t("settings.urgentHint")),
    h("p", { class: "sq-hint" }, state.hasToken ? t("settings.serverChangeHint") : t("settings.mock")),
    formError ? h("p", { class: "sq-inline-error" }, formError) : null,
    h(
      "div",
      { class: "sq-form-actions" },
      saved
        ? h("span", { class: "sq-saved" }, relogin ? t("settings.savedRelogin") : t("settings.saved"))
        : null,
      h(
        "button",
        { type: "submit", class: "sq-btn sq-btn-primary" },
        h(Icon, { name: "Check", size: 14 }),
        h("span", null, t("settings.save")),
      ),
    ),
  );
}

export default function Panel({ t, state, view, actions, pinned, onTogglePin }) {
  const title =
    view === "login"
      ? t("login.title")
      : view === "settings"
        ? t("settings.title")
        : view === "plans"
          ? t("plans.title")
          : t("panel.title");
  const back = view === "main" ? null : () => actions.setView("main");
  return h(
    "div",
    { class: "sq-panel", role: "dialog", "aria-label": title },
    h(
      PanelHeader,
      { t, title, onBack: back, onClose: actions.close },
      view === "main"
        ? [
            h(
              "button",
              {
                type: "button",
                class: `sq-icon-btn${pinned ? " is-active" : ""}`,
                key: "pin",
                title: pinned ? t("panel.unpin") : t("panel.pin"),
                "aria-label": pinned ? t("panel.unpin") : t("panel.pin"),
                "aria-pressed": pinned ? "true" : "false",
                onClick: onTogglePin,
              },
              h(Icon, { name: pinned ? "PinOff" : "Pin", size: 15 }),
            ),
            h(
              "button",
              {
                type: "button",
                class: "sq-icon-btn",
                key: "refresh",
                title: t("panel.refresh"),
                "aria-label": t("panel.refresh"),
                onClick: () => void actions.refresh(),
              },
              h(Icon, {
                name: "RefreshCw",
                size: 15,
                className: state.refreshing ? "sq-spin" : "",
              }),
            ),
            h(
              "button",
              {
                type: "button",
                class: "sq-icon-btn",
                key: "settings",
                title: t("panel.settings"),
                "aria-label": t("panel.settings"),
                onClick: () => actions.setView("settings"),
              },
              h(Icon, { name: "Settings", size: 15 }),
            ),
            h(
              "button",
              {
                type: "button",
                class: "sq-icon-btn",
                key: "login",
                title: state.hasToken ? t("login.clear") : t("login.title"),
                "aria-label": state.hasToken ? t("login.clear") : t("login.title"),
                onClick: () => actions.setView("login"),
              },
              h(Icon, { name: "LogIn", size: 15 }),
            ),
          ]
        : [],
    ),
    view === "login"
      ? h(LoginView, { t, state, actions })
      : view === "settings"
        ? h(SettingsView, { t, state, actions })
        : view === "plans"
          ? h(PlansView, { t, state })
          : h(MainView, { t, state, actions }),
  );
}
