// 客户端脚本入口：注入样式、初始化引擎、挂载悬浮胶囊（或顶栏徽标）与浮层。
// 脚本插件没有面板容器，界面由脚本自建：顶栏形态把徽标挂在顶栏动作按钮组最左侧
// （检查点时间轴按钮存在时即其左侧），找不到标准顶栏时退回悬浮胶囊 —— 顶栏卡片的
// backdrop-filter 会成为 fixed 的包含块，使按视口坐标算出的 left/top 被当成卡片内坐标，
// 默认位与拖动都会错位。
// 浮层挂在 body 下的独立 Preact root，关闭时只隐藏不卸载。
import { h, render } from "preact";
import { STORAGE_KEYS } from "../constants.js";
import { createEngine } from "../engine.js";
import { createT } from "../i18n.js";
import MeterPanel, { requestLeave } from "../ui/meter-panel.js";
import { iconMarkup } from "../ui/icons.js";
import { formatAgo, formatCost, formatCostPair, formatExactTokens, formatPercent, withFxRate } from "../ui/format.js";
import { clamp, compactTokens } from "../util.js";
import { createScriptApi, createScriptStorage, hasScriptHost } from "./api.js";
import styles from "../../style.css";

const BADGE_HOST_ID = "snow-token-meter-badge";
const PANEL_HOST_ID = "snow-token-meter-panel";
// 单实例令牌：宿主热更新或重复注入会各建一套徽标，顶栏就会出现两个同款胶囊。
const OWNER_ELEMENT_ID = "snow-token-meter-owner";
// 顶栏形态的落点：顶栏动作按钮组最左侧（时间轴按钮存在时即其左侧），找不到顶栏时退回悬浮兜底。
// 动作按钮（时间轴 / 待办 / 代码库）都是条件渲染，按文档顺序取最左侧已渲染的节点作锚点，
// 保证时间轴出现或消失时徽标都停在按钮组之前，不会被反复搬动。
const TOPBAR_MAIN_SELECTOR = ".top-bar-main";
const TOPBAR_TIMELINE_SELECTOR = ".top-bar-timeline-menu";
const TOPBAR_TRAILING_SELECTOR = ".top-bar-main-trailing";
const TOPBAR_ACTION_ANCHOR_SELECTOR = [
  TOPBAR_TIMELINE_SELECTOR,
  ".top-bar-todo-menu",
  ".top-bar-codebase-sync",
  TOPBAR_TRAILING_SELECTOR,
].join(", ");
const TOPBAR_ANCHOR = "topbar";
// 宿主 React 重渲染后补挂的防抖窗口：太短会与宿主渲染互相推挤，太长会明显闪烁。
const REMOUNT_DEBOUNCE_MS = 100;
const DRAG_THRESHOLD_PX = 3;
const PANEL_MAX_WIDTH = 400;
const PANEL_MIN_WIDTH = 240;
const VIEWPORT_GUTTER = 8;
const ANCHOR_GAP = 8;
// 悬浮形态的默认位置：与顶栏同一行垂直居中；量不到顶栏时贴住视口顶部。
const FALLBACK_FLOAT_TOP = 8;
const FALLBACK_BADGE_HEIGHT = 30;
// 窗口尺寸变化后回写悬浮坐标的去抖窗口：避免拖动窗口边缘时连续写存储并重置自动刷新定时器。
const FLOAT_PERSIST_DEBOUNCE_MS = 200;
const COVERAGE_WARN = 0.95;
// 胶囊动效时长：必须与 style.css 的过渡时间一致，脚本只用它安排收尾与清理。
const MORPH_OPEN_MS = 240;
const MORPH_CLOSE_MS = 170;
const BADGE_PULSE_MS = 480;
// 徽标悬停浮层：宽度、间距与出现延迟。浮层挂在 body 下，用 fixed 视口坐标。
const BADGE_TIP_WIDTH = 300;
const BADGE_TIP_GAP = 6;
const BADGE_TIP_MARGIN = 8;
const BADGE_TIP_MIN_SPACE = 220;
const BADGE_TIP_DELAY = 110;
// 首屏顶栏可能晚于脚本注入：在有界次数内重试挂载，避免错过 context 事件后徽标一直缺席。
const MOUNT_RETRY_MS = 200;
const MOUNT_RETRY_LIMIT = 20;
// 顶栏落点缺失后的宽限期：首屏先隐藏等待，超时仍缺失才退回悬浮形态，避免一启动就压住宿主按钮。
const TOPBAR_GRACE_MS = 1200;
// 形态自愈的轮询间隔：顶栏形态只允许出现在顶栏动作按钮组最左侧。首屏时设置尚未 hydrate、
// 宿主 React 重渲染后把外部节点连同位置一起丢掉，都由这个低频校验就地纠正。
const DISPLAY_GUARD_MS = 3000;
// compareDocumentPosition 的 FOLLOWING 位：锚点排在徽标之后。写成常量，沙箱里取不到 Node 也能用。
const DOCUMENT_POSITION_FOLLOWING = 0x04;

function log(...args) {
  try {
    if (typeof GM_log === "function") GM_log(...args);
    else console.log(...args);
  } catch {
    // 日志失败不影响主流程。
  }
}

function currentLocale() {
  try {
    return String((snow.context && snow.context.locale) || "zh-CN");
  } catch {
    return "zh-CN";
  }
}

function currentViewId() {
  try {
    return String((snow.context && snow.context.view) || "");
  } catch {
    return "";
  }
}

// 顶栏形态的插入点：顶栏动作按钮组最左侧——检查点时间轴按钮存在时即其左侧。
// 时间轴 / 待办 / 代码库按钮都是条件渲染（空会话时时间轴不渲染、无待办时待办按钮不渲染），
// 按文档顺序取最左侧已渲染的节点作锚点，时间轴出现或消失时徽标都停在按钮组之前，不会被搬动；
// 都未渲染时退到 trailing 之前，再没有就挂到 top-bar-main 末尾。
// 找不到 .top-bar-main（宿主改结构 / 没渲染标准顶栏）时返回 null，由调用方退回悬浮形态。
function findTopbarInsertPoint() {
  const main = document.querySelector(TOPBAR_MAIN_SELECTOR);
  if (!main) return null;
  const anchor = main.querySelector(TOPBAR_ACTION_ANCHOR_SELECTOR) || null;
  return { parent: anchor ? anchor.parentElement || main : main, anchor };
}

function findAnchor() {
  try {
    if (typeof snow !== "undefined" && typeof snow.anchor === "function") {
      const anchor = snow.anchor(TOPBAR_ANCHOR);
      if (anchor) return anchor;
    }
  } catch {
    // 宿主不支持锚点 API 时走选择器回退。
  }
  return document.querySelector(`[data-snow-anchor="${TOPBAR_ANCHOR}"]`);
}

