// 请求记录弹窗：独立的大尺寸对话框，按时间倒序分页展示站点消费日志。
// 版式对齐站点日志页：每个单元格两行（主值 + 附属信息），流式与生成速度同列。
// 只负责展示与触发动作；数据由引擎的 loadLogs 维护，不落盘、不轮询。
import { h } from "preact";
import { useRef, useState } from "preact/hooks";
import { formatSlashDateTime, formatTokens, fullNumber, windowKeyLabel } from "../format.js";
import { durationSuffixes } from "../i18n.js";
import { windowRangeSeconds, windowStartSeconds } from "../usage.js";
import { Icon } from "./icons.js";
import { errorMessage, quotaAmountText, resolveQuotaDisplay } from "./shared.js";

// 区间起点签名：与引擎一致只比起点（0 表示无法比较）；"全部" 的终点随当前时间增长。
function rangeStart(value) {
  const start = Math.floor(Number(value) || 0);
  return start > 0 ? start : 0;
}

// 秒数展示：小于 10 秒保留一位小数，避免整秒取整把短请求显示成 0 秒。
function secondsText(value) {
  const seconds = Number(value) || 0;
  if (!(seconds > 0)) return "";
  return seconds >= 10 ? String(Math.round(seconds)) : seconds.toFixed(1);
}

// 生成速度展示：100 以上取整，短请求保留一位小数。
function speedText(value) {
  const speed = Number(value) || 0;
  if (!(speed > 0)) return "";
  return speed >= 100 ? String(Math.round(speed)) : speed.toFixed(1);
}

// 时间指标着色：0–5 秒绿色，5–10 秒黄色，10 秒以上红色。
function durationTone(seconds) {
  const value = Number(seconds) || 0;
  if (!(value > 0)) return "";
  if (value < 5) return " is-fast";
  if (value < 10) return " is-warn";
  return " is-slow";
}

// 倍率展示：最多两位小数，去掉多余的 0（0.9 → 0.9x，4 → 4x）。
function ratioText(value) {
  const ratio = Number(value) || 0;
  if (!(ratio > 0)) return "";
  return `${Number(ratio.toFixed(2))}x`;
}

function billingSummary(t, item) {
  const billing = item.billing;
  const parts = [];
  if (item.tier) parts.push(item.tier);
  if (billing) {
    if (billing.modelRatio > 0) {
      parts.push(t("logs.ratioModel", { value: ratioText(billing.modelRatio) }));
    }
    if (billing.completionRatio > 0) {
      parts.push(t("logs.ratioCompletion", { value: ratioText(billing.completionRatio) }));
    }
    if (billing.groupRatio > 0) {
      parts.push(t("logs.ratioGroup", { value: ratioText(billing.groupRatio) }));
    }
  }
  return parts.join(" · ");
}

// 两行单元格：主值一行，附属信息一行；没有附属信息时只渲染主值。
function logCell(className, main, sub, title) {
  return h(
    "span",
    { class: `sq-log-cell ${className}`, title: title || undefined },
    h("span", { class: "sq-log-main" }, main),
    sub ? h("span", { class: "sq-log-sub" }, sub) : null,
  );
}

function detailItem(label, value, tone) {
  if (value === undefined || value === null || value === "") return null;
  return h(
    "span",
    { class: "sq-log-detail-item" },
    h("span", { class: "sq-log-detail-label" }, label),
    h("span", { class: `sq-log-detail-value${tone || ""}`, title: String(value) }, value),
  );
}

// 弹窗内的可聚焦元素：禁用按钮与不可见元素不参与 Tab 循环。
function focusableItems(container) {
  const selector =
    'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
  return Array.from(container.querySelectorAll(selector)).filter(
    (item) => item instanceof HTMLElement && item.getClientRects().length > 0,
  );
}

// 把 Tab / Shift+Tab 限制在弹窗内：焦点在首尾或已离开弹窗时回到另一端。
function trapFocus(event) {
  if (event.key !== "Tab") return;
  const dialog = event.currentTarget;
  if (!(dialog instanceof HTMLElement)) return;
  const items = focusableItems(dialog);
  if (items.length === 0) {
    event.preventDefault();
    return;
  }
  const first = items[0];
  const last = items[items.length - 1];
  const active = document.activeElement;
  const inside = active instanceof Node && dialog.contains(active);
  if (event.shiftKey) {
    if (!inside || active === first || active === dialog) {
      event.preventDefault();
      last.focus();
    }
    return;
  }
  if (!inside || active === last) {
    event.preventDefault();
    first.focus();
  }
}

