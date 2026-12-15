// 客户端脚本入口：聊天输入栏入口按钮 + 悬停浮层。
// 入口优先排在翻译助手 `.st-launcher` 右侧，其次修复工作台 `.fx-chat-launcher`、
// yolo 徽章右侧；工具栏不渲染时回退到官方插槽 chat.input.actions。
// 浮层挂在 body 下（fixed 定位），避开工具体积与 toolbar 的层级影响。
import { h, render } from "preact";
import {
  ALERT_THRESHOLDS,
  HOVER_CLOSE_DELAY_MS,
  HOVER_OPEN_DELAY_MS,
  LAUNCHER_CLASS,
  LAUNCHER_WATCH_MS,
  LOG_FRESH_MS,
  PANEL_GAP,
  PANEL_HOST_ID,
  PANEL_MARGIN,
  PANEL_WIDTH,
  PLACE_DEBOUNCE_MS,
  STYLE_ATTR,
} from "../constants.js";
import { createEngine } from "../engine.js";
import { formatPercent } from "../format.js";
import { createT } from "../i18n.js";
import { createStore } from "../store.js";
import { iconMarkup } from "../ui/icons.js";
import LogsDialog from "../ui/logs-dialog.js";
import Panel from "../ui/panel.js";
import TopMeter, { MeterTip } from "../ui/top-meter.js";
import styles from "../../style.css";

const CHAT_INPUT_ANCHOR = '[data-snow-anchor="chat.input"]';
const TOOLBAR_SELECTOR = ".input-toolbar .toolbar-left";
// 排序参考：按顺序找第一个存在的邻居，排到它右侧。
const ORDER_SELECTORS = [".st-launcher", ".fx-chat-launcher"];
const YOLO_SELECTOR = ".yolo-mode-badge";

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

function isChatView() {
  try {
    const view = snow.context && snow.context.view;
    return !view || String(view) === "chat";
  } catch {
    return true;
  }
}

function hasScriptHost() {
  return (
    typeof snow !== "undefined" &&
    typeof snow.fetch === "function" &&
    typeof GM_getValue === "function" &&
    typeof GM_setValue === "function"
  );
}

function findSlot(name) {
  try {
    if (typeof snow !== "undefined" && typeof snow.slot === "function") {
      const slot = snow.slot(name);
      if (slot && typeof slot.append === "function") return slot;
    }
  } catch {
    // 宿主不支持插槽 API 时走 DOM 回退。
  }
  return document.querySelector(`[data-snow-slot="${name}"]`);
}

function injectStyles(css) {
  try {
    if (typeof GM_addStyle === "function") {
      GM_addStyle(css);
      return null;
    }
  } catch {
    // GM_addStyle 不可用时回退到 <style>，卸载时由脚本自己移除。
  }
  const style = document.createElement("style");
  style.setAttribute(STYLE_ATTR, "1");
  style.textContent = css;
  (document.head || document.documentElement).append(style);
  return style;
}