// 只在需要时创建元素并同步文本：徽标不经过 Preact，避免顶栏里的节点被宿主重建。
function createBadge() {
  const host = document.createElement("div");
  host.id = BADGE_HOST_ID;
  host.className = "tm-badge-host";

  const button = document.createElement("button");
  button.type = "button";
  button.className = "tm-badge";
  button.setAttribute("data-tm-action", "toggle");
  button.setAttribute("aria-haspopup", "dialog");
  button.setAttribute("aria-pressed", "false");
  button.setAttribute("aria-expanded", "false");
  button.innerHTML = [
    `<span class="tm-badge-icon">${iconMarkup("Coins", 13)}</span>`,
    '<span class="tm-badge-tokens"></span>',
    '<span class="tm-badge-cost"></span>',
    // 扫描光层：只做视觉，不参与布局与命中，状态由宿主类名驱动。
    '<span class="tm-badge-sheen" aria-hidden="true"></span>',
    '<span class="tm-badge-dot" aria-hidden="true"></span>',
  ].join("");

  host.append(button);

  // 徽标悬停浮层与徽标同级挂在 body 下：fixed 定位不受顶栏的 transform /
  // backdrop-filter 影响，也不占用顶栏布局。文本一律转义后写入。
  const tip = document.createElement("div");
  tip.className = "tm-badge-tip";
  tip.setAttribute("role", "tooltip");
  tip.hidden = true;
  document.body.append(tip);

  return {
    host,
    button,
    tip,
    tokens: host.querySelector(".tm-badge-tokens"),
    cost: host.querySelector(".tm-badge-cost"),
  };
}

function injectStyles(css) {
  try {
    if (typeof GM_addStyle === "function") {
      GM_addStyle(css);
      return null;
    }
  } catch {
    // GM_addStyle 不可用（或抛错）时回退到 <style>，卸载时由我们自己移除。
  }
  const style = document.createElement("style");
  style.setAttribute("data-tm-style", "1");
  style.textContent = css;
  (document.head || document.documentElement).append(style);
  return style;
}