function LogRow({ t, display, item, open, onToggle, hasOrigin, hasBilling }) {
  const duration = secondsText(item.useTime);
  const firstToken = secondsText(item.firstTokenTime);
  const speed = speedText(item.speed);
  const cacheText =
    item.cacheTokens > 0 ? t("logs.cacheTokens", { count: fullNumber(item.cacheTokens) }) : "";
  const billing = billingSummary(t, item);
  const tokenName = item.tokenName || item.group || "—";
  // 令牌副行对齐站点日志：订阅计划 + 折扣；折扣缺失时用分组倍率兜底（站点 0.9x 多为 group_ratio）。
  const tokenSubParts = [];
  if (item.planTitle || item.group) tokenSubParts.push(item.planTitle || item.group);
  const badgeRatio =
    item.discountRatio > 0
      ? item.discountRatio
      : item.billing && item.billing.groupRatio > 0
        ? item.billing.groupRatio
        : 0;
  if (badgeRatio > 0) tokenSubParts.push(ratioText(badgeRatio));
  const tokenSub = tokenSubParts.join(" ");
  return h(
    "div",
    { class: `sq-log-entry${open ? " is-open" : ""}` },
    h(
      "button",
      {
        type: "button",
        class: "sq-log-row",
        "aria-expanded": open ? "true" : "false",
        onClick: onToggle,
      },
      logCell(
        "sq-log-time",
        item.createdAt > 0 ? formatSlashDateTime(item.createdAt) : "—",
        t("logs.typeConsume"),
      ),
      logCell("sq-log-token", tokenName, tokenSub, tokenName),
      logCell(
        "sq-log-model",
        item.model || "—",
        item.channel > 0 ? `#${item.channel}` : "",
        item.model || "",
      ),
      logCell(
        "sq-log-stream",
        item.isStream ? t("logs.stream") : "—",
        speed ? `${speed} t/s` : "",
        t("logs.colStream"),
      ),
      logCell(
        "sq-log-tokens",
        `${fullNumber(item.promptTokens)} / ${fullNumber(item.completionTokens)}`,
        cacheText,
        `${fullNumber(item.promptTokens)} / ${fullNumber(item.completionTokens)}`,
      ),
      logCell("sq-log-amount", quotaAmountText(t, display, item.quota), "", ""),
      h(
        "span",
        {
          class: "sq-log-cell sq-log-times",
          title: `${t("logs.colFirstToken")} / ${t("logs.colDuration")}`,
        },
        h("span", {
          class: `sq-log-times-bar is-first${durationTone(item.firstTokenTime)}`,
          "aria-hidden": "true",
        }),
        h("span", {
          class: `sq-log-times-bar is-rest${durationTone(item.useTime)}`,
          "aria-hidden": "true",
        }),
        h(
          "span",
          { class: "sq-log-line" },
          h("span", { class: "sq-log-key" }, t("logs.colFirstToken")),
          h(
            "span",
            { class: `sq-log-val${durationTone(item.firstTokenTime)}` },
            firstToken ? t("logs.seconds", { seconds: firstToken }) : "—",
          ),
        ),
        h(
          "span",
          { class: "sq-log-line" },
          h("span", { class: "sq-log-key" }, t("logs.colDuration")),
          h(
            "span",
            { class: `sq-log-val${durationTone(item.useTime)}` },
            duration ? t("logs.seconds", { seconds: duration }) : "—",
          ),
        ),
      ),
      hasOrigin ? logCell("sq-log-origin", item.userAgent || "—", "", item.userAgent || "") : null,
      hasBilling ? logCell("sq-log-billing", billing || "—", "", billing) : null,
    ),
    open
      ? h(
          "div",
          { class: "sq-log-detail" },
          detailItem(t("logs.promptTokens"), fullNumber(item.promptTokens)),
          detailItem(t("logs.completionTokens"), fullNumber(item.completionTokens)),
          detailItem(t("logs.colSpeed"), speed ? `${speed} t/s` : ""),
          detailItem(
            t("logs.colFirstToken"),
            firstToken ? t("logs.seconds", { seconds: firstToken }) : "",
            durationTone(item.firstTokenTime),
          ),
          detailItem(
            t("logs.colDuration"),
            duration ? t("logs.seconds", { seconds: duration }) : "",
            durationTone(item.useTime),
          ),
          detailItem(t("logs.channel"), item.channel > 0 ? `#${item.channel}` : ""),
          detailItem(t("logs.planTitle"), item.planTitle),
          detailItem(t("logs.discount"), item.discountRatio > 0 ? ratioText(item.discountRatio) : ""),
          detailItem(t("logs.tier"), item.tier),
          detailItem(t("logs.tokenName"), item.tokenName),
          detailItem(t("logs.group"), item.group),
          item.isStream ? detailItem(t("logs.stream"), t("logs.streamYes")) : null,
          detailItem(t("logs.colOrigin"), item.userAgent),
          detailItem(t("logs.colBilling"), billing),
          detailItem(t("logs.requestId"), item.id),
        )
      : null,
  );
}