function mount() {
  if (!hasScriptHost()) {
    console.warn("[订阅余量] 当前宿主缺少 snow.fetch 或 GM_* 能力，脚本未启动。");
    return;
  }

  const injectedStyle = injectStyles(styles);
  const t = createT(currentLocale);
  const store = createStore();
  // token 用量直接走站点用量接口（/api/data/self），不读取宿主元数据，也不需要 API 档案。
  const engine = createEngine({
    store,
    fetchFn: (url, init) => snow.fetch(url, init),
  });

  // ---------------------------- 入口按钮 ----------------------------

  const button = document.createElement("button");
  button.type = "button";
  button.className = LAUNCHER_CLASS;
  // 纯图标入口：与翻译助手 / 修复工作台一致，按钮上不显示百分比文字。
  button.innerHTML = [
    `<span class="sq-launcher-icon">${iconMarkup("PieChart", 15)}</span>`,
    '<span class="sq-launcher-dot" aria-hidden="true"></span>',
  ].join("");

  function findToolbar() {
    const host = document.querySelector(CHAT_INPUT_ANCHOR);
    return host ? host.querySelector(TOOLBAR_SELECTOR) : null;
  }

  function place() {
    const left = findToolbar();
    if (!left) {
      const slot = findSlot("chat.input.actions");
      if (slot && button.parentElement !== slot) slot.append(button);
      return;
    }
    for (const selector of ORDER_SELECTORS) {
      const neighbor = left.querySelector(selector);
      if (neighbor) {
        if (neighbor.nextElementSibling !== button) left.insertBefore(button, neighbor.nextSibling);
        return;
      }
    }
    const yolo = left.querySelector(YOLO_SELECTOR);
    if (yolo) {
      if (yolo.nextElementSibling !== button) left.insertBefore(button, yolo.nextSibling);
      return;
    }
    if (button.parentElement !== left) left.append(button);
  }

  // ---------------------------- 浮层宿主 ----------------------------

  const panelHost = document.createElement("div");
  panelHost.id = PANEL_HOST_ID;
  panelHost.className = "sq-panel-host";
  panelHost.hidden = true;
  document.body.append(panelHost);

  // 顶栏余量控件：钉住后插到宿主「检查点时间轴」左侧，点击即刷新。
  const meterHost = document.createElement("div");
  meterHost.className = "sq-top-meter-host";
  meterHost.hidden = true;

  // 悬停卡片挂在 body 下用 fixed 定位，避免被顶栏的溢出与层级裁切。
  const meterTipHost = document.createElement("div");
  meterTipHost.className = "sq-meter-tip-host";
  meterTipHost.hidden = true;
  document.body.append(meterTipHost);

  // 请求记录弹窗：独立的大尺寸对话框，挂 body 下并覆盖整个应用窗口。
  const logsHost = document.createElement("div");
  logsHost.className = "sq-modal-host";
  logsHost.hidden = true;
  document.body.append(logsHost);

  let view = "main";
  let pinned = false;
  let pinnedStrip = store.readPinned();
  let openTimer = 0;
  let closeTimer = 0;

  function renderPanel() {
    render(
      h(Panel, {
        t,
        state: engine.getState(),
        view,
        pinned: pinnedStrip,
        onTogglePin: togglePin,
        actions: {
          refresh: () => void engine.refresh(),
          connect: (payload) => engine.connect(payload),
          clearToken: () => engine.clearToken(),
          saveSettings: (patch) => engine.saveSettings(patch),
          loadLogs: (options) => void engine.loadLogs(options),
          openLogs: openLogsDialog,
          setView: (next) => {
            view = next;
            pinned = true;
            renderPanel();
            positionPanel();
          },
          // 只跳转站点页面，不做任何写操作（续费 / 重置仍在站点完成）。
          openSite: () => {
            const { serverUrl } = engine.getState().settings;
            try {
              window.open(`${serverUrl}/profile`, "_blank", "noopener,noreferrer");
            } catch {
              // 打开失败时用户可手动访问站点。
            }
          },
          // 复制摘要：优先用脚本剪贴板能力，回退到 navigator.clipboard。
          copySummary: async (text) => {
            const value = String(text || "");
            if (!value) return false;
            try {
              if (typeof GM_setClipboard === "function") {
                GM_setClipboard(value);
                return true;
              }
              if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
                await navigator.clipboard.writeText(value);
                return true;
              }
            } catch {
              // 复制失败时由界面保持原按钮文案。
            }
            return false;
          },
          close: () => closePanel(true),
        },
      }),
      panelHost,
    );
  }

  // 请求记录改为独立弹窗：打开时收起小浮层，关闭后焦点回到入口按钮。
  let logsOpen = false;
  // 关闭弹窗后把焦点还给入口，但跳过由此触发的「聚焦即展开浮层」。
  let skipLauncherFocus = false;
  // 卸载标志：cleanup 之后不再响应排队中的微任务，避免继续发起日志请求。
  let disposed = false;

  function renderLogsDialog() {
    if (!logsOpen) return;
    render(
      h(LogsDialog, {
        t,
        state: engine.getState(),
        actions: {
          loadLogs: (options) => void engine.loadLogs(options),
          refreshLogs: () => {
            void engine.loadLogs({ reset: true });
            // 用户点刷新表示要最新数字：绕过合计的复用窗口立即重取。
            void engine.loadLogSummary({ force: true });
          },
          setLogFilter: (filter) => engine.setLogFilter(filter),
          close: () => closeLogsDialog(),
        },
      }),
      logsHost,
    );
  }

  function openLogsDialog() {
    if (logsOpen) return;
    logsOpen = true;
    closePanel(true);
    logsHost.hidden = false;
    // 快照可能已经换了一批窗口：先把失效的筛选回退到「全部」，再决定要不要读取列表。
    engine.ensureLogFilter();
    // 上次关闭后窗口可能已经滚动：先按当前快照补一次重载（内部会连带刷新合计），并记录是否已触发。
    const reloaded = engine.ensureLogsInRange();
    const logs = engine.getState().logs;
    // 列表与合计共用同一新鲜度：从未读过或距上次读取超过 LOG_FRESH_MS 就重读第一页，
    // 避免重开弹窗时看到几小时前的记录与计数，却配着刚重算的合计。
    // 先触发加载再渲染，首帧就是加载态，不会闪一下空列表。
    if (!logs.loading && (!logs.loadedAt || Date.now() - logs.loadedAt >= LOG_FRESH_MS)) {
      void engine.loadLogs({ reset: true });
    }
    // 汇总与列表独立：没有触发重载时，每次打开仍刷新当前范围的合计（引擎内按同一窗口去重）。
    if (!reloaded) void engine.loadLogSummary();
    renderLogsDialog();
    const dialog = logsHost.querySelector(".sq-modal");
    if (dialog instanceof HTMLElement) {
      try {
        dialog.focus();
      } catch {
        // 聚焦失败不影响弹窗展示。
      }
    }
  }

  function closeLogsDialog() {
    if (!logsOpen) return;
    logsOpen = false;
    logsHost.hidden = true;
    render(null, logsHost);
    // 焦点还给入口；入口若已是 activeElement，focus() 不会再派发 focus 事件，
    // 因此用一次微任务兜底复位标志，避免下一次悬停 / 聚焦被错误跳过。
    skipLauncherFocus = true;
    try {
      button.focus();
    } catch {
      // 入口已被宿主移除时忽略。
    }
    queueMicrotask(() => {
      skipLauncherFocus = false;
    });
  }

  function positionPanel() {
    if (panelHost.hidden) return;
    const rect = button.getBoundingClientRect();
    const width = Math.max(240, Math.min(PANEL_WIDTH, window.innerWidth - PANEL_MARGIN * 2));
    // 先定宽再量高：换行文案的高度取决于最终宽度，否则首次定位会偏。
    panelHost.style.width = `${Math.round(width)}px`;
    const height = panelHost.offsetHeight || 0;
    let left = rect.left;
    left = Math.min(left, window.innerWidth - width - PANEL_MARGIN);
    left = Math.max(PANEL_MARGIN, left);
    let top = rect.top - height - PANEL_GAP;
    if (top < PANEL_MARGIN) {
      // 上方空间不足时放到按钮下方，避免浮层贴边被裁切。
      top = rect.bottom + PANEL_GAP;
      if (top + height > window.innerHeight - PANEL_MARGIN) {
        top = Math.max(PANEL_MARGIN, window.innerHeight - height - PANEL_MARGIN);
      }
    }
    panelHost.style.left = `${Math.round(left)}px`;
    panelHost.style.top = `${Math.round(top)}px`;
  }

  // 内容态与加载态高度不同：渲染后按新高度重新定位，连续刷新合并到同一帧。
  let positionFrame = 0;

  function schedulePanelPosition() {
    if (positionFrame) return;
    positionFrame = window.requestAnimationFrame(() => {
      positionFrame = 0;
      positionPanel();
    });
  }

  // 与顶栏/面板同口径：入口展示剩余最少的配额窗口。
  function lowestWindowRemaining(active) {
    if (!active || !Array.isArray(active.windows)) return null;
    let lowest = null;
    for (const item of active.windows) {
      if (!item || typeof item.remainingPercent !== "number") continue;
      if (lowest === null || item.remainingPercent < lowest) lowest = item.remainingPercent;
    }
    return lowest;
  }

  function updateLauncher() {
    const state = engine.getState();
    // 令牌失效时即使还有旧快照，入口也要保留错误态，提示用户重新登录。
    const authError = Boolean(state.error && state.error.code === "unauthorized");
    button.classList.toggle("is-signed-out", !state.hasToken);
    button.classList.toggle("is-loading", state.refreshing);
    button.classList.toggle("is-error", Boolean(state.error) && (!state.snapshot || authError));
    button.classList.toggle("is-open", !panelHost.hidden);
    let label = t("launcher.detail");
    if (!state.hasToken) {
      label = t("launcher.signedOut");
    } else if (state.refreshing && !state.snapshot) {
      label = t("launcher.loading");
    } else if (authError) {
      label = t("launcher.expired");
    } else if (state.error && !state.snapshot) {
      label = t("launcher.error");
    } else if (state.snapshot && state.snapshot.active) {
      const active = state.snapshot.active;
      const windowRemaining = lowestWindowRemaining(active);
      // 窗口制套餐 amount_total=0 时 limited=false 且 percentUsed 恒为 0，
      // 只有存在真实总额度时才回退订阅级百分比。
      const remaining =
        windowRemaining !== null ? windowRemaining : active.limited ? 1 - active.percentUsed : null;
      // 百分比只放在 title / aria-label，按钮本身保持纯图标。
      if (remaining !== null) label = t("launcher.remaining", { percent: formatPercent(remaining) });
    }
    button.title = label;
    button.setAttribute("aria-label", label);
    // 入口控制的是浮层显隐，属 disclosure 语义：aria-pressed 会被读屏播报为「已按下」，
    // 而悬停与聚焦同样会改变状态，与用户激活无关，改用 aria-expanded 表达展开状态。
    button.setAttribute("aria-controls", PANEL_HOST_ID);
    button.setAttribute("aria-expanded", panelHost.hidden ? "false" : "true");
  }

  // 低余量提醒：同一窗口周期内，20% / 10% 两档各只提醒一次。
  let pulseTimer = 0;

  function pulseLauncher() {
    button.classList.remove("is-pulse");
    // 强制回流：连续两次跨越阈值也能重新触发动画。
    void button.offsetWidth;
    button.classList.add("is-pulse");
    if (pulseTimer) clearTimeout(pulseTimer);
    pulseTimer = window.setTimeout(() => {
      pulseTimer = 0;
      button.classList.remove("is-pulse");
    }, 3200);
  }

  function evaluateAlerts(state) {
    const active = state.snapshot ? state.snapshot.active : null;
    if (!active || !Array.isArray(active.windows)) return;
    let lowest = null;
    for (const item of active.windows) {
      if (!item || typeof item.remainingPercent !== "number") continue;
      if (!lowest || item.remainingPercent < lowest.remainingPercent) lowest = item;
    }
    if (!lowest) return;
    // 提醒档位来自设置：normal 20%/10%，strict 30%/15%，off 关闭。
    const thresholds = ALERT_THRESHOLDS[state.settings.alertLevel];
    if (!thresholds) return;
    const [high, low] = thresholds;
    const level = lowest.remainingPercent <= low ? low : lowest.remainingPercent <= high ? high : 0;
    if (!level) return;
    const alerts = store.readAlerts();
    const entry = alerts[lowest.key];
    const start = Number(lowest.startTime) || 0;
    // 接口未返回 window_start 时用「下一次重置时间」做周期标识：它随周期滚动整体后移，
    // 稳定周期内不变，仍写入原有的 start 字段，旧记录无需迁移。
    const cycle = start > 0 ? start : Number(lowest.endTime) || 0;
    const remaining = Number(lowest.remainingPercent);
    const prevRemaining = entry ? Number(entry.remaining) : Number.NaN;
    // 两个时间字段都缺失时的兜底：剩余比例显著回升（窗口重置后额度回满）视为新周期。
    const recovered =
      cycle === 0 &&
      Number.isFinite(remaining) &&
      Number.isFinite(prevRemaining) &&
      remaining > prevRemaining + 0.1;
    // 有周期标识时按标识比较；没有标识时默认仍是同一周期，只有检测到额度回升才重新提醒，
    // 避免无法判定周期时每次刷新都脉冲。
    const sameWindow = Boolean(entry) && !recovered && (cycle === 0 || Number(entry.start) === cycle);
    // 已经提醒到同等或更严重的档位就不再重复；窗口滚动后重新提醒。
    if (sameWindow && Number(entry.level) <= level) return;
    store.writeAlerts({ ...alerts, [lowest.key]: { start: cycle, level, remaining } });
    pulseLauncher();
  }

  // 自动重载不在状态派发中同步触发：loadLogs 会立刻 setState(loading)，在监听器里同步调用
  // 会嵌套派发（同一轮里再跑一次 refreshView）。改到微任务，状态更新回到单层派发。
  let logsRangeCheckQueued = false;
  function queueLogsRangeCheck() {
    if (logsRangeCheckQueued) return;
    logsRangeCheckQueued = true;
    queueMicrotask(() => {
      logsRangeCheckQueued = false;
      // 卸载后引擎已 dispose：排队中的检查不能再发起请求。
      if (disposed || !logsOpen) return;
      engine.ensureLogsInRange();
      // 筛选窗口消失时引擎会把筛选回退到「全部」并清空列表：弹窗还开着就按新口径补一次。
      const logs = engine.getState().logs;
      if (!logs.loadedAt && !logs.loading && !logs.error) {
        void engine.loadLogs({ reset: true });
        void engine.loadLogSummary();
      }
    });
  }

  function refreshView() {
    // 浮层隐藏时不预渲染：状态变化只更新入口，下次打开再渲染，避免后台空转。
    updateLauncher();
    evaluateAlerts(engine.getState());
    renderMeter();
    if (meterTipVisible) renderMeterTip();
    // 退出登录或更换服务地址后列表已失效，直接收起弹窗。
    if (logsOpen && !engine.getState().hasToken) closeLogsDialog();
    if (logsOpen) {
      // 弹窗打开期间窗口可能滚动：筛选项已指向新窗口，列表仍是旧区间，先补一次重载再重绘。
      // 重载本身会触发新的状态派发，这里只排队，不在本轮监听器里同步执行。
      queueLogsRangeCheck();
      renderLogsDialog();
    }
    if (!panelHost.hidden) {
      renderPanel();
      // 加载态、错误行与窗口列表都会改变高度，渲染后必须按新高度重新定位。
      schedulePanelPosition();
    }
  }

  let meterTipVisible = false;
  let meterTipTimer = 0;
  let meterTipAnchor = null;

  function hideMeterTipNow() {
    if (meterTipTimer) {
      clearTimeout(meterTipTimer);
      meterTipTimer = 0;
    }
    meterTipVisible = false;
    meterTipHost.hidden = true;
  }

  // 悬停 / 聚焦显示卡片，离开后短暂延迟收起，避免划过时闪烁。
  function setMeterTipVisible(next, anchor) {
    if (anchor) meterTipAnchor = anchor;
    if (next) {
      if (meterTipTimer) {
        clearTimeout(meterTipTimer);
        meterTipTimer = 0;
      }
      meterTipVisible = true;
      renderMeterTip();
      return;
    }
    if (!meterTipVisible || meterTipTimer) return;
    meterTipTimer = window.setTimeout(() => {
      meterTipTimer = 0;
      meterTipVisible = false;
      meterTipHost.hidden = true;
    }, 90);
  }

  function renderMeterTip() {
    if (!meterTipVisible || !meterTipAnchor || !meterTipAnchor.isConnected) {
      meterTipHost.hidden = true;
      return;
    }
    render(h(MeterTip, { t, state: engine.getState() }), meterTipHost);
    // 先显示再量尺寸：隐藏状态下的 offsetWidth/offsetHeight 为 0，无法定位。
    meterTipHost.hidden = false;
    positionMeterTip();
  }

  function positionMeterTip() {
    if (meterTipHost.hidden || !meterTipAnchor || !meterTipAnchor.isConnected) return;
    const rect = meterTipAnchor.getBoundingClientRect();
    const width = meterTipHost.offsetWidth;
    const height = meterTipHost.offsetHeight;
    // 右对齐到按钮右边缘，再夹在视口内，避免卡片越界。
    let left = rect.right - width;
    left = Math.max(PANEL_MARGIN, Math.min(left, window.innerWidth - width - PANEL_MARGIN));
    let top = rect.bottom + PANEL_GAP;
    if (top + height > window.innerHeight - PANEL_MARGIN) {
      top = Math.max(PANEL_MARGIN, rect.top - height - PANEL_GAP);
    }
    meterTipHost.style.left = `${Math.round(left)}px`;
    meterTipHost.style.top = `${Math.round(top)}px`;
  }

  function renderMeter() {
    if (!pinnedStrip) {
      hideMeterTipNow();
      if (meterHost.parentElement) meterHost.remove();
      meterHost.hidden = true;
      return;
    }
    meterHost.hidden = false;
    render(
      h(TopMeter, {
        t,
        state: engine.getState(),
        onRefresh: () => void engine.refresh(),
        onHoverChange: setMeterTipVisible,
      }),
      meterHost,
    );
    placeMeter();
  }

  // 插到检查点时间轴左侧；时间轴未渲染（新会话）时退到顶栏中部末尾。
  // React 重渲染会移除外部节点，由 MutationObserver 与轮询重新挂上。
  function placeMeter() {
    // 检查点时间轴只在聊天视图出现，其它视图不占用顶栏位置。
    if (!pinnedStrip || !isChatView()) {
      hideMeterTipNow();
      if (meterHost.parentElement) meterHost.remove();
      return;
    }
    const topBar = document.querySelector(".top-bar");
    const main = topBar ? topBar.querySelector(".top-bar-main") : null;
    if (!main) {
      hideMeterTipNow();
      if (meterHost.parentElement) meterHost.remove();
      return;
    }
    const anchor =
      main.querySelector(".top-bar-timeline-menu") || main.querySelector(".top-bar-main-trailing");
    const parent = anchor ? anchor.parentElement || main : main;
    if (meterHost.parentElement !== parent) {
      parent.insertBefore(meterHost, anchor || null);
      return;
    }
    if (anchor) {
      if (meterHost.nextElementSibling !== anchor) parent.insertBefore(meterHost, anchor);
    } else if (parent.lastElementChild !== meterHost) {
      parent.append(meterHost);
    }
  }

  // 钉住开关写入 GM 存储：重启应用后顶栏控件按上次选择恢复。
  function togglePin() {
    pinnedStrip = !pinnedStrip;
    store.writePinned(pinnedStrip);
    renderMeter();
    retargetMeterObserver();
    if (!panelHost.hidden) renderPanel();
  }

  engine.subscribe(() => refreshView());

  function openPanel() {
    // 请求记录弹窗是模态层：弹窗打开期间任何路径都不得在背后展开小浮层。
    if (logsOpen) return;
    if (!panelHost.hidden) return;
    panelHost.hidden = false;
    renderPanel();
    positionPanel();
    updateLauncher();
    maybeRefreshOnOpen();
  }

  // 打开浮层时如果快照已超过一个刷新周期，静默补拉一次，避免看到旧数据。
  function maybeRefreshOnOpen() {
    const state = engine.getState();
    // 令牌失效期间不自动补拉：与引擎 authBlocked 的暂停设计保持一致，手动刷新仍然可用。
    if (state.error && state.error.code === "unauthorized") return;
    if (!state.hasToken || state.refreshing || !state.settings.autoRefresh) return;
    const seconds = Math.max(30, Number(state.settings.refreshSec) || 300);
    if (!state.cachedAt || Date.now() - state.cachedAt >= seconds * 1000) {
      void engine.refresh({ silent: true });
    }
  }

  function closePanel(force = false) {
    if (panelHost.hidden) return;
    if (!force && pinned) return;
    panelHost.hidden = true;
    // 关闭时卸载内容而不是只隐藏：MainView 的 30 秒时钟定时器随组件卸载一起清理。
    render(null, panelHost);
    pinned = false;
    view = "main";
    updateLauncher();
  }

  // 浮层开关的唯一入口：鼠标单击、Enter/Space 与读屏 click() 都走这里。
  // keepPinned 为 false 表示键盘或程序化激活（click 的 detail 为 0）：此时展开后不钉住，
  // 焦点移出即收起；已由 focus 展开的浮层再次激活则直接收起，避免按键无反馈。
  function togglePanel(keepPinned) {
    if (logsOpen) return;
    if (openTimer) {
      clearTimeout(openTimer);
      openTimer = 0;
    }
    if (closeTimer) {
      clearTimeout(closeTimer);
      closeTimer = 0;
    }
    if (panelHost.hidden) {
      const state = engine.getState();
      view = state.hasToken ? "main" : "login";
      pinned = keepPinned;
      openPanel();
      return;
    }
    if (!pinned && keepPinned) {
      // 悬停已展开但未钉住：点击改为钉住浮层，不关闭（与浮层内切换视图语义一致）。
      pinned = true;
      if (!engine.getState().hasToken) view = "login";
      renderPanel();
      positionPanel();
      updateLauncher();
      return;
    }
    closePanel(true);
  }

  // 焦点移出按钮或移入浮层之外时按未钉住状态收起，避免键盘用户离开后浮层滞留。
  function onLauncherBlur(event) {
    const next = event.relatedTarget;
    if (next instanceof Node && panelHost.contains(next)) return;
    if (openTimer) {
      clearTimeout(openTimer);
      openTimer = 0;
    }
    if (pinned) return;
    // 指针停在浮层上时不收起：鼠标点浮层空白处会让焦点回到 body，此时并非用户离开。
    if (panelHost.matches(":hover")) return;
    closePanel();
  }

  function scheduleOpen() {
    // 弹窗打开时入口仍可能被程序化聚焦：不在遮罩背后展开小浮层。
    if (logsOpen) return;
    // 关闭弹窗后归还焦点时不再展开浮层，避免刚关弹窗就弹出小面板。
    if (skipLauncherFocus) {
      skipLauncherFocus = false;
      return;
    }
    // 鼠标从浮层移回按钮时先取消待关闭的计时，再判断是否需要打开。
    if (closeTimer) {
      clearTimeout(closeTimer);
      closeTimer = 0;
    }
    if (!panelHost.hidden) return;
    if (openTimer) return;
    openTimer = window.setTimeout(() => {
      openTimer = 0;
      openPanel();
    }, HOVER_OPEN_DELAY_MS);
  }

  function scheduleClose() {
    if (openTimer) {
      clearTimeout(openTimer);
      openTimer = 0;
    }
    if (panelHost.hidden || pinned) return;
    if (closeTimer) return;
    closeTimer = window.setTimeout(() => {
      closeTimer = 0;
      closePanel();
    }, HOVER_CLOSE_DELAY_MS);
  }

  // ---------------------------- 交互 ----------------------------

  function onDocumentPointerDown(event) {
    if (event.button !== 0) return;
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    if (target.closest(`.${LAUNCHER_CLASS}`)) {
      // 只阻止事件冒泡到宿主，开关交给 click 路径；pointerdown 里再改状态会让单击切换两次。
      event.stopPropagation();
      return;
    }
    if (panelHost.hidden) return;
    if (panelHost.contains(target)) return;
    closePanel(true);
  }

  function onDocumentKeyDown(event) {
    if (event.key !== "Escape") return;
    // 弹窗优先于小浮层：Esc 先收起弹窗，并阻止同一按键落到被遮挡的聊天框或宿主快捷键。
    if (logsOpen) {
      event.preventDefault();
      event.stopPropagation();
      closeLogsDialog();
      return;
    }
    if (!panelHost.hidden) closePanel(true);
  }

  button.addEventListener("mouseenter", scheduleOpen);
  button.addEventListener("mouseleave", scheduleClose);
  button.addEventListener("focus", scheduleOpen);
  // 鼠标单击的 detail 为 1，键盘 Enter/Space 与读屏 click() 为 0，据此区分是否钉住。
  button.addEventListener("click", (event) => togglePanel(event.detail > 0));
  button.addEventListener("blur", onLauncherBlur);
  panelHost.addEventListener("mouseenter", () => {
    if (closeTimer) {
      clearTimeout(closeTimer);
      closeTimer = 0;
    }
  });
  panelHost.addEventListener("mouseleave", scheduleClose);

  // ---------------------------- 挂载与重挂 ----------------------------

  let placeScheduled = false;
  let placeTimer = 0;
  let observer = null;
  let observedAnchor = null;

  function schedulePlace() {
    if (placeScheduled) return;
    placeScheduled = true;
    placeTimer = window.setTimeout(() => {
      placeScheduled = false;
      placeTimer = 0;
      place();
      placeMeter();
      if (!panelHost.hidden) positionPanel();
    }, PLACE_DEBOUNCE_MS);
  }

  function retargetObserver() {
    const anchor =
      document.querySelector(CHAT_INPUT_ANCHOR) || document.querySelector('[data-snow-anchor="main.view"]');
    if (!anchor) {
      if (observer) observer.disconnect();
      observedAnchor = null;
      return;
    }
    if (anchor === observedAnchor) return;
    observedAnchor = anchor;
    if (!observer) observer = new MutationObserver(() => schedulePlace());
    observer.disconnect();
    observer.observe(anchor, { childList: true, subtree: true });
    schedulePlace();
  }

  // 顶栏由 React 管理：重渲染会丢掉外部节点，这里跟随顶栏节点变化重新挂载。
  let meterObserver = null;
  let observedTopBar = null;

  // 浮层内容高度会变（展开订阅列表、错误行、加载态）：尺寸变化后重新定位，避免向上溢出。
  let panelResizeObserver = null;
  if (typeof ResizeObserver === "function") {
    panelResizeObserver = new ResizeObserver(() => schedulePanelPosition());
    panelResizeObserver.observe(panelHost);
  }

  function retargetMeterObserver() {
    const topBar = pinnedStrip ? document.querySelector(".top-bar") : null;
    if (!topBar) {
      if (meterObserver) meterObserver.disconnect();
      observedTopBar = null;
      return;
    }
    if (topBar === observedTopBar) return;
    observedTopBar = topBar;
    if (!meterObserver) meterObserver = new MutationObserver(() => schedulePlace());
    meterObserver.disconnect();
    meterObserver.observe(topBar, { childList: true, subtree: true });
    schedulePlace();
  }

  const watchTimer = window.setInterval(() => {
    retargetObserver();
    retargetMeterObserver();
    place();
    placeMeter();
  }, LAUNCHER_WATCH_MS);

  const onResize = () => {
    positionPanel();
    positionMeterTip();
  };
  const onScroll = () => {
    positionPanel();
    positionMeterTip();
  };
  // 最小化 / 切到后台时停掉定时刷新，回到前台且数据过期时补一次。
  const onVisibilityChange = () => engine.setActive(document.visibilityState !== "hidden");

  document.addEventListener("pointerdown", onDocumentPointerDown, true);
  document.addEventListener("keydown", onDocumentKeyDown, true);
  document.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener("resize", onResize);
  // 工具栏在页面内滚动区域之外，scroll 用捕获阶段兜底浮层跟随。
  window.addEventListener("scroll", onScroll, true);
  // 语言 / 主题变化后重新渲染，文案跟随宿主。
  try {
    snow.on("context", () => refreshView());
    snow.on("theme-change", () => refreshView());
  } catch {
    // 旧宿主不支持事件订阅时忽略。
  }

  place();
  retargetObserver();
  // 浮层初始隐藏：不预渲染内容，避免 MainView 的时钟定时器在首次打开前就常驻。
  renderMeter();
  retargetMeterObserver();
  updateLauncher();
  evaluateAlerts(engine.getState());
  // 先同步可见性再启动：隐藏状态下 start 不会发请求，也不排定时器。
  engine.setActive(document.visibilityState !== "hidden");
  engine.start();

  function cleanup() {
    disposed = true;
    logsOpen = false;
    engine.dispose();
    clearInterval(watchTimer);
    if (placeTimer) clearTimeout(placeTimer);
    if (positionFrame) cancelAnimationFrame(positionFrame);
    if (openTimer) clearTimeout(openTimer);
    if (closeTimer) clearTimeout(closeTimer);
    if (pulseTimer) clearTimeout(pulseTimer);
    if (observer) observer.disconnect();
    if (meterObserver) meterObserver.disconnect();
    if (panelResizeObserver) panelResizeObserver.disconnect();
    document.removeEventListener("pointerdown", onDocumentPointerDown, true);
    document.removeEventListener("keydown", onDocumentKeyDown, true);
    document.removeEventListener("visibilitychange", onVisibilityChange);
    window.removeEventListener("resize", onResize);
    window.removeEventListener("scroll", onScroll, true);
    button.remove();
    panelHost.remove();
    meterHost.remove();
    render(null, logsHost);
    logsHost.remove();
    hideMeterTipNow();
    meterTipHost.remove();
    if (injectedStyle) injectedStyle.remove();
  }

  try {
    snow.onCleanup(cleanup);
  } catch {
    // 不支持 onCleanup 时无法自动清理，保留手动卸载路径。
  }

  log("[订阅余量] 已挂载");
}

mount();