function mount() {
  if (!hasScriptHost()) {
    console.warn("[Token 用量仪表] 当前宿主缺少 snow.metadata 或 GM_* 能力，脚本未启动。");
    return;
  }

  // 单实例：宿主热更新 / 重复注入时每个实例都会建一套徽标（顶栏出现两个同款胶囊）。
  // 先清掉遗留节点，再在 head 放一枚 owner 令牌：后启动的实例接管，旧实例在自检时自行退出。
  const OWNER_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  document
    .querySelectorAll(`#${BADGE_HOST_ID}, #${PANEL_HOST_ID}, .tm-badge-tip`)
    .forEach((node) => node.remove());
  const staleOwner = document.getElementById(OWNER_ELEMENT_ID);
  if (staleOwner) staleOwner.remove();
  const ownerElement = document.createElement("meta");
  ownerElement.id = OWNER_ELEMENT_ID;
  ownerElement.setAttribute("data-tm-owner", OWNER_ID);
  (document.head || document.documentElement).append(ownerElement);

  // 单实例判定：令牌缺失（宿主重建 head、其它脚本清理）不等于被接管 ——
  // 先把属于自己的令牌补回 head 再继续工作；只有「令牌存在且不是本实例」才是真正被接管。
  // 补写失败也不能自杀：宁可少一层去重，也要让唯一实例继续提供服务。
  function ownsInstance() {
    const current = document.getElementById(OWNER_ELEMENT_ID);
    if (!current) {
      try {
        if (!ownerElement.isConnected) {
          (document.head || document.documentElement).append(ownerElement);
        }
      } catch {
        // head 不可写时保持运行，绝不因令牌问题退役。
      }
      return true;
    }
    return current.getAttribute("data-tm-owner") === OWNER_ID;
  }

  // 被更新的实例接管后，本实例停止活动并摘掉自己的节点，避免顶栏留下第二套徽标。
  // 宿主不提供 snow.off：context 订阅无法注销，因此必须让所有入口在 disposed 后空转，
  // 同时收回本实例自己加的监听 / 计时器 / 注入样式，否则它们会在退役后把徽标插回 DOM。
  function retireInstance() {
    if (disposed) return;
    disposed = true;
    if (displayGuardTimer) {
      clearInterval(displayGuardTimer);
      displayGuardTimer = 0;
    }
    // 未触发的补挂 / 观察 / 去抖计时器：它们都可能在退役后把已摘下的节点插回。
    if (observeTimer) {
      clearTimeout(observeTimer);
      observeTimer = 0;
    }
    if (mountRetry) {
      clearTimeout(mountRetry);
      mountRetry = 0;
    }
    if (floatPersistTimer) {
      clearTimeout(floatPersistTimer);
      floatPersistTimer = 0;
    }
    if (badgeTipTimer) {
      clearTimeout(badgeTipTimer);
      badgeTipTimer = 0;
    }
    if (morphTimer) {
      clearTimeout(morphTimer);
      morphTimer = 0;
    }
    if (closeTimer) {
      clearTimeout(closeTimer);
      closeTimer = 0;
    }
    if (pulseTimers.tokens) {
      clearTimeout(pulseTimers.tokens);
      pulseTimers.tokens = 0;
    }
    if (pulseTimers.cost) {
      clearTimeout(pulseTimers.cost);
      pulseTimers.cost = 0;
    }
    badgeObserver.disconnect();
    bodyObserver.disconnect();
    observedAnchor = null;
    removeDragListeners();
    window.removeEventListener("resize", onWindowResize);
    window.removeEventListener("scroll", hideBadgeTip, true);
    document.removeEventListener("pointerdown", onDocumentPointerDown, true);
    document.removeEventListener("keydown", onDocumentKeyDown, true);
    badgeButton.removeEventListener("click", onBadgeClick);
    badgeButton.removeEventListener("pointerdown", onBadgePointerDown);
    badgeButton.removeEventListener("mouseenter", showBadgeTip);
    badgeButton.removeEventListener("mouseleave", hideBadgeTip);
    badgeButton.removeEventListener("focus", showBadgeTip);
    badgeButton.removeEventListener("blur", hideBadgeTip);
    badgeHost.classList.remove("is-float", "is-detached", "is-open", "is-dragging");
    badgeHost.remove();
    panelHost.remove();
    badge.tip.remove();
    try {
      render(null, panelHost);
    } catch {
      // 面板已卸载。
    }
    try {
      unsubscribe();
    } catch {
      // 订阅已失效。
    }
    try {
      engine.dispose();
    } catch {
      // 引擎已释放。
    }
    if (injectedStyle) injectedStyle.remove();
  }

  // 入口统一守卫：被更新的实例接管后立即退役并返回 false。
  // 只靠 3 秒形态校验不够 —— 旧实例的 observer / 补挂定时器会先一步把已摘下的节点插回去。
  function activeInstance() {
    if (disposed) return false;
    if (!ownsInstance()) {
      retireInstance();
      return false;
    }
    return true;
  }

  const injectedStyle = injectStyles(styles);

  const api = createScriptApi();
  const storage = createScriptStorage();
  const fetchFn = (url, init) => snow.fetch(url, init);
  const engine = createEngine({ api, storage, fetchFn });
  const t = createT(() => currentLocale());

  let snapshot = engine.getState();
  const badge = createBadge();
  const badgeHost = badge.host;
  const badgeButton = badge.button;

  const panelHost = document.createElement("div");
  panelHost.id = PANEL_HOST_ID;
  panelHost.className = "tm-panel-host is-hidden";
  panelHost.setAttribute("data-tm-view", "main");
  document.body.append(panelHost);

  let open = false;
  let view = { name: "main" };
  let lastLocale = currentLocale();
  let lastViewId = currentViewId();
  let observeTimer = 0;
  let mountRetry = 0;
  let mountAttempts = 0;
  let floatPersistTimer = 0;
  let displayGuardTimer = 0;
  // 拖动收尾的点击抑制计时器：必须显式声明 —— 先读后写的隐式全局在任何模式下都会抛 ReferenceError。
  let suppressTimer = 0;
  let suppressToggle = false;
  let drag = null;
  // 徽标浮层的显示状态与延迟计时器：与徽标同生命周期。
  let badgeTipTimer = 0;
  let badgeTipVisible = false;
  // 胶囊动效：开合 morph 的收尾计时器与数值脉冲计时器，全部在 cleanup 里清掉。
  let morphTimer = 0;
  let closeTimer = 0;
  const pulseTimers = { tokens: 0, cost: 0 };
  let lastTokensValue = null;
  let lastCostText = "";
  let observedAnchor = null;
  let disposed = false;
  // 顶栏落点降级："" 正常；"float" 找不到顶栏落点，已退回悬浮形态。
  let topbarFallback = "";
  let topbarMissingSince = 0;

  // 系统级「减少动态效果」：morph 直接跳过，不与用户偏好对抗。
  function prefersReducedMotion() {
    try {
      return (
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches
      );
    } catch {
      return false;
    }
  }

  // 数值脉冲：移除类 → 强制一次重排 → 再加回，同一动画可以连续重放。
  // 只动已存在的节点，textContent 始终是单一新值，读文本的逻辑不受影响。
  function pulseValue(element, key) {
    if (!element) return;
    element.classList.remove("is-bump");
    void element.offsetWidth;
    element.classList.add("is-bump");
    if (pulseTimers[key]) clearTimeout(pulseTimers[key]);
    pulseTimers[key] = setTimeout(() => {
      pulseTimers[key] = 0;
      element.classList.remove("is-bump");
    }, BADGE_PULSE_MS);
  }

  function readDisplayMode() {
    const settings = snapshot && snapshot.settings;
    return settings && settings.displayMode === "float" ? "float" : "topbar";
  }

  // 悬浮形态包含显式设置与顶栏落点缺失后的降级形态：拖拽、坐标持久化都按悬浮处理。
  function floatLike() {
    return readDisplayMode() === "float" || topbarFallback === "float";
  }

  // 徽标是否已经落在插入点上：有锚点时要求「在锚点之前」而不是「紧邻锚点」——
  // 订阅余量等插件插到两者之间时，紧邻判定会把它反复推走，形成两个胶囊持续闪烁的无限重排。
  function isAtInsertPoint(point) {
    if (badgeHost.parentElement !== point.parent) return false;
    // 无锚点时是兜底追加，只比较父容器：其它插件继续往末尾追加时不会把徽标反复搬到末尾。
    if (!point.anchor) return true;
    // 锚点是徽标自身时 compareDocumentPosition 返回 0，提前认作已就位，避免无意义搬动。
    if (point.anchor === badgeHost) return true;
    return (badgeHost.compareDocumentPosition(point.anchor) & DOCUMENT_POSITION_FOLLOWING) !== 0;
  }

  // 把徽标放进顶栏（顶栏动作按钮组最左侧）。返回实际落点，找不到落点时返回 null。
  function placeBadgeInTopbar() {
    if (disposed) return null;
    const point = findTopbarInsertPoint();
    if (!point) return null;
    if (!isAtInsertPoint(point)) point.parent.insertBefore(badgeHost, point.anchor);
    return point;
  }

  /* ------------------------------ 徽标渲染 ------------------------------ */

  // 徽标浮层里的价格同步值：只给时间 / 失败状态，标签由排版层提供。
  function catalogValue() {
    const catalog = snapshot.catalog || {};
    if (catalog.error) return t("tm.badge.tip.failed");
    if (!catalog.fetchedAt) return t("tm.catalog.missing");
    const base = formatAgo(catalog.fetchedAt, t);
    return catalog.stale ? `${base} · ${t("tm.catalog.cached")}` : base;
  }

  // 汇率值：自动模式给「汇率 · 同步于」，手动模式只给手填数值。
  function fxValue() {
    const settings = snapshot.settings || {};
    if (settings.fxMode !== "auto") return Number(settings.fxRate).toFixed(4);
    const fx = snapshot.fx || {};
    if (!fx.rate) return fx.error ? t("tm.fx.error", { message: fx.error }) : t("tm.fx.missing");
    const base = t("tm.badge.tip.fxValue", {
      rate: fx.rate.toFixed(4),
      value: formatAgo(fx.fetchedAt, t),
    });
    return fx.error || fx.stale ? `${base} · ${t("tm.fx.cached")}` : base;
  }

  // 金额下限前缀：未计价 token 或档位 / 1h 区间都会让 totalUsd 只是下界。
  function boundPrefix(cost) {
    return cost && cost.isLowerBound ? t("tm.cost.boundPrefix") : "";
  }

  function badgeWarnings() {
    const list = [];
    // 找不到顶栏落点时已经退回悬浮形态：把原因放进信息卡，避免用户只看到位置变化。
    if (topbarFallback === "float") list.push(t("tm.warn.topbarMissing"));
    const settings = snapshot.settings || {};
    const catalog = snapshot.catalog || {};
    if (catalog.error) list.push(t("tm.warn.catalog", { message: catalog.error }));
    else if (catalog.stale && (catalog.fetchedAt || catalog.count)) list.push(t("tm.warn.stale"));
    const fx = snapshot.fx || {};
    if (settings.fxMode === "auto" && fx.error && !fx.rate) {
      list.push(t("tm.warn.fx", { message: fx.error }));
    }
    if (snapshot.denied) list.push(t("tm.warn.denied"));
    const cost = snapshot.today && snapshot.today.cost;
    if (cost && cost.totalTokens > 0) {
      // 告警用 rowCoverage（分子分母同源）：coverage 的分母取 summary，两次查询不同快照时会假告警。
      const ratio = Number.isFinite(cost.rowCoverage) ? cost.rowCoverage : cost.coverage;
      if (ratio < COVERAGE_WARN) {
        list.push(t("tm.warn.coverage", { percent: formatPercent(ratio) }));
      }
      if (cost.isLowerBound) list.push(t("tm.warn.lowerBound"));
    }
    return list;
  }

  // 徽标悬停浮层：标签与值分开，排版交给 CSS 两列网格；数字统一等宽。
  function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, (char) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    })[char]);
  }

  function badgeTipData() {
    const settings = withFxRate(snapshot.settings || {}, snapshot.fx);
    const totalMode = settings.badgeStyle === "total";
    const main = totalMode ? snapshot.allTime : snapshot.today;
    const other = totalMode ? snapshot.today : snapshot.allTime;
    const summary = main ? main.summary : null;
    const cost = main ? main.cost : null;
    const otherSummary = other ? other.summary : null;
    const otherCost = other ? other.cost : null;
    const pair = formatCostPair(cost ? cost.totalUsd : 0, settings);
    const data = {
      label: t(totalMode ? "tm.badge.total" : "tm.badge.today"),
      tokens: summary ? compactTokens(summary.totalTokens) : t("tm.badge.empty"),
      unit: summary ? t("tm.badge.tip.unit") : "",
      cost: summary ? `${boundPrefix(cost)}${pair.primary}` : "",
      alt: summary ? t("tm.value.approx", { value: pair.alt }) : "",
      rows: [],
      other: null,
      meta: [],
      warnings: badgeWarnings(),
      hint: t("tm.badge.tip.hint"),
    };
    if (summary) {
      data.rows.push(
        { label: t("tm.badge.tip.input"), value: compactTokens(summary.totalInputTokens) },
        { label: t("tm.badge.tip.output"), value: compactTokens(summary.totalOutputTokens) },
        { label: t("tm.badge.tip.cacheRead"), value: compactTokens(summary.totalCacheReadInputTokens) },
        { label: t("tm.badge.tip.requests"), value: formatExactTokens(summary.totalRequests) },
      );
    }
    const otherLabel = t(totalMode ? "tm.badge.today" : "tm.badge.total");
    if (otherSummary) {
      const otherPair = formatCostPair(otherCost ? otherCost.totalUsd : 0, settings);
      data.other = {
        label: otherLabel,
        value: `${compactTokens(otherSummary.totalTokens)} ${t("tm.badge.tip.unit")} · ${boundPrefix(otherCost)}${otherPair.primary}`,
      };
    } else {
      data.other = { label: otherLabel, value: t("tm.badge.empty") };
    }
    data.meta.push(
      { label: t("tm.badge.tip.mode"), value: cost ? modeLabelOf(cost) : t("tm.badge.empty") },
      { label: t("tm.badge.tip.pricing"), value: catalogValue() },
      { label: t("tm.badge.tip.fx"), value: fxValue() },
    );
    return data;
  }

  function renderBadgeTip() {
    const data = badgeTipData();
    const parts = [
      `<div class="tm-tip-head"><span class="tm-tip-label">${escapeHtml(data.label)}</span><span class="tm-tip-tokens">${escapeHtml(data.tokens)}${
        data.unit ? `<span class="tm-tip-unit">${escapeHtml(data.unit)}</span>` : ""
      }</span></div>`,
    ];
    if (data.cost) {
      parts.push(
        `<div class="tm-tip-cost"><span class="tm-tip-cost-main">${escapeHtml(data.cost)}</span><span class="tm-tip-cost-alt">${escapeHtml(data.alt)}</span></div>`,
      );
    }
    if (data.rows.length) {
      parts.push(
        `<div class="tm-tip-grid">${data.rows
          .map(
            (row) =>
              `<span class="tm-tip-key">${escapeHtml(row.label)}</span><span class="tm-tip-val">${escapeHtml(row.value)}</span>`,
          )
          .join("")}</div>`,
      );
    }
    if (data.other) {
      parts.push(
        `<div class="tm-tip-sep"></div><div class="tm-tip-grid"><span class="tm-tip-key">${escapeHtml(data.other.label)}</span><span class="tm-tip-val">${escapeHtml(data.other.value)}</span></div>`,
      );
    }
    parts.push(
      `<div class="tm-tip-sep"></div><div class="tm-tip-grid">${data.meta
        .map(
          (row) =>
            `<span class="tm-tip-key">${escapeHtml(row.label)}</span><span class="tm-tip-val">${escapeHtml(row.value)}</span>`,
        )
        .join("")}</div>`,
    );
    if (data.warnings.length) {
      parts.push(
        `<div class="tm-tip-warn"><div class="tm-tip-warn-title">${escapeHtml(t("tm.badge.tip.warn"))}</div>${data.warnings
          .map((warn) => `<div>${escapeHtml(warn)}</div>`)
          .join("")}</div>`,
      );
    }
    parts.push(`<div class="tm-tip-hint">${escapeHtml(data.hint)}</div>`);
    badge.tip.innerHTML = parts.join("");
  }

  function positionBadgeTip() {
    const rect = badgeHost.getBoundingClientRect();
    const width = Math.min(BADGE_TIP_WIDTH, window.innerWidth - BADGE_TIP_MARGIN * 2);
    const maxLeft = Math.max(BADGE_TIP_MARGIN, window.innerWidth - width - BADGE_TIP_MARGIN);
    const left = Math.min(Math.max(rect.left, BADGE_TIP_MARGIN), maxLeft);
    badge.tip.style.left = `${Math.round(left)}px`;
    badge.tip.style.width = `${Math.round(width)}px`;
    // 宽度落定后再量高度：换行行数取决于宽度，先量会低估。
    const height = badge.tip.offsetHeight || BADGE_TIP_MIN_SPACE;
    const needed = Math.max(height + BADGE_TIP_GAP + BADGE_TIP_MARGIN, BADGE_TIP_MIN_SPACE);
    const below = window.innerHeight - rect.bottom;
    const above = rect.top;
    const flip = below < needed && above > below;
    badge.tip.style.top = `${Math.round(flip ? rect.top - BADGE_TIP_GAP : rect.bottom + BADGE_TIP_GAP)}px`;
    badge.tip.classList.toggle("is-above", flip);
  }

  function showBadgeTip() {
    if (disposed || open || drag) return;
    if (badgeTipTimer) clearTimeout(badgeTipTimer);
    badgeTipTimer = setTimeout(() => {
      badgeTipTimer = 0;
      if (disposed || open || drag) return;
      renderBadgeTip();
      // 先占位显示再量高度：hidden 时 display:none 量不到尺寸；visibility 隐藏
      // 保留布局，定位完成后再显示，避免在旧坐标闪一帧。
      badge.tip.hidden = false;
      badge.tip.style.visibility = "hidden";
      positionBadgeTip();
      badge.tip.style.visibility = "";
      badgeTipVisible = true;
    }, BADGE_TIP_DELAY);
  }

  function hideBadgeTip() {
    if (badgeTipTimer) {
      clearTimeout(badgeTipTimer);
      badgeTipTimer = 0;
    }
    if (!badgeTipVisible) return;
    badgeTipVisible = false;
    badge.tip.hidden = true;
  }

  function modeLabelOf(cost) {
    return t(cost && cost.mode === "precise" ? "tm.cost.mode.precise" : "tm.cost.mode.aggregate");
  }

  function renderBadge() {
    const settings = withFxRate(snapshot.settings || {}, snapshot.fx);
    const range = settings.badgeStyle === "total" ? snapshot.allTime : snapshot.today;
    const summary = range ? range.summary : null;
    const cost = range ? range.cost : null;
    const ready = Boolean(summary);
    const tokensText = ready ? compactTokens(summary.totalTokens) : t("tm.badge.empty");
    const costText = ready
      ? `${boundPrefix(cost)}${formatCost(cost ? cost.totalUsd : 0, settings)}`
      : t("tm.badge.empty");

    badge.tokens.textContent = tokensText;
    badge.cost.textContent = costText;

    // 首屏与口径切换不算「新数据」：只有已知旧值确实变化时才播放脉冲，避免启动即闪。
    const tokenValue = ready && Number.isFinite(summary.totalTokens) ? summary.totalTokens : null;
    const tokensChanged =
      tokenValue !== null && lastTokensValue !== null && tokenValue !== lastTokensValue;
    const costChanged = ready && lastCostText !== "" && costText !== lastCostText;
    if (tokensChanged) pulseValue(badge.tokens, "tokens");
    if (costChanged) pulseValue(badge.cost, "cost");
    lastTokensValue = tokenValue;
    lastCostText = costText;

    const warnings = badgeWarnings();
    if (badgeTipVisible) {
      renderBadgeTip();
      positionBadgeTip();
    }
    badgeButton.setAttribute("aria-label", `${t("tm.badge.toggle")} · ${tokensText} token · ${costText}`);
    badgeHost.classList.toggle("is-loading", !snapshot.initialized || Boolean(snapshot.loading));
    badgeHost.classList.toggle("is-warn", warnings.length > 0);
    badgeHost.classList.toggle("is-open", open);
    syncBadgeAria();
  }

  function syncBadgeAria() {
    badgeButton.setAttribute("aria-expanded", open ? "true" : "false");
    badgeButton.setAttribute("aria-pressed", open ? "true" : "false");
  }

  // 悬浮形态默认停在窗口顶部中间：垂直与顶栏同一行居中，水平按会话消息列居中；
  // 量不到锚点时 left 为 null（交给 CSS 居中）、top 退回视口顶部 8px。
  function defaultFloatPlacement() {
    const area =
      document.querySelector('[data-snow-anchor="chat.messages"]') ||
      document.querySelector('[data-snow-anchor="main.view"]');
    const areaRect = area ? area.getBoundingClientRect() : null;
    const badgeRect = badgeHost.getBoundingClientRect();
    const badgeWidth = badgeRect.width;
    const badgeHeight = badgeRect.height > 0 ? badgeRect.height : FALLBACK_BADGE_HEIGHT;

    let left = null;
    if (areaRect && areaRect.width > 0 && badgeWidth > 0) {
      left = Math.round(areaRect.left + (areaRect.width - badgeWidth) / 2);
    }

    let top = FALLBACK_FLOAT_TOP;
    const topbar = document.querySelector('[data-snow-anchor="topbar"]');
    if (topbar) {
      const rect = topbar.getBoundingClientRect();
      if (rect.height > 0) {
        top = Math.round(rect.top + Math.max(0, (rect.height - badgeHeight) / 2));
      }
    }
    return { left, top };
  }

  function clearInlinePosition() {
    badgeHost.style.left = "";
    badgeHost.style.top = "";
    badgeHost.style.right = "";
    badgeHost.style.bottom = "";
    badgeHost.style.transform = "";
  }

  // 保存坐标是视口坐标（悬浮形态为 position: fixed）。窗口变小或换到小屏后必须按当前视口重新夹取，
  // 否则徽标整体落在视口外，而它是插件唯一入口。完全不可见时返回 null，交给默认位。
  function fitFloatPosition(position) {
    if (!position) return null;
    const rect = badgeHost.getBoundingClientRect();
    const badgeWidth = rect.width > 0 ? rect.width : badgeHost.offsetWidth;
    const badgeHeight = rect.height > 0 ? rect.height : FALLBACK_BADGE_HEIGHT;
    if (!(badgeWidth > 0) || !(badgeHeight > 0)) return null;
    if (
      position.left >= window.innerWidth ||
      position.top >= window.innerHeight ||
      position.left + badgeWidth <= 0 ||
      position.top + badgeHeight <= 0
    ) {
      return null;
    }
    const maxLeft = Math.max(VIEWPORT_GUTTER, window.innerWidth - badgeWidth - VIEWPORT_GUTTER);
    const maxTop = Math.max(VIEWPORT_GUTTER, window.innerHeight - badgeHeight - VIEWPORT_GUTTER);
    return {
      left: Math.round(clamp(position.left, VIEWPORT_GUTTER, maxLeft)),
      top: Math.round(clamp(position.top, VIEWPORT_GUTTER, maxTop)),
    };
  }

  // 悬浮形态的坐标：拖动中由 onDragMove 直接写入，此时重排会把徽标弹回保存位置。
  function applyFloatPlacement() {
    if (drag && drag.moved) return;
    const position = snapshot.settings && snapshot.settings.floatPosition;
    const fitted =
      position && Number.isFinite(position.left) && Number.isFinite(position.top)
        ? fitFloatPosition(position)
        : null;
    if (fitted) {
      badgeHost.style.transform = "none";
      badgeHost.style.left = `${fitted.left}px`;
      badgeHost.style.top = `${fitted.top}px`;
      badgeHost.style.right = "auto";
      badgeHost.style.bottom = "auto";
    } else {
      // 没有保存坐标或坐标已完全越界时回到默认位：窗口顶部中间（与顶栏同一行）。
      const placement = defaultFloatPlacement();
      const hasLeft = Boolean(placement) && placement.left !== null;
      badgeHost.style.transform = hasLeft ? "none" : "";
      badgeHost.style.left = hasLeft ? `${placement.left}px` : "";
      badgeHost.style.right = "";
      badgeHost.style.bottom = "";
      badgeHost.style.top = `${(placement && placement.top) || FALLBACK_FLOAT_TOP}px`;
    }
    if (open) positionPanel();
  }

  // 降级状态只在变化时写一次：告警圆点与悬停浮层要立刻反映，guard 每 3 秒重算不应重复刷日志。
  function setTopbarFallback(next) {
    if (topbarFallback === next) return;
    topbarFallback = next;
    if (next === "float") {
      log("[Token 用量仪表] 未找到顶栏落点，徽标已退回悬浮形态");
    }
    renderBadge();
  }

  // 顶栏落点缺失时统一从这里降级：宽限期内继续隐藏等待首屏顶栏，
  // 宽限期结束仍找不到才退回可见的悬浮形态，避免宿主一改结构徽标就永久不可见。
  function applyTopbarFallback() {
    if (!topbarMissingSince) topbarMissingSince = Date.now();
    const expired = Date.now() - topbarMissingSince >= TOPBAR_GRACE_MS;
    badgeHost.classList.add("is-float");
    badgeHost.classList.toggle("is-detached", !expired);
    if (badgeHost.parentElement !== document.body) document.body.append(badgeHost);
    if (!expired) return;
    applyFloatPlacement();
    setTopbarFallback("float");
  }

  function applyDisplayMode() {
    if (!activeInstance()) return;
    const isFloat = readDisplayMode() === "float";
    if (!isFloat) {
      const point = placeBadgeInTopbar();
      if (point) {
        const hadFloat = badgeHost.classList.contains("is-float");
        badgeHost.classList.remove("is-float", "is-detached");
        // 只在从悬浮切回来时清坐标：位置正确时不做无谓的 style 写入。
        if (hadFloat) clearInlinePosition();
        topbarMissingSince = 0;
        mountAttempts = 0;
        setTopbarFallback("");
        return;
      }
      applyTopbarFallback();
      scheduleMountRetry();
      return;
    }
    topbarMissingSince = 0;
    setTopbarFallback("");
    badgeHost.classList.remove("is-detached");
    badgeHost.classList.add("is-float");
    if (badgeHost.parentElement !== document.body) document.body.append(badgeHost);
    applyFloatPlacement();
  }

  // 顶栏形态的自愈：宿主 React 重渲染会把外部节点连同位置一起丢掉，任何时点发现
  // 徽标不在顶栏动作按钮组最左侧（或残留悬浮的定位类）就地纠正；降级与补挂共用一条路径。
  function ensureDisplayMode() {
    if (!activeInstance()) return;
    if (readDisplayMode() !== "topbar") return;
    applyDisplayMode();
  }

  /* ------------------------------ 浮层定位 ------------------------------ */

  function panelMetrics() {
    const rect = panelHost.getBoundingClientRect();
    const fallbackWidth = Math.min(PANEL_MAX_WIDTH, window.innerWidth - VIEWPORT_GUTTER * 2);
    return {
      width: rect.width > 0 ? rect.width : fallbackWidth,
      height: rect.height > 0 ? rect.height : 0,
    };
  }

  function positionPanel() {
    if (!open) return;
    const width = Math.min(
      PANEL_MAX_WIDTH,
      Math.max(PANEL_MIN_WIDTH, window.innerWidth - VIEWPORT_GUTTER * 2),
    );
    panelHost.style.width = `${width}px`;
    panelHost.style.maxWidth = `${Math.max(0, window.innerWidth - VIEWPORT_GUTTER * 2)}px`;

    const anchor = badgeHost.getBoundingClientRect();
    const { height } = panelMetrics();
    const maxLeft = Math.max(VIEWPORT_GUTTER, window.innerWidth - width - VIEWPORT_GUTTER);
    // 以徽标的水平中心展开浮层：顶栏靠右与悬浮居中两种位置都能自然对齐，最后夹进视口。
    const centerX = anchor.left + anchor.width / 2;
    const left = clamp(centerX - width / 2, VIEWPORT_GUTTER, maxLeft);

    const below = anchor.bottom + ANCHOR_GAP;
    const above = anchor.top - height - ANCHOR_GAP;
    const fitsBelow = height === 0 || below + height <= window.innerHeight - VIEWPORT_GUTTER;
    let top = fitsBelow ? below : above;
    if (top < VIEWPORT_GUTTER) top = below;
    const maxTop = Math.max(
      VIEWPORT_GUTTER,
      height > 0 ? window.innerHeight - height - VIEWPORT_GUTTER : window.innerHeight - VIEWPORT_GUTTER,
    );
    top = clamp(top, VIEWPORT_GUTTER, maxTop);

    panelHost.style.left = `${Math.round(left)}px`;
    panelHost.style.top = `${Math.round(top)}px`;
    panelHost.style.right = "auto";
    panelHost.style.bottom = "auto";
    // 浮层内的本地展开（如设置页的「数据源设置」）不经过 setView，不会再触发定位：
    // 把到视口底部的剩余高度交给 CSS 变量，与 style.css 里的 70vh / 620px 取最小值，
    // 内容继续增长时改为浮层自身内部滚动，底部按钮始终可以滚到。
    if (height > 0) {
      const available = Math.max(0, window.innerHeight - Math.round(top) - VIEWPORT_GUTTER);
      panelHost.style.setProperty("--tm-panel-available-h", `${available}px`);
    }
  }

  /* ------------------------------ 视图与开关 ------------------------------ */

  function panelProps() {
    return {
      engine,
      state: snapshot,
      t,
      view,
      onView: setView,
      onClose: closePanel,
      onTogglePin: togglePinned,
      onClearCatalog: clearCatalog,
      onClearPrices: clearCustomPrices,
      onResetMappings: resetMappings,
      onResetSettings: resetDefaultSettings,
      onResetFloatPosition: resetFloatPosition,
    };
  }

  function renderPanel() {
    panelHost.setAttribute("data-tm-view", view.name);
    render(h(MeterPanel, panelProps()), panelHost);
  }

  function setView(next) {
    view = next && next.name ? next : { name: "main" };
    panelHost.setAttribute("data-tm-view", view.name);
    if (!open) return;
    renderPanel();
    positionPanel();
  }

  /* ------------------------------ 胶囊 morph ------------------------------ */

  // 起始几何：水平原点落在胶囊中心（相对面板宽度的百分比），纵向把面板顶部
  // 拉到胶囊顶部。必须在自然态下测量，transform 会污染 getBoundingClientRect。
  function morphGeometry() {
    const anchor = badgeHost.getBoundingClientRect();
    const panel = panelHost.getBoundingClientRect();
    if (!(panel.width > 0) || !(panel.height > 0)) return null;
    const centerX = anchor.left + anchor.width / 2;
    return {
      originX: `${(clamp((centerX - panel.left) / panel.width, 0, 1) * 100).toFixed(2)}%`,
      offsetY: Math.round(anchor.top - panel.top),
    };
  }

  function applyMorphVars(geometry) {
    panelHost.style.setProperty("--tm-morph-origin", geometry.originX);
    panelHost.style.setProperty("--tm-morph-y", `${geometry.offsetY}px`);
  }

  function clearMorphVars() {
    panelHost.style.removeProperty("--tm-morph-origin");
    panelHost.style.removeProperty("--tm-morph-y");
  }

  // 展开：起始帧写完先读一次布局，再切回自然态，浏览器才有一帧可以过渡。
  function playOpenMorph() {
    if (prefersReducedMotion()) return;
    const geometry = morphGeometry();
    if (!geometry) return;
    applyMorphVars(geometry);
    panelHost.classList.add("is-morph-in");
    void panelHost.offsetHeight;
    requestAnimationFrame(() => {
      if (disposed || !open) return;
      panelHost.classList.remove("is-morph-in");
    });
    if (morphTimer) clearTimeout(morphTimer);
    morphTimer = setTimeout(() => {
      morphTimer = 0;
      panelHost.classList.remove("is-morph-in");
    }, MORPH_OPEN_MS);
  }

  // 收起：量不到几何（未布局 / 减少动态）时零延迟隐藏，避免卡在收起中途。
  function playCloseMorph() {
    const finish = () => {
      if (closeTimer) {
        clearTimeout(closeTimer);
        closeTimer = 0;
      }
      panelHost.classList.remove("is-morph-in", "is-morph-out");
      panelHost.classList.add("is-hidden");
      panelHost.removeAttribute("data-tm-open");
      clearMorphVars();
    };
    const geometry = prefersReducedMotion() ? null : morphGeometry();
    if (!geometry) {
      finish();
      return;
    }
    if (morphTimer) {
      clearTimeout(morphTimer);
      morphTimer = 0;
    }
    applyMorphVars(geometry);
    panelHost.classList.remove("is-morph-in");
    panelHost.classList.add("is-morph-out");
    closeTimer = setTimeout(() => {
      closeTimer = 0;
      if (open || disposed) return;
      finish();
    }, MORPH_CLOSE_MS);
  }

  function openPanel() {
    if (open || disposed) return;
    hideBadgeTip();
    open = true;
    if (closeTimer) {
      clearTimeout(closeTimer);
      closeTimer = 0;
    }
    // 关闭动画中途重开：先复位到自然态，后面的定位与测量才是真实尺寸。
    panelHost.classList.remove("is-hidden", "is-morph-in", "is-morph-out");
    panelHost.setAttribute("data-tm-open", "1");
    badgeHost.classList.add("is-open");
    syncBadgeAria();
    renderPanel();
    positionPanel();
    playOpenMorph();
    // 打开浮层属于自动触发：走 10 秒节流，避免反复开关就发起多轮 metadata 请求。
    engine.refresh().catch(() => {
      // 引擎已把错误写入 state。
    });
  }

  function closePanel(options = {}) {
    if (!open) return;
    // 关闭前统一询问草稿守卫：X、Esc、外部点击与徽标 toggle 都收口在这里。
    // 确认后的回调带 skipLeaveGuard 再次进来，避免同一次关闭重复弹确认。
    if (!options.skipLeaveGuard && !requestLeave(() => closePanel({ skipLeaveGuard: true }))) return;
    open = false;
    badgeHost.classList.remove("is-open");
    view = { name: "main" };
    panelHost.setAttribute("data-tm-view", "main");
    syncBadgeAria();
    playCloseMorph();
  }

  function togglePanel() {
    if (open) closePanel();
    else openPanel();
  }

  function togglePinned() {
    const current = snapshot.settings || {};
    engine.setSettings({ panelPinned: !current.panelPinned }).catch(() => {});
  }

  async function clearCatalog() {
    try {
      if (typeof GM_deleteValue === "function") {
        // 三个价格源各有一份缓存，一并清掉，避免切换来源后仍复用旧目录。
        // 只删目录键：自定义价与映射属于用户声明，不能被「清缓存」顺手清掉。
        GM_deleteValue(STORAGE_KEYS.catalog);
        GM_deleteValue(STORAGE_KEYS.catalogModelsDev);
        GM_deleteValue(STORAGE_KEYS.catalogLiteLLM);
      }
    } catch {
      // 删除失败时仍尝试拉取一次，让引擎自行覆盖。
    }
    await engine.refreshPricing({ force: true });
  }

  // 一次写空映射表、一次重算成本：逐条重算会让界面长时间无响应。
  async function resetMappings() {
    return (await engine.clearMappings()).saved;
  }

  // 清空全部自定义价：只动价格键，映射、目录缓存与用量数据都保留（界面上是独立的两步确认）。
  async function clearCustomPrices() {
    return (await engine.clearCustomPrices()).saved;
  }

  // 重置设置只回到默认值，映射、价格目录与用量数据都保留。
  async function resetDefaultSettings() {
    return (await engine.resetSettings()).saved;
  }

  // 只清悬浮坐标：坐标失效时用它回到默认位，不连带重置其它设置。
  async function resetFloatPosition() {
    return (await engine.setSettings({ floatPosition: null })).saved;
  }

  /* ------------------------------ 事件绑定 ------------------------------ */

  function onBadgeClick(event) {
    event.preventDefault();
    if (suppressToggle) return;
    togglePanel();
  }

  function onDocumentPointerDown(event) {
    if (!open) return;
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    if (panelHost.contains(target) || badgeHost.contains(target)) return;
    if (snapshot.settings && snapshot.settings.panelPinned) return;
    closePanel();
  }

  function onDocumentKeyDown(event) {
    if (!open || event.key !== "Escape") return;
    // 钉住时 Esc 仍然关闭，避免浮层只能靠头部按钮收起。
    closePanel();
  }

  function onWindowResize() {
    if (disposed) return;
    hideBadgeTip();
    ensureBadgeMounted();
    if (open) positionPanel();
    scheduleFloatPositionPersist();
  }

  // 窗口尺寸变化后把夹取结果写回存储（去抖）：下次启动或再次缩小窗口时坐标仍然有效。
  function scheduleFloatPositionPersist() {
    if (!floatLike()) return;
    if (floatPersistTimer) clearTimeout(floatPersistTimer);
    floatPersistTimer = setTimeout(() => {
      floatPersistTimer = 0;
      persistFloatPosition();
    }, FLOAT_PERSIST_DEBOUNCE_MS);
  }

  // 徽标未挂载或处于 display:none 时量不到尺寸，此时不能判断坐标是否越界。
  function badgeMeasurable() {
    const rect = badgeHost.getBoundingClientRect();
    return rect.width > 0 || badgeHost.offsetWidth > 0;
  }

  function persistFloatPosition() {
    if (disposed || !floatLike()) return;
    const position = snapshot.settings && snapshot.settings.floatPosition;
    if (!position || !Number.isFinite(position.left) || !Number.isFinite(position.top)) return;
    // 量不到尺寸时保留原坐标，留到下次 resize 再夹取，避免误判为完全越界。
    if (!badgeMeasurable()) return;
    const fitted = fitFloatPosition(position);
    if (!fitted) {
      // 完全越界：清掉失效坐标，让默认位成为持久状态。
      engine.setSettings({ floatPosition: null }).catch(() => {});
      return;
    }
    if (fitted.left === Math.round(position.left) && fitted.top === Math.round(position.top)) return;
    engine.setSettings({ floatPosition: fitted }).catch(() => {});
  }

  /* ------------------------------ 悬浮拖动 ------------------------------ */

  function removeDragListeners() {
    window.removeEventListener("pointermove", onDragMove);
    window.removeEventListener("pointerup", onDragEnd);
    window.removeEventListener("pointercancel", onDragEnd);
    window.removeEventListener("blur", onDragEnd);
  }

  function onDragMove(event) {
    if (!drag) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.moved) {
      if (Math.abs(dx) < DRAG_THRESHOLD_PX && Math.abs(dy) < DRAG_THRESHOLD_PX) return;
      drag.moved = true;
      // 默认位置是 CSS transform 居中：先换成等价的 left/top，拖动与松手时才不会跳位。
      badgeHost.style.transform = "none";
      badgeHost.style.left = `${Math.round(drag.left)}px`;
      badgeHost.style.top = `${Math.round(drag.top)}px`;
      badgeHost.style.right = "auto";
      badgeHost.style.bottom = "auto";
      badgeHost.classList.add("is-dragging");
    }
    const left = clamp(
      drag.left + dx,
      VIEWPORT_GUTTER,
      Math.max(VIEWPORT_GUTTER, window.innerWidth - drag.width - VIEWPORT_GUTTER),
    );
    const top = clamp(
      drag.top + dy,
      VIEWPORT_GUTTER,
      Math.max(VIEWPORT_GUTTER, window.innerHeight - drag.height - VIEWPORT_GUTTER),
    );
    badgeHost.style.left = `${Math.round(left)}px`;
    badgeHost.style.top = `${Math.round(top)}px`;
    badgeHost.style.right = "auto";
    badgeHost.style.bottom = "auto";
    if (open) positionPanel();
  }

  function onDragEnd() {
    removeDragListeners();
    if (!drag) return;
    const moved = drag.moved;
    drag = null;
    badgeHost.classList.remove("is-dragging");
    if (!moved) return;
    // 拖动结束时浏览器仍会派发一次 click：吞掉它，避免拖完顺手把浮层打开。
    suppressToggle = true;
    if (suppressTimer) clearTimeout(suppressTimer);
    suppressTimer = setTimeout(() => {
      suppressToggle = false;
      suppressTimer = 0;
    }, 0);
    const rect = badgeHost.getBoundingClientRect();
    engine
      .setSettings({
        floatPosition: { left: Math.round(rect.left), top: Math.round(rect.top) },
      })
      .catch(() => {});
  }

  function onBadgePointerDown(event) {
    hideBadgeTip();
    if (!floatLike()) return;
    if (typeof event.button === "number" && event.button !== 0) return;
    const rect = badgeHost.getBoundingClientRect();
    drag = {
      startX: event.clientX,
      startY: event.clientY,
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
      moved: false,
    };
    window.addEventListener("pointermove", onDragMove);
    window.addEventListener("pointerup", onDragEnd);
    window.addEventListener("pointercancel", onDragEnd);
    window.addEventListener("blur", onDragEnd);
  }

  /* ------------------------------ 挂载与补挂 ------------------------------ */

  function ensureBadgeMounted() {
    if (!activeInstance()) return;
    applyDisplayMode();
  }

  function isBadgeMounted() {
    if (floatLike()) {
      return badgeHost.parentElement === document.body && document.contains(badgeHost);
    }
    const point = findTopbarInsertPoint();
    return Boolean(point) && isAtInsertPoint(point);
  }

  function scheduleMountRetry() {
    if (mountRetry || disposed) return;
    if (mountAttempts >= MOUNT_RETRY_LIMIT) return;
    mountRetry = setTimeout(() => {
      mountRetry = 0;
      mountAttempts += 1;
      if (disposed) return;
      ensureBadgeMounted();
      retargetObserver();
      if (!isBadgeMounted()) scheduleMountRetry();
    }, MOUNT_RETRY_MS);
  }

  const badgeObserver = new MutationObserver(() => scheduleEnsure());
  const bodyObserver = new MutationObserver(() => {
    // 悬浮形态下这里会直接把徽标 append 回 body，必须和入口一样先确认所有权。
    if (!activeInstance()) return;
    if (!document.body.contains(panelHost)) document.body.append(panelHost);
    if (floatLike() && !document.body.contains(badgeHost)) {
      document.body.append(badgeHost);
    }
  });

  function scheduleEnsure() {
    if (disposed) return;
    if (observeTimer) return;
    observeTimer = setTimeout(() => {
      observeTimer = 0;
      // 锚点自身被宿主替换时，旧 observer 不再有事件：每次补挂前先校正观察目标。
      retargetObserver();
      ensureBadgeMounted();
    }, REMOUNT_DEBOUNCE_MS);
  }

  // 只观察 topbar 锚点子树：观察整个 body 会被聊天流式输出与浮层自身渲染噪声打爆。
  function retargetObserver() {
    if (disposed) return;
    const anchor = findAnchor();
    if (!anchor) {
      if (observedAnchor) {
        badgeObserver.disconnect();
        observedAnchor = null;
      }
      return;
    }
    if (anchor === observedAnchor) return;
    observedAnchor = anchor;
    badgeObserver.disconnect();
    badgeObserver.observe(anchor, { childList: true, subtree: true });
    scheduleEnsure();
  }

  /* ------------------------------ 引擎订阅与宿主事件 ------------------------------ */

  function onState(next) {
    if (disposed) return;
    snapshot = next;
    renderBadge();
    applyDisplayMode();
    ensureDisplayMode();
    if (open) {
      renderPanel();
      positionPanel();
    }
  }

  const unsubscribe = engine.subscribe(onState);

  // 不订阅 stream-start / stream-end：消息收发不改变徽标样式，也不触发用量刷新，
  // 徽标外观只由数据状态（加载 / 告警 / 开合）决定。
  function onContext() {
    if (disposed) return;
    const locale = currentLocale();
    if (locale !== lastLocale) {
      lastLocale = locale;
      renderBadge();
      if (open) renderPanel();
    }
    retargetObserver();
    ensureBadgeMounted();
    const viewId = currentViewId();
    if (open && viewId !== lastViewId) {
      lastViewId = viewId;
      positionPanel();
    }
  }

  badgeButton.addEventListener("click", onBadgeClick);
  badgeButton.addEventListener("pointerdown", onBadgePointerDown);
  badgeButton.addEventListener("mouseenter", showBadgeTip);
  badgeButton.addEventListener("mouseleave", hideBadgeTip);
  badgeButton.addEventListener("focus", showBadgeTip);
  badgeButton.addEventListener("blur", hideBadgeTip);
  window.addEventListener("scroll", hideBadgeTip, true);
  document.addEventListener("pointerdown", onDocumentPointerDown, true);
  document.addEventListener("keydown", onDocumentKeyDown, true);
  window.addEventListener("resize", onWindowResize);

  try {
    snow.on("context", onContext);
  } catch {
    // 事件订阅失败时仍保留手动刷新。
  }

  bodyObserver.observe(document.body, { childList: true });
  ensureBadgeMounted();
  retargetObserver();
  scheduleMountRetry();
  // 形态自愈只比较父节点与类名，成本可忽略；它能兜住首屏 / 宿主重建留下的中间态。
  ensureDisplayMode();
  if (!displayGuardTimer) displayGuardTimer = setInterval(ensureDisplayMode, DISPLAY_GUARD_MS);
  renderBadge();
  applyDisplayMode();

  engine.init().catch((error) => {
    log("[Token 用量仪表] 初始化失败", error);
  });

  /* ------------------------------ 清理 ------------------------------ */

  // 每个释放步骤单独保护：任何一步抛错都不能中断后续清理，节点移除必须落在 finally 里。
  function runCleanupStep(label, step) {
    try {
      step();
    } catch (error) {
      log(`[Token 用量仪表] 清理失败：${label}`, error);
    }
  }

  try {
    snow.onCleanup(() => {
      if (disposed) return;
      disposed = true;
      try {
        runCleanupStep("timers", () => {
          clearTimeout(observeTimer);
          clearTimeout(suppressTimer);
          clearTimeout(mountRetry);
          clearTimeout(floatPersistTimer);
          clearInterval(displayGuardTimer);
          clearTimeout(badgeTipTimer);
          clearTimeout(morphTimer);
          clearTimeout(closeTimer);
          clearTimeout(pulseTimers.tokens);
          clearTimeout(pulseTimers.cost);
          observeTimer = 0;
          suppressTimer = 0;
          mountRetry = 0;
          floatPersistTimer = 0;
          displayGuardTimer = 0;
          badgeTipTimer = 0;
          morphTimer = 0;
          closeTimer = 0;
          pulseTimers.tokens = 0;
          pulseTimers.cost = 0;
        });
        // observer 必须最先断开：否则节点被移除后会被 bodyObserver 重新挂回 body。
        runCleanupStep("observers", () => {
          badgeObserver.disconnect();
          bodyObserver.disconnect();
        });
        observedAnchor = null;
        runCleanupStep("drag", removeDragListeners);
        drag = null;
        runCleanupStep("window-listeners", () => {
          window.removeEventListener("resize", onWindowResize);
          window.removeEventListener("scroll", hideBadgeTip, true);
          document.removeEventListener("pointerdown", onDocumentPointerDown, true);
          document.removeEventListener("keydown", onDocumentKeyDown, true);
        });
        runCleanupStep("badge-listeners", () => {
          badgeButton.removeEventListener("click", onBadgeClick);
          badgeButton.removeEventListener("pointerdown", onBadgePointerDown);
          badgeButton.removeEventListener("mouseenter", showBadgeTip);
          badgeButton.removeEventListener("mouseleave", hideBadgeTip);
          badgeButton.removeEventListener("focus", showBadgeTip);
          badgeButton.removeEventListener("blur", hideBadgeTip);
        });
        runCleanupStep("unsubscribe", unsubscribe);
      } finally {
        // 先摘节点再卸载 Preact：即使卸载抛错，界面上也不会残留不可用节点。
        runCleanupStep("panel-host", () => panelHost.remove());
        runCleanupStep("badge-host", () => badgeHost.remove());
        runCleanupStep("badge-tip", () => badge.tip.remove());
        runCleanupStep("render-null", () => render(null, panelHost));
        runCleanupStep("engine", () => engine.dispose());
        runCleanupStep("style", () => {
          if (injectedStyle) injectedStyle.remove();
        });
      }
    });
  } catch (error) {
    log("[Token 用量仪表] 注册清理回调失败", error);
  }
}

mount();
