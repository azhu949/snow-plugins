// 面板对话框：审查范围、批量修复确认、结果清理、自定义提示词。
import { h, createPortal, iconEl, severityLabel, severityClass, statusLabel, useEffect, useId, useRef, useState } from "./host.js";
import {
  ISSUE_STATUS,
  DEFAULT_PARALLEL_LIMIT,
  MIN_PARALLEL_LIMIT,
  MAX_PARALLEL_LIMIT,
  ISSUE_SEVERITIES,
  DEFAULT_ISSUE_SEVERITIES,
  CLEANUP_SESSION_KINDS,
  CUSTOM_PROMPT_SLOTS,
  MAX_CUSTOM_PROMPT_CHARS,
} from "../constants.js";
import { normalizeSeverityScope } from "../parse.js";
import {
  DEFAULT_REVIEW_MODE,
  REVIEW_MODES,
  normalizeApiProfile,
  normalizeCleanupSessionKinds,
  normalizeModel,
  normalizeParallelLimit,
  normalizeReviewMode,
  sameCustomPromptSlot,
} from "../settings.js";
import { defaultRulesForSlot } from "../prompts.js";
import { isSessionBusy, isSessionPossiblyRunning, conversationCleanupGroups } from "../issues.js";

// 会话类型与文案键的映射：设置面板与清理弹窗共用同一组标签。
const CLEANUP_SESSION_LABEL_KEYS = {
  review: "fx.cleanup.reviewSession",
  fix: "fx.cleanup.fixSession",
  verify: "fx.cleanup.verifySession",
};

