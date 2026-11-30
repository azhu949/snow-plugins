// 顶栏余量控件：钉住后显示在宿主「检查点时间轴」左侧，点击即刷新。
// 纯展示组件：数据来自引擎状态，刷新动作由脚本层注入。
import { h } from "preact";
import { formatPercent, parseWindowKey, toNumber } from "../format.js";
import { Icon } from "./icons.js";

// 余量分区阈值：低于 50% 转橙，低于 20% 转红。
const MID_REMAINING = 0.5;
const LOW_REMAINING = 0.2;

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

function usableWindows(active) {
  if (!active || !Array.isArray(active.windows)) return [];
  return active.windows.filter((item) => item && typeof item.remainingPercent === "number");
}

export default function TopMeter({ t, state, onRefresh }) {
  const snapshot = state.snapshot;
  const active = snapshot ? snapshot.active : null;
  const windows = usableWindows(active);
  const children = [h(Icon, { name: "RefreshCw", size: 12, key: "icon" })];

  if (!state.hasToken) {
    children.push(h("span", { class: "sq-top-meter-text", key: "text" }, t("pin.signedOut")));
  } else if (windows.length === 0) {
    const text = snapshot
      ? t("pin.none")
      : state.error && !state.refreshing
        ? t("pin.error")
        : t("pin.loading");
    children.push(h("span", { class: "sq-top-meter-text", key: "text" }, text));
  } else {
    windows.forEach((item, index) => {
      if (index > 0) children.push(h("span", { class: "sq-top-meter-sep", key: `sep-${index}` }, "·"));
      const remaining = Math.max(0, Math.min(1, item.remainingPercent));
      // 余量分三档着色：充足绿、偏紧橙、告急红。
      const tone =
        remaining < LOW_REMAINING ? " is-low" : remaining < MID_REMAINING ? " is-mid" : " is-high";
      children.push(
        h(
          "span",
          { class: "sq-top-meter-item", key: `${item.key}-${item.startTime}` },
          h("span", { class: "sq-top-meter-name" }, shortWindowLabel(t, item.key)),
          h(
            "span",
            { class: `sq-top-meter-value${tone}` },
            formatPercent(remaining),
          ),
        ),
      );
    });
  }

  const detail = windows.map(
    (item) => `${shortWindowLabel(t, item.key)} ${formatPercent(item.remainingPercent)}`,
  );
  const label = detail.length > 0 ? `${t("meter.refresh")} · ${detail.join(" · ")}` : t("meter.refresh");

  return h(
    "button",
    {
      type: "button",
      class: `sq-top-meter${state.refreshing ? " is-refreshing" : ""}`,
      title: label,
      "aria-label": label,
      onClick: onRefresh,
    },
    children,
  );
}
