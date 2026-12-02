// 修复记录页面：左侧是最近的修复流程列表，右侧是该轮流程对应的 issue 快照。
// 数据来自 state.fixHistory（由引擎在启动修复 / 回写结果 / 收尾时维护），
// 因此 issue 被清理或归档后仍能回看当时的流程与结论。
import { h, iconEl, formatDateTime, statusLabel, severityLabel, severityClass, useEffect, useMemo, useState } from "./host.js";
import { FIX_HISTORY_LIMIT } from "../constants.js";

const HISTORY_STATUS_KEY = {
  running: "fx.history.running",
  done: "fx.history.done",
  error: "fx.history.error",
  stopped: "fx.history.stopped",
};

function historyStatusText(t, status) {
  return t(HISTORY_STATUS_KEY[status] || HISTORY_STATUS_KEY.running);
}

// 修复结论沿用 issue 状态文案：blocked 表示仍未修复，显示为待修复。
function historyResultText(t, result) {
  if (result === "fixed") return t("fx.status.fixed");
  if (result === "not_found") return t("fx.status.not_found");
  if (result === "blocked") return t("fx.status.open");
  return t("fx.history.noResult");
}

function HistoryItem({ entry, active, onSelect, onRemove, t }) {
  const count = Array.isArray(entry.issues) ? entry.issues.length : 0;
  return h(
    "div",
    { className: `fx-history-item${active ? " is-active" : ""}` },
    h(
      "button",
      {
        className: "fx-history-item-main",
        onClick: () => onSelect(entry.id),
        title: entry.scopeLabel || t("fx.history.issueCount", { count }),
      },
      h(
        "span",
        { className: "fx-history-item-head" },
        h("span", { className: "fx-history-item-time" }, formatDateTime(entry.startedAt) || ""),
        h("span", { className: `fx-history-badge is-${entry.status}` }, historyStatusText(t, entry.status)),
      ),
      h(
        "span",
        { className: "fx-history-item-scope" },
        entry.scopeLabel || t("fx.history.issueCount", { count }),
      ),
      h(
        "span",
        { className: "fx-history-item-meta" },
        t("fx.history.issueCount", { count }),
        entry.batchTotal > 1 ? ` · ${t("fx.history.batches", { count: entry.batchTotal })}` : "",
      ),
    ),
    h(
      "button",
      {
        className: "fx-icon-btn fx-history-item-remove",
        title: t("fx.history.remove"),
        onClick: () => onRemove(entry.id),
      },
      iconEl(null, "X", 12),
    ),
  );
}

function HistoryIssue({ issue, engine, api, t }) {
  const files = Array.isArray(issue.files) ? issue.files : [];
  const summary = String(issue.summary || "").trim();
  const verification = String(issue.verification || "").trim();
  return h(
    "article",
    { className: `fx-issue fx-history-issue ${severityClass(issue.severity)}` },
    h(
      "div",
      { className: "fx-issue-head" },
      h("span", { className: `fx-sev ${severityClass(issue.severity)}` }, severityLabel(t, issue.severity)),
      h("span", { className: "fx-issue-title fx-history-issue-title", title: issue.title }, issue.title),
      h("span", { className: `fx-status is-${issue.status}` }, statusLabel(t, issue.status)),
    ),
    h(
      "div",
      { className: "fx-issue-meta" },
      issue.location
        ? h(
            "button",
            { className: "fx-link", onClick: () => engine.openIssueLocation(issue) },
            h("span", { className: "fx-link-icon" }, iconEl(api, "MapPin", 11)),
            issue.location,
          )
        : h("span", { className: "fx-muted" }, t("fx.history.unlocated")),
      h(
        "span",
        { className: "fx-history-result" },
        t("fx.history.issueResult"),
        " ",
        historyResultText(t, issue.result),
      ),
    ),
    summary ? h("div", { className: "fx-history-summary", title: summary }, summary) : null,
    files.length || verification
      ? h(
          "div",
          { className: "fx-issue-fix" },
          files.length
            ? h(
                "div",
                { className: "fx-fix-files" },
                h("span", { className: "fx-fix-label" }, t("fx.history.issueFiles")),
                files.map((file) =>
                  h(
                    "button",
                    {
                      key: file,
                      className: "fx-link fx-fix-file",
                      title: file,
                      onClick: () => engine.openIssueLocation({ ...issue, location: file }),
                    },
                    h("span", { className: "fx-link-icon" }, iconEl(api, "File", 10)),
                    h("span", { className: "fx-fix-file-text" }, file),
                  ),
                ),
              )
            : null,
          verification
            ? h(
                "div",
                { className: "fx-fix-verify" },
                h("span", { className: "fx-fix-label" }, t("fx.history.issueVerify")),
                h("span", { className: "fx-fix-verify-text", title: verification }, verification),
              )
            : null,
        )
      : null,
  );
}

