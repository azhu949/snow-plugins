// 常量：接口地址、存储键、刷新策略与界面尺寸。

export const DEFAULT_SERVER_URL = "https://kfccrazythursday.com";
export const SUBSCRIPTION_PATH = "/api/subscription/self";

export const STORAGE_KEYS = {
  settings: "subscription-meter:settings",
  token: "subscription-meter:token",
  cache: "subscription-meter:cache",
  // 顶部钉住条开关：用户主动钉住后重启应用仍保留。
  pinned: "subscription-meter:pinned",
  // 本地采样：窗口已用量的历史点，用于估算消耗速度。
  history: "subscription-meter:history",
  // 低余量提醒记录：按窗口周期记住已经提醒到的阈值，避免每次刷新重复提示。
  alerts: "subscription-meter:alerts",
};

export const DEFAULT_SETTINGS = {
  serverUrl: DEFAULT_SERVER_URL,
  // 定时刷新间隔（秒）。接口无明确限流说明，默认 5 分钟，最低 30 秒。
  refreshSec: 300,
  // 自动刷新总开关：关闭后不排定时器，仍可手动刷新。
  autoRefresh: true,
  // 低余量提醒档位：normal = 20% / 10%，strict = 30% / 15%，off = 关闭。
  alertLevel: "normal",
  // 配额进度条口径：used = 条长表示已用，remaining = 条长表示剩余。
  barMode: "used",
};

// 进度条口径白名单：新增取值时同步补 locales 与设置页选项。
export const BAR_MODES = ["used", "remaining"];

// 提醒档位白名单与阈值（从宽松到严格）：数组第一个值用于入口提醒与顶部提示。
export const ALERT_LEVELS = ["normal", "strict", "off"];
export const ALERT_THRESHOLDS = Object.freeze({
  normal: [0.2, 0.1],
  strict: [0.3, 0.15],
});

export const MIN_REFRESH_SEC = 30;
export const MAX_REFRESH_SEC = 3600;
export const REFRESH_OPTIONS = [60, 180, 300, 900, 1800];

// 请求记录每页条数：弹窗高度有限，20 条一页，底部用「上一页 / 下一页」替换当前页。
export const LOG_PAGE_SIZE = 20;

// 请求记录列表与合计共用的新鲜度窗口：超过它就视为过期，重开弹窗时列表重读第一页、
// 合计重新统计，避免旧列表与旧计数配着刚重算的合计。
export const LOG_FRESH_MS = 60 * 1000;

// 入口按钮类名：翻译助手 `.st-launcher`、修复工作台 `.fx-chat-launcher` 之后排列。
export const LAUNCHER_CLASS = "sq-launcher";
export const PANEL_HOST_ID = "snow-subscription-meter-panel";
export const STYLE_ATTR = "data-sq-style";

// 宿主重渲染后重新挂载的兜底轮询：MutationObserver 已覆盖常规变更，这里只做低频兜底。
export const LAUNCHER_WATCH_MS = 5000;
export const PLACE_DEBOUNCE_MS = 60;
export const HOVER_OPEN_DELAY_MS = 140;
export const HOVER_CLOSE_DELAY_MS = 260;
export const PANEL_WIDTH = 340;
export const PANEL_GAP = 8;
export const PANEL_MARGIN = 8;