// 弹窗外壳：统一键盘与焦点行为（Esc 关闭、Tab 焦点陷阱、关闭后还原焦点）。
// 错误条固定在正文上方、不参与正文滚动：长表单滚到底部点保存失败时提示仍然可见。
function DialogShell({ title, description, closeLabel, api, onClose, children, footer, error, variant }) {
  const dialogRef = useRef(null);
  const titleId = useId();
  const descriptionId = useId();

  // 打开期间锁定背景滚动，并把初始焦点交给对话框本身：读屏先播报标题，
  // 也避免初始焦点落在关闭按钮上造成误触。
  useEffect(() => {
    const previouslyFocused = document.activeElement;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    if (dialogRef.current) dialogRef.current.focus();
    return () => {
      document.body.style.overflow = previousOverflow;
      if (previouslyFocused && typeof previouslyFocused.focus === "function") {
        previouslyFocused.focus();
      }
    };
  }, []);

  const handleKeyDown = (event) => {
    // 下拉弹出层挂在 body 上：焦点在弹出层里时事件不会冒泡到这里，
    // 由弹出层自行处理 Esc，不会同时关掉整个对话框。
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key !== "Tab" || !dialogRef.current) return;
    const focusable = Array.from(dialogRef.current.querySelectorAll(FOCUSABLE_SELECTOR)).filter(
      (element) => element.getClientRects().length > 0,
    );
    if (!focusable.length) {
      event.preventDefault();
      dialogRef.current.focus();
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && (document.activeElement === first || document.activeElement === dialogRef.current)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  return h(
    "div",
    {
      className: "fx-mask",
      onMouseDown: (event) => {
        if (event.target === event.currentTarget) onClose();
      },
    },
    h(
      "section",
      {
        className: `fx-dialog${variant ? ` is-${variant}` : ""}`,
        role: "dialog",
        "aria-modal": "true",
        "aria-labelledby": titleId,
        "aria-describedby": description ? descriptionId : undefined,
        tabIndex: -1,
        ref: dialogRef,
        onKeyDown: handleKeyDown,
      },
      h(
        "header",
        { className: "fx-dialog-head" },
        h(
          "div",
          { className: "fx-dialog-head-main" },
          h("b", { id: titleId }, title),
          description ? h("span", { id: descriptionId, className: "fx-hint" }, description) : null,
        ),
        h(
          "button",
          {
            className: "fx-icon-btn",
            onClick: onClose,
            title: closeLabel,
            "aria-label": closeLabel,
            type: "button",
          },
          iconEl(api, "X", 14),
        ),
      ),
      // 错误条在正文之外：不随表单滚动移出视野。
      error ? h("div", { className: "fx-dialog-errorbar", role: "alert" }, error) : null,
      h("div", { className: "fx-dialog-body" }, children),
      footer ? h("footer", { className: "fx-dialog-foot" }, footer) : null,
    ),
  );
}

// 审查弹窗 1:1 复刻宿主内置 /review 面板：与宿主 Modal 一样通过 Portal 挂到 body，
// 沿用宿主的 app-modal / review-* 结构与类名，视觉完全由宿主样式提供，
// 本文件只负责数据与交互。
const FOCUSABLE_SELECTOR = [
  "button:not([disabled])",
  "[href]",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

function ReviewModal({ title, description, closeLabel, api, onClose, children, footer }) {
  const dialogRef = useRef(null);
  const titleId = useId();
  const descriptionId = useId();

  // 与宿主 Modal 一致：打开时锁定页面滚动并把焦点移入对话框，关闭时还原。
  useEffect(() => {
    const previouslyFocused = document.activeElement;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    if (dialogRef.current) dialogRef.current.focus();
    return () => {
      document.body.style.overflow = previousOverflow;
      if (previouslyFocused && typeof previouslyFocused.focus === "function") {
        previouslyFocused.focus();
      }
    };
  }, []);

  // 与宿主 Modal 一致的 Tab 焦点陷阱；宿主 /review 未开启 ESC 关闭，这里同样不处理 ESC。
  const handleKeyDown = (event) => {
    if (event.key !== "Tab" || !dialogRef.current) return;
    const focusable = Array.from(dialogRef.current.querySelectorAll(FOCUSABLE_SELECTOR));
    if (focusable.length === 0) {
      event.preventDefault();
      dialogRef.current.focus();
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (
      event.shiftKey &&
      (document.activeElement === first || document.activeElement === dialogRef.current)
    ) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  return createPortal(
    h(
      "div",
      { className: "app-modal-overlay fx-review-overlay" },
      h(
        "div",
        {
          "aria-describedby": description ? descriptionId : undefined,
          "aria-labelledby": titleId,
          "aria-modal": "true",
          className: "app-modal-dialog app-modal-large review-modal",
          onKeyDown: handleKeyDown,
          ref: dialogRef,
          role: "dialog",
          tabIndex: -1,
        },
        h(
          "div",
          { className: "app-modal-header" },
          h(
            "div",
            { className: "app-modal-title-group" },
            h("strong", { id: titleId }, title),
            description ? h("span", { id: descriptionId }, description) : null,
          ),
          h(
            "button",
            {
              "aria-label": closeLabel,
              className: "icon-btn ghost app-modal-close",
              onClick: onClose,
              title: closeLabel,
              type: "button",
            },
            iconEl(api, "X", 16, 1.9),
          ),
        ),
        h("div", { className: "app-modal-body" }, children),
        footer ? h("div", { className: "app-modal-footer" }, footer) : null,
      ),
    ),
    document.body,
  );
}

function ReviewDialog({ dialog, snapshot, engine, api, t }) {
  const [busy, setBusy] = useState(false);
  const git = snapshot.git || {};
  const status = git.status || null;
  const workDir = snapshot.project?.path || "";
  const files = status?.files || [];
  // 与宿主 ReviewPanel 的划分保持一致：index 列为状态字符（非空格、非未跟踪、非空）。
  const stagedFiles = files.filter(
    (file) => file.indexStatus !== " " && file.indexStatus !== "?" && file.indexStatus !== "",
  );
  // 工作区变更：未跟踪（?）或 workdir 列有修改状态。
  const unstagedFiles = files.filter(
    (file) => file.workdirStatus === "?" || (file.workdirStatus !== " " && file.workdirStatus !== ""),
  );
  const commits = git.commits || [];
  const selectedCount = dialog.staged.length + dialog.unstaged.length + dialog.commits.length;
  const isRepo = status?.isRepo ?? true;
  const statusLimitHit = Boolean(status?.statusLimitHit);
  // 提交记录由引擎在打开弹窗时通过只读 git log 读取；panelOpen 表示命令通道是否已成功返回。
  const commitsEmptyText = git.commandLoading
    ? t("fx.review.loadingCommits")
    : git.commandError
      ? t("fx.review.commitsFailed").replace("{{error}}", git.commandError)
      : t(git.panelOpen ? "fx.review.noCommits" : "fx.review.noCommitsPanel");

  const toggle = (group, key) => {
    const current = dialog[group];
    engine.updateDialog({
      [group]: current.includes(key) ? current.filter((item) => item !== key) : [...current, key],
    });
  };
  const toggleAll = (group, keys) => {
    const current = dialog[group];
    const allSelected = keys.length > 0 && keys.every((key) => current.includes(key));
    const next = allSelected ? current.filter((key) => !keys.includes(key)) : Array.from(new Set([...current, ...keys]));
    engine.updateDialog({ [group]: next });
  };
  const rowKeyDown = (event, handler) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      handler();
    }
  };

  const renderFileRow = (group, file) => {
    const key = `${group}:${file.path}`;
    const checked = dialog[group].includes(key);
    const isUntracked = String(file.workdirStatus || "").trim() === "?";
    return h(
      "li",
      {
        className: `review-file-row${checked ? " is-selected" : ""}`,
        key,
        role: "checkbox",
        "aria-checked": checked,
        tabIndex: 0,
        onClick: () => toggle(group, key),
        onKeyDown: (event) => rowKeyDown(event, () => toggle(group, key)),
      },
      h(
        "span",
        { className: `review-check${checked ? " is-checked" : ""}` },
        checked ? iconEl(api, "Check", 12, 2.6) : null,
      ),
      h("span", { className: "review-file-path", title: file.path }, file.path),
      h(
        "span",
        { className: `review-kind is-${isUntracked ? "untracked" : group}` },
        isUntracked ? "U" : file.status,
      ),
    );
  };

  const renderCommitRow = (commit) => {
    const key = `commit:${commit.hash}`;
    const checked = dialog.commits.includes(key);
    return h(
      "li",
      {
        className: `review-commit-row${checked ? " is-selected" : ""}`,
        key,
        role: "checkbox",
        "aria-checked": checked,
        tabIndex: 0,
        onClick: () => toggle("commits", key),
        onKeyDown: (event) => rowKeyDown(event, () => toggle("commits", key)),
      },
      h(
        "span",
        { className: `review-check${checked ? " is-checked" : ""}` },
        checked ? iconEl(api, "Check", 12, 2.6) : null,
      ),
      iconEl(api, "GitCommitHorizontal", 13, 1.9, "review-commit-icon"),
      h("span", { className: "review-commit-hash" }, commit.shortHash),
      h("span", { className: "review-commit-message", title: commit.message }, commit.message),
      h("span", { className: "review-commit-author" }, commit.author),
      h("span", { className: "review-commit-date" }, commit.date),
    );
  };

  const renderSection = (group, title, rows, emptyText, options) => {
    const actions = [];
    if (rows.length > 0) {
      actions.push(
        h(
          "button",
          {
            type: "button",
            className: "review-select-all",
            onClick: () => toggleAll(group, rows.map((row) => row.key)),
          },
          t("fx.review.selectAll"),
        ),
      );
    }
    return h(
      "section",
      { className: "review-section", key: group },
      h(
        "div",
        { className: "review-section-header" },
        h("span", { className: "review-section-title" }, title),
        actions.length > 0 ? h("div", { className: "review-section-actions" }, actions) : null,
      ),
      rows.length > 0
        ? h(
            "ul",
            { className: `review-list${options?.listClassName ? ` ${options.listClassName}` : ""}` },
            rows.map((row) => row.node),
            options?.footer,
          )
        : h("div", { className: "review-section-empty" }, emptyText),
    );
  };

  const emptyState = (title, hint) =>
    h(
      "div",
      { className: "review-empty" },
      h("span", { className: "review-empty-title" }, title),
      hint ? h("span", { className: "review-empty-hint" }, hint) : null,
    );

  let content;
  if (!workDir) {
    content = emptyState(t("fx.review.notRepo"), t("fx.review.notRepoHint"));
  } else if (git.loading) {
    content = h(
      "div",
      { className: "review-loading" },
      iconEl(api, "Loader2", 18, 1.9, "spin"),
      h("span", null, t("fx.review.loading")),
    );
  } else if (git.error) {
    content = h(
      "div",
      { className: "review-error" },
      iconEl(api, "CircleAlert", 15),
      h("span", null, git.error),
      h(
        "button",
        { type: "button", className: "review-retry-btn", onClick: () => engine.refresh() },
        iconEl(api, "RefreshCw", 12),
        t("fx.review.refresh"),
      ),
    );
  } else if (!isRepo) {
    content = emptyState(t("fx.review.notRepo"), t("fx.toast.gitUnavailable"));
  } else {
    content = h(
      "div",
      { className: "review-content" },
      h(
        "div",
        { className: "review-toolbar" },
        h(
          "span",
          { className: "review-branch" },
          status?.currentBranch ? `${t("fx.review.promptBranch")}: ${status.currentBranch}` : workDir,
        ),
        h(
          "button",
          { type: "button", className: "review-refresh-btn", onClick: () => engine.refresh() },
          iconEl(api, "RefreshCw", 12),
          t("fx.review.refresh"),
        ),
      ),
      statusLimitHit
        ? h(
            "div",
            { className: "review-status-limit", role: "status" },
            iconEl(api, "CircleAlert", 13),
            h("span", null, t("fx.review.statusLimitHit")),
          )
        : null,
      renderSection(
        "staged",
        t("fx.review.staged"),
        stagedFiles.map((file) => ({ key: `staged:${file.path}`, node: renderFileRow("staged", file) })),
        t("fx.review.noStaged"),
      ),
      renderSection(
        "unstaged",
        t("fx.review.unstaged"),
        unstagedFiles.map((file) => ({ key: `unstaged:${file.path}`, node: renderFileRow("unstaged", file) })),
        t("fx.review.noUnstaged"),
      ),
      renderSection(
        "commits",
        t("fx.review.commits"),
        commits.map((commit) => ({ key: `commit:${commit.hash}`, node: renderCommitRow(commit) })),
        commitsEmptyText,
        { listClassName: "is-commits" },
      ),
      h(
        "div",
        { className: "review-instructions" },
        h(
          "label",
          { className: "review-instructions-label", htmlFor: "fx-review-instructions" },
          t("fx.review.note"),
        ),
        h("textarea", {
          id: "fx-review-instructions",
          className: "review-instructions-input",
          placeholder: t("fx.review.notePlaceholder"),
          rows: 3,
          value: dialog.note,
          onChange: (event) => engine.updateDialog({ note: event.target.value }),
        }),
      ),
    );
  }

  const footer = h(
    "div",
    { className: "review-footer" },
    h(
      "span",
      { className: "review-selected-count" },
      selectedCount === 0
        ? t("fx.review.noChanges")
        : t("fx.review.selected", { count: selectedCount }),
    ),
    h(
      "button",
      {
        type: "button",
        className: "review-start-btn",
        disabled: busy || !workDir || git.loading,
        title: selectedCount === 0 ? t("fx.review.currentCode") : undefined,
        onClick: async () => {
          setBusy(true);
          await engine.confirmDialog();
          setBusy(false);
        },
      },
      busy ? iconEl(api, "Loader2", 14, 1.9, "spin") : iconEl(api, "ScanSearch", 14),
      t("fx.review.start"),
    ),
  );

  return h(
    ReviewModal,
    {
      title: t("fx.review.title"),
      description: t("fx.review.description"),
      closeLabel: t("fx.close"),
      api,
      onClose: () => engine.closeDialog(),
      footer,
    },
    h(
      "div",
      { className: "review-body" },
      dialog.error ? h("div", { className: "fx-error", role: "alert" }, dialog.error) : null,
      content,
    ),
  );
}

function FixDialog({ dialog, snapshot, engine, api, t }) {
  const [busy, setBusy] = useState(false);
  const issues = snapshot.state.issues.filter((issue) => dialog.issueIds.includes(issue.id));
  const steps = [t("fx.fix.step1"), t("fx.fix.step2"), t("fx.fix.step3"), t("fx.fix.step4"), t("fx.fix.step5")];
  const limit = snapshot.settings?.parallelLimit ?? DEFAULT_PARALLEL_LIMIT;
  const batches = Math.max(1, Math.ceil(issues.length / limit));
  const body = h(
    "div",
    { className: "fx-fix-confirm" },
    h("p", null, t("fx.fix.confirm", { count: issues.length })),
    // 自动暂存会在收尾阶段执行 git add：开启时必须在确认框内披露，条件与引擎执行条件一致。
    snapshot.settings?.autoStageAfterFix === true
      ? h("div", { className: "fx-warn" }, t("fx.fix.stageNotice"))
      : null,
    dialog.notice ? h("div", { className: "fx-warn" }, dialog.notice) : null,
    h(
      "div",
      { className: "fx-hint" },
      t("fx.fix.parallel", { count: snapshot.settings?.parallelLimit ?? DEFAULT_PARALLEL_LIMIT }),
    ),
    issues.length > limit
      ? h("div", { className: "fx-hint" }, t("fx.fix.batchHint", { count: issues.length, batches, limit }))
      : null,
    h(
      "ul",
      { className: "fx-fix-steps" },
      steps.map((step) => h("li", { key: step }, step)),
    ),
    h(
      "div",
      { className: "fx-fix-issues" },
      issues.map((issue) =>
        h(
          "div",
          { className: "fx-fix-issue", key: issue.id },
          h("span", { className: `fx-sev ${severityClass(issue.severity)}` }, severityLabel(t, issue.severity)),
          h("span", { className: "fx-fix-title" }, issue.title),
          h("span", { className: "fx-muted" }, issue.location),
        ),
      ),
    ),
  );
  const footer = h(
    "div",
    { className: "fx-dialog-actions" },
    h("button", { className: "fx-btn", onClick: () => engine.closeDialog({ decline: true }) }, t("fx.fix.cancel")),
    h(
      "button",
      {
        className: "fx-btn primary",
        disabled: busy,
        onClick: async () => {
          setBusy(true);
          await engine.confirmDialog();
          setBusy(false);
        },
      },
      busy ? t("fx.fix.busy") : t("fx.fix.start"),
    ),
  );
  return h(DialogShell, { title: t("fx.fix.title"), closeLabel: t("fx.close"), api, error: dialog.error, onClose: () => engine.closeDialog({ decline: true }), footer }, body);
}

function VerifyDialog({ dialog, snapshot, engine, api, t }) {
  const [busy, setBusy] = useState(false);
  const issues = snapshot.state.issues.filter((issue) => dialog.issueIds.includes(issue.id));
  const batches = Math.max(1, Number(dialog.batchTotal) || 1);
  // 目标构成决定标题与确认文案：定向审查复核的是「不存在」结论，不是修复结果。
  const mode = dialog.mode === "recheck" || dialog.mode === "mixed" ? dialog.mode : "verify";
  const notFoundCount = issues.filter((issue) => issue.status === ISSUE_STATUS.notFound).length;
  const fixedCount = issues.length - notFoundCount;
  const confirmKey =
    mode === "recheck"
      ? "fx.verify.confirmRecheck"
      : mode === "mixed"
        ? "fx.verify.confirmMixed"
        : "fx.verify.confirm";
  const body = h(
    "div",
    { className: "fx-fix-confirm" },
    h("p", null, t(confirmKey, { count: issues.length, batches, fixed: fixedCount, notFound: notFoundCount })),
    h(
      "div",
      { className: "fx-fix-issues" },
      issues.map((issue) =>
        h(
          "div",
          { className: "fx-fix-issue", key: issue.id },
          h("span", { className: `fx-sev ${severityClass(issue.severity)}` }, severityLabel(t, issue.severity)),
          h("span", { className: "fx-fix-title" }, issue.title),
          h("span", { className: "fx-muted" }, issue.location),
          // 复核目标类型必须可见：两类条目的结论语义不同，不能只靠数量判断。
          h("span", { className: `fx-status is-${issue.status}` }, statusLabel(t, issue.status)),
        ),
      ),
    ),
  );
  const footer = h(
    "div",
    { className: "fx-dialog-actions" },
    h("button", { className: "fx-btn", onClick: () => engine.closeDialog() }, t("fx.fix.cancel")),
    h(
      "button",
      {
        className: "fx-btn primary",
        disabled: busy,
        onClick: async () => {
          setBusy(true);
          await engine.confirmDialog();
          setBusy(false);
        },
      },
      busy ? t("fx.verify.busy") : t(mode === "recheck" ? "fx.verify.recheckStart" : "fx.verify.start"),
    ),
  );
  return h(
    DialogShell,
    {
      title: t(mode === "recheck" ? "fx.verify.recheckTitle" : "fx.verify.title"),
      closeLabel: t("fx.close"),
      api,
      error: dialog.error,
      onClose: () => engine.closeDialog(),
      footer,
    },
    body,
  );
}

function CleanupDialog({ dialog, snapshot, engine, api, t }) {
  const [busy, setBusy] = useState(false);
  // 全部归档 / 全部删除的待确认动作：点击按钮先在内联确认条里二次确认，再直接执行。
  const [pendingAll, setPendingAll] = useState(null);
  const cleanupIssues = snapshot.state.issues.filter((issue) => issue.status !== ISSUE_STATUS.archived);
  // 删除全部会连同修复中的条目一并删除：与批量删除确认框口径一致，先标明影响条数。
  const fixingCount = cleanupIssues.filter((issue) => issue.status === ISSUE_STATUS.fixing).length;
  const selectedSet = new Set(dialog.issueIds);
  // 历史台账会话不在当前跟踪中，删除或归档前需要显式确认风险。
  const sessions = conversationCleanupGroups(snapshot.state, dialog.sessions)
    .map((entry) => ({
      ...entry,
      key: entry.kind,
      label:
        entry.kind === "review"
          ? t("fx.cleanup.reviewSession")
          : entry.kind === "verify"
            ? t("fx.cleanup.verifySession")
            : t("fx.cleanup.fixSession"),
    }))
    .filter((entry) => entry.session || entry.conversations.length);
  const historicalCount = sessions.reduce((sum, entry) => sum + entry.historicalIds.length, 0);
  const needsRiskAck = sessions.some((entry) => entry.needsAck);
  // 运行中的会话不能被清理：禁用其破坏性选项，并阻止确认。
  const busyKeys = new Set(
    sessions
      .filter(({ session }) => session && isSessionBusy(session, snapshot.activity))
      .map(({ key }) => key),
  );
  // 超时或跟踪异常结束的会话可能仍在运行：同样不允许直接归档或删除。
  const riskyKeys = new Set(
    sessions
      .filter(
        ({ key, session }) =>
          session && !busyKeys.has(key) && isSessionPossiblyRunning(session, snapshot.activity),
      )
      .map(({ key }) => key),
  );
  const blockedByBusy = [...busyKeys].some((key) => {
    const action = dialog.sessions[key] || "keep";
    return action === "archive" || action === "delete";
  });
  const blockedByRisky = [...riskyKeys].some((key) => {
    const action = dialog.sessions[key] || "keep";
    return action === "archive" || action === "delete";
  });
  // 「全部处理」与底部确认共用同一组阻塞条件：运行中会话、可能仍在运行的会话、
  // 历史会话风险确认都直接体现在按钮状态上，避免确认后才被引擎拒绝。
  const allBlocked =
    busy ||
    blockedByBusy ||
    blockedByRisky ||
    (needsRiskAck && dialog.riskAcknowledged !== true);
  // 「全部」会强制归档 / 删除全部会话，因此任何仍在运行或可能仍在运行的会话都会让整体操作失败。
  // 逐项的 blockedByBusy / blockedByRisky 只统计被选为归档或删除的会话，不能直接复用。
  const bulkBlocked =
    busy ||
    busyKeys.size > 0 ||
    riskyKeys.size > 0 ||
    (needsRiskAck && dialog.riskAcknowledged !== true);
  const bulkBlockedHint =
    busyKeys.size > 0 || riskyKeys.size > 0
      ? t("fx.cleanup.allRunningHint")
      : needsRiskAck && dialog.riskAcknowledged !== true
        ? t("fx.cleanup.allRiskHint")
        : "";
  // 确认文案要给出实际会话数：只看 issue 条数容易低估「全部」的处理范围。
  const bulkSessionCount = sessions.reduce((sum, entry) => sum + entry.conversations.length, 0);
  const toggleIssue = (issueId) => {
    const next = selectedSet.has(issueId)
      ? dialog.issueIds.filter((id) => id !== issueId)
      : [...dialog.issueIds, issueId];
    engine.updateDialog({ issueIds: next });
  };
  const body = h(
    "div",
    { className: "fx-cleanup" },
    h("div", { className: "fx-cleanup-title" }, t("fx.cleanup.issues")),
    cleanupIssues.length === 0
      ? h("div", { className: "fx-empty-small" }, t("fx.cleanup.noIssues"))
      : h(
          "div",
          { className: "fx-cleanup-issues" },
          cleanupIssues.map((issue) =>
            h(
              "label",
              { className: "fx-cleanup-row", key: issue.id },
              h("input", {
                type: "checkbox",
                checked: selectedSet.has(issue.id),
                onChange: () => toggleIssue(issue.id),
              }),
              h("span", { className: `fx-sev ${severityClass(issue.severity)}` }, severityLabel(t, issue.severity)),
              h("span", { className: "fx-cleanup-issue-title" }, issue.title),
              h("span", { className: `fx-status is-${issue.status}` }, statusLabel(t, issue.status)),
              h("span", { className: "fx-muted" }, issue.location),
            ),
          ),
        ),
    h(
      "div",
      { className: "fx-cleanup-actions" },
      h(
        "label",
        { className: "fx-radio" },
        h("input", {
          type: "radio",
          name: "issue-action",
          checked: dialog.issueAction === "archive",
          onChange: () => engine.updateDialog({ issueAction: "archive" }),
        }),
        h("span", null, t("fx.cleanup.archivedSelected")),
      ),
      h(
        "label",
        { className: "fx-radio" },
        h("input", {
          type: "radio",
          name: "issue-action",
          checked: dialog.issueAction === "delete",
          onChange: () => engine.updateDialog({ issueAction: "delete" }),
        }),
        h("span", null, t("fx.cleanup.deleteSelected")),
      ),
    ),
    h("div", { className: "fx-hint" }, t("fx.cleanup.fixedHint")),
    h("div", { className: "fx-cleanup-title" }, t("fx.cleanup.sessions")),
    sessions.length
      ? h(
          "div",
          { className: "fx-cleanup-sessions" },
          sessions.map(({ key, label, session, conversations }) => {
            const sessionBusy = busyKeys.has(key);
            const sessionRisky = riskyKeys.has(key);
            const detached = session?.status === "detached";
            const dismissed = session?.status === "dismissed";
            const count = conversations.length;
            const title = session?.title || conversations[count - 1]?.title || "";
            const fallback = conversations[0]?.conversationId?.slice(0, 10) || "";
            return h(
              "div",
              { className: `fx-cleanup-session${sessionBusy ? " is-running" : ""}`, key },
              h(
                "div",
                { className: "fx-cleanup-session-name" },
                count > 1
                  ? t("fx.cleanup.sessionGroup", { label, count })
                  : `${label} · ${title || fallback}`,
                sessionBusy ? h("span", { className: "fx-running-tag" }, t("fx.cleanup.runningTag")) : null,
              ),
              h(
                "div",
                { className: "fx-cleanup-actions" },
                ["keep", "archive", "delete"].map((action) =>
                  h(
                    "label",
                    { className: "fx-radio", key: action },
                    h("input", {
                      type: "radio",
                      name: `session-${key}`,
                      checked: (dialog.sessions[key] || "keep") === action,
                      disabled: (sessionBusy || sessionRisky) && action !== "keep",
                      onChange: () =>
                        engine.updateDialog({ sessions: { ...dialog.sessions, [key]: action } }),
                    }),
                    h(
                      "span",
                      null,
                      action === "keep"
                        ? t("fx.cleanup.keep")
                        : action === "archive"
                          ? t("fx.cleanup.archive")
                          : t("fx.cleanup.delete"),
                    ),
                  ),
                ),
              ),
              sessionBusy
                ? h("div", { className: "fx-hint" }, t("fx.cleanup.runningHint"))
                : detached || dismissed || sessionRisky
                  ? h("div", { className: "fx-hint" }, t("fx.cleanup.detachedHint"))
                  : null,
            );
          }),
        )
      : h("div", { className: "fx-empty-small" }, t("fx.cleanup.noSessions")),
    historicalCount > 0
      ? h("div", { className: "fx-hint" }, t("fx.cleanup.historicalHint"))
      : null,
    needsRiskAck
      ? h(
          "label",
          { className: "fx-cleanup-ack" },
          h("input", {
            type: "checkbox",
            checked: dialog.riskAcknowledged === true,
            onChange: () =>
              engine.updateDialog({ riskAcknowledged: dialog.riskAcknowledged !== true }),
          }),
          h("span", null, t("fx.cleanup.riskAck")),
        )
      : null,
    h("div", { className: "fx-warn" }, t("fx.cleanup.deleteWarn")),
  );
  // 整体处理入口放在底栏左侧，与「取消 / 确认处理」同一行：
  // 让用户清楚它们与右侧按钮处理的是同一批 issue 与会话。
  const bulkButtons = cleanupIssues.length
    ? h(
        "div",
        { className: "fx-cleanup-bulk" },
        h(
          "button",
          {
            type: "button",
            className: "fx-btn",
            disabled: bulkBlocked,
            title: bulkBlockedHint || undefined,
            onClick: () => setPendingAll(pendingAll === "archive" ? null : "archive"),
          },
          t("fx.cleanup.archiveAll"),
        ),
        h(
          "button",
          {
            type: "button",
            className: "fx-btn danger",
            disabled: bulkBlocked,
            title: bulkBlockedHint || undefined,
            onClick: () => setPendingAll(pendingAll === "delete" ? null : "delete"),
          },
          t("fx.cleanup.deleteAll"),
        ),
      )
    : null;
  // 二次确认条紧贴底栏按钮：确认后 issue 与会话按同一动作整体处理。
  const bulkConfirm =
    pendingAll && cleanupIssues.length
      ? h(
          "div",
          { className: `fx-cleanup-bulk-confirm${pendingAll === "delete" ? " is-danger" : ""}` },
          h(
            "span",
            { className: "fx-cleanup-bulk-text" },
            t(
              pendingAll === "delete" ? "fx.cleanup.confirmDeleteAll" : "fx.cleanup.confirmArchiveAll",
              { count: cleanupIssues.length, sessions: bulkSessionCount },
            ),
          ),
          pendingAll === "delete" && fixingCount > 0
            ? h(
                "div",
                { className: "fx-warn fx-cleanup-bulk-warn" },
                t("fx.delete.fixingHint", { count: fixingCount }),
              )
            : null,
          h(
            "div",
            { className: "fx-cleanup-bulk-actions" },
            h(
              "button",
              {
                type: "button",
                className: "fx-btn small",
                disabled: busy,
                onClick: () => setPendingAll(null),
              },
              t("fx.cleanup.cancel"),
            ),
            h(
              "button",
              {
                type: "button",
                className: `fx-btn small ${pendingAll === "delete" ? "danger" : "primary"}`,
                disabled: busy,
                onClick: async () => {
                  setBusy(true);
                  await engine.confirmCleanupAll(pendingAll);
                  setBusy(false);
                  setPendingAll(null);
                },
              },
              t(pendingAll === "delete" ? "fx.cleanup.deleteAllOk" : "fx.cleanup.archiveAllOk"),
            ),
          ),
        )
      : null;
  const footer = h(
    "div",
    { className: "fx-cleanup-foot" },
    bulkConfirm,
    h(
      "div",
      { className: "fx-dialog-actions fx-cleanup-foot-actions" },
      bulkButtons,
      h(
        "div",
        { className: "fx-cleanup-foot-main" },
        h("button", { className: "fx-btn", onClick: () => engine.closeDialog() }, t("fx.cleanup.cancel")),
        h(
          "button",
          {
            className: "fx-btn primary",
            // 批量确认条展开时先处理它，避免把右侧确认误当成对批量动作的确认。
            disabled:
              allBlocked ||
              pendingAll !== null ||
              (dialog.issueIds.length === 0 && sessions.length === 0),
            onClick: async () => {
              setBusy(true);
              await engine.confirmDialog();
              setBusy(false);
            },
          },
          t("fx.cleanup.confirm"),
        ),
      ),
    ),
  );
  return h(
    DialogShell,
    { title: t("fx.cleanup.title"), closeLabel: t("fx.close"), api, error: dialog.error, onClose: () => engine.closeDialog(), footer },
    body,
  );
}

function DeleteDialog({ dialog, snapshot, engine, api, t }) {
  const [busy, setBusy] = useState(false);
  const issues = snapshot.state.issues.filter((issue) => dialog.issueIds.includes(issue.id));
  const fixingCount = issues.filter((issue) => issue.status === ISSUE_STATUS.fixing).length;
  const body = h(
    "div",
    { className: "fx-delete-confirm" },
    h("p", null, t("fx.delete.confirm", { count: issues.length })),
    fixingCount > 0
      ? h("div", { className: "fx-warn" }, t("fx.delete.fixingHint", { count: fixingCount }))
      : null,
    h(
      "div",
      { className: "fx-fix-issues" },
      issues.map((issue) =>
        h(
          "div",
          { className: "fx-fix-issue", key: issue.id },
          h("span", { className: `fx-sev ${severityClass(issue.severity)}` }, severityLabel(t, issue.severity)),
          h("span", { className: "fx-fix-title" }, issue.title),
          h("span", { className: "fx-muted" }, issue.location),
        ),
      ),
    ),
    h("div", { className: "fx-hint" }, t("fx.cleanup.deleteWarn")),
  );
  const footer = h(
    "div",
    { className: "fx-dialog-actions" },
    h("button", { className: "fx-btn", onClick: () => engine.closeDialog() }, t("fx.delete.cancel")),
    h(
      "button",
      {
        className: "fx-btn danger",
        disabled: busy,
        onClick: async () => {
          setBusy(true);
          await engine.confirmDialog();
          setBusy(false);
        },
      },
      t("fx.delete.ok"),
    ),
  );
  return h(
    DialogShell,
    { title: t("fx.delete.title"), closeLabel: t("fx.close"), api, error: dialog.error, onClose: () => engine.closeDialog(), footer },
    body,
  );
}

// API 供应商选择器：可搜索下拉框（参照宿主用量统计的 CustomSelect）。
// 收起时只占一行；展开层经 portal 渲染到 document.body 并 fixed 锚定在触发按钮上，
// 逃逸设置卡片 / 弹窗的 overflow 裁剪。列表保持宿主全局设置的档案顺序。
function ApiProfilePicker({ dialog, engine, api, t, headRow }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [popRect, setPopRect] = useState(null);
  const rootRef = useRef(null);
  const triggerRef = useRef(null);
  const popRef = useRef(null);
  const searchRef = useRef(null);
  const profiles = Array.isArray(dialog.apiProfiles) ? dialog.apiProfiles : [];
  const state = dialog.apiProfilesState;
  const selected = String(dialog.apiProfile || "");
  const search = query.trim().toLowerCase();
  const label = (profile) =>
    profile.displayName && profile.displayName !== profile.profileName
      ? `${profile.profileName} · ${profile.displayName}`
      : profile.profileName;
  // 搜索只过滤不重排；匹配档案名与显示名，两者都可能被用来搜。
  const visible = search
    ? profiles.filter((profile) => {
        const name = profile.profileName.toLowerCase();
        const display = profile.displayName.toLowerCase();
        return name.includes(search) || display.includes(search);
      })
    : profiles;
  const selectedProfile = profiles.find((profile) => profile.profileName === selected);
  const triggerLabel = selected
    ? selectedProfile
      ? label(selectedProfile)
      : selected
    : t("fx.settings.apiProfileFollow");
  // 已保存的档案不在宿主清单里（被删除或改名）：保留选择并提示，避免静默丢失。
  const missing = selected && state === "ready" && !selectedProfile;

  // 打开时测量并锚定下拉位置；resize / 滚动（含捕获阶段）期间跟随触发按钮。
  // 下方空间不足且上方更宽裕时向上弹出，避免贴近视口底部的触发按钮被截断。
  useEffect(() => {
    if (!open) return undefined;
    setQuery("");
    const measure = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const width = Math.max(rect.width, 240);
      const maxLeft = Math.max(0, window.innerWidth - width - 8);
      const estimatedHeight = 306;
      const fitBelow = window.innerHeight - rect.bottom - 4;
      const top =
        fitBelow < estimatedHeight && rect.top > fitBelow
          ? Math.max(8, rect.top - estimatedHeight - 4)
          : rect.bottom + 4;
      setPopRect({ top, left: Math.min(rect.left, maxLeft), width });
    };
    measure();
    // 下拉挂载后再聚焦搜索框，与宿主 CustomSelect 的打开体验一致。
    requestAnimationFrame(() => searchRef.current?.focus());
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, true);
    return () => {
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
    };
  }, [open]);

  // 外点与 Escape 收起：下拉在 portal 里不在容器内，须单独判断。
  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event) => {
      const target = event.target;
      if (rootRef.current?.contains(target) || popRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const pick = (value) => {
    setOpen(false);
    engine.selectSettingsApiProfile(value);
  };

  const row = (value, title, badge) =>
    h(
      "button",
      {
        type: "button",
        className: `fx-profile-row ${selected === value ? "is-selected" : ""}`,
        key: value || "__follow__",
        role: "option",
        "aria-selected": selected === value ? "true" : "false",
        onClick: () => pick(value),
      },
      h("span", { className: "fx-profile-row-label" }, title),
      badge || null,
      selected === value
        ? h("span", { className: "fx-profile-check" }, iconEl(api, "Check", 12))
        : null,
    );

  // 读取失败且没有绑定值时只提示；有绑定值时仍渲染选择器（清单为空时只有
  // 「跟随全局设置」一行），否则失效的档案名无法在界面上改回跟随全局设置。
  if (state === "error" && !selected) {
    return h(
      "div",
      { className: "fx-setting is-stack" },
      headRow(t("fx.settings.apiProfile"), null),
      h("span", { className: "fx-hint" }, t("fx.settings.apiProfileHint")),
      h("span", { className: "fx-hint" }, t("fx.settings.apiProfilesFailed")),
    );
  }

  return h(
    "div",
    { className: "fx-setting is-stack" },
    headRow(
      t("fx.settings.apiProfile"),
      h(
        "div",
        { className: "fx-combobox", ref: rootRef },
      h(
        "button",
        {
          type: "button",
          className: "fx-combobox-trigger",
          ref: triggerRef,
          "aria-haspopup": "listbox",
          "aria-expanded": open ? "true" : "false",
          // 清单为空但有绑定值时仍可打开：至少能选回「跟随全局设置」。
          // 读取中不禁用触发器：否则已展开的下拉无法再次点击收起。
          disabled: !profiles.length && !selected,
          onClick: () => setOpen(!open),
        },
        h(
          "span",
          { className: "fx-combobox-value", title: triggerLabel },
          state === "loading" ? t("fx.settings.apiProfilesLoading") : triggerLabel,
        ),
        h("span", { className: `fx-combobox-caret ${open ? "is-open" : ""}` }, iconEl(api, "ChevronDown", 12)),
      ),
      state === "ready" && !profiles.length && !selected
        ? h("span", { className: "fx-hint" }, t("fx.settings.apiProfilesEmpty"))
        : null,
      state === "error" ? h("span", { className: "fx-hint" }, t("fx.settings.apiProfilesFailed")) : null,
      ),
    ),
    h(SettingHint, {
      t,
      text: t("fx.settings.apiProfileHint"),
      detail: t("fx.settings.apiProfileHintDetail"),
    }),
    open && popRect
      ? createPortal(
          h(
            "div",
            {
              className: "fx-combobox-pop",
              ref: popRef,
              style: {
                position: "fixed",
                top: `${popRect.top}px`,
                left: `${popRect.left}px`,
                width: `${popRect.width}px`,
              },
            },
            h("input", {
              className: "fx-search fx-profile-search",
              ref: searchRef,
              type: "text",
              placeholder: t("fx.settings.apiProfileSearch"),
              "aria-label": t("fx.settings.apiProfileSearch"),
              value: query,
              onChange: (event) => setQuery(event.target.value),
            }),
            h(
              "div",
              { className: "fx-profile-list", role: "listbox", "aria-label": t("fx.settings.apiProfile") },
              row("", t("fx.settings.apiProfileFollow"), h("span", { className: "fx-profile-badge" }, t("fx.settings.apiProfileFollowBadge"))),
              visible.map((profile) =>
                row(profile.profileName, label(profile), profile.isActive
                  ? h("span", { className: "fx-profile-badge is-active" }, t("fx.settings.apiProfileActiveBadge"))
                  : null),
              ),
              search && !visible.length
                ? h("div", { className: "fx-profile-empty fx-hint", key: "__no-hit__" }, t("fx.settings.apiProfileNoHit"))
                : null,
            ),
          ),
          document.body,
        )
      : null,
    missing
      ? h(
          "div",
          { className: "fx-warn fx-settings-profile-missing" },
          h(
            "span",
            { className: "fx-settings-profile-missing-text" },
            t("fx.settings.apiProfileMissing", { name: selected }),
          ),
          h(
            "button",
            {
              type: "button",
              className: "fx-btn small",
              onClick: () => engine.updateDialog({ apiProfile: "" }),
            },
            t("fx.settings.apiProfileClear"),
          ),
        )
      : null,
  );
}

// 设置项说明：一句话摘要常显，完整解释按需展开。
// 长解释（并发副作用、自动化风险）不再挤占首屏，但也没有丢失。
function SettingHint({ t, text, detail }) {
  const [expanded, setExpanded] = useState(false);
  return h(
    "div",
    { className: "fx-setting-hint" },
    h(
      "span",
      { className: "fx-hint" },
      text,
      detail
        ? h(
            "button",
            {
              type: "button",
              className: "fx-hint-toggle",
              "aria-expanded": expanded ? "true" : "false",
              // 说明按钮位于整行 label 内：不阻止默认行为会顺带切换同一行的开关。
              onClick: (event) => {
                event.preventDefault();
                event.stopPropagation();
                setExpanded(!expanded);
              },
            },
            expanded ? t("fx.settings.less") : t("fx.settings.more"),
          )
        : null,
    ),
    expanded && detail ? h("span", { className: "fx-hint fx-hint-detail" }, detail) : null,
  );
}

// 模型选择器：列出当前 API 供应商的可用模型（宿主 apiModels 域按渠道实时拉取），可搜索，
// 也可直接输入清单外的模型名。模型是请求级参数：只影响新建会话的首个回合，不写回档案。
function ModelPicker({ dialog, engine, api, t, headRow, scope }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(-1);
  const [popRect, setPopRect] = useState(null);
  const rootRef = useRef(null);
  const triggerRef = useRef(null);
  const popRef = useRef(null);
  const searchRef = useRef(null);
  const listRef = useRef(null);
  const listId = useId();
  const models = Array.isArray(dialog.models) ? dialog.models : [];
  const state = dialog.modelsState || "idle";
  const selected = String(dialog.model || "");
  const search = query.trim();
  const visible = search
    ? models.filter((model) => model.toLowerCase().includes(search.toLowerCase()))
    : models;
  // 当前渠道的档案项：用来展示「跟随供应商默认」实际会用的模型名。
  // 项目作用域的「跟随全局设置」实际使用全局绑定档案，因此默认模型名也按它取，
  // 与引擎拉取模型清单的渠道保持一致。
  const profiles = Array.isArray(dialog.apiProfiles) ? dialog.apiProfiles : [];
  const selectedName = String(dialog.apiProfile || "").trim();
  const followName = selectedName || (scope === "project" ? String(dialog.globalApiProfile || "").trim() : "");
  const currentProfile =
    profiles.find((profile) => profile.profileName === selectedName) ||
    (followName ? profiles.find((profile) => profile.profileName === followName) : null) ||
    profiles.find((profile) => profile.isActive) ||
    null;
  const defaultModel = currentProfile?.advancedModel || "";
  // 空串的含义随作用域变化：全局作用域是「跟随供应商默认」；项目作用域是
  // 「删除本项目覆盖、跟随全局设置」。文案必须分开，否则用户会以为选完会用到档案默认模型。
  const followGlobal = scope === "project";
  const followLabel = followGlobal ? t("fx.settings.modelFollowGlobal") : t("fx.settings.modelFollow");
  const followBadge = followGlobal
    ? dialog.globalModel
      ? t("fx.settings.modelFollowGlobalBadge", { model: dialog.globalModel })
      : t("fx.settings.modelFollowGlobalDefaultBadge")
    : defaultModel
      ? t("fx.settings.modelFollowBadge", { model: defaultModel })
      : t("fx.settings.modelFollowDefaultBadge");
  const triggerLabel = selected || followLabel;
  // 已保存的模型不在清单里：保留选择并提示，不静默清空用户配置。
  // 比较忽略大小写：手输大小写不同不应被判成失效模型。
  const missing =
    Boolean(selected) &&
    state === "ready" &&
    !models.some((model) => model.toLowerCase() === selected.toLowerCase());
  // 搜索词不在清单里时可当作自定义模型名：渠道清单未必完整，也允许填不在清单中的模型。
  const customHit =
    search && !models.some((model) => model.toLowerCase() === search.toLowerCase())
      ? search
      : "";

  // 键盘可选的完整序列：空值行 → 自定义名 → 过滤后的模型。
  const options = [{ value: "", label: followLabel, badge: followBadge }];
  if (customHit) {
    options.push({
      value: customHit,
      label: t("fx.settings.modelUseCustom", { model: customHit }),
      badge: t("fx.settings.modelCustomBadge"),
    });
  }
  for (const model of visible) options.push({ value: model, label: model, badge: null });

  useEffect(() => {
    if (!open) return undefined;
    setQuery("");
    setActiveIndex(-1);
    const measure = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const width = Math.max(rect.width, 240);
      const maxLeft = Math.max(0, window.innerWidth - width - 8);
      // 搜索框 + 至多 8 行选项 + 状态行 + 底部提示的估算高度。
      const estimatedHeight = 340;
      const fitBelow = window.innerHeight - rect.bottom - 4;
      const top =
        fitBelow < estimatedHeight && rect.top > fitBelow
          ? Math.max(8, rect.top - estimatedHeight - 4)
          : rect.bottom + 4;
      setPopRect({ top, left: Math.min(rect.left, maxLeft), width });
    };
    measure();
    requestAnimationFrame(() => searchRef.current?.focus());
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, true);
    return () => {
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
    };
  }, [open]);

  // 展开时按渠道拉取模型清单：引擎按供应商去重，已有结果或正在读取时不会重复请求。
  // 依赖档案清单状态：打开下拉时档案可能还在读取，读完后自动补一次请求。
  useEffect(() => {
    if (!open) return;
    void engine.ensureApiModels();
  }, [open, engine, dialog.apiProfilesState]);

  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event) => {
      const target = event.target;
      if (rootRef.current?.contains(target) || popRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  // 搜索词变化或收起时重置高亮，避免下一次打开沿用旧的键盘位置。
  useEffect(() => {
    setActiveIndex(-1);
  }, [query]);

  // 高亮项始终滚动进可见区域：键盘浏览长清单时不会「选中了但看不到」。
  useEffect(() => {
    if (!open || activeIndex < 0) return;
    const element = listRef.current?.querySelector(`[data-fx-option-index="${activeIndex}"]`);
    element?.scrollIntoView({ block: "nearest" });
  }, [open, activeIndex]);

  const pick = (value) => {
    setOpen(false);
    engine.updateDialog({ model: value });
  };

  const row = (option, index) =>
    h(
      "button",
      {
        type: "button",
        id: `${listId}-${index}`,
        className: [
          "fx-profile-row",
          selected === option.value ? "is-selected" : "",
          activeIndex === index ? "is-active" : "",
        ]
          .filter(Boolean)
          .join(" "),
        key: option.value || "__follow__",
        role: "option",
        "aria-selected": selected === option.value ? "true" : "false",
        // 焦点留在搜索框：选项通过方向键 + Enter 操作，避免 Tab 逐个掠过整份清单。
        tabIndex: -1,
        "data-fx-option-index": index,
        onMouseEnter: () => setActiveIndex(index),
        onClick: () => pick(option.value),
      },
      h("span", { className: "fx-profile-row-label" }, option.label),
      option.badge ? h("span", { className: "fx-profile-badge" }, option.badge) : null,
      selected === option.value
        ? h("span", { className: "fx-profile-check" }, iconEl(api, "Check", 12))
        : null,
    );

  const handleSearchKeyDown = (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
      return;
    }
    // Tab 收起下拉并回到触发器：下拉层挂在 body 末尾，放行默认 Tab 会让焦点
    // 逃出模态弹窗，DialogShell 的焦点陷阱也收不到这次 keydown。
    if (event.key === "Tab") {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!options.length) return;
      setActiveIndex((current) => {
        if (event.key === "ArrowDown") {
          return current < 0 ? 0 : Math.min(options.length - 1, current + 1);
        }
        return current < 0 ? options.length - 1 : Math.max(0, current - 1);
      });
      return;
    }
    if (event.key !== "Enter") return;
    event.preventDefault();
    if (activeIndex >= 0 && options[activeIndex]) {
      pick(options[activeIndex].value);
      return;
    }
    // 无高亮时只采用明确的输入目标：自定义模型名或唯一匹配项。
    // 不能默认选第一行，否则在搜索框里按 Enter 会静默改回「跟随默认」。
    if (customHit) {
      pick(customHit);
      return;
    }
    if (search && visible.length === 1) pick(visible[0]);
  };

  const stateRow =
    state === "loading"
      ? h(
          "div",
          { className: "fx-profile-state" },
          h("span", { className: "fx-spin" }, iconEl(api, "Loader2", 12)),
          h("span", null, t("fx.settings.modelsLoading")),
        )
      : state === "error"
        ? h(
            "div",
            { className: "fx-profile-state is-error" },
            h("span", null, t("fx.settings.modelsFailed")),
            h(
              "button",
              {
                type: "button",
                className: "fx-link",
                onClick: () => void engine.ensureApiModels(),
              },
              t("fx.retry"),
            ),
          )
        : state === "noprofile"
          ? h("div", { className: "fx-profile-state" }, t("fx.settings.modelsNoProfile"))
          : null;

  // 未展开时也要说明失败原因：用户不知道需要展开才能重试。
  const stateHint =
    state === "noprofile"
      ? t("fx.settings.modelsNoProfile")
      : state === "error"
        ? t("fx.settings.modelsFailed")
        : null;

  return h(
    "div",
    { className: "fx-setting is-stack" },
    headRow(
      t("fx.settings.model"),
      h(
        "div",
        { className: "fx-combobox", ref: rootRef },
        h(
          "button",
          {
            type: "button",
            className: "fx-combobox-trigger",
            ref: triggerRef,
            "aria-haspopup": "listbox",
            "aria-expanded": open ? "true" : "false",
            onClick: () => setOpen(!open),
          },
          h("span", { className: "fx-combobox-value", title: triggerLabel }, triggerLabel),
          h("span", { className: `fx-combobox-caret ${open ? "is-open" : ""}` }, iconEl(api, "ChevronDown", 12)),
        ),
      ),
    ),
    h(SettingHint, {
      t,
      text: followGlobal ? t("fx.settings.modelHintProject") : t("fx.settings.modelHint"),
      detail: t("fx.settings.modelHintDetail"),
    }),
    stateHint ? h("span", { className: "fx-hint" }, stateHint) : null,
    open && popRect
      ? createPortal(
          h(
            "div",
            {
              className: "fx-combobox-pop",
              ref: popRef,
              style: {
                position: "fixed",
                top: `${popRect.top}px`,
                left: `${popRect.left}px`,
                width: `${popRect.width}px`,
              },
            },
            h("input", {
              className: "fx-search fx-profile-search",
              ref: searchRef,
              type: "text",
              role: "combobox",
              placeholder: t("fx.settings.modelSearch"),
              "aria-label": t("fx.settings.modelSearch"),
              "aria-expanded": "true",
              "aria-controls": listId,
              "aria-autocomplete": "list",
              "aria-activedescendant": activeIndex >= 0 ? `${listId}-${activeIndex}` : undefined,
              value: query,
              onChange: (event) => setQuery(event.target.value),
              onKeyDown: handleSearchKeyDown,
            }),
            stateRow,
            h(
              "div",
              {
                className: "fx-profile-list",
                id: listId,
                ref: listRef,
                role: "listbox",
                "aria-label": t("fx.settings.model"),
              },
              options.map((option, index) => row(option, index)),
              state === "ready" && !models.length
                ? h("div", { className: "fx-profile-empty fx-hint", key: "__empty__" }, t("fx.settings.modelEmpty"))
                : null,
              search && !visible.length && !customHit
                ? h("div", { className: "fx-profile-empty fx-hint", key: "__no-hit__" }, t("fx.settings.modelNoHit"))
                : null,
            ),
            h("div", { className: "fx-combobox-foot fx-hint" }, t("fx.settings.modelEnterHint")),
          ),
          document.body,
        )
      : null,
    // 已保存的模型不在当前渠道清单里：说明它可能属于别的渠道，给出改回默认的入口。
    missing
      ? h(
          "div",
          { className: "fx-warn fx-settings-profile-missing" },
          h(
            "span",
            { className: "fx-settings-profile-missing-text" },
            t("fx.settings.modelMissing", { name: selected }),
          ),
          h(
            "button",
            {
              type: "button",
              className: "fx-btn small",
              onClick: () => engine.updateDialog({ model: "" }),
            },
            followGlobal ? t("fx.settings.modelFollowGlobal") : t("fx.settings.modelClear"),
          ),
        )
      : null,
  );
}