function HistoryDetail({ entry, engine, api, t }) {
  const issues = Array.isArray(entry.issues) ? entry.issues : [];
  return h(
    "div",
    { className: "fx-history-detail" },
    h(
      "div",
      { className: "fx-history-detail-head" },
      h("div", { className: "fx-history-detail-title" }, t("fx.history.detailTitle")),
      h("span", { className: `fx-history-badge is-${entry.status}` }, historyStatusText(t, entry.status)),
      h("span", { className: "fx-history-detail-meta" }, t("fx.history.issueCount", { count: issues.length })),
    ),
    h(
      "div",
      { className: "fx-history-detail-sub" },
      t("fx.history.startedAt", { time: formatDateTime(entry.startedAt) }),
      entry.finishedAt ? ` · ${t("fx.history.finishedAt", { time: formatDateTime(entry.finishedAt) })}` : "",
      entry.batchTotal > 1 ? ` · ${t("fx.history.batches", { count: entry.batchTotal })}` : "",
    ),
    entry.status === "running" ? h("div", { className: "fx-history-live" }, t("fx.history.liveHint")) : null,
    issues.length
      ? h(
          "div",
          { className: "fx-issues" },
          issues.map((issue) =>
            h(HistoryIssue, { key: issue.id, issue, engine, api, t }),
          ),
        )
      : h("div", { className: "fx-history-empty" }, t("fx.history.noIssues")),
  );
}

export function FixHistoryPage({ snapshot, engine, api, t }) {
  const history = Array.isArray(snapshot.state?.fixHistory) ? snapshot.state.fixHistory : [];
  // 列表按启动时间倒序：最新一轮在最上面，与「最近 10 条」的直觉一致。
  const ordered = useMemo(
    () => history.slice().sort((left, right) => (Number(right.startedAt) || 0) - (Number(left.startedAt) || 0)),
    [history],
  );
  const [activeId, setActiveId] = useState("");
  const [confirmClear, setConfirmClear] = useState(false);
  useEffect(() => {
    if (!ordered.length) {
      if (activeId) setActiveId("");
      return;
    }
    if (!ordered.some((entry) => entry.id === activeId)) setActiveId(ordered[0].id);
  }, [ordered, activeId]);
  useEffect(() => {
    if (!confirmClear) return;
    const timer = setTimeout(() => setConfirmClear(false), 4000);
    return () => clearTimeout(timer);
  }, [confirmClear]);
  const active = ordered.find((entry) => entry.id === activeId) || null;
  const requestClear = () => {
    if (!confirmClear) {
      setConfirmClear(true);
      return;
    }
    setConfirmClear(false);
    void engine.clearFixHistoryEntries();
  };
  return h(
    "div",
    { className: "fx-body fx-history" },
    h(
      "aside",
      { className: "fx-pane fx-history-side" },
      h(
        "div",
        { className: "fx-pane-head" },
        h("div", { className: "fx-pane-title" }, t("fx.history.listTitle")),
        ordered.length
          ? h(
              "button",
              {
                className: `fx-btn small ghost${confirmClear ? " is-confirm" : ""}`,
                onClick: requestClear,
              },
              confirmClear ? t("fx.history.clearAllConfirm") : t("fx.history.clearAll"),
            )
          : null,
      ),
      ordered.length
        ? h(
            "div",
            { className: "fx-history-items" },
            ordered.map((entry) =>
              h(HistoryItem, {
                key: entry.id,
                entry,
                active: entry.id === activeId,
                onSelect: setActiveId,
                onRemove: (id) => void engine.removeFixHistoryEntry(id),
                t,
              }),
            ),
          )
        : h("div", { className: "fx-history-side-empty" }, t("fx.history.empty")),
    ),
    h(
      "main",
      { className: "fx-history-main" },
      active
        ? h(HistoryDetail, { entry: active, engine, api, t })
        : h(
            "div",
            { className: "fx-history-empty" },
            h("div", { className: "fx-history-empty-title" }, t("fx.history.empty")),
            h("div", { className: "fx-muted" }, t("fx.history.emptyHint", { count: FIX_HISTORY_LIMIT })),
          ),
    ),
  );
}
