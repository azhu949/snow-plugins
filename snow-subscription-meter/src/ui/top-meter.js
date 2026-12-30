// 顶栏余量控件：钉住后显示在宿主「检查点时间轴」左侧，点击即刷新。
// 纯展示组件：数据来自引擎状态，刷新动作与悬停卡片的显隐由脚本层注入。
import { h } from "preact";
import {
  formatDuration,
  formatPercent,
  formatSlashDateTime,
  formatSlashDateTimeShort,
  parseWindowKey,
  remainingTone,
  toNumber,
} from "../format.js";
import { durationSuffixes } from "../i18n.js";
import { formatPeakMoment, peakStateAt } from "../peak.js";
import { Icon } from "./icons.js";

const SHORT_WINDOW_KEYS = {
  weekly: "window.short.weekly",
  daily: "window.short.daily",
  hourly: "window.short.hourly",
  monthly: "window.short.monthly",
};

// 自定义窗口的紧凑写法：18000 秒 → 5h，7 天 → 7d。
function shortSpan(seconds) {
  const total = toNumber(seconds);
  if (total <= 0) return "";
  if (total < 3600) return `${Math.round(total / 60)}m`;
  if (total < 86400) {
    const hours = total / 3600;
    return `${Number.isInteger(hours) ? hours : hours.toFixed(1)}h`;
  }
  const days = total / 86400;
  return `${Number.isInteger(days) ? days : days.toFixed(1)}d`;
}

function shortWindowLabel(t, key) {
  const parsed = parseWindowKey(key);
  if (parsed.kind === "custom") return shortSpan(parsed.seconds) || parsed.raw || t("window.unknown");
  if (parsed.kind === "other") return parsed.raw || t("window.unknown");
  return t(SHORT_WINDOW_KEYS[parsed.kind]);
}

// 窗口按周期从短到长排列：5 小时窗口排在周窗口之前；未知周期排最后。
function windowRank(key) {
  const seconds = parseWindowKey(key).seconds;
  return seconds > 0 ? seconds : Number.MAX_SAFE_INTEGER;
}

function usableWindows(active) {
  if (!active || !Array.isArray(active.windows)) return [];
  return active.windows
    .filter((item) => item && typeof item.remainingPercent === "number")
    .sort((a, b) => windowRank(a.key) - windowRank(b.key));
}

// 各窗口余量节点：按钮与悬停卡片共用，顺序与配色保持一致。
function windowNodes(t, windows) {
  const nodes = [];
  windows.forEach((item, index) => {
    if (index > 0) nodes.push(h("span", { class: "sq-top-meter-sep", key: `sep-${index}` }, "·"));
    const remaining = Math.max(0, Math.min(1, item.remainingPercent));
    // 余量分三档着色：充足绿、偏紧橙、告急红。
    const tone = remainingTone(remaining);
    nodes.push(
      h(
        "span",
        { class: "sq-top-meter-item", key: `${item.key}-${item.startTime}` },
        h("span", { class: "sq-top-meter-name" }, shortWindowLabel(t, item.key)),
        h("span", { class: `sq-top-meter-value ${tone}` }, formatPercent(remaining)),
      ),
    );
  });
  return nodes;
}

// 无可用窗口时的单行状态文案；有窗口时返回空串，位置留给余量节点。
function statusText(t, state, windows) {
  if (!state.hasToken) return t("pin.signedOut");
  if (windows.length > 0) return "";
  if (state.snapshot) return t("pin.none");
  return state.error && !state.refreshing ? t("pin.error") : t("pin.loading");
}

// 各窗口的下次重置时间：没有窗口结束时间的窗口跳过。
function resetText(t, windows) {
  const resets = windows
    .map((item) => {
      const time = formatSlashDateTime(item.endTime);
      return time ? `${shortWindowLabel(t, item.key)} ${time}` : "";
    })
    .filter(Boolean);
  return resets.length > 0 ? t("meter.nextReset", { time: resets.join(" · ") }) : "";
}

// 最早会提前耗尽的窗口：只在悬停卡片里给一句预警，避免顶栏按钮变长。
function forecastText(t, windows) {
  const exhausted = windows.find((item) => item.forecast && item.forecast.exhausted);
  if (exhausted) return t("meter.forecastExhausted", { window: shortWindowLabel(t, exhausted.key) });
  const candidates = windows
    .filter(
      (item) =>
        item.forecast &&
        item.forecast.beforeReset &&
        typeof item.forecast.exhaustAt === "number" &&
        item.forecast.exhaustAt > Date.now(),
    )
    .sort((a, b) => a.forecast.exhaustAt - b.forecast.exhaustAt);
  if (candidates.length === 0) return "";
  const alert = candidates[0];
  const time = formatSlashDateTimeShort(alert.forecast.exhaustAt / 1000);
  if (!time) return t("meter.forecastExhausted", { window: shortWindowLabel(t, alert.key) });
  return t("meter.forecast", { window: shortWindowLabel(t, alert.key), time });
}