export default function LogsDialog({ t, state, actions }) {
  const logs = state.logs;
  const display = resolveQuotaDisplay(
    state.snapshot,
    state.snapshot && state.snapshot.plan ? state.snapshot.plan : null,
  );
  const active = state.snapshot && state.snapshot.active ? state.snapshot.active : null;
  const subscriptions =
    state.snapshot && Array.isArray(state.snapshot.subscriptions) ? state.snapshot.subscriptions : [];
  // 窗口筛选与合计只认当前生效订阅：主视图可以切换查看其它订阅，这里不跟着变。
  // 只在确实有多条订阅时提示，避免单订阅场景多一行噪音。
  const scopeNote = subscriptions.length > 1 ? t("logs.scopeActive") : "";
  const durationUnits = durationSuffixes(t);
  // 可选筛选窗口按结束时间升序：短周期窗口（5 小时）在前，长周期（每周）在后。
  // 判据与引擎取数一致：起点可确定且结束晚于起点，避免出现点了必然报「无法筛选」的窗口。
  const filterWindows =
    active && Array.isArray(active.windows)
      ? active.windows
          .filter((item) => item && item.key && windowRangeSeconds(item))
          .slice()
          .sort((a, b) => (a.endTime || 0) - (b.endTime || 0))
      : [];
  // 筛选标签按当前快照渲染，列表却可能仍来自上一窗口：起点不一致即视为过期数据。
  const filterWindow =
    logs.filter === "all" ? null : filterWindows.find((item) => item.key === logs.filter) || null;
  const filterStart = rangeStart(windowStartSeconds(filterWindow));
  // 分页：total 已知时按总页数判断；total 缺失时用「本页是否满条」兜底。
  const totalPages = logs.total > 0 ? Math.ceil(logs.total / logs.pageSize) : 0;
  const page = Math.max(1, Number(logs.page) || 1);
  const hasPrev = logs.page > 1;
  const hasNext = totalPages > 0 ? logs.page < totalPages : Boolean(logs.fullPage);
  // 来源与倍率是可选列：本页有数据才渲染整列，避免整列短横线占位。
  const hasOrigin = logs.items.some((item) => Boolean(item.userAgent));
  const hasBilling = logs.items.some((item) => Boolean(item.billing || item.tier));
  const tableClass = `sq-log-table${hasOrigin ? " has-origin" : ""}${
    hasBilling ? " has-billing" : ""
  }`;
  const [openId, setOpenId] = useState("");
  const bodyRef = useRef(null);
  const reload = () => void actions.refreshLogs();
  const setFilter = (key) => void actions.setLogFilter(key);
  const goPage = (target) => {
    if (logs.loading || target < 1 || target === logs.page) return;
    setOpenId("");
    void actions.loadLogs({ page: target });
    // 翻页后回到列表顶部，避免停在上一页的滚动位置。
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  };
  const count =
    logs.total > 0
      ? t("logs.count", { count: logs.total })
      : t("logs.countLoaded", { count: logs.items.length });
  // 当前筛选范围的合计：窗口筛选统计该窗口，全部统计当前订阅有效期。
  const summary = logs.summary || {
    filter: "",
    loading: false,
    tokens: 0,
    quota: 0,
    requests: 0,
    truncated: false,
    error: null,
    at: 0,
  };
  // 合计必须属于当前筛选：引擎切换筛选时会清空并重算，这里再兜一层，
  // 避免在途结果或旧闸门把上一筛选的金额、加载态挂到当前筛选下。
  const summaryOwned = summary.filter === logs.filter;
  // 合计的当前区间起点：「全部」用订阅有效期起点，窗口筛选用窗口起点。
  const summaryStart = logs.filter === "all" ? rangeStart(active && active.startTime) : filterStart;
  // 列表与合计各自比对写回区间：窗口滚动后仍展示旧数据时明确标注，而不是静默错位。
  const listStale =
    filterStart > 0 &&
    logs.loadedAt > 0 &&
    logs.items.length > 0 &&
    rangeStart(logs.range && logs.range.startTime) !== filterStart;
  // 统计失败时保留的旧区间不参与过期比较：否则会同时出现「统计不可用」与「窗口已滚动」。
  const summaryStale =
    summaryOwned &&
    !summary.error &&
    summary.at > 0 &&
    summaryStart > 0 &&
    rangeStart(summary.range && summary.range.startTime) !== summaryStart;
  const staleWindow = listStale || summaryStale;
  const summaryText = !summaryOwned
    ? ""
    : summary.loading
      ? t("logs.summaryLoading")
      : summary.error
        ? t("logs.summaryFailed")
        : summary.at > 0
          ? t(logs.filter === "all" ? "logs.summaryAll" : "logs.summaryWindow", {
              tokens: formatTokens(summary.tokens),
              amount: quotaAmountText(t, display, summary.quota),
            })
          : "";
  const summaryTitle =
    logs.filter === "all"
      ? t("logs.summaryRangeAll")
      : t("logs.summaryRangeWindow", {
          window: windowKeyLabel(t, logs.filter, durationUnits),
        });
  // 首段日志补齐失败或命中分页上限时，合计只是下界：与窗口 token 的提示分开，
  // 避免把「合计偏小」误读成站点没有消耗。
  const summaryPartial =
    summaryOwned && !summary.loading && !summary.error && summary.at > 0 && Boolean(summary.truncated);
  // 刷新按钮同时代表列表与合计：任一在途都禁用，避免连续点击把同一批日志翻两遍。
  const busy = logs.loading || (summaryOwned && summary.loading);

  return h(
    "div",
    { class: "sq-modal-layer" },
    h("div", { class: "sq-modal-mask", onClick: actions.close }),
    h(
      "section",
      {
        class: "sq-modal",
        role: "dialog",
        "aria-modal": "true",
        "aria-label": t("logs.title"),
        tabindex: "-1",
        onKeyDown: trapFocus,
      },
      h(
        "header",
        { class: "sq-modal-head" },
        h("strong", { class: "sq-modal-title" }, t("logs.title")),
        h("span", { class: "sq-modal-count" }, count),
        h(
          "button",
          {
            type: "button",
            class: "sq-icon-btn",
            title: logs.error ? t("logs.retry") : t("panel.refresh"),
            "aria-label": logs.error ? t("logs.retry") : t("panel.refresh"),
            disabled: busy,
            onClick: reload,
          },
          h(Icon, { name: "RefreshCw", size: 15, className: busy ? "sq-spin" : "" }),
        ),
        h(
          "button",
          {
            type: "button",
            class: "sq-icon-btn",
            title: t("panel.close"),
            "aria-label": t("panel.close"),
            onClick: actions.close,
          },
          h(Icon, { name: "X", size: 15 }),
        ),
      ),
      filterWindows.length > 0 || summaryText || scopeNote
        ? h(
            "div",
            { class: "sq-log-toolbar" },
            filterWindows.length > 0
              ? h(
                  "div",
                  { class: "sq-log-filter" },
                  h(
                    "button",
                    {
                      type: "button",
                      class: `sq-log-chip${logs.filter === "all" ? " is-active" : ""}`,
                      disabled: logs.loading,
                      onClick: () => setFilter("all"),
                    },
                    t("logs.filterAll"),
                  ),
                  filterWindows.map((item) =>
                    h(
                      "button",
                      {
                        type: "button",
                        key: item.key,
                        class: `sq-log-chip${logs.filter === item.key ? " is-active" : ""}`,
                        disabled: logs.loading,
                        onClick: () => setFilter(item.key),
                      },
                      windowKeyLabel(t, item.key, durationUnits),
                    ),
                  ),
                )
              : null,
            summaryText
              ? h("span", { class: "sq-log-summary", title: summaryTitle }, summaryText)
              : null,
            scopeNote
              ? h("span", { class: "sq-log-scope", title: t("logs.scopeActiveHint") }, scopeNote)
              : null,
          )
        : null,
      h(
        "div",
        { class: "sq-modal-body", ref: bodyRef },
        staleWindow ? h("p", { class: "sq-hint" }, t("logs.staleRange")) : null,
        display.amountsUnknown ? h("p", { class: "sq-hint" }, t("panel.rateUnknown")) : null,
        summaryPartial ? h("p", { class: "sq-hint" }, t("logs.summaryPartial")) : null,
        logs.items.length > 0
          ? h(
              "div",
              { class: tableClass },
              h(
                "div",
                { class: "sq-log-row sq-log-head" },
                h("span", { class: "sq-log-cell" }, t("logs.colTime")),
                h("span", { class: "sq-log-cell" }, t("logs.colTokenName")),
                h("span", { class: "sq-log-cell" }, t("logs.colModel")),
                h("span", { class: "sq-log-cell" }, t("logs.colStream")),
                h("span", { class: "sq-log-cell" }, t("logs.colTokens")),
                h("span", { class: "sq-log-cell" }, t("logs.colAmount")),
                h("span", { class: "sq-log-cell" }, t("logs.colDuration")),
                hasOrigin ? h("span", { class: "sq-log-cell sq-log-origin" }, t("logs.colOrigin")) : null,
                hasBilling
                  ? h("span", { class: "sq-log-cell sq-log-billing" }, t("logs.colBilling"))
                  : null,
              ),
              logs.items.map((item, index) => {
                const rowKey = item.id || `log-${index}`;
                return h(LogRow, {
                  key: rowKey,
                  t,
                  display,
                  item,
                  open: openId === rowKey,
                  hasOrigin,
                  hasBilling,
                  onToggle: () => setOpenId((current) => (current === rowKey ? "" : rowKey)),
                });
              }),
            )
          : null,
        logs.loading
          ? h(
              "div",
              { class: "sq-log-state" },
              h(Icon, { name: "RefreshCw", size: 15, className: "sq-spin" }),
              h("span", null, t("logs.loading")),
            )
          : null,
        !logs.loading && !logs.error && logs.loadedAt > 0 && logs.items.length === 0
          ? h("p", { class: "sq-log-empty" }, t("logs.empty"))
          : null,
        logs.error
          ? h(
              "div",
              { class: "sq-log-error" },
              h(Icon, { name: "AlertTriangle", size: 14 }),
              h(
                "span",
                null,
                logs.error.code === "rate-limit"
                  ? t("logs.rateLimit")
                  : logs.error.code === "no-window"
                    ? t("logs.filterUnavailable")
                    : errorMessage(t, logs.error),
              ),
            )
          : null,
      ),
      h(
        "footer",
        { class: "sq-modal-foot" },
        h("span", { class: "sq-modal-hint", title: t("logs.hint") }, t("logs.hint")),
        h(
          "div",
          { class: "sq-log-pager" },
          h(
            "button",
            {
              type: "button",
              class: "sq-text-btn",
              disabled: logs.loading || !hasPrev,
              onClick: () => goPage(logs.page - 1),
            },
            t("logs.prev"),
          ),
          h(
            "span",
            { class: "sq-log-page" },
            totalPages > 0 ? t("logs.pageInfo", { page, pages: totalPages }) : t("logs.pageOnly", { page }),
          ),
          h(
            "button",
            {
              type: "button",
              class: "sq-text-btn",
              disabled: logs.loading || !hasNext,
              onClick: () => goPage(logs.page + 1),
            },
            t("logs.next"),
          ),
        ),
      ),
    ),
  );
}
