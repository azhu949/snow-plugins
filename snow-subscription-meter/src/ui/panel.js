// 浮层视图：主视图（订阅余量）/ 登录视图 / 设置视图。
// 纯展示组件：只接收引擎状态与动作，不直接读 GM_* 或发请求。
import { h } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { normalizeServerUrl } from "../api.js";
import { REFRESH_OPTIONS } from "../constants.js";
import {
  formatClock,
  formatMoney,
  formatSlashDateTime,
  fullNumber,
  quotaToAmount,
  resolveCurrency,
  windowKeyLabel,
} from "../format.js";
import { Icon } from "./icons.js";

function statusLabel(t, status) {
  const key = `status.${String(status || "").toLowerCase()}`;
  const label = t(key);
  return label === key ? String(status || "") : label;
}

function errorMessage(t, error) {
  if (!error) return "";
  if (error.code === "unauthorized") return t("error.unauthorized");
  if (error.code === "http") return t("error.http", { status: error.status });
  if (error.code === "api") return t("error.api", { message: error.message });
  if (error.code === "network") return t("error.network", { message: error.message });
  if (error.code === "invalid-url") return t("login.invalidUrl");
  if (error.code === "insecure-url") return t("error.insecureUrl");
  if (error.code === "missing-token") return t("login.required");
  return error.message || t("error.shape");
}

function QuotaBar({ value }) {
  const percent = Math.max(0, Math.min(100, value * 100));
  return h(
    "div",
    {
      class: "sq-bar",
      role: "progressbar",
      "aria-valuemin": "0",
      "aria-valuemax": "100",
      "aria-valuenow": String(Math.round(percent)),
    },
    h("span", { class: "sq-bar-fill", style: { width: `${percent}%` } }),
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
  const { snapshot, error, refreshing, cachedAt } = state;
  const active = snapshot ? snapshot.active : null;
  const plan = snapshot && snapshot.plan ? snapshot.plan : null;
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
  function amountText(quota) {
    if (tokensMode) return t("panel.tokens", { amount: fullNumber(quota) });
    const value = quotaToAmount(quota, quotaPerUnit);
    return value === null ? "—" : formatMoney(value, currency);
  }
  // 快照可能来自几小时前的缓存：剩余天数与过期判断按当前时间重算，不直接用解析时的结果。
  const nowSeconds = Math.floor(Date.now() / 1000);
  const secondsLeft = active && active.endTime > 0 ? active.endTime - nowSeconds : 0;
  const daysLeft = secondsLeft > 0 ? Math.ceil(secondsLeft / 86400) : 0;
  const expired = Boolean(active && active.endTime > 0 && secondsLeft <= 0);
  const updated = formatClock(cachedAt);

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
            state.hasToken
              ? h(
                  "button",
                  { type: "button", class: "sq-text-btn", onClick: () => void actions.refresh() },
                  t("panel.refresh"),
                )
              : h(
                  "button",
                  { type: "button", class: "sq-text-btn", onClick: () => actions.setView("login") },
                  t("login.title"),
                ),
          ),
    );
  }

  if (!active) {
    return h(
      "div",
      { class: "sq-body" },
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
    (plan && plan.title) || active.group || t("panel.planFallback", { id: active.planId || active.id || "-" });
  const totalUsedText = amountText(active.used);

  return h(
    "div",
    { class: "sq-body" },
    h(
      "section",
      { class: `sq-hero${expired ? " is-expired" : ""}` },
      h(
        "div",
        { class: "sq-hero-head" },
        h("span", { class: "sq-dot", "aria-hidden": "true" }),
        h("strong", { class: "sq-plan" }, planTitle),
        h("span", { class: "sq-sub-id" }, `· ${t("panel.subscriptionId", { id: active.id })}`),
        h("span", { class: "sq-badge" }, statusLabel(t, active.status)),
        active.endTime > 0
          ? h(
              "span",
              { class: "sq-days-left" },
              daysLeft > 0 ? t("panel.daysLeft", { days: daysLeft }) : t("panel.expired"),
            )
          : null,
      ),
      active.endTime > 0
        ? h(
            "div",
            { class: "sq-period" },
            h(Icon, { name: "Clock", size: 12 }),
            h("span", null, t("panel.until", { time: formatSlashDateTime(active.endTime) })),
          )
        : null,
    ),
    h(
      "section",
      { class: "sq-windows" },
      active.windows.length === 0
        ? h("p", { class: "sq-muted" }, t("panel.windowNone"))
        : active.windows.map((item) => {
            const usedText = amountText(item.used);
            const limitText = item.limit > 0 ? amountText(item.limit) : "";
            const remaining = item.remainingPercent === null ? null : Math.round(item.remainingPercent * 100);
            return h(
              "div",
              { class: "sq-window", key: `${item.key}-${item.startTime}` },
              h(
                "div",
                { class: "sq-window-head" },
                h("span", { class: "sq-window-name" }, windowKeyLabel(t, item.key)),
                h(
                  "span",
                  { class: "sq-window-amount" },
                  item.limit > 0 ? `${usedText}/${limitText}` : usedText,
                ),
                remaining === null
                  ? null
                  : h(
                      "span",
                      { class: "sq-window-remaining" },
                      t("panel.remainingPercent", { percent: remaining }),
                    ),
              ),
              item.endTime > 0
                ? h(
                    "div",
                    { class: "sq-window-reset" },
                    t("panel.nextReset", { time: formatSlashDateTime(item.endTime) }),
                  )
                : null,
              item.percentUsed === null ? null : h(QuotaBar, { value: item.percentUsed }),
            );
          }),
    ),
    amountsUnknown ? h("p", { class: "sq-hint" }, t("panel.rateUnknown")) : null,
    error ? h("p", { class: "sq-inline-error" }, errorMessage(t, error)) : null,
    h(
      "footer",
      { class: "sq-foot" },
      h("span", null, updated ? t("panel.updated", { time: updated }) : ""),
      h("span", { class: "sq-foot-tag" }, t("panel.totalUsed", { amount: totalUsedText })),
    ),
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

function SettingsView({ t, state, actions }) {
  const [serverUrl, setServerUrl] = useState(state.settings.serverUrl);
  const [refreshSec, setRefreshSec] = useState(state.settings.refreshSec);
  const [formError, setFormError] = useState("");
  const [saved, setSaved] = useState(false);
  const [relogin, setRelogin] = useState(false);
  const options = useMemo(() => {
    const values = new Set([...REFRESH_OPTIONS, state.settings.refreshSec]);
    return Array.from(values).sort((a, b) => a - b);
  }, [state.settings.refreshSec]);

  function submit(event) {
    event.preventDefault();
    let normalized;
    try {
      normalized = normalizeServerUrl(serverUrl);
    } catch {
      setFormError(t("login.invalidUrl"));
      return;
    }
    setFormError("");
    // 地址变更会清空本机 token：保存后直接提示需要重新登录。
    const tokenWillClear = state.hasToken && normalized !== state.settings.serverUrl;
    actions.saveSettings({ serverUrl: normalized, refreshSec });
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
      { class: "sq-field" },
      h("span", null, t("settings.refresh")),
      h(
        "select",
        {
          value: String(refreshSec),
          onChange: (event) => setRefreshSec(Number(event.currentTarget.value)),
        },
        options.map((value) =>
          h("option", { value: String(value), key: value }, t("settings.refreshValue", { sec: value })),
        ),
      ),
    ),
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
    view === "login" ? t("login.title") : view === "settings" ? t("settings.title") : t("panel.title");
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
        : h(MainView, { t, state, actions }),
  );
}