// 峰谷提示：顶栏按钮只放紧凑标识，悬停卡片给出完整档位、折扣与下次切换。
function peakInfo(t, nowMs = Date.now()) {
  const state = peakStateAt(nowMs);
  const time = formatPeakMoment(state.nextAt, nowMs);
  const duration = formatDuration(state.nextAt - nowMs, durationSuffixes(t));
  const tier = t(state.isPeak ? "peak.peak" : "peak.offpeak");
  const discount = t(state.isPeak ? "peak.discountPeak" : "peak.discountOffpeak");
  const next =
    time && duration
      ? t(state.nextIsPeak ? "peak.nextPeak" : "peak.nextOffpeak", { time, duration })
      : "";
  return {
    isPeak: state.isPeak,
    short: t(state.isPeak ? "peak.shortPeak" : "peak.shortOffpeak"),
    line: [tier, discount, next].filter(Boolean).join(" · "),
  };
}

export default function TopMeter({ t, state, onRefresh, onHoverChange }) {
  const snapshot = state.snapshot;
  const active = snapshot ? snapshot.active : null;
  const windows = usableWindows(active);
  const text = statusText(t, state, windows);
  const forecast = forecastText(t, windows);
  const peak = peakInfo(t);
  // 刷新失败时保留旧百分比，用红点与悬停提示说明数据不是最新的。
  const failed = Boolean(state.error) && !state.refreshing;
  const label = [
    t("meter.refresh"),
    windows
      .map((item) => `${shortWindowLabel(t, item.key)} ${formatPercent(item.remainingPercent)}`)
      .join(" · "),
    failed ? t("pin.stale") : "",
    resetText(t, windows),
    peak.line,
    forecast,
  ]
    .filter(Boolean)
    .join("\n");

  return h(
    "button",
    {
      type: "button",
      class: `sq-top-meter${state.refreshing ? " is-refreshing" : ""}${failed ? " is-error" : ""}`,
      "aria-label": label,
      onClick: onRefresh,
      onMouseEnter: (event) => onHoverChange(true, event.currentTarget),
      onMouseLeave: () => onHoverChange(false, null),
      onFocus: (event) => onHoverChange(true, event.currentTarget),
      onBlur: () => onHoverChange(false, null),
    },
    h(Icon, { name: "RefreshCw", size: 12, key: "icon" }),
    failed && windows.length > 0
      ? h("span", { class: "sq-top-meter-dot", "aria-hidden": "true", key: "dot" })
      : null,
    text ? h("span", { class: "sq-top-meter-text", key: "text" }, text) : windowNodes(t, windows),
    h(
      "span",
      {
        class: `sq-top-meter-peak${peak.isPeak ? " is-peak" : ""}`,
        title: t("peak.rule"),
        key: "peak",
      },
      peak.short,
    ),
  );
}

// 悬停卡片：沿用浮层的卡片外观，只列各窗口余量与下次重置时间。
export function MeterTip({ t, state }) {
  const snapshot = state.snapshot;
  const active = snapshot ? snapshot.active : null;
  const windows = usableWindows(active);
  const text = statusText(t, state, windows);
  const reset = resetText(t, windows);
  const forecast = forecastText(t, windows);
  const peak = peakInfo(t);
  // 仍有旧快照时，刷新失败只在卡片末尾补一行说明，不挤掉余量与重置时间。
  const failed = Boolean(state.error) && !state.refreshing;

  return h(
    "div",
    { class: "sq-meter-tip", role: "tooltip" },
    text
      ? h("div", { class: "sq-meter-tip-status", key: "status" }, text)
      : h("div", { class: "sq-meter-tip-row", key: "row" }, windowNodes(t, windows)),
    reset ? h("div", { class: "sq-meter-tip-reset", key: "reset" }, reset) : null,
    peak.line
      ? h(
          "div",
          { class: `sq-meter-tip-peak${peak.isPeak ? " is-peak" : ""}`, key: "peak" },
          peak.line,
        )
      : null,
    forecast ? h("div", { class: "sq-meter-tip-forecast", key: "forecast" }, forecast) : null,
    failed && windows.length > 0
      ? h("div", { class: "sq-meter-tip-error", key: "error" }, t("pin.stale"))
      : null,
  );
}
