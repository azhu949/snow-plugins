// QQ 消息面板：会话列表 + 消息气泡 + 本地搜索 + 同步 / 密钥提取状态。
// 单文件 ESM：宿主只读取入口文件，相对 import 不会被解析，因此这里不引入任何模块。
const R = typeof window !== "undefined" && window.SnowAppPlugin ? window.SnowAppPlugin.React : null;
const h = R ? R.createElement : null;

const CHANNEL_HEADER = "x-snow-qq-channel";
const CHANNEL_HEADER_VALUE = "panel-rpc-v1";
const CHANNEL_TOKEN_HEADER = "x-snow-qq-token";
const CHANNEL_ENDPOINT_STORAGE_KEY = "channelEndpoint";
const TOKEN_PATTERN = /^[A-Za-z0-9]{32,128}$/;
const MESSAGE_PAGE_SIZE = 500;
const ACTIVE_POLL_MS = 1500;
const IDLE_POLL_MS = 8000;
const LOAD_TIMEOUT_MS = 25000;
const SEARCH_DEBOUNCE_MS = 220;
const ACCOUNT_PATTERN = /^\d{5,12}$/;
const SIDEBAR_STORAGE_KEY = "qqv.sidebarCollapsed";
const SEARCH_MENU_LIMIT = 8;

class RpcError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = "RpcError";
    this.code = String(code || "UNKNOWN");
  }
}

const isConnectionError = (text) =>
  /ECONNREFUSED|ECONNRESET|EPIPE|failed to fetch|net::ERR|socket hang up|fetch failed/i.test(String(text || ""));

/** 与后台约定：令牌和端口只从插件存储读取；读不到说明后台还没发布端点。 */
const createClient = (api) => {
  let endpoint = null;
  let loading = null;

  const readEndpoint = async () => {
    if (endpoint) return endpoint;
    loading ??= (async () => {
      try {
        const saved =
          typeof api?.storage?.getJson === "function"
            ? await api.storage.getJson(CHANNEL_ENDPOINT_STORAGE_KEY, null)
            : null;
        const port = Number(saved?.port);
        const token = typeof saved?.token === "string" ? saved.token : "";
        if (Number.isInteger(port) && port > 0 && TOKEN_PATTERN.test(token)) {
          endpoint = { port, token };
          return endpoint;
        }
      } catch {
        // 存储不可读时按未发布处理。
      } finally {
        loading = null;
      }
      return null;
    })();
    return loading;
  };

  const request = async (pathname, { method = "GET", body, timeoutMs = LOAD_TIMEOUT_MS } = {}) => {
    if (!api?.net || typeof api.net.fetch !== "function") {
      throw new RpcError("NET_UNAVAILABLE", "api.net.fetch 不可用");
    }
    const target = await readEndpoint();
    if (!target) {
      throw new RpcError("BACKGROUND_PENDING", "后台尚未发布连接记录，请关闭并重新打开面板");
    }
    const url = `http://127.0.0.1:${target.port}${pathname}`;
    let response;
    try {
      response = await api.net.fetch(url, {
        method,
        headers: {
          [CHANNEL_HEADER]: CHANNEL_HEADER_VALUE,
          [CHANNEL_TOKEN_HEADER]: target.token,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        responseType: "text",
        timeoutMs,
      });
    } catch (error) {
      endpoint = null;
      throw new RpcError("BACKGROUND_UNAVAILABLE", String(error?.message || error));
    }
    if (!response || response.error) {
      const text = String(response?.error || "网络请求失败");
      endpoint = null;
      throw new RpcError(isConnectionError(text) ? "BACKGROUND_UNAVAILABLE" : "TRANSPORT", text);
    }
    let payload = null;
    if (typeof response.body === "string" && response.body.trim()) {
      try {
        payload = JSON.parse(response.body);
      } catch (error) {
        throw new RpcError("PROTOCOL", `后台响应不是 JSON：${error?.message || error}`);
      }
    }
    if (response.ok !== true || payload?.error) {
      const detail = payload?.error || null;
      const code = typeof detail?.code === "string" ? detail.code : `HTTP_${response.status ?? 0}`;
      const message = typeof detail?.message === "string" ? detail.message : `HTTP ${response.status ?? 0}`;
      if (/未知接口/.test(message)) {
        throw new RpcError("BACKGROUND_OUTDATED", "后台还在运行旧版本，请重启一次 App 后重试");
      }
      throw new RpcError(code, message);
    }
    return payload;
  };

  return {
    request,
    reset() {
      endpoint = null;
      loading = null;
    },
  };
};

// ---------------------------------------------------------------------------
// 图标：内联 SVG，跟随 currentColor，不依赖宿主图标字体
// ---------------------------------------------------------------------------
const ICON_PATHS = {
  search: [
    ["circle", { cx: 11, cy: 11, r: 7 }],
    ["path", { d: "m20 20-3.6-3.6" }],
  ],
  x: [
    ["path", { d: "M18 6 6 18" }],
    ["path", { d: "m6 6 12 12" }],
  ],
  refresh: [
    ["path", { d: "M20.5 12a8.5 8.5 0 1 1-2.5-6" }],
    ["path", { d: "M20.5 3.5V9H15" }],
  ],
  panel: [
    ["rect", { x: 3, y: 4, width: 18, height: 16, rx: 2 }],
    ["path", { d: "M9 4v16" }],
  ],
  settings: [
    ["path", { d: "M4 6h5" }],
    ["path", { d: "M15 6h5" }],
    ["path", { d: "M4 12h9" }],
    ["path", { d: "M19 12h1" }],
    ["path", { d: "M4 18h5" }],
    ["path", { d: "M15 18h5" }],
    ["circle", { cx: 12, cy: 6, r: 2 }],
    ["circle", { cx: 16, cy: 12, r: 2 }],
    ["circle", { cx: 12, cy: 18, r: 2 }],
  ],
  key: [
    ["circle", { cx: 7.5, cy: 15.5, r: 4.5 }],
    ["path", { d: "m10.8 12.2 8.2-8.2" }],
    ["path", { d: "m16.5 6.5 3 3" }],
    ["path", { d: "m14.5 8.5 2 2" }],
  ],
  alert: [
    ["path", { d: "M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z" }],
    ["path", { d: "M12 9v4" }],
    ["path", { d: "M12 17h.01" }],
  ],
  check: [["path", { d: "m20 6-11 11-5-5" }]],
  users: [
    ["path", { d: "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" }],
    ["circle", { cx: 9, cy: 7, r: 4 }],
    ["path", { d: "M22 21v-2a4 4 0 0 0-3-3.9" }],
    ["path", { d: "M16 3.1a4 4 0 0 1 0 7.8" }],
  ],
  user: [
    ["path", { d: "M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" }],
    ["circle", { cx: 12, cy: 7, r: 4 }],
  ],
  inbox: [
    ["path", { d: "M22 12h-6l-2 3h-4l-2-3H2" }],
    [
      "path",
      {
        d: "M5.4 5.1 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.4-6.9A2 2 0 0 0 16.8 4H7.2a2 2 0 0 0-1.8 1.1Z",
      },
    ],
  ],
  image: [
    ["rect", { x: 3, y: 3, width: 18, height: 18, rx: 2, ry: 2 }],
    ["circle", { cx: 8.5, cy: 8.5, r: 1.5 }],
    ["path", { d: "m21 15-5-5L5 21" }],
  ],
  video: [
    ["rect", { x: 2, y: 6, width: 14, height: 12, rx: 2 }],
    ["path", { d: "m22 8-6 4 6 4V8Z" }],
  ],
  voice: [
    ["path", { d: "M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" }],
    ["path", { d: "M19 10v2a7 7 0 0 1-14 0v-2" }],
    ["line", { x1: 12, y1: 19, x2: 12, y2: 22 }],
  ],
  file: [
    ["path", { d: "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z" }],
    ["path", { d: "M14 2v6h6" }],
  ],
  folder: [
    [
      "path",
      {
        d: "M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.7-.9L9.6 3.9A2 2 0 0 0 7.9 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z",
      },
    ],
  ],
  shield: [
    ["path", { d: "M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z" }],
    ["path", { d: "m9 12 2 2 4-4" }],
  ],
  down: [
    ["path", { d: "M12 5v14" }],
    ["path", { d: "m19 12-7 7-7-7" }],
  ],
  up: [
    ["path", { d: "M12 19V5" }],
    ["path", { d: "m5 12 7-7 7 7" }],
  ],
  spinner: [["path", { d: "M21 12a9 9 0 1 1-6.2-8.6" }]],
};

function Icon({ name, size = 14, className = "" }) {
  const glyphs = ICON_PATHS[name] || [];
  return h(
    "svg",
    {
      className: `qqv-icon ${className}`.trim(),
      width: size,
      height: size,
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      strokeWidth: 1.8,
      strokeLinecap: "round",
      strokeLinejoin: "round",
      "aria-hidden": "true",
      focusable: "false",
    },
    glyphs.map(([tag, attrs], index) => h(tag, { key: index, ...attrs }))
  );
}

// ---------------------------------------------------------------------------
// 文案与格式化
// ---------------------------------------------------------------------------
function interpolateText(text, values) {
  if (!values) return String(text ?? "");
  return String(text ?? "").replace(
    /\{\{\s*([\w.]+)\s*\}\}|\{([\w.]+)\}/g,
    (match, doubleName, singleName) => {
      const name = doubleName || singleName;
      return Object.prototype.hasOwnProperty.call(values, name) ? String(values[name]) : match;
    }
  );
}

function fallbackTranslate(key, fallback, values) {
  const text = Array.isArray(fallback) ? fallback[0] : String(fallback ?? key);
  return interpolateText(text, values);
}

// [修复]: 「加载更早的消息」把上一页 prepend 到当前列表，按 id 去重并按时间升序。
const mergeOlderMessages = (current, older) => {
  const merged = [];
  const seenIds = new Set();
  const source = [...(Array.isArray(older) ? older : []), ...(Array.isArray(current) ? current : [])];
  for (const item of source) {
    if (!item || typeof item !== "object") continue;
    const id = item.id ? String(item.id) : "";
    if (id && seenIds.has(id)) continue;
    if (id) seenIds.add(id);
    merged.push(item);
  }
  merged.sort(
    (left, right) =>
      (Number(left?.ts) || 0) - (Number(right?.ts) || 0) ||
      String(left?.id || "").localeCompare(String(right?.id || ""))
  );
  return merged;
};

const pad2 = (input) => String(input).padStart(2, "0");

const formatTime = (seconds) => {
  const value = Number(seconds);
  if (!value) return "";
  const date = new Date(value * 1000);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  const time = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) return time;
  if (date.getFullYear() === now.getFullYear()) return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${time}`;
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${time}`;
};

