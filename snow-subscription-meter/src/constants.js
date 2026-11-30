// 常量：接口地址、存储键、刷新策略与界面尺寸。

export const DEFAULT_SERVER_URL = "https://kfccrazythursday.com";
export const SUBSCRIPTION_PATH = "/api/subscription/self";

export const STORAGE_KEYS = {
  settings: "subscription-meter:settings",
  token: "subscription-meter:token",
  cache: "subscription-meter:cache",
  // 顶部钉住条开关：用户主动钉住后重启应用仍保留。
  pinned: "subscription-meter:pinned",
};

export const DEFAULT_SETTINGS = {
  serverUrl: DEFAULT_SERVER_URL,
  // 定时刷新间隔（秒）。接口无明确限流说明，默认 5 分钟，最低 30 秒。
  refreshSec: 300,
};

export const MIN_REFRESH_SEC = 30;
export const MAX_REFRESH_SEC = 3600;
export const REFRESH_OPTIONS = [60, 180, 300, 900, 1800];

// 入口按钮类名：翻译助手 `.st-launcher`、修复工作台 `.fx-chat-launcher` 之后排列。
export const LAUNCHER_CLASS = "sq-launcher";
export const PANEL_HOST_ID = "snow-subscription-meter-panel";
export const STYLE_ATTR = "data-sq-style";

export const LAUNCHER_WATCH_MS = 2000;
export const PLACE_DEBOUNCE_MS = 60;
export const HOVER_OPEN_DELAY_MS = 140;
export const HOVER_CLOSE_DELAY_MS = 260;
export const PANEL_WIDTH = 340;
export const PANEL_GAP = 8;
export const PANEL_MARGIN = 8;
