// 客户端脚本入口：聊天输入栏入口按钮 + 悬停浮层。
// 入口优先排在翻译助手 `.st-launcher` 右侧，其次修复工作台 `.fx-chat-launcher`、
// yolo 徽章右侧；工具栏不渲染时回退到官方插槽 chat.input.actions。
// 浮层挂在 body 下（fixed 定位），避开工具体积与 toolbar 的层级影响。
import { h, render } from "preact";
import {
  HOVER_CLOSE_DELAY_MS,
  HOVER_OPEN_DELAY_MS,
  LAUNCHER_CLASS,
  LAUNCHER_WATCH_MS,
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
import Panel from "../ui/panel.js";
import TopMeter from "../ui/top-meter.js";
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
          setView: (next) => {
            view = next;
            pinned = true;
            renderPanel();
            positionPanel();
          },
          close: () => closePanel(true),
        },
      }),
      panelHost,
    );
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
    button.classList.toggle("is-signed-out", !state.hasToken);
    button.classList.toggle("is-loading", state.refreshing);
    button.classList.toggle("is-error", Boolean(state.error) && !state.snapshot);
    button.classList.toggle("is-open", !panelHost.hidden);
    let label = t("launcher.detail");
    if (!state.hasToken) {
      label = t("launcher.signedOut");
    } else if (state.refreshing && !state.snapshot) {
      label = t("launcher.loading");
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

  function refreshView() {
    // 浮层隐藏时不预渲染：状态变化只更新入口，下次打开再渲染，避免后台空转。
    updateLauncher();
    renderMeter();
    if (!panelHost.hidden) {
      renderPanel();
      // 加载态、错误行与窗口列表都会改变高度，渲染后必须按新高度重新定位。
      schedulePanelPosition();
    }
  }

  function renderMeter() {
    if (!pinnedStrip) {
      if (meterHost.parentElement) meterHost.remove();
      meterHost.hidden = true;
      return;
    }
    meterHost.hidden = false;
    render(h(TopMeter, { t, state: engine.getState(), onRefresh: () => void engine.refresh() }), meterHost);
    placeMeter();
  }

  // 插到检查点时间轴左侧；时间轴未渲染（新会话）时退到顶栏中部末尾。
  // React 重渲染会移除外部节点，由 MutationObserver 与轮询重新挂上。
  function placeMeter() {
    // 检查点时间轴只在聊天视图出现，其它视图不占用顶栏位置。
    if (!pinnedStrip || !isChatView()) {
      if (meterHost.parentElement) meterHost.remove();
      return;
    }
    const topBar = document.querySelector(".top-bar");
    const main = topBar ? topBar.querySelector(".top-bar-main") : null;
    if (!main) {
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
    if (!panelHost.hidden) return;
    panelHost.hidden = false;
    renderPanel();
    positionPanel();
    updateLauncher();
  }

  function closePanel(force = false) {
    if (panelHost.hidden) return;
    if (!force && pinned) return;
    panelHost.hidden = true;
    pinned = false;
    view = "main";
    updateLauncher();
  }

  // 浮层开关的唯一入口：鼠标单击、Enter/Space 与读屏 click() 都走这里。
  // keepPinned 为 false 表示键盘或程序化激活（click 的 detail 为 0）：此时展开后不钉住，
  // 焦点移出即收起；已由 focus 展开的浮层再次激活则直接收起，避免按键无反馈。
  function togglePanel(keepPinned) {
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
    if (event.key === "Escape" && !panelHost.hidden) {
      closePanel(true);
    }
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

  const onResize = () => positionPanel();
  const onScroll = () => positionPanel();

  document.addEventListener("pointerdown", onDocumentPointerDown, true);
  document.addEventListener("keydown", onDocumentKeyDown, true);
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
  renderPanel();
  renderMeter();
  retargetMeterObserver();
  updateLauncher();
  engine.start();

  function cleanup() {
    engine.dispose();
    clearInterval(watchTimer);
    if (placeTimer) clearTimeout(placeTimer);
    if (positionFrame) cancelAnimationFrame(positionFrame);
    if (openTimer) clearTimeout(openTimer);
    if (closeTimer) clearTimeout(closeTimer);
    if (observer) observer.disconnect();
    if (meterObserver) meterObserver.disconnect();
    document.removeEventListener("pointerdown", onDocumentPointerDown, true);
    document.removeEventListener("keydown", onDocumentKeyDown, true);
    window.removeEventListener("resize", onResize);
    window.removeEventListener("scroll", onScroll, true);
    button.remove();
    panelHost.remove();
    meterHost.remove();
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