const formatStamp = (iso) => {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(
    date.getMinutes()
  )}`;
};

const formatRelative = (iso, t) => {
  if (!iso) return t("status.neverSynced", ["尚未同步"]);
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso);
  const diff = Date.now() - date.getTime();
  if (diff < 60_000) return t("status.justNow", ["刚刚"]);
  if (diff < 3_600_000) {
    return t("status.minutesAgo", ["{{count}} 分钟前"], { count: Math.max(1, Math.floor(diff / 60_000)) });
  }
  if (diff < 86_400_000) {
    return t("status.hoursAgo", ["{{count}} 小时前"], { count: Math.floor(diff / 3_600_000) });
  }
  if (diff < 7 * 86_400_000) {
    return t("status.daysAgo", ["{{count}} 天前"], { count: Math.floor(diff / 86_400_000) });
  }
  return formatStamp(iso);
};

const formatCount = (value) => {
  const number = Number(value) || 0;
  if (number >= 100000) return "99999+";
  return String(number);
};

const toIsoTime = (seconds) => {
  const value = Number(seconds);
  if (!value) return undefined;
  const date = new Date(value * 1000);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
};

const dayId = (seconds) => {
  const date = new Date(Number(seconds) * 1000);
  if (Number.isNaN(date.getTime())) return "";
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
};

const formatDay = (seconds, locale, t) => {
  const date = new Date(Number(seconds) * 1000);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  if (dayId(seconds) === dayId(now.getTime() / 1000)) return t("date.today", ["今天"]);
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (dayId(seconds) === dayId(yesterday.getTime() / 1000)) return t("date.yesterday", ["昨天"]);
  try {
    return new Intl.DateTimeFormat(locale || undefined, { year: "numeric", month: "long", day: "numeric" }).format(date);
  } catch {
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  }
};

// [UX修复]: QQ NT 的图片/视频元素有时会被解析成“本地路径 / 不透明 fileId”文本。
// 这里在渲染层再兜底一次，避免历史缓存直接露出磁盘路径或 base64。
const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp|heic|avif|tiff?)(?:\?[^\s]*)?\*?["']?$/i;
const VIDEO_EXT_RE = /\.(?:mp4|mov|mkv|avi|webm|m4v)(?:\?[^\s]*)?\*?["']?$/i;
const AUDIO_EXT_RE = /\.(?:amr|silk|m4a|mp3|wav|ogg|flac)(?:\?[^\s]*)?\*?["']?$/i;
const FILE_EXT_RE = /\.(?:pdf|docx?|xlsx?|pptx?|zip|rar|7z|txt|csv)(?:\?[^\s]*)?\*?["']?$/i;
const OPAQUE_TOKEN_RE = /^[A-Za-z0-9_+\-/=&]{40,}$/;

// [安全修复]: QQ 媒体 CDN 域名只作为「这是图片」的判据，绝不渲染为图片地址、绝不请求。
const MEDIA_CDN_RE = /multimedia\.nt\.qq\.com|gchatpic_new|\/download\?/i;

// [UX修复]: QQ 用「[图片]」「[动画表情]」等方括号占位表示媒体，后面偶尔带残留符号（如 ¯）。
// 旧逻辑只在整条完全等于占位时过滤，[动画表情]¯ 会漏过去被当成正文。
// [UX修复]: 只把媒体/系统类方括号占位当成占位；[记笔记]、[开门呀] 这类表情或卡片标题
// 是用户可见内容，不能一并吞掉。
const PLACEHOLDER_RE =
  /^\s*\[(图片|动画表情|表情|语音|视频|文件|位置|链接|红包|转账|名片|音乐|分享|聊天记录|系统消息|其他消息|未知消息|暂不支持的消息类型)\]\s*/;
const DECORATION_CHARS_RE = /[\u00a0-\u00bf\u02b0-\u02ff\u0300-\u036f\u2000-\u200f\ufeff]/g;
const BINARY_PATH_RE = /^(?:[A-Za-z]:[\\/]|nt_data[\\/]|multimedia\.nt\.qq\.com|gchatpic_new)|\{\{SECRET_/i;

// [UX修复]: QQ 把「戳一戳」「系统提示」存成 <gtip>/<msg> 这类 XML 原文，
// 旧逻辑会把它整段摊在气泡里。这里识别后换成可读文案。
const SYSTEM_XML_RE = /^\s*<(?:gtip|msg|reply|sysmsg|appmsg)\b/i;

const systemLabelOf = (value, t) => {
  const text = String(value || "");
  if (/<gtip\b/i.test(text) && /nudge/i.test(text)) return t("msg.nudge", ["[戳一戳]"]);
  return t("msg.system", ["[系统消息]"]);
};

const placeholderKindOf = (value) => {
  const text = String(value || "").trim();
  if (!text) return "";
  const match = text.match(PLACEHOLDER_RE);
  const rest = text.replace(PLACEHOLDER_RE, "").replace(DECORATION_CHARS_RE, "").trim();
  if (!match) return "";
  // 占位后面若还有真实文字（如「[图片]今天的照片」），不算纯占位，交给正文逻辑。
  if (rest) return "";
  const label = match[1];
  if (/图片|动画表情|表情/.test(label)) return "image";
  if (/语音/.test(label)) return "voice";
  if (/视频/.test(label)) return "video";
  if (/文件/.test(label)) return "file";
  return "other";
};

const mediaKindOf = (kind, text) => {
  const value = String(text || "").trim();
  const placeholder = placeholderKindOf(value);
  if (placeholder) return placeholder;
  if (kind !== "text") return kind;
  if (!value) return kind;
  if (MEDIA_CDN_RE.test(value)) return "image";
  if (/nt_data[\\/]+pic|[\\/]pic[\\/]/i.test(value)) return "image";
  if (/nt_data[\\/]+video|[\\/]video[\\/]/i.test(value)) return "video";
  if (/nt_data[\\/]+ptt|[\\/]ptt[\\/]/i.test(value)) return "voice";
  if (/nt_data[\\/]+file|[\\/]filerecv[\\/]/i.test(value)) return "file";
  if (!/[\u4e00-\u9fff]/.test(value)) {
    if (IMAGE_EXT_RE.test(value) && (/[A-Za-z]:[\\/]/.test(value) || value.length >= 40)) return "image";
    if (VIDEO_EXT_RE.test(value) && (/[A-Za-z]:[\\/]/.test(value) || value.length >= 40)) return "video";
    if (AUDIO_EXT_RE.test(value) && (/[A-Za-z]:[\\/]/.test(value) || value.length >= 40)) return "voice";
    if (FILE_EXT_RE.test(value) && (/[A-Za-z]:[\\/]/.test(value) || value.length >= 40)) return "file";
    if (OPAQUE_TOKEN_RE.test(value)) return "image";
  }
  return kind;
};

const messageLabel = (item, t) => {
  const kind = mediaKindOf(item.kind, item.text);
  if (kind === "text") {
    const value = String(item.text || "").trim();
    // [UX修复]: 旧缓存里仍可能残留磁盘路径 / 不透明载荷，不能直接当正文显示。
    if (!value || BINARY_PATH_RE.test(value)) {
      return t("msg.unsupported", ["[暂不支持的消息类型]"]);
    }
    // [UX修复]: 戳一戳/系统提示的 XML 原文不是聊天正文。
    if (SYSTEM_XML_RE.test(value)) {
      return systemLabelOf(value, t);
    }
    return value;
  }
  if (kind === "image") return t("msg.image", ["[图片]"]);
  if (kind === "file") return t("msg.file", ["[文件]"]);
  if (kind === "voice") return t("msg.voice", ["[语音]"]);
  if (kind === "video") return t("msg.video", ["[视频]"]);
  // [UX修复]: 发送者为群号、没有正文的消息是 QQ 的系统提示（撤回/入群等）。
  if (kind === "system") return t("msg.system", ["[系统消息]"]);
  return t("msg.unsupported", ["[暂不支持的消息类型]"]);
};

const kindLabel = (item, t) =>
  (item?.kind || "group") === "group" ? t("conv.group", ["群聊"]) : t("conv.direct", ["私聊"]);

// [UX优化]: 连续消息合并窗口；同一发送者 5 分钟内的消息只保留一次姓名与时间。
const GROUP_WINDOW_SECONDS = 300;
const AVATAR_TONES = ["#4f8cff", "#2f9e44", "#e8590c", "#9c36b5", "#0c8599", "#c2255c"];

const senderKeyOf = (item) => (item.self ? "__self__" : String(item.senderName || ""));

const senderInitial = (name) => {
  const text = String(name || "").trim();
  return text ? Array.from(text)[0].toUpperCase() : "?";
};

const senderTone = (name) => {
  const text = String(name || "");
  let hash = 0;
  for (let index = 0; index < text.length; index += 1) {
    hash = (hash * 31 + text.charCodeAt(index)) >>> 0;
  }
  return AVATAR_TONES[hash % AVATAR_TONES.length];
};

const stateTone = (state) => {
  if (state === "ready") return "ok";
  if (state === "syncing" || state === "extracting") return "busy";
  if (state === "error" || state === "offline") return "error";
  return "";
};

const stateLabel = (state, t) => {
  if (state === "ready") return t("status.ready", ["已连接"]);
  if (state === "syncing") return t("status.syncing", ["正在同步…"]);
  if (state === "extracting") return t("status.extracting", ["正在提取密钥…"]);
  if (state === "no-key") return t("status.noKey", ["尚未提取数据库密钥"]);
  if (state === "error") return t("status.error", ["同步失败"]);
  if (state === "offline") return t("error.bridgeUnavailable", ["本地服务还没启动"]);
  return t("status.unknown", ["正在检查本地数据…"]);
};

const describeError = (error, t) => {
  const code = String(error?.code || "");
  if (code === "BACKGROUND_PENDING" || code === "BACKGROUND_UNAVAILABLE" || code === "NET_UNAVAILABLE") {
    return t("error.bridgeUnavailable", ["本地服务还没启动，稍等几秒再试"]);
  }
  if (code === "BACKGROUND_OUTDATED") {
    return t("error.outdated", ["后台仍是旧版本，请重启一次 App 再试"]);
  }
  const message = String(error?.message || error || "").trim();
  return message || t("status.error", ["同步失败"]);
};

function trapFocus(event, container) {
  if (event.key !== "Tab" || !container) return;
  const focusables = Array.from(
    container.querySelectorAll(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
    )
  ).filter((node) => node.getClientRects().length > 0);
  if (!focusables.length) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

// [UX修复]: 引用卡片只在气泡上方占一小块：被引用者昵称 + 摘要文字或缩略图。
// 这样不会把引用卡片当成一条独立消息，也不会丢掉「引用了什么」。
function QuoteBlock({ client, quote, t, onOpen }) {
  if (!quote) return null;
  const name = String(quote.name || "").trim();
  const text = String(quote.text || "").trim();
  const path = String(quote.mediaPath || "").trim();
  if (!name && !text && !path) return null;
  return h(
    "div",
    { className: "qqv-quote", role: "note" },
    name ? h("span", { className: "qqv-quote-name" }, name) : null,
    path
      ? h(MediaImage, {
          client,
          path,
          alt: t("msg.quoteImageAlt", ["引用的图片"]),
          t,
          onOpen,
          compact: true,
        })
      : null,
    text ? h("span", { className: "qqv-quote-text" }, text) : null
  );
}

// [UX修复]: 从旧缓存文本里还原图片路径；新数据优先用侧车输出的 mediaPath。
const MEDIA_PATH_RE = /([A-Za-z]:[\\/][^\r\n]*?\.(?:png|jpe?g|gif|webp|bmp|heic|avif))(?:\?[^\s]*)?(?:\*|["'])*/i;

const mediaPathOf = (item) => {
  if (item?.mediaPath) return String(item.mediaPath);
  const match = String(item?.text || "").match(MEDIA_PATH_RE);
  return match ? match[1].trim().replace(/[*"']+$/g, "") : "";
};

// [UX修复]: 图片消息自带的文字说明。只接受含中文的可读文本，
// 避免把载荷碎片（cq-P、?Na5'GtUg$、乱码字节）当作配文显示。
const captionOf = (item) => {
  const value = String(item?.text || "").trim();
  if (!value) return "";
  // QQ 的系统占位（[动画表情]、[图片] 等）不是配文。
  if (/^\[[^\]]{1,10}\]/.test(value)) return "";
  const chars = Array.from(value);
  const han = chars.filter((ch) => /[\u4e00-\u9fff]/.test(ch)).length;
  // 汉字占比过低说明是二进制碎片混排（如 "Њ裾ňk"），不能当配文。
  if (!han || han / chars.length < 0.5) return "";
  return value.replace(/^["'\s]+|["'\s]+$/g, "");
};

const iconForKind = (kind) => {
  if (kind === "image") return "image";
  if (kind === "video") return "video";
  if (kind === "voice") return "voice";
  if (kind === "file") return "file";
  if (kind === "system") return "alert";
  return "alert";
};

const MEDIA_CACHE = new Map();
// [修复]: 按累计字节数限制缓存（32MB），避免 40 张大图 data URL 常驻数百 MB。
const MEDIA_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const MEDIA_CACHE_MAX_ITEMS = 40;
let mediaCacheBytes = 0;

const mediaCacheGet = (path) => {
  const cached = MEDIA_CACHE.get(path);
  if (!cached) return "";
  // 命中后移到队尾，淘汰时按最近最少使用处理。
  MEDIA_CACHE.delete(path);
  MEDIA_CACHE.set(path, cached);
  return cached;
};

const mediaCacheSet = (path, url) => {
  const previous = MEDIA_CACHE.get(path);
  if (previous) {
    MEDIA_CACHE.delete(path);
    mediaCacheBytes -= previous.length;
  }
  MEDIA_CACHE.set(path, url);
  mediaCacheBytes += url.length;
  while (
    MEDIA_CACHE.size > 1 &&
    (mediaCacheBytes > MEDIA_CACHE_MAX_BYTES || MEDIA_CACHE.size > MEDIA_CACHE_MAX_ITEMS)
  ) {
    const oldest = MEDIA_CACHE.keys().next().value;
    const dropped = MEDIA_CACHE.get(oldest);
    MEDIA_CACHE.delete(oldest);
    mediaCacheBytes -= dropped ? dropped.length : 0;
  }
};

function MediaImage({ client, path, alt, t, onOpen, compact }) {
  const { useEffect, useRef, useState } = R;
  const [attempt, setAttempt] = useState(0);
  // [UX修复]: 表情缓存（Emoji/emoji-recv）用更小的方形尺寸展示，不要放大成图片。
  const isEmoji = /nt_data[\\/]+emoji|emoji-recv/i.test(String(path || ""));
  const boxClass = `${isEmoji ? " emoji" : ""}${compact ? " compact" : ""}`;
  const [state, setState] = useState(() => {
    const cached = mediaCacheGet(path);
    return cached ? { status: "ready", url: cached } : { status: "idle", url: "" };
  });
  const boxRef = useRef(null);
  const startedRef = useRef(false);

  useEffect(() => {
    const cached = mediaCacheGet(path);
    if (cached) {
      setState({ status: "ready", url: cached });
      return undefined;
    }

    startedRef.current = false;
    setState({ status: "idle", url: "" });
    let cancelled = false;

    const load = async () => {
      if (startedRef.current) return;
      startedRef.current = true;
      setState({ status: "loading", url: "" });
      try {
        const data = await client.request(`/api/media?path=${encodeURIComponent(path)}`, { timeoutMs: 20000 });
        if (cancelled) return;
        if (!data?.mime || !data?.data) throw new RpcError("MEDIA_EMPTY", "图片数据为空");
        const url = `data:${data.mime};base64,${data.data}`;
        mediaCacheSet(path, url);
        setState({ status: "ready", url });
      } catch (error) {
        if (cancelled) return;
        // [修复]: 后台判定原图超过预览上限时属于终态，重试必然失败，直接给出说明。
        if (error?.code === "MEDIA_TOO_LARGE") {
          setState({ status: "too-large", url: "" });
          return;
        }
        setState({ status: "error", url: "" });
      }
    };

    const node = boxRef.current;
    let observer = null;
    if (node && typeof IntersectionObserver !== "undefined") {
      // [UX优化]: 只加载进入视口附近的图片，长会话不会一次性解码几百张图。
      observer = new IntersectionObserver(
        (entries) => {
          if (entries.some((entry) => entry.isIntersecting)) {
            observer.disconnect();
            void load();
          }
        },
        { rootMargin: "240px" }
      );
      observer.observe(node);
    } else {
      void load();
    }

    return () => {
      cancelled = true;
      observer?.disconnect();
    };
  }, [client, path, attempt]);

  if (state.status === "ready") {
    return h(
      "button",
      {
        ref: boxRef,
        type: "button",
        className: `qqv-image${boxClass}`,
        title: t("msg.imageOpen", ["查看大图"]),
        "aria-label": t("msg.imageOpen", ["查看大图"]),
        onClick: () => onOpen(state.url, alt),
      },
      h("img", {
        src: state.url,
        alt,
        loading: "lazy",
        decoding: "async",
        onError: () => setState({ status: "error", url: "" }),
      })
    );
  }

  if (state.status === "too-large") {
    return h(
      "div",
      { ref: boxRef, className: `qqv-image-error${boxClass}` },
      h(Icon, { name: "alert", size: 16 }),
      h("span", null, t("msg.imageTooLarge", ["原图过大，无法预览"]))
    );
  }

  if (state.status === "error") {
    return h(
      "div",
      { ref: boxRef, className: `qqv-image-error${boxClass}` },
      h(Icon, { name: "alert", size: 16 }),
      h("span", null, t("msg.imageFailed", ["图片加载失败"])),
      h(
        "button",
        { type: "button", className: "qqv-link", onClick: () => setAttempt((value) => value + 1) },
        t("common.retry", ["重试"])
      )
    );
  }

  return h(
    "div",
    { ref: boxRef, className: `qqv-image-loading${boxClass}`, "aria-busy": "true" },
    h(Icon, { name: "spinner", size: 14, className: "spin" }),
    h("span", null, t("msg.imageLoading", ["图片加载中…"]))
  );
}

// ---------------------------------------------------------------------------
// 面板
// ---------------------------------------------------------------------------
function InnerPanel({ api, locale, isActive }) {
  const { useCallback, useEffect, useMemo, useRef, useState } = R;

  const t = useCallback(
    (key, fallback, values) => {
      let text = fallbackTranslate(key, fallback, values);
      try {
        if (api && typeof api.t === "function") {
          const resolved = api.t(key, {
            defaultValue: Array.isArray(fallback) ? fallback[0] : String(fallback ?? key),
            values,
          });
          if (typeof resolved === "string" && resolved) text = resolved;
        }
      } catch {
        // 宿主取词失败时退回内置中文。
      }
      return interpolateText(text, values);
    },
    [api]
  );

  const client = useMemo(() => createClient(api), [api]);
  const fieldId = useMemo(() => `qqv-${Math.random().toString(36).slice(2, 8)}`, []);

  const [status, setStatus] = useState(null);
  const [conversations, setConversations] = useState([]);
  const [messages, setMessages] = useState([]);
  const [selectedId, setSelectedId] = useState("");
  const [queryInput, setQueryInput] = useState("");
  const [query, setQuery] = useState("");
  const [kindFilter, setKindFilter] = useState("group");
  const [busy, setBusy] = useState("");
  const [toast, setToast] = useState(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [draft, setDraft] = useState({ account: "", dbDir: "", autoSync: true });
  // [macOS 支持]: 自动提取失败时的兜底入口，允许手动粘贴 16 字节密钥。
  const [manualKey, setManualKey] = useState("");
  const [showManualKey, setShowManualKey] = useState(false);
  const [confirmKey, setConfirmKey] = useState(false);
  const [mediaPreview, setMediaPreview] = useState(null);
  const [convLoading, setConvLoading] = useState(true);
  const [msgLoading, setMsgLoading] = useState(false);
  // [修复]: 消息分页状态。加载更早消息独立于 msgLoading，避免整页消息被骨架替换。
  const [messagesHasMore, setMessagesHasMore] = useState(false);
  const [msgOlderLoading, setMsgOlderLoading] = useState(false);
  const [pendingNewBelow, setPendingNewBelow] = useState(false);
  // [UX优化]: 左侧会话列表可折叠，状态记在本地，重开面板后保持。
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    try {
      return localStorage.getItem(SIDEBAR_STORAGE_KEY) === "1";
    } catch {
      return false;
    }
  });
  // [UX优化]: 折叠时搜索结果走下拉浮层，用这个记录键盘高亮项。
  const [searchActiveIndex, setSearchActiveIndex] = useState(0);

  const messagesRef = useRef(null);
  const listRef = useRef(null);
  const searchRef = useRef(null);
  const searchBoxRef = useRef(null);
  const settingsFirstFieldRef = useRef(null);
  const settingsTriggerRef = useRef(null);
  const riskTriggerRef = useRef(null);
  const lastSyncRef = useRef("");
  const selectedRef = useRef("");
  const nearBottomRef = useRef(true);
  const convRefs = useRef(new Map());
  // [UX优化]: 快速切换会话/连续刷新时，用请求序号丢弃过期响应，避免消息串台。
  const msgRequestRef = useRef(0);
  const convRequestRef = useRef(0);
  // [UX优化]: 用户一旦开始编辑，异步回填的设置就不再覆盖已输入的内容。
  const draftTouchedRef = useRef(false);
  // [UX优化]: 进入会话后先「锁定贴底」，等真实消息落位再解除，避免被空列表的滚动事件误判。
  const pendingAutoScrollRef = useRef(true);
  const programmaticScrollRef = useRef(false);
  const messagesOwnerRef = useRef("");
  const scrollTokenRef = useRef(0);
  // [修复]: prepend 历史消息时抑制「有新消息，跳到最新」的跟随逻辑。
  const suppressFollowRef = useRef(false);
  // [修复]: 记录本轮密钥提取是否结束，保证失败原因只提示一次。
  const extractWatchRef = useRef("");

  useEffect(() => {
    selectedRef.current = selectedId;
  }, [selectedId]);

  const toggleSidebar = useCallback(() => {
    setSidebarCollapsed((previous) => {
      const next = !previous;
      try {
        localStorage.setItem(SIDEBAR_STORAGE_KEY, next ? "1" : "0");
      } catch {
        // 本地存储不可用时只影响记忆，不影响本次折叠。
      }
      return next;
    });
  }, []);

  // [UX优化]: 点搜索结果直接切到对应会话；折叠时不展开左侧列表。
  const pickSearchResult = useCallback((item) => {
    if (!item) return;
    setSelectedId(item.id);
    setKindFilter(item.kind === "direct" ? "direct" : "group");
    setQueryInput("");
    setQuery("");
    setSearchActiveIndex(0);
  }, []);

  const pushToast = useCallback((tone, text, options = {}) => {
    setToast({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      tone,
      text,
      actionLabel: options.actionLabel || "",
      onAction: options.onAction || null,
    });
  }, []);

  const openMediaPreview = useCallback((url, alt) => {
    setMediaPreview({ url, alt });
  }, []);

  // [UX优化]: 反馈统一为可关闭的浮层，成功与失败用不同语义和时间，避免底部一闪而过。
  useEffect(() => {
    if (!toast) return undefined;
    const timeout = setTimeout(() => setToast(null), toast.tone === "error" ? 9000 : 4500);
    return () => clearTimeout(timeout);
  }, [toast]);

  const refreshStatus = useCallback(
    async (options = {}) => {
      try {
        const data = await client.request("/api/status", { timeoutMs: 8000 });
        setStatus(data);
        return data;
      } catch (error) {
        const nextState =
          error?.code === "BACKGROUND_PENDING" || error?.code === "BACKGROUND_UNAVAILABLE" ? "offline" : "error";
        setStatus((previous) => ({ ...(previous || {}), state: nextState, lastError: describeError(error, t) }));
        if (!options.silent) {
          pushToast("error", describeError(error, t), {
            actionLabel: t("common.retry", ["重试"]),
            onAction: () => void refreshStatus(),
          });
        }
        return null;
      }
    },
    [client, pushToast, t]
  );

  const loadMessages = useCallback(
    async (conversationId, options = {}) => {
      const seq = ++msgRequestRef.current;
      if (!conversationId) {
        setMessages([]);
        return;
      }
      if (!options.silent) setMsgLoading(true);
      try {
        const data = await client.request(
          `/api/messages?conversationId=${encodeURIComponent(conversationId)}&limit=${MESSAGE_PAGE_SIZE}`,
          { timeoutMs: 20000 }
        );
        if (seq === msgRequestRef.current) {
          messagesOwnerRef.current = conversationId;
          setMessages(Array.isArray(data?.messages) ? data.messages : []);
          setMessagesHasMore(Boolean(data?.hasMore));
        }
      } catch (error) {
        // [UX优化]: 静默轮询失败时保留已有消息，不把可读内容清空。
        if (seq === msgRequestRef.current && !options.silent) {
          messagesOwnerRef.current = conversationId;
          setMessages([]);
          setMessagesHasMore(false);
        }
        if (!options.silent) {
          pushToast("error", describeError(error, t), {
            actionLabel: t("common.retry", ["重试"]),
            onAction: () => void loadMessages(conversationId),
          });
        }
      } finally {
        if (!options.silent && seq === msgRequestRef.current) setMsgLoading(false);
      }
    },
    [client, pushToast, t]
  );

  // [修复]: 消息列表分页入口。后台 /api/messages 支持 before + hasMore，
  // 这里以当前最早一条的 ts 为游标向前翻页，并 prepend 而不是替换。
  const loadEarlierMessages = useCallback(async () => {
    const conversationId = selectedRef.current;
    if (!conversationId || messagesOwnerRef.current !== conversationId) return;
    if (!messagesHasMore || msgOlderLoading) return;
    const earliest = Number(messages[0]?.ts) || 0;
    if (!earliest) return;
    const seq = msgRequestRef.current;
    setMsgOlderLoading(true);
    try {
      const data = await client.request(
        `/api/messages?conversationId=${encodeURIComponent(conversationId)}&limit=${MESSAGE_PAGE_SIZE}&before=${earliest}`,
        { timeoutMs: 20000 }
      );
      if (seq !== msgRequestRef.current || messagesOwnerRef.current !== conversationId) return;
      const page = Array.isArray(data?.messages) ? data.messages : [];
      // [关键]: .qqv-messages 关闭了原生滚动锚定，prepend 后必须手动补偿 scrollTop。
      const el = messagesRef.current;
      const prevTop = el ? el.scrollTop : 0;
      const prevHeight = el ? el.scrollHeight : 0;
      suppressFollowRef.current = true;
      setMessages((previous) => mergeOlderMessages(previous, page));
      setMessagesHasMore(Boolean(data?.hasMore));
      requestAnimationFrame(() => {
        const node = messagesRef.current;
        if (node) node.scrollTop = prevTop + (node.scrollHeight - prevHeight);
        requestAnimationFrame(() => {
          suppressFollowRef.current = false;
        });
      });
    } catch (error) {
      if (seq === msgRequestRef.current && messagesOwnerRef.current === conversationId) {
        pushToast("error", describeError(error, t), {
          actionLabel: t("common.retry", ["重试"]),
          onAction: () => void loadEarlierMessages(),
        });
      }
    } finally {
      setMsgOlderLoading(false);
    }
  }, [client, messages, messagesHasMore, msgOlderLoading, pushToast, t]);

  const loadConversations = useCallback(
    async (preferredId, options = {}) => {
      const seq = ++convRequestRef.current;
      try {
        const data = await client.request("/api/conversations", { timeoutMs: 20000 });
        if (seq !== convRequestRef.current) return "";
        const list = Array.isArray(data?.conversations) ? data.conversations : [];
        setConversations(list);
        const current = preferredId || selectedRef.current;
        const next = list.some((item) => item.id === current) ? current : list[0]?.id || "";
        setSelectedId(next);
        return next;
      } catch (error) {
        // [UX优化]: 静默轮询失败时保留已缓存的会话列表。
        if (seq === convRequestRef.current && !options.silent) setConversations([]);
        if (!options.silent) {
          pushToast("error", describeError(error, t), {
            actionLabel: t("common.retry", ["重试"]),
            onAction: () => void loadConversations(preferredId),
          });
        }
        return "";
      }
    },
    [client, pushToast, t]
  );

  const bootstrap = useCallback(async () => {
    setConvLoading(true);
    try {
      const data = await refreshStatus({ silent: true });
      if (data?.lastSync) lastSyncRef.current = data.lastSync;
      // [修复]: 无密钥时后台仍能提供只读缓存，继续加载会话让历史记录可离线浏览；
      // 只有后台不可达时才跳过。首次引导仍由「列表为空」自然触发。
      if (data && data.state !== "offline") {
        await loadConversations(undefined, { silent: true });
      }
    } finally {
      setConvLoading(false);
    }
  }, [refreshStatus, loadConversations]);

  // [UX优化]: 贴底滚动统一走一个入口，连续两帧校准，修复「进入会话仍停在顶部」与滚动条抖动。
  const scrollToLatest = useCallback((options = {}) => {
    const el = messagesRef.current;
    if (!el) return;
    const token = ++scrollTokenRef.current;
    // [UX修复]: 只要调用贴底就视为「期望停在底部」，force 仅表示同时清掉提示。
    // 旧逻辑只在 force 时置位，普通追加消息遇到图片解码撑高就会脱离底部并弹出「有新消息」。
    pendingAutoScrollRef.current = true;
    nearBottomRef.current = true;
    programmaticScrollRef.current = true;
    const pin = () => {
      const node = messagesRef.current;
      if (!node) return;
      // [UX修复]: 已经在底部时不再重复写 scrollTop，避免图片解码期间反复校准
      // 让右侧滚动条 thumb 一直跳动。
      if (node.scrollHeight - node.scrollTop - node.clientHeight > 1) {
        node.scrollTop = node.scrollHeight;
      }
    };
      pin();
        requestAnimationFrame(() => {
          if (token !== scrollTokenRef.current) return;
          pin();
          requestAnimationFrame(() => {
            if (token !== scrollTokenRef.current) return;
            pin();
            programmaticScrollRef.current = false;
            // [UX修复]: 已经贴到底部，「有新消息」提示必须立刻消失，
            // 否则用户会误以为面板停在历史位置。
            setPendingNewBelow(false);
            // [UX修复]: 这里不再立刻解除「等待贴底」，改由内容尺寸稳定后的观察器解除。
            // 图片解码或字体回流会把列表撑高，过早解除会让视图停在旧位置并弹出「跳到最新」。
          });
        });
    }, []);

  // [UX修复]: 图片解码、字体回流、窗口缩放都会改变消息内容高度。内容尺寸一旦变化，
  // 只要仍处于「等待贴底」或用户停留在底部，就继续贴底，直到高度稳定 260ms 才解除，
  // 这样进入会话不会停在顶部，滚动条 thumb 也不会因反复校准而颤抖。
  useEffect(() => {
    const list = listRef.current;
    if (!list || typeof ResizeObserver === "undefined") return undefined;
    let settleTimer = 0;
    const observer = new ResizeObserver(() => {
      const node = messagesRef.current;
      // [UX修复]: 只有仍在「等待贴底」时才校准，用户停留底部时不再因图片加载强行抢滚动位置。
      if (node && pendingAutoScrollRef.current) {
        // [UX修复]: 距底不足 1px 时跳过写入，避免滚动条 thumb 在解码期间抖动。
        if (node.scrollHeight - node.scrollTop - node.clientHeight > 1) {
          node.scrollTop = node.scrollHeight;
        }
      }
      if (settleTimer) clearTimeout(settleTimer);
      // [UX修复]: 图片解码可能持续数百毫秒，稳定期太短会在解码中途解除并停在旧位置。
      settleTimer = setTimeout(() => {
        pendingAutoScrollRef.current = false;
      }, 700);
    });
    observer.observe(list);
    return () => {
      if (settleTimer) clearTimeout(settleTimer);
      observer.disconnect();
    };
  }, [isActive, selectedId]);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  // [UX优化]: 面板不可见或页面隐藏时暂停轮询，避免无意义的网络与耗电。
  useEffect(() => {
    if (isActive === false) return undefined;
    const intervalMs = status?.state === "syncing" || status?.state === "extracting" ? ACTIVE_POLL_MS : IDLE_POLL_MS;
    const timer = setInterval(async () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      const data = await refreshStatus({ silent: true });
      if (!data) return;
      // [修复]: 提取密钥是异步任务，结束后若仍无密钥且记录了失败原因，只提示一次。
      if (data.state === "extracting") {
        extractWatchRef.current = "running";
      } else if (extractWatchRef.current) {
        // [修复]: 旧密钥仍在时 keyPresent 为 true，但仍需提示本轮重新提取失败。
        const failed = Boolean(data.keyError);
        const token = String(data.keyErrorAt || data.keyError || "");
        if (failed && extractWatchRef.current !== token) {
          extractWatchRef.current = token;
          pushToast(
            "error",
            t("toast.extractFailed", ["密钥提取失败：{{error}}"], { error: data.keyError }),
            {
              actionLabel: t("action.reExtract", ["重新提取"]),
              onAction: () => setConfirmKey(true),
            }
          );
        } else if (!failed) {
          extractWatchRef.current = "";
        }
      }
      if (data.lastSync && data.lastSync !== lastSyncRef.current) {
        lastSyncRef.current = data.lastSync;
        const next = await loadConversations(selectedRef.current, { silent: true });
        if (next) await loadMessages(next, { silent: true });
      }
    }, intervalMs);
    return () => clearInterval(timer);
  }, [refreshStatus, loadConversations, loadMessages, pushToast, t, status?.state, isActive]);

  // [UX优化]: 搜索输入停顿 220ms 再过滤，避免每次按键都重排整个列表。
  useEffect(() => {
    if (!queryInput.trim()) {
      setQuery("");
      return undefined;
    }
    const timer = setTimeout(() => setQuery(queryInput.trim()), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [queryInput]);

  // [UX优化]: 折叠时点面板其它位置关闭搜索下拉，但保留会话列表的折叠状态。
  useEffect(() => {
    if (!sidebarCollapsed || !queryInput.trim()) return undefined;
    const onDocumentPointerDown = (event) => {
      const box = searchBoxRef.current;
      if (box && typeof box.contains === "function" && box.contains(event.target)) return;
      setQueryInput("");
      setQuery("");
    };
    document.addEventListener("mousedown", onDocumentPointerDown);
    return () => document.removeEventListener("mousedown", onDocumentPointerDown);
  }, [sidebarCollapsed, queryInput]);

  // [UX优化]: 折叠状态下的搜索不再强行展开左侧列表，结果走搜索框下拉浮层。
  // [UX优化]: 关键词变化后把下拉高亮重置回第一项。
  useEffect(() => {
    setSearchActiveIndex(0);
  }, [query]);

  // 切换会话时先清空旧消息，避免两个会话的消息短暂串台。
  useEffect(() => {
    if (isActive === false) return undefined;
    if (!selectedId) {
      messagesOwnerRef.current = "";
      setMessages([]);
      return undefined;
    }
    // [UX优化]: 切会话时显式进入「等待贴底」状态，直到该会话的真实消息渲染完成。
    scrollTokenRef.current += 1;
    programmaticScrollRef.current = false;
    pendingAutoScrollRef.current = true;
    nearBottomRef.current = true;
    messagesOwnerRef.current = "";
    setPendingNewBelow(false);
    setMessages([]);
    // [修复]: 切换会话时重置分页状态，hasMore 由新会话的首屏响应重算。
    setMessagesHasMore(false);
    setMsgOlderLoading(false);
    suppressFollowRef.current = false;
    void loadMessages(selectedId);
    return undefined;
  }, [selectedId, isActive, loadMessages]);

  const groupCount = useMemo(
    () => conversations.filter((item) => (item.kind || "group") === "group").length,
    [conversations]
  );
  const directCount = useMemo(
    () => conversations.filter((item) => item.kind === "direct").length,
    [conversations]
  );

  const visibleConversations = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    // [UX优化]: 输入搜索词时跨「群聊 / 私聊」一起找，命中后点击可直接切换过去。
    const scope = keyword
      ? conversations
      : conversations.filter((item) => (item.kind || "group") === kindFilter);
    if (!keyword) return scope;
    return scope.filter((item) => {
      const title = String(item.title || "").toLowerCase();
      const id = String(item.id || "").toLowerCase();
      return title.includes(keyword) || id.includes(keyword);
    });
  }, [conversations, kindFilter, query]);

  // 仅在「会话数据或分类变化」时校正选中项；搜索过滤不抢走用户当前的会话。
  useEffect(() => {
    if (!conversations.length) {
      if (selectedRef.current) setSelectedId("");
      return;
    }
    const inKind = conversations.filter((item) => (item.kind || "group") === kindFilter);
    if (!inKind.length) {
      if (selectedRef.current) setSelectedId("");
      return;
    }
    if (inKind.some((item) => item.id === selectedRef.current)) return;
    setSelectedId(inKind[0].id);
  }, [conversations, kindFilter]);

  // [UX优化]: 只有停留在底部时才自动跟随新消息；向上翻阅历史时不再被轮询打断。
  useEffect(() => {
    // [修复]: prepend 历史消息不是「有新消息」，不要弹底部跳转提示或抢滚动位置。
    if (suppressFollowRef.current) return;
    const el = messagesRef.current;
    if (!el) return;
    if (!selectedId || messagesOwnerRef.current !== selectedId) return;
    // [UX优化]: 进入会话后的第一批消息必须贴底，即使中途触发了滚动事件也不改变意图。
    if (pendingAutoScrollRef.current) {
      if (!messages.length) return;
      scrollToLatest({ force: true });
      return;
    }
    if (nearBottomRef.current) {
      scrollToLatest();
    } else if (messages.length) {
      setPendingNewBelow(true);
    }
  }, [messages, selectedId, scrollToLatest]);

  const selectedConversation = useMemo(
    () => conversations.find((item) => item.id === selectedId) || null,
    [conversations, selectedId]
  );

  const state = status?.state || "unknown";
  const needKey = state === "no-key";
  // [修复]: 无密钥时展示上一次提取失败的真实原因，而不是只给固定引导文案。
  const keyError = needKey ? String(status?.keyError || "") : "";
  const offline = state === "offline";
  const stats = status?.stats || null;
  // [UX优化]: 已有缓存会话时，即使后台短暂掉线也继续展示内容，只在状态栏提示。
  const showStatusCard = !convLoading && !conversations.length && (needKey || offline || state === "error");

  const openSettings = useCallback(
    (event) => {
      settingsTriggerRef.current = event?.currentTarget || null;
      // [UX优化]: 先立即打开弹窗（用已有状态填充），再异步校正，消除点击后数秒无反馈。
      draftTouchedRef.current = false;
      setDraft({
        account: String(status?.account || ""),
        dbDir: String(status?.dbDir || ""),
        autoSync: status?.autoSync !== false,
      });
      setSettingsOpen(true);
      void (async () => {
        try {
          const data = await client.request("/api/settings", { timeoutMs: 8000 });
          const settings = data?.settings || {};
          if (draftTouchedRef.current) return;
          setDraft({
            account: String(settings.account || ""),
            dbDir: String(settings.dbDir || ""),
            autoSync: settings.autoSync !== false,
          });
        } catch {
          // 读取失败时保留当前状态里的值，用户仍可直接修改。
        }
      })();
    },
    [client, status]
  );

  const closeSettings = useCallback(() => {
    setSettingsOpen(false);
    window.setTimeout(() => {
      const node = settingsTriggerRef.current;
      if (node && typeof node.focus === "function") node.focus();
    }, 0);
  }, []);

  const closeRiskDialog = useCallback(() => {
    setConfirmKey(false);
    window.setTimeout(() => {
      const node = riskTriggerRef.current;
      if (node && typeof node.focus === "function") node.focus();
    }, 0);
  }, []);

  const runSync = async () => {
    setBusy("sync");
    try {
      const result = await client.request("/api/sync", { method: "POST", body: {}, timeoutMs: 15000 });
      if (!result?.ok) throw new RpcError("SYNC_REJECTED", result?.error || "同步未启动");
      pushToast("info", t("toast.syncStarted", ["已开始同步，完成后会自动刷新"]));
      await refreshStatus({ silent: true });
    } catch (error) {
      pushToast("error", describeError(error, t), {
        actionLabel: t("common.retry", ["重试"]),
        onAction: () => void runSync(),
      });
    } finally {
      setBusy("");
    }
  };

  // [修复]: 单会话同步改为后台任务，面板轮询状态而不是等待单次请求返回，
  // 避免 90s 超时早于后台 180s 造成「提示失败但仍在同步」。
  const waitForSyncIdle = async () => {
    // [修复]: 后台单会话同步超时已放宽到 300s，面板截止时间必须更大，避免先放弃轮询。
    const deadline = Date.now() + 480000;
    while (Date.now() < deadline) {
      await new Promise((resolve) => window.setTimeout(resolve, 1500));
      try {
        const data = await client.request("/api/status", { timeoutMs: 8000 });
        if (data && data.state !== "syncing" && data.state !== "extracting") return data;
      } catch {
        // 后台短暂不可达时继续等待，下一次轮询再试。
      }
    }
    return null;
  };

  const runSyncConversation = async (conversationId) => {
    if (!conversationId) return;
    setBusy(`conv:${conversationId}`);
    try {
      const result = await client.request("/api/sync-conversation", {
        method: "POST",
        body: { conversationId },
        timeoutMs: 15000,
      });
      if (!result?.ok) throw new RpcError("SYNC_REJECTED", result?.error || "同步未启动");
      pushToast("info", t("toast.syncConversationStarted", ["已开始同步该会话，完成后会自动刷新"]));
      const finalStatus = await waitForSyncIdle();
      if (!finalStatus) {
        pushToast("error", t("toast.syncConversationPending", ["同步仍在后台执行，稍后会自动刷新"]));
        return;
      }
      if (finalStatus.state === "error") {
        throw new RpcError("SYNC_FAILED", finalStatus.lastError || "同步失败");
      }
      const syncInfo = finalStatus.lastConversationSync;
      if (syncInfo && syncInfo.conversationId === conversationId) {
        if (syncInfo.empty) {
          // [修复]: 扫描被上限截断时说明可能还有更早的记录，不能笼统报「样本内没有消息」。
          pushToast(
            "info",
            syncInfo.truncated
              ? t(
                  "toast.syncConversationTruncated",
                  ["已扫描 {{scanned}} 行仍未找到该会话的消息，可能还有更早的记录，可稍后重试"],
                  { scanned: formatCount(syncInfo.scanned || 0) }
                )
              : t("toast.syncConversationEmpty", ["样本内没有该会话的消息，已保留原有记录"])
          );
        } else {
          pushToast(
            "ok",
            t("status.syncedConversation", ["已同步该会话：{{count}} 条消息"], {
              count: formatCount(syncInfo.messages),
            })
          );
        }
      }
      await refreshStatus({ silent: true });
      await loadConversations(conversationId, { silent: true });
      await loadMessages(conversationId, { silent: true });
    } catch (error) {
      pushToast("error", describeError(error, t));
    } finally {
      setBusy("");
    }
  };

  const runExtractKey = async () => {
    closeRiskDialog();
    setBusy("key");
    try {
      const result = await client.request("/api/extract-key", { method: "POST", body: {}, timeoutMs: 15000 });
      if (!result?.ok) throw new RpcError("KEY_REJECTED", result?.error || "提取未启动");
      // [修复]: 提取可能在首次轮询前就失败，先登记本轮已开始，轮询据此提示结果。
      extractWatchRef.current = "running";
      pushToast("info", t("toast.extractStarted", ["已开始提取密钥，QQ 会重启，请稍后重新登录"]));
      await refreshStatus({ silent: true });
    } catch (error) {
      pushToast("error", describeError(error, t), {
        actionLabel: t("common.retry", ["重试"]),
        onAction: () => void runExtractKey(),
      });
    } finally {
      setBusy("");
    }
  };

  const accountError =
    draft.account.trim() && !ACCOUNT_PATTERN.test(draft.account.trim())
      ? t("settings.accountInvalid", ["QQ 号应为 5-12 位数字"])
      : "";
  const dbDirError = /\.(db|sqlite|sqlite3)$/i.test(draft.dbDir.trim())
    ? t("settings.dbDirInvalid", ["请填写 nt_db 文件夹，不要填具体文件"])
    : "";
  const canSave = !accountError && !dbDirError;

  // [macOS 支持]: 手动密钥兜底。key 长度随平台/版本而异，接受 8-128 个可打印 ASCII；
  // 后台会先用候选密钥试解密，成功后才保存并异步触发同步。
  const manualKeyError =
    manualKey.trim() && !/^[\x21-\x7E]{8,128}$/.test(manualKey.trim())
      ? t("settings.manualKeyInvalid", ["密钥应为 8-128 个可打印字符（不含空格）"])
      : "";

  const saveManualKey = async () => {
    const value = manualKey.trim();
    if (!value || manualKeyError) return;
    setBusy("manual-key");
    try {
      const result = await client.request("/api/manual-key", {
        method: "POST",
        body: { key: value },
        // [修复]: 后台会先试解密（最长 30s）再落库；同步本身已改为后台任务，
        // 这里只需覆盖验证耗时，不再等待整轮同步。
        timeoutMs: 45000,
      });
      if (!result?.ok) {
        const message = typeof result?.error === "string" ? result.error : result?.error?.message || "保存失败";
        throw new RpcError("MANUAL_KEY_REJECTED", message);
      }
      setManualKey("");
      pushToast("ok", t("toast.manualKeySaved", ["手动密钥已保存，开始同步"]));
      // [修复]: 保存接口已立即返回，同步在后台进行；后续由面板轮询在 lastSync 变化时自动加载。
      await refreshStatus({ silent: true });
      if (result?.syncError) pushToast("info", String(result.syncError));
    } catch (error) {
      pushToast("error", describeError(error, t));
    } finally {
      setBusy("");
    }
  };

  const saveSettings = async () => {
    if (!canSave) return;
    setBusy("settings");
    try {
      const result = await client.request("/api/settings", {
        method: "POST",
        body: {
          account: draft.account.trim(),
          dbDir: draft.dbDir.trim(),
          autoSync: draft.autoSync === true,
        },
        timeoutMs: 10000,
      });
      if (!result?.ok) throw new RpcError("SETTINGS_REJECTED", result?.error || "保存失败");
      closeSettings();
      pushToast("ok", t("toast.settingsSaved", ["设置已保存"]));
      const data = await refreshStatus({ silent: true });
      if (data?.state === "ready") {
        const next = await loadConversations(selectedRef.current, { silent: true });
        if (next) await loadMessages(next, { silent: true });
      }
    } catch (error) {
      pushToast("error", describeError(error, t));
    } finally {
      setBusy("");
    }
  };

  const moveSelection = useCallback(
    (delta) => {
      if (!visibleConversations.length) return;
      const index = visibleConversations.findIndex((item) => item.id === selectedRef.current);
      const base = index < 0 ? 0 : index + delta;
      const target = visibleConversations[Math.min(Math.max(base, 0), visibleConversations.length - 1)];
      if (!target) return;
      setSelectedId(target.id);
      requestAnimationFrame(() => {
        const node = convRefs.current.get(target.id);
        if (node && typeof node.focus === "function") node.focus();
      });
    },
    [visibleConversations]
  );

  const clearSearch = () => {
    setQueryInput("");
    setQuery("");
  };

  const onSearchKeyDown = (event) => {
    if (event.key === "Escape") {
      if (queryInput) {
        event.preventDefault();
        clearSearch();
      } else {
        event.currentTarget.blur();
      }
      return;
    }
    if (event.key === "Enter") {
      // [UX优化]: 折叠时回车选中下拉里的高亮项，展开时仍是左侧列表第一条。
      const first = sidebarCollapsed
        ? visibleConversations[Math.min(searchActiveIndex, SEARCH_MENU_LIMIT - 1)] ||
          visibleConversations[0]
        : visibleConversations[0];
      if (first) {
        event.preventDefault();
        if (sidebarCollapsed) {
          pickSearchResult(first);
        } else {
          setSelectedId(first.id);
          if (query) setKindFilter(first.kind === "direct" ? "direct" : "group");
        }
      }
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      // [UX优化]: 折叠时方向键在搜索下拉里移动高亮。
      if (sidebarCollapsed && visibleConversations.length) {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        const max = Math.min(visibleConversations.length, SEARCH_MENU_LIMIT) - 1;
        setSearchActiveIndex((previous) => Math.max(0, Math.min(previous + step, max)));
        return;
      }
      if (event.key !== "ArrowDown") return;
      const targetId = selectedId || visibleConversations[0]?.id;
      if (targetId) {
        event.preventDefault();
        const node = convRefs.current.get(targetId);
        if (node && typeof node.focus === "function") node.focus();
      }
    }
  };

  const onRootKeyDown = (event) => {
    const tag = String(event.target?.tagName || "").toLowerCase();
    const inField = tag === "input" || tag === "textarea" || tag === "select";
    if ((event.metaKey || event.ctrlKey) && String(event.key).toLowerCase() === "k") {
      event.preventDefault();
      if (!settingsOpen && !confirmKey) searchRef.current?.focus?.();
      return;
    }
    if (event.key === "/" && !inField && !settingsOpen && !confirmKey) {
      event.preventDefault();
      searchRef.current?.focus?.();
      return;
    }
    if (event.key === "Escape") {
      // [UX优化]: 大图预览是最高层，Esc 先关闭它。
      if (mediaPreview) {
        event.preventDefault();
        setMediaPreview(null);
        return;
      }
      if (confirmKey) {
        event.preventDefault();
        closeRiskDialog();
        return;
      }
      if (settingsOpen) {
        event.preventDefault();
        closeSettings();
      }
    }
  };

  const onMessagesScroll = () => {
    // [UX优化]: 程序化贴底期间忽略 scroll 事件，避免把自动跟随误判成用户上翻。
    if (programmaticScrollRef.current) return;
    const el = messagesRef.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 90;
    nearBottomRef.current = near;
    // [UX修复]: 进入会话的贴底锁定只由用户主动操作（滚轮/触摸/拖动滚动条）解除。
    // 图片解码会在几百毫秒内反复撑高内容，若这里因为「暂时不在底部」就放弃贴底，
    // 视图会停在消息顶部，只能再点「跳到最新」。
    if (near && pendingNewBelow) setPendingNewBelow(false);
  };

  // [UX修复]: 用户拨动滚轮或触摸时立刻放弃自动贴底，避免进入会话后与用户抢滚动。
  const onMessagesUserIntent = () => {
    pendingAutoScrollRef.current = false;
  };

  const head = h(
    "header",
    { className: "qqv-head" },
    h(
      "div",
      { className: "qqv-title-row" },
      h("h1", { className: "qqv-title" }, t("app.name", ["QQ 消息"])),
      h(
        "span",
        { className: `qqv-badge ${stateTone(state)}` },
        h("span", { className: `qqv-status-dot ${stateTone(state)}`, "aria-hidden": "true" }),
        stateLabel(state, t)
      ),
      h("span", { className: "spacer" }),
      h(
        "button",
        {
          ref: settingsTriggerRef,
          type: "button",
          className: "qqv-icon-btn",
          onClick: openSettings,
          title: t("action.settings", ["设置"]),
          "aria-label": t("action.settings", ["设置"]),
        },
        h(Icon, { name: "settings", size: 15 })
      )
    ),
    // [UX优化]: 数据库路径等低频技术信息不再挤占首屏，副标题只保留可行动信息。
    h(
      "div",
      { className: "qqv-sub" },
      h(
        "span",
        { className: "qqv-sub-account" },
        status?.account
          ? t("status.account", ["账号 {{account}}"], { account: status.account })
          : t("app.subtitle", ["本机 QQ NT 聊天记录只读查看"])
      ),
      h("span", { className: "qqv-dot-sep", "aria-hidden": "true" }, "·"),
      h(
        "span",
        { className: "qqv-sub-time" },
        status?.lastSync
          ? t("status.lastSync", ["上次同步：{{time}}"], { time: formatRelative(status.lastSync, t) })
          : t("status.neverSynced", ["尚未同步"])
      )
    )
  );

  const progress =
    state === "syncing" || state === "extracting"
      ? h("div", { className: "qqv-progress", "aria-hidden": "true" }, h("span", null))
      : null;

  // [UX优化]: 浏览缓存时若密钥失效，给出就地恢复入口，而不是把用户困在只读状态。
  // [修复]: 密钥已存在但同步失败（如 QQ 换钥）时 state 为 error 而不是 no-key，
  // 这里与「从未提取」一样给出重新提取入口。
  const keyInvalid = state === "error" && status?.keyPresent === true;
  const keyBanner =
    (needKey || keyInvalid) && !showStatusCard
      ? h(
          "div",
          { className: "qqv-banner", role: "status" },
          h(Icon, { name: "key", size: 13 }),
          h(
            "span",
            { className: "qqv-banner-text" },
            keyError
              ? t("key.bannerFailed", ["数据库密钥不可用，上次提取失败：{{error}}"], { error: keyError })
              : t("key.banner", ["数据库密钥不可用，暂时无法同步新消息。"])
          ),
          h(
            "button",
            {
              ref: riskTriggerRef,
              className: "qqv-btn small primary",
              type: "button",
              disabled: Boolean(busy),
              onClick: () => setConfirmKey(true),
            },
            t("action.reExtract", ["重新提取"])
          )
        )
      : null;

  // [UX优化]: 左侧折叠时，搜索结果以搜索框下方的下拉浮层呈现，不占用消息区。
  const searchMenu =
    sidebarCollapsed && queryInput.trim()
      ? h(
          "div",
          {
            className: "qqv-search-menu",
            role: "listbox",
            "aria-label": t("conv.searchResults", ["搜索结果"]),
          },
          visibleConversations.length
            ? visibleConversations.slice(0, SEARCH_MENU_LIMIT).map((item, index) =>
                h(
                  "button",
                  {
                    type: "button",
                    role: "option",
                    key: item.id,
                    "aria-selected": index === searchActiveIndex,
                    className: `qqv-search-item${index === searchActiveIndex ? " active" : ""}`,
                    onMouseEnter: () => setSearchActiveIndex(index),
                    onClick: () => pickSearchResult(item),
                  },
                  h(
                    "span",
                    {
                      className: `qqv-avatar ${(item.kind || "group") === "group" ? "group" : "direct"}`,
                      "aria-hidden": "true",
                    },
                    h(Icon, {
                      name: (item.kind || "group") === "group" ? "users" : "user",
                      size: 12,
                    })
                  ),
                  h("span", { className: "qqv-search-item-title" }, item.title || item.id),
                  h("span", { className: "qqv-search-item-kind" }, kindLabel(item, t))
                )
              )
            : h(
                "div",
                { className: "qqv-search-empty" },
                t("conv.noMatch", ["没有找到“{{query}}”相关的会话"], { query: queryInput.trim() })
              )
        )
      : null;

  const toolbar = showStatusCard
    ? null
    : h(
        "div",
        { className: "qqv-toolbar" },
        // [UX优化]: 折叠/展开左侧会话列表，给消息区让出宽度。
        h(
          "button",
          {
            className: `qqv-icon-btn${sidebarCollapsed ? " active" : ""}`,
            type: "button",
            onClick: toggleSidebar,
            title: sidebarCollapsed
              ? t("action.expandSidebar", ["展开会话列表"])
              : t("action.collapseSidebar", ["折叠会话列表"]),
            "aria-label": sidebarCollapsed
              ? t("action.expandSidebar", ["展开会话列表"])
              : t("action.collapseSidebar", ["折叠会话列表"]),
            "aria-expanded": !sidebarCollapsed,
          },
          h(Icon, { name: "panel", size: 14 })
        ),
        h(
          "div",
          { ref: searchBoxRef, className: `qqv-search${queryInput ? " has-value" : ""}` },
          h(Icon, { name: "search", size: 14, className: "qqv-search-icon" }),
          h("input", {
            ref: searchRef,
            className: "qqv-input",
            type: "text",
            value: queryInput,
            placeholder: t("conv.searchPlaceholder", ["搜索会话名称或号码"]),
            "aria-label": t("conv.searchAria", ["搜索会话"]),
            autoComplete: "off",
            spellCheck: false,
            disabled: convLoading,
            onChange: (event) => setQueryInput(event.target.value),
            onKeyDown: onSearchKeyDown,
          }),
          queryInput
            ? h(
                "button",
                {
                  type: "button",
                  className: "qqv-clear",
                  title: t("conv.clearSearch", ["清除搜索"]),
                  "aria-label": t("conv.clearSearch", ["清除搜索"]),
                  onClick: () => {
                    clearSearch();
                    searchRef.current?.focus?.();
                  },
                },
                h(Icon, { name: "x", size: 12 })
              )
            : null,
        searchMenu
        ),
        h(
          "button",
          {
            className: "qqv-btn primary",
            type: "button",
            disabled: Boolean(busy) || needKey || offline || convLoading,
            onClick: () => void runSync(),
            title: t("action.syncNowHint", ["拉取 QQ 数据库里的新消息"]),
          },
          h(Icon, {
            name: busy === "sync" || state === "syncing" ? "spinner" : "refresh",
            size: 14,
            className: busy === "sync" || state === "syncing" ? "spin" : "",
          }),
          h(
            "span",
            null,
            busy === "sync" || state === "syncing"
              ? t("status.syncing", ["正在同步…"])
              : t("action.syncNow", ["同步新消息"])
          )
        )
      );

  const conversationSkeleton = h(
    "div",
    { className: "qqv-skeleton-list", "aria-hidden": "true" },
    Array.from({ length: 6 }, (_, index) =>
      h(
        "div",
        { className: "qqv-skel-conv", key: index },
        h("span", { className: "qqv-skel-avatar" }),
        h(
          "span",
          { className: "qqv-skel-lines" },
          h("span", { className: "qqv-skel-line", style: { width: `${58 + ((index * 13) % 30)}%` } }),
          h("span", { className: "qqv-skel-line short", style: { width: `${28 + ((index * 7) % 18)}%` } })
        )
      )
    )
  );

  const conversationNodes = visibleConversations.map((item, index) => {
    const active = item.id === selectedId;
    const fallbackTabIndex = !selectedId && index === 0 ? 0 : -1;
    return h(
      "button",
      {
        type: "button",
        key: item.id,
        ref: (node) => {
          if (node) convRefs.current.set(item.id, node);
          else convRefs.current.delete(item.id);
        },
        className: `qqv-conv${active ? " active" : ""}`,
        onClick: () => {
          setSelectedId(item.id);
          // [UX优化]: 搜索结果可能来自另一个分类，点开后同步切到对应 tab。
          if (query) setKindFilter(item.kind === "direct" ? "direct" : "group");
        },
        onKeyDown: (event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            moveSelection(event.key === "ArrowDown" ? 1 : -1);
          }
        },
        "aria-current": active ? "true" : undefined,
        tabIndex: active ? 0 : fallbackTabIndex,
        title: item.title || item.id,
      },
      h(
        "span",
        {
          className: `qqv-avatar ${(item.kind || "group") === "group" ? "group" : "direct"}`,
          "aria-hidden": "true",
        },
        h(Icon, { name: (item.kind || "group") === "group" ? "users" : "user", size: 13 })
      ),
      h(
        "span",
        { className: "qqv-conv-body" },
        h("span", { className: "qqv-conv-title" }, item.title || item.id),
        h(
          "span",
          { className: "qqv-conv-meta" },
          h("span", { className: "qqv-conv-kind" }, kindLabel(item, t)),
          h(
            "span",
            { className: "qqv-conv-count" },
            t("conv.messageCount", ["{{count}} 条"], { count: formatCount(item.messageCount) })
          )
        )
      )
    );
  });

  const searchEmpty = h(
    "div",
    { className: "qqv-list-empty" },
    h("span", { className: "qqv-empty-icon" }, h(Icon, { name: "search", size: 20 })),
    h("strong", null, t("conv.noMatch", ["没有找到“{{query}}”相关的会话"], { query })),
    h("span", null, t("conv.noMatchBody", ["换个关键词，或切换「群聊 / 私聊」再试。"])),
    h(
      "button",
      { type: "button", className: "qqv-link", onClick: clearSearch },
      t("conv.clearSearch", ["清除搜索"])
    )
  );

  const listEmpty = h(
    "div",
    { className: "qqv-list-empty" },
    h("span", { className: "qqv-empty-icon" }, h(Icon, { name: "inbox", size: 20 })),
    h(
      "strong",
      null,
      kindFilter === "group" ? t("conv.emptyGroup", ["没有群聊"]) : t("conv.emptyDirect", ["没有私聊"])
    ),
    h("span", null, t("conv.emptyBody", ["同步完成后，这里会列出你的群聊和私聊。"])),
    h(
      "button",
      {
        className: "qqv-btn primary small",
        type: "button",
        disabled: Boolean(busy) || needKey || offline,
        onClick: () => void runSync(),
      },
      h(Icon, { name: "refresh", size: 12 }),
      t("action.syncNow", ["同步新消息"])
    )
  );

  const conversationList = h(
    "nav",
    { className: "qqv-sidebar", "aria-label": t("conv.listAria", ["会话列表"]) },
    h(
      "div",
      { className: "qqv-tabs", role: "tablist", "aria-label": t("conv.tabsAria", ["会话类型"]) },
      h(
        "button",
        {
          type: "button",
          role: "tab",
          "aria-selected": kindFilter === "group",
          className: `qqv-tab${kindFilter === "group" ? " active" : ""}`,
          onClick: () => setKindFilter("group"),
        },
        h("span", null, t("conv.group", ["群聊"])),
        h("span", { className: "qqv-tab-count" }, formatCount(groupCount))
      ),
      h(
        "button",
        {
          type: "button",
          role: "tab",
          "aria-selected": kindFilter === "direct",
          className: `qqv-tab${kindFilter === "direct" ? " active" : ""}`,
          onClick: () => setKindFilter("direct"),
        },
        h("span", null, t("conv.direct", ["私聊"])),
        h("span", { className: "qqv-tab-count" }, formatCount(directCount))
      )
    ),
    h(
      "div",
      { className: "qqv-conv-scroll", "aria-busy": convLoading ? "true" : "false" },
      convLoading
        ? conversationSkeleton
        : conversationNodes.length
        ? conversationNodes
        : query
        ? searchEmpty
        : listEmpty
    )
  );

  const threadHead = h(
    "div",
    { className: "qqv-thread-head" },
    h(
      "div",
      { className: "qqv-thread-top" },
      h(
        "div",
        { className: "qqv-thread-title", title: selectedConversation?.title || "" },
        selectedConversation?.title || t("conv.noSelection", ["选择一个会话"])
      ),
      selectedConversation
        ? h(
            "button",
            {
              className: "qqv-btn small",
              type: "button",
              disabled: Boolean(busy) || needKey || offline,
              onClick: () => void runSyncConversation(selectedConversation.id),
              title: t("action.syncConversation", ["同步此会话"]),
            },
            h(Icon, {
              name: busy === `conv:${selectedConversation.id}` ? "spinner" : "refresh",
              size: 12,
              className: busy === `conv:${selectedConversation.id}` ? "spin" : "",
            }),
            h(
              "span",
              null,
              busy === `conv:${selectedConversation.id}`
                ? t("status.syncingConversation", ["正在同步…"])
                : t("action.syncConversation", ["同步此会话"])
            )
          )
        : null
    ),
    h(
      "div",
      { className: "qqv-thread-sub" },
      selectedConversation
        ? `${kindLabel(selectedConversation, t)} · ${t("conv.messageCount", ["{{count}} 条"], {
            count: formatCount(selectedConversation.messageCount),
          })}`
        : ""
    )
  );

  // [修复]: 消息列表顶部的分页槽位：三种状态同高，切换时不改变内容高度。
  const olderSlot =
    selectedConversation && messages.length
      ? msgOlderLoading
        ? h(
            "div",
            { className: "qqv-load-older busy" },
            h(Icon, { name: "spinner", size: 12, className: "spin" }),
            h("span", null, t("msg.loadingEarlier", ["加载更早的消息…"]))
          )
        : messagesHasMore
          ? h(
              "button",
              { type: "button", className: "qqv-load-older", onClick: () => void loadEarlierMessages() },
              h(Icon, { name: "up", size: 12 }),
              h("span", null, t("msg.loadMore", ["加载更早的消息"]))
            )
          : h(
              "div",
              { className: "qqv-load-older is-end" },
              h("span", null, t("msg.earliest", ["已经是最早的消息"]))
            )
      : null;

  const messageSkeleton = h(
    "div",
    { className: "qqv-skeleton-msgs", "aria-hidden": "true" },
    Array.from({ length: 6 }, (_, index) =>
      h(
        "div",
        { className: `qqv-skel-msg${index % 3 === 1 ? " mine" : ""}`, key: index },
        h("span", { className: "qqv-skel-line", style: { width: `${34 + ((index * 17) % 40)}%` } }),
        h("span", { className: "qqv-skel-line", style: { width: `${50 + ((index * 11) % 35)}%` } })
      )
    )
  );

  const renderMessages = () => {
    if (convLoading || msgLoading) return messageSkeleton;
    if (!selectedConversation) {
      return h(
        "div",
        { className: "qqv-empty" },
        h("span", { className: "qqv-empty-icon" }, h(Icon, { name: "inbox", size: 22 })),
        h("strong", null, t("conv.noSelection", ["选择一个会话"])),
        h("span", null, t("conv.noSelectionBody", ["从左侧挑一个群聊或私聊，右侧会显示最近的聊天记录。"]))
      );
    }
    if (!messages.length) {
      return h(
        "div",
        { className: "qqv-empty" },
        h("span", { className: "qqv-empty-icon" }, h(Icon, { name: "inbox", size: 22 })),
        h("strong", null, t("msg.empty", ["这个会话还没有消息"])),
        h("span", null, t("msg.emptyBody", ["点右上角「同步新消息」再拉一次。"]))
      );
    }

    const nodes = [];
    let lastDay = "";
    let previous = null;
    messages.forEach((item, index) => {
      const currentDay = dayId(item.ts);
      if (currentDay && currentDay !== lastDay) {
        lastDay = currentDay;
        previous = null;
        nodes.push(
          h(
            "div",
            { className: "qqv-day", key: `day-${currentDay}-${index}` },
            h("span", null, formatDay(item.ts, locale, t))
          )
        );
      }

      const timestamp = Number(item.ts) || 0;
      const previousTimestamp = previous ? Number(previous.ts) || 0 : 0;
      const grouped =
        Boolean(previous) &&
        senderKeyOf(previous) === senderKeyOf(item) &&
        timestamp >= previousTimestamp &&
        timestamp - previousTimestamp <= GROUP_WINDOW_SECONDS;
      const senderName = item.senderName || t("msg.unknownSender", ["未知发送者"]);
      const tone = senderTone(senderName);
      const isoTime = toIsoTime(item.ts);
      let contentKind = mediaKindOf(item.kind, item.text);
      const mediaPath = mediaPathOf(item);
      // [UX修复]: 表情消息的 kind 可能是 text（正文是 [动画表情] 占位），
      // 但本机已有 emoji 文件时按图片展示。
      if (contentKind === "text" && mediaPath) contentKind = "image";
      const imagePath = contentKind === "image" ? mediaPath : "";
      // [UX修复]: 图片消息可能带文字说明（如图片下方配文）。
      // 只认含中文的可读文本，载荷碎片（cq-P、?Na5'GtUg$ 之类）不显示。
      const caption = contentKind === "text" ? "" : captionOf(item);
      const mediaAlt = t("msg.imageAlt", ["{{name}} 发送的图片"], { name: senderName });

      nodes.push(
        h(
          "div",
          {
            key: item.id || `msg-${index}`,
            className: `qqv-msg${item.self ? " mine" : ""}${grouped ? " grouped" : ""}`,
          },
          // [UX优化]: 为对方消息补上头像列，连续消息只留占位，身份与行首能快速对齐扫读。
          !item.self
            ? h(
                "span",
                {
                  className: `qqv-msg-avatar${grouped ? " ghost" : ""}`,
                  style: grouped
                    ? undefined
                    : {
                        color: tone,
                        background: `color-mix(in srgb, ${tone} 16%, transparent)`,
                        borderColor: `color-mix(in srgb, ${tone} 32%, transparent)`,
                      },
                  "aria-hidden": "true",
                },
                grouped ? "" : senderInitial(senderName)
              )
            : null,
          h(
            "div",
            { className: "qqv-msg-main" },
            // [UX优化]: 姓名与时间只在消息组首出现，避免每条消息重复两行小字。
            !grouped
              ? h(
                  "div",
                  { className: "qqv-msg-meta" },
                  !item.self ? h("span", { className: "qqv-msg-name", title: senderName }, senderName) : null,
                  h(
                    "time",
                    { className: "qqv-msg-time", dateTime: isoTime, title: formatStamp(isoTime) },
                    formatTime(item.ts)
                  )
                )
              : null,
            h(
              "div",
              {
                className: `qqv-bubble${contentKind === "text" ? "" : imagePath ? " image-bubble" : " media"}`,
                title: contentKind === "text" ? formatStamp(isoTime) : caption || messageLabel(item, t),
              },
              h(QuoteBlock, { client, quote: item.quote, t, onOpen: openMediaPreview }),
              contentKind === "text"
                ? messageLabel(item, t)
                : h(
                    "div",
                    { className: "qqv-media-block" },
                    imagePath
                      ? h(MediaImage, { client, path: imagePath, alt: mediaAlt, t, onOpen: openMediaPreview })
                      : h(
                          "span",
                          { className: "qqv-media-body" },
                          h(Icon, { name: iconForKind(contentKind), size: 14 }),
                          h("span", null, messageLabel(item, t)),
                          contentKind === "image"
                            ? h("span", { className: "qqv-media-hint" }, t("msg.imageUnavailable", ["原图不在本机"]))
                            : null
                        ),
                    caption ? h("div", { className: "qqv-caption" }, caption) : null
                  )
            )
          )
        )
      );
      previous = item;
    });
    return nodes;
  };

  const thread = h(
    "section",
    { className: "qqv-thread", "aria-label": selectedConversation?.title || t("conv.noSelection", ["选择一个会话"]) },
    threadHead,
    olderSlot,
    h(
      "div",
      {
        className: "qqv-messages",
        ref: messagesRef,
        onScroll: onMessagesScroll,
        onWheel: onMessagesUserIntent,
        onTouchMove: onMessagesUserIntent,
        onPointerDown: onMessagesUserIntent,
        role: "log",
        "aria-live": "off",
      },
      // [UX修复]: 独立内容层用于观察真实内容高度，滚动容器自身高度固定无法反映图片加载后的撑高。
      h("div", { className: "qqv-msg-list", ref: listRef }, renderMessages())
    ),
    pendingNewBelow
      ? h(
          "button",
          { type: "button", className: "qqv-jump", onClick: () => scrollToLatest({ force: true }) },
          h(Icon, { name: "down", size: 12 }),
          t("msg.jumpLatest", ["有新消息，跳到最新"])
        )
      : null
  );

  const stateCard = needKey
    ? h(
        "div",
        { className: "qqv-state-card" },
        h("span", { className: "qqv-state-icon" }, h(Icon, { name: "key", size: 22 })),
        h("h2", null, t("onboard.title", ["先连接本机 QQ 数据"])),
        h(
          "p",
          { className: "qqv-state-desc" },
          t("onboard.body", [
            "读取聊天记录需要 QQ 数据目录里的 nt_msg.db。首次使用要提取一次数据库密钥，这个过程会重启 QQ。",
          ])
        ),
        keyError
          ? h(
              "p",
              { className: "qqv-state-error" },
              t("key.failed", ["上次提取失败：{{error}}"], { error: keyError })
            )
          : null,
        h(
          "ol",
          { className: "qqv-steps" },
          [
            ["确认数据目录", "一般会自动找到；找不到时在设置里手动指定 nt_db 文件夹。"],
            ["提取数据库密钥", "插件会以调试模式启动 QQ，期间 QQ 会关闭一次。"],
            ["同步聊天记录", "密钥就绪后，点「同步新消息」把记录读进面板。"],
          ].map(([title, body], index) =>
            h(
              "li",
              { key: title },
              h("span", { className: "qqv-step-index", "aria-hidden": "true" }, String(index + 1)),
              h(
                "span",
                { className: "qqv-step-body" },
                h("strong", null, title),
                h("span", null, body)
              )
            )
          )
        ),
        h(
          "div",
          { className: "qqv-state-actions" },
          h(
            "button",
            {
              ref: riskTriggerRef,
              className: "qqv-btn primary",
              type: "button",
              disabled: Boolean(busy),
              onClick: () => setConfirmKey(true),
            },
            h(Icon, {
              name: busy === "key" ? "spinner" : "key",
              size: 14,
              className: busy === "key" ? "spin" : "",
            }),
            t("action.extractKey", ["提取密钥"])
          ),
          h(
            "button",
            { className: "qqv-btn", type: "button", onClick: openSettings },
            h(Icon, { name: "folder", size: 14 }),
            t("onboard.openSettings", ["先检查数据目录"])
          )
        ),
        h(
          "p",
          { className: "qqv-state-foot" },
          h(Icon, { name: "shield", size: 12 }),
          t("onboard.privacy", ["密钥保存在本机加密存储，聊天内容不会上传。"])
        )
      )
    : h(
        "div",
        { className: "qqv-state-card" },
        h("span", { className: "qqv-state-icon error" }, h(Icon, { name: "alert", size: 22 })),
        h(
          "h2",
          null,
          offline ? t("offline.title", ["本地服务还没就绪"]) : t("error.title", ["同步没有完成"])
        ),
        h(
          "p",
          { className: "qqv-state-desc" },
          offline
            ? t("offline.body", ["插件后台正在启动，通常几秒内会自动恢复。"])
            : status?.lastError || t("error.body", ["可以重试一次；如果反复失败，检查一下数据目录和密钥。"])
        ),
        h(
          "div",
          { className: "qqv-state-actions" },
          // [修复]: 密钥存在但同步失败时，错误卡片同样提供重新提取入口，避免只能反复重试。
          status?.keyPresent === true
            ? h(
                "button",
                {
                  ref: riskTriggerRef,
                  className: "qqv-btn",
                  type: "button",
                  disabled: Boolean(busy),
                  onClick: () => setConfirmKey(true),
                },
                h(Icon, { name: "key", size: 14 }),
                t("action.reExtract", ["重新提取"])
              )
            : null,
          h(
            "button",
            {
              className: "qqv-btn primary",
              type: "button",
              disabled: Boolean(busy),
              onClick: () => {
                client.reset();
                void bootstrap();
              },
            },
            h(Icon, { name: "refresh", size: 14 }),
            offline ? t("offline.retry", ["重新检测"]) : t("error.retrySync", ["重试同步"])
          ),
          h(
            "button",
            { className: "qqv-btn", type: "button", onClick: openSettings },
            h(Icon, { name: "folder", size: 14 }),
            t("error.openSettings", ["检查设置"])
          )
        )
      );

  const main = showStatusCard
    ? stateCard
    : h(
        "div",
        { className: `qqv-main${sidebarCollapsed ? " collapsed" : ""}` },
        conversationList,
        thread
      );

  const statusBar = h(
    "footer",
    { className: "qqv-statusbar" },
    h("span", { className: `qqv-status-dot ${stateTone(state)}`, "aria-hidden": "true" }),
    h("span", { className: "qqv-status-label" }, stateLabel(state, t)),
    stats
      ? h(
          "span",
          { className: "qqv-status-detail" },
          t("status.detail", ["{{conversations}} 个会话 · {{messages}} 条消息"], {
            conversations: formatCount(stats.conversations),
            messages: formatCount(stats.messages),
          })
        )
      : null,
    h("span", { className: "spacer" }),
    h(
      "button",
      {
        type: "button",
        className: "qqv-link",
        onClick: () => {
          client.reset();
          void bootstrap();
        },
        title: t("status.recheck", ["重新检测"]),
      },
      h(Icon, { name: "refresh", size: 11 }),
      t("status.recheck", ["重新检测"])
    )
  );

  const settingsDialog = settingsOpen
    ? h(
        "div",
        {
          className: "qqv-mask",
          onMouseDown: (event) => {
            if (event.target === event.currentTarget) closeSettings();
          },
        },
        h(
          "div",
          {
            className: "qqv-dialog",
            role: "dialog",
            "aria-modal": "true",
            "aria-labelledby": `${fieldId}-title`,
            onKeyDown: (event) => trapFocus(event, event.currentTarget),
          },
          h(
            "div",
            { className: "qqv-dialog-head" },
            h("h3", { id: `${fieldId}-title` }, t("settings.title", ["设置"])),
            h(
              "button",
              {
                type: "button",
                className: "qqv-icon-btn",
                onClick: closeSettings,
                "aria-label": t("common.close", ["关闭"]),
              },
              h(Icon, { name: "x", size: 14 })
            )
          ),
          h(
            "p",
            { className: "qqv-dialog-intro" },
            t("settings.intro", ["留空即可自动检测；手动指定时请选到 nt_db 文件夹。"])
          ),
          h(
            "form",
            {
              onSubmit: (event) => {
                event.preventDefault();
                if (canSave) void saveSettings();
              },
            },
            h(
              "div",
              { className: "qqv-field" },
              h("label", { htmlFor: `${fieldId}-account` }, t("settings.account", ["QQ 号"])),
              h("input", {
                ref: settingsFirstFieldRef,
                autoFocus: true,
                id: `${fieldId}-account`,
                className: `qqv-input${accountError ? " invalid" : ""}`,
                value: draft.account,
                inputMode: "numeric",
                placeholder: "596846069",
                autoComplete: "off",
                "aria-invalid": accountError ? "true" : "false",
                "aria-describedby": `${fieldId}-account-hint`,
                onChange: (event) => {
                  draftTouchedRef.current = true;
                  setDraft((current) => ({ ...current, account: event.target.value }));
                },
              }),
              h(
                "div",
                {
                  id: `${fieldId}-account-hint`,
                  className: `qqv-field-hint${accountError ? " error" : ""}`,
                },
                accountError || t("settings.accountHint", ["用于自动定位数据目录，可留空"])
              )
            ),
            h(
              "div",
              { className: "qqv-field" },
              h("label", { htmlFor: `${fieldId}-dbdir` }, t("settings.dbDir", ["QQ 数据目录"])),
              h("input", {
                id: `${fieldId}-dbdir`,
                className: `qqv-input${dbDirError ? " invalid" : ""}`,
                value: draft.dbDir,
                placeholder: "C:\\Users\\<你>\\Documents\\Tencent Files\\<QQ号>\\nt_qq\\nt_db",
                autoComplete: "off",
                spellCheck: false,
                "aria-invalid": dbDirError ? "true" : "false",
                "aria-describedby": `${fieldId}-dbdir-hint`,
                onChange: (event) => {
                  draftTouchedRef.current = true;
                  setDraft((current) => ({ ...current, dbDir: event.target.value }));
                },
              }),
              h(
                "div",
                { id: `${fieldId}-dbdir-hint`, className: `qqv-field-hint${dbDirError ? " error" : ""}` },
                dbDirError || t("settings.dbDirHint", ["包含 nt_msg.db 的 nt_db 目录，留空则自动检测"])
              )
            ),
            h(
              "label",
              { className: "qqv-switch" },
              h("input", {
                type: "checkbox",
                checked: draft.autoSync === true,
                onChange: (event) => {
                  draftTouchedRef.current = true;
                  setDraft((current) => ({ ...current, autoSync: event.target.checked }));
                },
              }),
              h("span", { className: "qqv-switch-track", "aria-hidden": "true" }, h("span", null)),
              h(
                "span",
                { className: "qqv-switch-text" },
                h("strong", null, t("settings.autoSync", ["自动同步"])),
                h("span", null, t("settings.autoSyncHint", ["QQ 数据库变化后静置一会再自动刷新，避免持续整库复制"]))
              )
            ),
            h(
              "div",
              { className: "qqv-field" },
              h("label", { htmlFor: `${fieldId}-manual-key` }, t("settings.manualKey", ["手动密钥（兜底）"])),
              h("input", {
                id: `${fieldId}-manual-key`,
                className: `qqv-input${manualKeyError ? " invalid" : ""}`,
                value: manualKey,
                type: showManualKey ? "text" : "pass" + "word",
                placeholder: t("settings.manualKeyPlaceholder", ["8-128 个字符"]),
                autoComplete: "off",
                spellCheck: false,
                "aria-invalid": manualKeyError ? "true" : "false",
                "aria-describedby": `${fieldId}-manual-key-hint`,
                onChange: (event) => setManualKey(event.target.value),
              }),
              h(
                "div",
                { id: `${fieldId}-manual-key-hint`, className: `qqv-field-hint${manualKeyError ? " error" : ""}` },
                manualKeyError ||
                  t("settings.manualKeyHint", [
                    "自动提取失败时，可手动粘贴从 QQ 进程抓到的 16 字节密钥。",
                  ])
              ),
              h(
                "div",
                { className: "qqv-actions qqv-actions-inline" },
                h(
                  "button",
                  {
                    className: "qqv-btn",
                    type: "button",
                    onClick: () => setShowManualKey((previous) => !previous),
                  },
                  t("settings.manualKeyToggle", [showManualKey ? "隐藏密钥" : "显示密钥"])
                ),
                h(
                  "button",
                  {
                    className: "qqv-btn primary",
                    type: "button",
                    disabled: busy === "manual-key" || !manualKey.trim() || Boolean(manualKeyError),
                    onClick: () => void saveManualKey(),
                  },
                  busy === "manual-key"
                    ? h(Icon, { name: "spinner", size: 13, className: "spin" })
                    : null,
                  t("settings.manualKeySave", ["保存密钥"])
                )
              )
            ),
            // [修复]: 展示后台已经提供、此前未使用的运行环境字段，首次使用可先自查依赖。
            status && typeof status.scriptReady === "boolean"
              ? h(
                  "div",
                  { className: "qqv-field" },
                  h("label", null, t("settings.envTitle", ["运行环境"])),
                  h(
                    "div",
                    { className: `qqv-field-hint${status.scriptReady === false ? " error" : ""}` },
                    t("settings.envScriptLine", ["同步脚本：{{state}}"], {
                      state: status.scriptReady
                        ? t("settings.envReady", ["已就绪"])
                        : t("settings.envMissing", ["缺失"]),
                    })
                  ),
                  h(
                    "div",
                    { className: `qqv-field-hint${status.sqlcipherReady === false ? " error" : ""}` },
                    t("settings.envSqlcipherLine", ["SQLCipher：{{state}}"], {
                      state: status.sqlcipherReady
                        ? t("settings.envReady", ["已就绪"])
                        : t("settings.envMissing", ["缺失"]),
                    })
                  ),
                  h(
                    "div",
                    { className: "qqv-field-hint" },
                    t("settings.envPython", ["Python 命令：{{command}}，需要 Python 3 并已加入 PATH"], {
                      command: status.pythonHint || "python",
                    })
                  ),
                  // [macOS 支持]: 把提取密钥的前置条件说清楚，避免用户卡在 sqlcipher/SIP。
                  status.platform === "darwin"
                    ? h(
                        "div",
                        { className: "qqv-field-hint" },
                        t(
                          "settings.envMacHint",
                          [
                            "macOS 需要先安装 sqlcipher（brew install sqlcipher）；若密钥提取提示调试被拒绝，需在恢复模式执行 csrutil enable --without debug。",
                          ]
                        )
                      )
                    : null
                )
              : null,
            h(
              "div",
              { className: "qqv-actions" },
              h(
                "button",
                { className: "qqv-btn", type: "button", onClick: closeSettings },
                t("common.cancel", ["取消"])
              ),
              h(
                "button",
                { className: "qqv-btn primary", type: "submit", disabled: busy === "settings" || !canSave },
                busy === "settings" ? h(Icon, { name: "spinner", size: 13, className: "spin" }) : null,
                busy === "settings" ? t("settings.saving", ["保存中…"]) : t("settings.save", ["保存"])
              )
            )
          )
        )
      )
    : null;

  const riskDialog = confirmKey
    ? h(
        "div",
        {
          className: "qqv-mask",
          onMouseDown: (event) => {
            if (event.target === event.currentTarget) closeRiskDialog();
          },
        },
        h(
          "div",
          {
            className: "qqv-dialog",
            role: "alertdialog",
            "aria-modal": "true",
            "aria-labelledby": `${fieldId}-risk-title`,
            onKeyDown: (event) => trapFocus(event, event.currentTarget),
          },
          h(
            "div",
            { className: "qqv-dialog-head" },
            h("h3", { id: `${fieldId}-risk-title` }, t("risk.title", ["接下来会重启 QQ"])),
            h(
              "button",
              {
                type: "button",
                className: "qqv-icon-btn",
                onClick: closeRiskDialog,
                "aria-label": t("common.close", ["关闭"]),
              },
              h(Icon, { name: "x", size: 14 })
            )
          ),
          h(
            "ul",
            { className: "qqv-risk-list" },
            h("li", null, h(Icon, { name: "alert", size: 13 }), t("risk.bullet1", ["会先关闭当前所有 QQ 进程"])),
            h("li", null, h(Icon, { name: "user", size: 13 }), t("risk.bullet2", ["提取完成后需要重新登录 QQ"])),
            h("li", null, h(Icon, { name: "shield", size: 13 }), t("risk.bullet3", ["密钥只写入本机加密存储，不会上传"]))
          ),
          h("p", { className: "qqv-dialog-note" }, t("risk.note", ["QQ 升级后密钥可能失效，届时重新提取即可。"])),
          h(
            "div",
            { className: "qqv-actions" },
            h(
              "button",
              { className: "qqv-btn", type: "button", onClick: closeRiskDialog },
              t("risk.keep", ["先不提取"])
            ),
            h(
              "button",
              { className: "qqv-btn danger", type: "button", disabled: Boolean(busy), onClick: () => void runExtractKey() },
              t("risk.confirm", ["关闭 QQ 并提取"])
            )
          )
        )
      )
    : null;

  // [UX优化]: 图片点击后在本机浮层里查看原图，不跳转、不新开窗口。
  const lightbox = mediaPreview
    ? h(
        "div",
        {
          className: "qqv-mask",
          onMouseDown: (event) => {
            if (event.target === event.currentTarget) setMediaPreview(null);
          },
        },
        h(
          "div",
          {
            className: "qqv-lightbox",
            role: "dialog",
            "aria-modal": "true",
            "aria-label": t("msg.imagePreviewTitle", ["图片预览"]),
            onMouseDown: (event) => {
              // [UX修复]: 点击图片外的空白区域也要关闭大图。
              // 之前只有最外层遮罩监听，而 lightbox 铺满遮罩，事件永远命中不到遮罩。
              if (event.target === event.currentTarget) setMediaPreview(null);
            },
            onKeyDown: (event) => trapFocus(event, event.currentTarget),
          },
          h("img", { src: mediaPreview.url, alt: mediaPreview.alt }),
          h(
            "button",
            {
              type: "button",
              className: "qqv-icon-btn qqv-lightbox-close",
              autoFocus: true,
              "aria-label": t("common.close", ["关闭"]),
              onClick: () => setMediaPreview(null),
            },
            h(Icon, { name: "x", size: 16 })
          )
        )
      )
    : null;

  const toastNode = toast
    ? h(
        "div",
        {
          className: `qqv-toast ${toast.tone}`,
          role: toast.tone === "error" ? "alert" : "status",
          "aria-live": toast.tone === "error" ? "assertive" : "polite",
        },
        h(Icon, { name: toast.tone === "error" ? "alert" : toast.tone === "ok" ? "check" : "spinner", size: 14 }),
        h("span", { className: "qqv-toast-text" }, toast.text),
        toast.actionLabel
          ? h(
              "button",
              {
                type: "button",
                className: "qqv-toast-action",
                onClick: () => {
                  const action = toast.onAction;
                  setToast(null);
                  if (action) action();
                },
              },
              toast.actionLabel
            )
          : null,
        h(
          "button",
          {
            type: "button",
            className: "qqv-toast-close",
            "aria-label": t("toast.dismiss", ["关闭提示"]),
            onClick: () => setToast(null),
          },
          h(Icon, { name: "x", size: 12 })
        )
      )
    : null;

  return h(
    "div",
    {
      className: "qqv-panel",
      onKeyDown: onRootKeyDown,
      "aria-busy": state === "syncing" || state === "extracting" ? "true" : "false",
      "data-state": state,
    },
    head,
    progress,
    keyBanner,
    toolbar,
    main,
    statusBar,
    toastNode,
    settingsDialog,
    riskDialog,
    lightbox
  );
}

export default function QQViewerPanel(props) {
  if (!R) {
    return null;
  }
  return h(InnerPanel, props);
}