// 设置页的「未保存」判定：口径必须与 engine.saveSettingsDialog 的提交规则一致，
// 否则会出现「提示有改动但保存按钮报无需保存」或反过来的情况。
function sameSeveritySelection(a, b) {
  const left = normalizeSeverityScope(a);
  const right = normalizeSeverityScope(b);
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

function hasPendingSettingsChanges(dialog) {
  const baseline = dialog.baseline || {};
  if (normalizeReviewMode(dialog.reviewMode) !== normalizeReviewMode(baseline.reviewMode)) return true;
  if (Boolean(dialog.autoFixAfterReview) !== Boolean(baseline.autoFixAfterReview)) return true;
  if (Boolean(dialog.autoCleanupAfterFix) !== Boolean(baseline.autoCleanupAfterFix)) return true;
  if ((dialog.autoCleanupAction || "archive") !== (baseline.autoCleanupAction || "archive")) return true;
  if (Boolean(dialog.verifyAfterFix) !== Boolean(baseline.verifyAfterFix)) return true;
  if (Boolean(dialog.autoStageAfterFix) !== Boolean(baseline.autoStageAfterFix)) return true;
  if (Boolean(dialog.showMonitor) !== Boolean(baseline.showMonitor)) return true;
  if (!sameSeveritySelection(dialog.issueSeverities, baseline.issueSeverities)) return true;
  if (
    normalizeCleanupSessionKinds(dialog.autoCleanupSessionKinds).join("|") !==
    normalizeCleanupSessionKinds(baseline.autoCleanupSessionKinds).join("|")
  ) {
    return true;
  }
  const scope = dialog.settingsScope === "project" ? "project" : "global";
  if (scope === "global") {
    if (normalizeParallelLimit(dialog.parallelLimit) !== normalizeParallelLimit(dialog.globalParallelLimit)) return true;
    if (normalizeApiProfile(dialog.apiProfile) !== normalizeApiProfile(dialog.globalApiProfile)) return true;
    if (normalizeModel(dialog.model) !== normalizeModel(dialog.globalModel)) return true;
    return false;
  }
  // 项目作用域：空并行上限表示删除覆盖、回到全局默认，不能按默认值比较。
  const parallelRaw = dialog.parallelLimit;
  const parallelFollowsGlobal = parallelRaw === "" || parallelRaw === null || parallelRaw === undefined;
  const hasProjectParallel = dialog.projectParallelLimit !== null && dialog.projectParallelLimit !== undefined;
  if (parallelFollowsGlobal) {
    if (hasProjectParallel) return true;
  } else if (hasProjectParallel) {
    if (normalizeParallelLimit(parallelRaw) !== normalizeParallelLimit(dialog.projectParallelLimit)) return true;
  } else if (normalizeParallelLimit(parallelRaw) !== normalizeParallelLimit(dialog.globalParallelLimit)) {
    // 项目未覆盖时表单预填全局值：与全局值相同不算改动，保存也不会写入覆盖。
    return true;
  }
  const nextProfile = normalizeApiProfile(dialog.apiProfile);
  const hasProjectProfile = dialog.projectApiProfile !== null && dialog.projectApiProfile !== undefined;
  if (hasProjectProfile) {
    if (nextProfile !== normalizeApiProfile(dialog.projectApiProfile)) return true;
  } else if (nextProfile && nextProfile !== normalizeApiProfile(dialog.globalApiProfile)) {
    // 项目未覆盖时表单展示全局值；选「跟随全局设置」（空串）与现状等价，不算改动。
    return true;
  }
  const nextModel = normalizeModel(dialog.model);
  const hasProjectModel = dialog.projectModel !== null && dialog.projectModel !== undefined;
  if (hasProjectModel) return nextModel !== normalizeModel(dialog.projectModel);
  // 同上：未覆盖时选「跟随全局设置」不会改变生效模型。
  return Boolean(nextModel) && nextModel !== normalizeModel(dialog.globalModel);
}

// 提示词弹窗的「未保存」判定：与 engine.savePromptsDialog 共用 sameCustomPromptSlot，
// 三槽逐个比较，避免两处口径分叉或误按 Esc 静默丢弃整段编辑。
function hasPendingPromptChanges(dialog) {
  const baseline = dialog.baseline || {};
  return CUSTOM_PROMPT_SLOTS.some((slot) => !sameCustomPromptSlot(dialog[slot], baseline[slot]));
}

function SettingsDialog({ dialog, engine, api, t }) {
  const [busy, setBusy] = useState(false);
  // 关闭确认：直接丢弃未保存改动是设置页最常见的误操作，先给一次明确回退机会。
  const [discardArmed, setDiscardArmed] = useState(false);
  // 清除确认：全局作用域下保存会清除本项目的独立执行设置；若本次还带有其它改动，
  // 先要求一次明确确认，避免顺手改一个开关就把项目覆盖静默删掉。
  const [clearArmed, setClearArmed] = useState(false);
  const severities = Array.isArray(dialog.issueSeverities)
    ? dialog.issueSeverities
    : DEFAULT_ISSUE_SEVERITIES;
  const autoCleanup = Boolean(dialog.autoCleanupAfterFix);
  const cleanupAction = dialog.autoCleanupAction || "archive";
  const cleanupSessionKinds = normalizeCleanupSessionKinds(dialog.autoCleanupSessionKinds);
  const reviewMode = dialog.reviewMode || DEFAULT_REVIEW_MODE;
  // 执行作用域：全局默认对所有项目生效，仅当前项目只覆盖 API 供应商、模型与并行上限。
  const scope = dialog.settingsScope === "project" ? "project" : "global";
  const globalParallelLimit = dialog.globalParallelLimit ?? DEFAULT_PARALLEL_LIMIT;
  const globalApiProfile = typeof dialog.globalApiProfile === "string" ? dialog.globalApiProfile : "";
  const globalModel = typeof dialog.globalModel === "string" ? dialog.globalModel : "";
  // null 表示该项目没有覆盖该字段：表单展示全局值，保存时才决定是否写入覆盖。
  const projectParallelLimit =
    dialog.projectParallelLimit === null || dialog.projectParallelLimit === undefined
      ? null
      : dialog.projectParallelLimit;
  const projectApiProfile =
    dialog.projectApiProfile === null || dialog.projectApiProfile === undefined
      ? null
      : dialog.projectApiProfile;
  const projectModel =
    dialog.projectModel === null || dialog.projectModel === undefined ? null : dialog.projectModel;

  // 并行上限：空值合法（全局回退默认 / 项目沿用全局），其余必须是区间内的整数。
  // 过去非法输入会被静默收敛成端点值，用户看到的数字与实际保存值不一致。
  const parallelRaw = dialog.parallelLimit;
  const parallelBlank = parallelRaw === "" || parallelRaw === null || parallelRaw === undefined;
  const parallelNumber = Number(parallelRaw);
  const parallelInvalid =
    !parallelBlank &&
    (!Number.isFinite(parallelNumber) ||
      !Number.isInteger(parallelNumber) ||
      parallelNumber < MIN_PARALLEL_LIMIT ||
      parallelNumber > MAX_PARALLEL_LIMIT);
  const parallelFollowHint = parallelBlank
    ? scope === "project"
      ? t("fx.settings.parallelFollowGlobal", { count: globalParallelLimit })
      : t("fx.settings.parallelBlankDefault", { count: DEFAULT_PARALLEL_LIMIT })
    : "";
  const parallelError = parallelInvalid
    ? t("fx.settings.parallelInvalid", { min: MIN_PARALLEL_LIMIT, max: MAX_PARALLEL_LIMIT })
    : "";
  const parallelId = useId();
  const parallelDescId = useId();

  const dirty = hasPendingSettingsChanges(dialog);
  // 「全局默认」下保存会清除本项目的执行覆盖：即使表单没有任何改动，也要让保存可用，
  // 否则用户切回全局默认后既没有改动项也没有清除入口，无法恢复跟随全局。
  const clearProjectOverrideOnSave = scope === "global" && Boolean(dialog.hasProjectOverride);
  const canSave = dirty || clearProjectOverrideOnSave;
  const projectName = String(dialog.projectName || "").trim();

  // 编辑任何字段都收起「放弃改动」与「保存并清除」确认，避免确认条停留在已经变化的表单上。
  // 同时清除「只重试清除」标记：用户继续编辑即视为新的保存意图，否则本次改动不会写盘。
  const patch = (value) => {
    setDiscardArmed(false);
    setClearArmed(false);
    const next = { ...value, clearRetryPending: false };
    engine.updateDialog(dialog.error ? { ...next, error: "" } : next);
  };

  // 档案显示名：优先宿主的 displayName，取不到时回退档案名；空值表示跟随宿主激活档案。
  const profileLabel = (name) => {
    const key = String(name || "").trim();
    if (!key) return t("fx.settings.apiProfileFollow");
    const found = (dialog.apiProfiles || []).find((item) => item.profileName === key);
    return found?.displayName || key;
  };
  const effectiveModelLabel = dialog.effectiveModel ? dialog.effectiveModel : t("fx.settings.modelFollow");

  // 切换作用域时先暂存当前作用域的执行字段，再优先回填目标作用域的草稿：用户在某个
  // 作用域里改了 API 供应商、模型或并行上限还没保存就切走，切回时不能退回打开弹窗时的快照值。
  // 只有目标作用域还没有草稿时，才用快照值初始化（项目未覆盖的字段展示全局值，避免看到空值）。
  const switchScope = (nextScope) => {
    if (nextScope === scope) return;
    const drafts = dialog.scopeDrafts && typeof dialog.scopeDrafts === "object" ? dialog.scopeDrafts : {};
    const draft = drafts[nextScope];
    const toProject = nextScope === "project";
    patch({
      settingsScope: nextScope,
      // 暂存与回填写在同一次 patch 里：updateDialog 是浅合并，分两次写会互相覆盖。
      scopeDrafts: {
        ...drafts,
        [scope]: { parallelLimit: dialog.parallelLimit, apiProfile: dialog.apiProfile, model: dialog.model },
      },
      // 草稿保留原始表单值（含空串表示「跟随全局」），因此按类型判断而不是按真值判断。
      parallelLimit:
        draft && typeof draft.parallelLimit !== "undefined"
          ? draft.parallelLimit
          : toProject
            ? projectParallelLimit ?? globalParallelLimit
            : globalParallelLimit,
      apiProfile:
        draft && typeof draft.apiProfile === "string"
          ? draft.apiProfile
          : toProject
            ? projectApiProfile ?? globalApiProfile
            : globalApiProfile,
      model:
        draft && typeof draft.model === "string"
          ? draft.model
          : toProject
            ? projectModel ?? globalModel
            : globalModel,
      // 作用域切换后模型清单的渠道归属可能变化：清空旧清单，下次展开重新读取。
      models: [],
      modelsState: "idle",
      modelsProfile: "",
    });
  };

  // 整行都是 label：点标题或圆钮都能切换。说明用渐进披露，首屏只留一句摘要。
  const switchRow = (label, hint, detail, checked, onChange) =>
    h(
      "label",
      { className: "fx-setting is-toggle" },
      h(
        "span",
        { className: "fx-setting-main" },
        h("span", { className: "fx-setting-name" }, label),
        h(SettingHint, { t, text: hint, detail }),
      ),
      h(
        "span",
        { className: "fx-switch" },
        h("input", {
          type: "checkbox",
          checked,
          onChange: (event) => onChange(event.target.checked),
        }),
        h("span", { className: "fx-switch-track", "aria-hidden": "true" }),
      ),
    );

  // 首行：名称在左、控件在右；说明由调用方放在下一行，跨整行展示。
  const headRow = (label, control) =>
    h(
      "div",
      { className: "fx-setting-head" },
      h("span", { className: "fx-setting-name" }, label),
      control,
    );

  // 关闭前先确认：未保存的改动直接丢弃是设置页最高频的误操作。
  const requestClose = () => {
    if (busy) return;
    if (!dirty) {
      engine.closeDialog();
      return;
    }
    // 关闭确认与保存确认互斥：只保留当前这一条确认条。
    setClearArmed(false);
    setDiscardArmed(true);
  };

  // 保存入口：全局作用域下只要本项目仍有执行覆盖，保存前一律先确认「保存并清除」，
  // 防止用户在「全局默认」页里随手点一次保存就把本项目的独立执行设置静默删掉。
  // 即使本次没有任何其它改动，清除也必须经过确认：与「有改动才需确认」的口径保持一致。
  const requestSave = async (force = false) => {
    if (busy) return;
    if (!force && clearProjectOverrideOnSave) {
      setDiscardArmed(false);
      setClearArmed(true);
      return;
    }
    setClearArmed(false);
    setBusy(true);
    try {
      await engine.confirmDialog();
    } finally {
      setBusy(false);
    }
  };

  const body = h(
    "div",
    { className: "fx-settings" },
    // 设置读取失败时弹窗展示的是默认值：提示用户保存只会写入实际改动的项。
    dialog.loadFailed ? h("div", { className: "fx-warn" }, t("fx.settings.loadFailedNotice")) : null,
    // 项目执行覆盖读取失败：生效值已回退到全局默认，必须说明原因，
    // 否则用户会以为项目独立设置仍然生效。
    dialog.overrideUnavailable
      ? h(
          "div",
          { className: "fx-warn" },
          t("fx.settings.overrideUnavailable", {
            error: dialog.overrideError || "-",
            key: dialog.overrideErrorKey || "-",
          }),
        )
      : null,
    // 一、作用范围：决定下面「执行」分组的写入目标。
    h(
      "section",
      { className: "fx-settings-section" },
      h("div", { className: "fx-settings-section-title" }, t("fx.settings.groupScope")),
      h(
        "div",
        { className: "fx-settings-card" },
        h(
          "div",
          { className: "fx-setting is-stack" },
          h(
            "div",
            { className: "fx-setting-head" },
            h(
              "span",
              { className: "fx-setting-name" },
              t("fx.settings.scope"),
            ),
            h(
              "div",
              {
                className: "fx-segment",
                role: "radiogroup",
                "aria-label": t("fx.settings.scope"),
              },
              [
                { id: "global", label: t("fx.settings.scopeGlobal") },
                { id: "project", label: t("fx.settings.scopeProject") },
              ].map((item) =>
                h(
                  "label",
                  {
                    className: `fx-segment-item ${scope === item.id ? "is-active" : ""}`,
                    key: item.id,
                  },
                  h("input", {
                    type: "radio",
                    name: "fx-settings-scope",
                    checked: scope === item.id,
                    onChange: () => switchScope(item.id),
                  }),
                  h("span", null, item.label),
                ),
              ),
            ),
          ),
          h(SettingHint, {
            t,
            text: t("fx.settings.scopeHint"),
            detail: t("fx.settings.scopeHintDetail"),
          }),
          h(
            "span",
            { className: "fx-hint fx-settings-scope-effective" },
            // 项目覆盖读取失败时生效值就是全局默认：在生效值处直接说明，
            // 不能让用户按「当前生效」的常规文案误以为项目独立设置仍然有效。
            dialog.overrideUnavailable
              ? t("fx.settings.scopeEffectiveUnavailable", {
                  profile: profileLabel(dialog.effectiveApiProfile),
                  model: effectiveModelLabel,
                  count: dialog.effectiveParallelLimit ?? globalParallelLimit,
                })
              : t("fx.settings.scopeEffective", {
                  profile: profileLabel(dialog.effectiveApiProfile),
                  model: effectiveModelLabel,
                  count: dialog.effectiveParallelLimit ?? globalParallelLimit,
                }),
          ),
          // 全局作用域下说明项目侧状态；读取失败已由上方告警说明原因，这里不重复。
          scope === "global" && !dialog.overrideUnavailable
            ? h(
                "span",
                { className: "fx-hint" },
                dialog.hasProjectOverride
                  ? t("fx.settings.scopeGlobalActive")
                  : t("fx.settings.scopeProjectNone"),
              )
            : null,
          // 清除入口只在项目作用域且确有覆盖时出现：清除后回到完全跟随全局默认。
          scope === "project" && dialog.hasProjectOverride
            ? h(
                "div",
                { className: "fx-settings-scope-actions" },
                h(
                  "button",
                  {
                    type: "button",
                    // 带描边的常规按钮：此前用 ghost 收成纯文字，用户看不出这里可以点。
                    className: "fx-btn small",
                    disabled: busy,
                    onClick: async () => {
                      setBusy(true);
                      // 重试前清掉上一轮的失败说明，与保存按钮重试时的口径一致。
                      engine.updateDialog({ error: "" });
                      try {
                        await engine.clearProjectExecutionOverride();
                        setDiscardArmed(false);
                      } catch (error) {
                        // 引擎出现未预期异常时也要在弹窗内留痕，避免点击毫无反馈。
                        engine.updateDialog({ error: String(error?.message || error) });
                      } finally {
                        setBusy(false);
                      }
                    },
                  },
                  t("fx.settings.projectOverrideClear"),
                ),
              )
            : null,
        ),
      ),
    ),
    // 二、执行：只有这三项支持按项目覆盖。
    h(
      "section",
      { className: "fx-settings-section" },
      h("div", { className: "fx-settings-section-title" }, t("fx.settings.groupExecution")),
      h(
        "div",
        { className: "fx-settings-card" },
        // API 供应商：可搜索下拉框，顺序与宿主全局设置的档案列表一致。
        h(ApiProfilePicker, {
          dialog,
          engine,
          api,
          t,
          headRow,
        }),
        // 模型：跟随当前渠道的可用模型清单，清单拉不到时可直接填写模型名。
        h(ModelPicker, {
          dialog,
          engine,
          api,
          t,
          headRow,
          scope,
        }),
        h(
          "div",
          { className: "fx-setting is-stack" },
          h(
            "div",
            { className: "fx-setting-head" },
            h(
              "label",
              { className: "fx-setting-name", for: parallelId },
              t("fx.settings.parallel"),
            ),
            h("input", {
              id: parallelId,
              className: `fx-settings-number${parallelInvalid ? " is-invalid" : ""}`,
              type: "number",
              min: MIN_PARALLEL_LIMIT,
              max: MAX_PARALLEL_LIMIT,
              step: 1,
              inputMode: "numeric",
              value: dialog.parallelLimit,
              "aria-invalid": parallelInvalid ? "true" : "false",
              "aria-describedby": parallelDescId,
              onChange: (event) => patch({ parallelLimit: event.target.value }),
            }),
          ),
          h(SettingHint, {
            t,
            text: t("fx.settings.parallelHint"),
            detail: t("fx.settings.parallelHintDetail"),
          }),
          h(
            "span",
            { id: parallelDescId, className: "fx-hint" },
            t("fx.settings.parallelRange", {
              min: MIN_PARALLEL_LIMIT,
              max: MAX_PARALLEL_LIMIT,
              default: DEFAULT_PARALLEL_LIMIT,
            }),
          ),
          // 空值与非法值给出的结果完全不同：空值是「沿用」，非法值不能静默钳制。
          parallelError
            ? h("span", { className: "fx-hint is-error", role: "alert" }, parallelError)
            : parallelFollowHint
              ? h("span", { className: "fx-hint" }, parallelFollowHint)
              : null,
        ),
      ),
    ),
    // 三、审查与修复：审查方式与严重度范围都是全局设置。
    h(
      "section",
      { className: "fx-settings-section" },
      h("div", { className: "fx-settings-section-title" }, t("fx.settings.groupReview")),
      // 该分组不接受项目覆盖：项目作用域下必须写明写入范围，避免误以为只影响本项目。
      scope === "project"
        ? h("div", { className: "fx-hint" }, t("fx.settings.groupGlobalNote"))
        : null,
      h(
        "div",
        { className: "fx-settings-card" },
        // 审查方式：决定打开审查弹窗时默认勾选的变更范围。
        h(
          "div",
          { className: "fx-setting is-stack" },
          headRow(
            t("fx.settings.reviewMode"),
            h(
              "div",
              {
                className: "fx-segment",
                role: "radiogroup",
                "aria-label": t("fx.settings.reviewMode"),
              },
              REVIEW_MODES.map((mode) =>
                h(
                  "label",
                  {
                    className: `fx-segment-item ${reviewMode === mode ? "is-active" : ""}`,
                    key: mode,
                  },
                  h("input", {
                    type: "radio",
                    name: "fx-review-mode",
                    checked: reviewMode === mode,
                    onChange: () => patch({ reviewMode: mode }),
                  }),
                  h("span", null, t(`fx.settings.reviewMode.${mode}`)),
                ),
              ),
            ),
          ),
          h(SettingHint, {
            t,
            text: t("fx.settings.reviewModeHint"),
            detail: t("fx.settings.reviewModeHintDetail"),
          }),
        ),
        h(
          "div",
          { className: "fx-setting is-stack" },
          headRow(t("fx.settings.severityScope"), null),
          h(
            "div",
            { className: "fx-check-list" },
            ISSUE_SEVERITIES.map((severity) => {
              // 只剩一项时禁用取消：过去会立即被归一化回默认范围，看起来像点了没反应。
              const locked = severities.length <= 1 && severities.includes(severity);
              return h(
                "label",
                { className: `fx-check-row${locked ? " is-locked" : ""}`, key: severity },
                h("input", {
                  type: "checkbox",
                  checked: severities.includes(severity),
                  disabled: locked,
                  title: locked ? t("fx.settings.severityLastKeep") : undefined,
                  onChange: (event) => {
                    const next = event.target.checked
                      ? [...severities, severity]
                      : severities.filter((item) => item !== severity);
                    // 全部取消时 normalizeSeverityScope 会恢复默认范围，避免出现空清单。
                    patch({ issueSeverities: normalizeSeverityScope(next) });
                  },
                }),
                h("span", null, severityLabel(t, severity)),
              );
            }),
          ),
          severities.length <= 1
            ? h("span", { className: "fx-hint" }, t("fx.settings.severityLastKeep"))
            : null,
          h(SettingHint, {
            t,
            text: t("fx.settings.severityScopeHint"),
            detail: t("fx.settings.severityScopeHintDetail"),
          }),
        ),
      ),
    ),
    // 四、自动化：全部写入全局默认。
    h(
      "section",
      { className: "fx-settings-section" },
      h("div", { className: "fx-settings-section-title" }, t("fx.settings.groupAutomation")),
      // 自动化开关一律写全局默认：项目作用域下同样提示，避免误以为只改本项目。
      scope === "project"
        ? h("div", { className: "fx-hint" }, t("fx.settings.groupGlobalNote"))
        : null,
      h(
        "div",
        { className: "fx-settings-card" },
        switchRow(
          t("fx.settings.autoFix"),
          t("fx.settings.autoFixHint"),
          t("fx.settings.autoFixHintDetail"),
          dialog.autoFixAfterReview,
          (checked) => patch({ autoFixAfterReview: checked }),
        ),
        switchRow(
          t("fx.settings.verify"),
          t("fx.settings.verifyHint"),
          t("fx.settings.verifyHintDetail"),
          dialog.verifyAfterFix,
          (checked) => patch({ verifyAfterFix: checked }),
        ),
        switchRow(
          t("fx.settings.stageAfterFix"),
          t("fx.settings.stageAfterFixHint"),
          t("fx.settings.stageAfterFixHintDetail"),
          dialog.autoStageAfterFix === true,
          (checked) => patch({ autoStageAfterFix: checked }),
        ),
        switchRow(
          t("fx.settings.autoCleanup"),
          t("fx.settings.autoCleanupHint"),
          t("fx.settings.autoCleanupHintDetail"),
          dialog.autoCleanupAfterFix,
          (checked) => patch({ autoCleanupAfterFix: checked }),
        ),
        autoCleanup
          ? h(
              "div",
              { className: "fx-setting fx-setting-sub" },
              h(
                "span",
                { className: "fx-setting-main" },
                h("span", { className: "fx-setting-name" }, t("fx.settings.autoCleanupAction")),
              ),
              h(
                "div",
                {
                  className: "fx-segment",
                  role: "radiogroup",
                  "aria-label": t("fx.settings.autoCleanupAction"),
                },
                ["archive", "delete"].map((action) =>
                  h(
                    "label",
                    {
                      className: [
                        "fx-segment-item",
                        cleanupAction === action ? "is-active" : "",
                        action === "delete" ? "is-danger" : "",
                      ]
                        .filter(Boolean)
                        .join(" "),
                      key: action,
                    },
                    h("input", {
                      type: "radio",
                      name: "fx-auto-cleanup-action",
                      checked: cleanupAction === action,
                      onChange: () => patch({ autoCleanupAction: action }),
                    }),
                    h(
                      "span",
                      null,
                      action === "archive"
                        ? t("fx.settings.cleanupArchive")
                        : t("fx.settings.cleanupDelete"),
                    ),
                  ),
                ),
              ),
            )
          : null,
        autoCleanup
          ? h(
              "div",
              { className: "fx-setting fx-setting-sub is-stack" },
              headRow(
                t("fx.settings.autoCleanupSessions"),
                h(
                  "div",
                  { className: "fx-check-list" },
                  CLEANUP_SESSION_KINDS.map((kind) =>
                    h(
                      "label",
                      { className: "fx-check-row", key: kind },
                      h("input", {
                        type: "checkbox",
                        checked: cleanupSessionKinds.includes(kind),
                        onChange: (event) => {
                          const next = event.target.checked
                            ? [...cleanupSessionKinds, kind]
                            : cleanupSessionKinds.filter((item) => item !== kind);
                          patch({
                            autoCleanupSessionKinds: normalizeCleanupSessionKinds(next),
                          });
                        },
                      }),
                      h("span", null, t(CLEANUP_SESSION_LABEL_KEYS[kind])),
                    ),
                  ),
                ),
              ),
              h(SettingHint, {
                t,
                text: t("fx.settings.autoCleanupSessionsHint"),
                detail: t("fx.settings.autoCleanupSessionsHintDetail"),
              }),
            )
          : null,
      ),
    ),
    // 五、界面：只影响本地显示，不改变执行行为。
    h(
      "section",
      { className: "fx-settings-section" },
      h("div", { className: "fx-settings-section-title" }, t("fx.settings.groupInterface")),
      // 显示开关同样写全局默认：项目作用域下也要说明写入范围。
      scope === "project"
        ? h("div", { className: "fx-hint" }, t("fx.settings.groupGlobalNote"))
        : null,
      h(
        "div",
        { className: "fx-settings-card" },
        switchRow(
          t("fx.settings.showMonitor"),
          t("fx.settings.showMonitorHint"),
          t("fx.settings.showMonitorHintDetail"),
          dialog.showMonitor !== false,
          (checked) => patch({ showMonitor: checked }),
        ),
      ),
    ),
  );
  const footer = h(
    "div",
    { className: "fx-settings-foot-wrap" },
    // 未保存确认条：关闭动作只在用户明确选择「放弃改动」后才执行。
    discardArmed
      ? h(
          "div",
          { className: "fx-discard-bar", role: "alert" },
          h("span", { className: "fx-hint" }, t("fx.settings.discardConfirm")),
          h(
            "button",
            { type: "button", className: "fx-btn small", onClick: () => setDiscardArmed(false) },
            t("fx.settings.keepEditing"),
          ),
          h(
            "button",
            { type: "button", className: "fx-btn small danger", onClick: () => engine.closeDialog() },
            t("fx.settings.discard"),
          ),
        )
      : null,
    // 清除确认条：保存会删掉本项目的独立执行设置，即使本次没有其它改动也要确认。
    clearArmed
      ? h(
          "div",
          { className: "fx-discard-bar", role: "alert" },
          h("span", { className: "fx-hint" }, t("fx.settings.clearProjectConfirm")),
          h(
            "button",
            { type: "button", className: "fx-btn small", onClick: () => setClearArmed(false) },
            t("fx.settings.cancel"),
          ),
          h(
            "button",
            {
              type: "button",
              className: "fx-btn small danger",
              disabled: busy,
              onClick: () => void requestSave(true),
            },
            t("fx.settings.clearProjectConfirmOk"),
          ),
        )
      : null,
    h(
      "div",
      { className: "fx-settings-foot" },
      // 保存按钮不可用时要说明原因：无改动、输入非法、正在保存。
      // 清除说明常驻：即使本次还有其它未保存改动，也不能把「保存会清除本项目设置」挤掉。
      h(
        "span",
        { className: `fx-hint${parallelInvalid ? " is-error" : ""}`, role: "status", "aria-live": "polite" },
        parallelInvalid
          ? t("fx.settings.parallelInvalid", { min: MIN_PARALLEL_LIMIT, max: MAX_PARALLEL_LIMIT })
          : dirty && clearProjectOverrideOnSave
            ? t("fx.settings.unsavedWithClear")
            : dirty
              ? t("fx.settings.unsaved")
              : clearProjectOverrideOnSave
                ? t("fx.settings.scopeGlobalSaveHint")
                : "",
      ),
      h(
        "div",
        { className: "fx-dialog-actions" },
        h(
          "button",
          { type: "button", className: "fx-btn", disabled: busy, onClick: requestClose },
          t("fx.settings.cancel"),
        ),
        h(
          "button",
          {
            type: "button",
            className: "fx-btn primary",
            disabled: busy || parallelInvalid || !canSave,
            onClick: () => void requestSave(),
          },
          busy ? iconEl(api, "Loader2", 12, 1.9, "fx-spin") : null,
          t(busy ? "fx.settings.saving" : "fx.settings.save"),
        ),
      ),
    ),
  );
  return h(
    DialogShell,
    {
      title: t("fx.settings.title"),
      // 副标题直接说明写入范围，避免用户在错误的层级里改设置。
      description:
        scope === "project"
          ? projectName
            ? t("fx.settings.descProject", { project: projectName })
            : t("fx.settings.scopeProject")
          : t("fx.settings.descGlobal"),
      closeLabel: t("fx.close"),
      api,
      error: dialog.error,
      onClose: requestClose,
      footer,
      variant: "settings",
    },
    body,
  );
}

function Dialogs({ dialog, snapshot, engine, api, t }) {
  if (!dialog) return null;
  if (dialog.type === "review") {
    return h(ReviewDialog, { dialog, snapshot, engine, api, t });
  }
  if (dialog.type === "fix") {
    return h(FixDialog, { dialog, snapshot, engine, api, t });
  }
  if (dialog.type === "verify") {
    return h(VerifyDialog, { dialog, snapshot, engine, api, t });
  }
  if (dialog.type === "cleanup") {
    return h(CleanupDialog, { dialog, snapshot, engine, api, t });
  }
  if (dialog.type === "delete") {
    return h(DeleteDialog, { dialog, snapshot, engine, api, t });
  }
  if (dialog.type === "settings") {
    return h(SettingsDialog, { dialog, snapshot, engine, api, t });
  }
  if (dialog.type === "prompts") {
    return h(PromptsDialog, { dialog, engine, api, t });
  }
  return null;
}

// 自定义提示词编辑弹窗：三类插槽 = 只读固定规则 + 可编辑附加要求（开关 + 多行文本）。
// 固定规则来自与构建函数同一份文案源，展示与实际注入内容不会漂移。
function PromptsDialog({ dialog, engine, api, t }) {
  const [busy, setBusy] = useState(false);
  // 关闭确认：单槽上限 2000 字符，误按 Esc 或点关闭会整段丢失本次编辑，先给一次回退机会。
  const [discardArmed, setDiscardArmed] = useState(false);
  const [expanded, setExpanded] = useState(() => new Set());
  const dirty = hasPendingPromptChanges(dialog);
  const toggleRules = (slot) => {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(slot)) next.delete(slot);
      else next.add(slot);
      return next;
    });
  };
  // 编辑任何字段都收起「放弃改动」确认，避免确认条停留在已经变化的表单上。
  const patchSlot = (slot, value) => {
    setDiscardArmed(false);
    engine.updateDialog({ [slot]: value });
  };
  const requestClose = () => {
    if (busy) return;
    if (!dirty) {
      engine.closeDialog();
      return;
    }
    setDiscardArmed(true);
  };
  const body = h(
    "div",
    { className: "fx-prompts" },
    dialog.loadFailed ? h("div", { className: "fx-warn" }, t("fx.settings.loadFailedNotice")) : null,
    h("p", { className: "fx-prompts-desc" }, t("fx.prompts.description")),
    CUSTOM_PROMPT_SLOTS.map((slot) =>
      h(
        "section",
        { className: "fx-prompts-slot", key: slot },
        h(
          "label",
          { className: "fx-prompts-slot-head" },
          h(
            "div",
            { className: "fx-setting-main" },
            h("span", { className: "fx-setting-name" }, t(`fx.prompts.slot.${slot}`)),
            h("span", { className: "fx-hint" }, t(`fx.prompts.slotHint.${slot}`)),
          ),
          h(
            "span",
            { className: "fx-switch" },
            h("input", {
              type: "checkbox",
              checked: dialog[slot]?.enabled === true,
              "aria-label": t(`fx.prompts.slot.${slot}`),
              onChange: (event) =>
                patchSlot(slot, { ...dialog[slot], enabled: event.target.checked }),
            }),
            h("span", { className: "fx-switch-track", "aria-hidden": "true" }),
          ),
        ),
        h("textarea", {
          className: "fx-prompts-input",
          rows: 4,
          placeholder: t(`fx.prompts.placeholder.${slot}`),
          value: dialog[slot]?.text || "",
          maxLength: MAX_CUSTOM_PROMPT_CHARS,
          disabled: dialog[slot]?.enabled !== true,
          onChange: (event) =>
            patchSlot(slot, { ...dialog[slot], text: event.target.value }),
        }),
        h(
          "div",
          { className: "fx-prompts-meta" },
          h(
            "span",
            { className: "fx-hint" },
            t("fx.prompts.chars", { count: (dialog[slot]?.text || "").length, max: MAX_CUSTOM_PROMPT_CHARS }),
          ),
          h(
            "button",
            { className: "fx-prompts-toggle", onClick: () => toggleRules(slot) },
            expanded.has(slot) ? t("fx.issues.less") : t("fx.prompts.defaultRules"),
          ),
        ),
        expanded.has(slot)
          ? h("pre", { className: "fx-prompts-rules" }, defaultRulesForSlot(slot, api?.locale))
          : null,
      ),
    ),
    h("div", { className: "fx-prompts-note" }, t("fx.prompts.conflictNote")),
  );
  const footer = h(
    "div",
    { className: "fx-settings-foot-wrap" },
    // 未保存确认条：关闭动作只在用户明确选择「放弃改动」后才执行。
    discardArmed
      ? h(
          "div",
          { className: "fx-discard-bar", role: "alert" },
          h("span", { className: "fx-hint" }, t("fx.settings.discardConfirm")),
          h(
            "button",
            { type: "button", className: "fx-btn small", onClick: () => setDiscardArmed(false) },
            t("fx.settings.keepEditing"),
          ),
          h(
            "button",
            { type: "button", className: "fx-btn small danger", onClick: () => engine.closeDialog() },
            t("fx.settings.discard"),
          ),
        )
      : null,
    h(
      "div",
      { className: "fx-dialog-actions" },
      h("button", { type: "button", className: "fx-btn", disabled: busy, onClick: requestClose }, t("fx.settings.cancel")),
      h(
        "button",
        {
          type: "button",
          className: "fx-btn primary",
          disabled: busy || !dirty,
          onClick: async () => {
            setBusy(true);
            await engine.confirmDialog();
            setBusy(false);
          },
        },
        t("fx.settings.save"),
      ),
    ),
  );
  return h(
    DialogShell,
    { title: t("fx.prompts.title"), closeLabel: t("fx.close"), api, error: dialog.error, onClose: requestClose, footer },
    body,
  );
}

export { Dialogs };
