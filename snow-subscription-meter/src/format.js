// 数值、时间与配额窗口的展示格式化。
// 订阅接口里的额度是整数（示例账号已用量达到千万级），一律先转数字再格式化。

export function toNumber(value, fallback = 0) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

export function fullNumber(value) {
  return toNumber(value).toLocaleString();
}

/** 0.8231 → 82.3%。 */
export function formatPercent(ratio) {
  const percent = Math.max(0, Math.min(1, toNumber(ratio))) * 100;
  const digits = percent > 0 && percent < 1 ? 2 : 1;
  return `${percent.toFixed(digits).replace(/\.0+$/, "")}%`;
}

// 余量分区阈值：低于 50% 转橙，低于 20% 转红。
const MID_REMAINING = 0.5;
const LOW_REMAINING = 0.2;

/** 余量比例 → 档位类名（is-high / is-mid / is-low）：顶栏钉子与浮层共用，配色保持一致。 */
export function remainingTone(ratio) {
  const value = Math.max(0, Math.min(1, toNumber(ratio)));
  if (value < LOW_REMAINING) return "is-low";
  if (value < MID_REMAINING) return "is-mid";
  return "is-high";
}

const timeFormatter = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

export function formatClock(milliseconds) {
  const value = toNumber(milliseconds);
  if (value <= 0) return "";
  return timeFormatter.format(new Date(value));
}

const DURATION_UNITS = [
  { ms: 86400000, key: "day" },
  { ms: 3600000, key: "hour" },
  { ms: 60000, key: "minute" },
  { ms: 1000, key: "second" },
];

// 默认使用中文单位；界面按语言传入 suffixes 覆盖（英文为 d/h/m/s）。
const DEFAULT_DURATION_SUFFIX = Object.freeze({
  day: " 天",
  hour: " 小时",
  minute: " 分钟",
  second: " 秒",
});

/** 毫秒 → 「3 天 4 小时」这类时长；不足 1 秒返回空串。suffixes 用于切换语言单位。 */
export function formatDuration(milliseconds, suffixes) {
  let rest = Math.max(0, Math.round(toNumber(milliseconds)));
  if (rest < 1000) return "";
  const parts = [];
  for (const unit of DURATION_UNITS) {
    if (rest < unit.ms) continue;
    const count = Math.floor(rest / unit.ms);
    rest -= count * unit.ms;
    const suffix = (suffixes && suffixes[unit.key]) || DEFAULT_DURATION_SUFFIX[unit.key];
    parts.push(`${count}${suffix}`);
    if (parts.length === 2) break;
  }
  return parts.join(" ");
}

/** 把配额窗口的 key 解析成可翻译的结构：weekly / daily / hourly / monthly / custom:<秒>。 */
export function parseWindowKey(rawKey) {
  const key = String(rawKey || "").trim();
  const lower = key.toLowerCase();
  if (lower === "weekly" || lower === "week") return { kind: "weekly", seconds: 7 * 86400, raw: key };
  if (lower === "daily" || lower === "day") return { kind: "daily", seconds: 86400, raw: key };
  if (lower === "hourly" || lower === "hour") return { kind: "hourly", seconds: 3600, raw: key };
  if (lower === "monthly" || lower === "month") return { kind: "monthly", seconds: 30 * 86400, raw: key };
  const custom = /^custom:(\d+)$/.exec(lower);
  if (custom) {
    return { kind: "custom", seconds: toNumber(custom[1]), raw: key };
  }
  return { kind: "other", seconds: 0, raw: key };
}

/** 配额窗口 key 的可读名称：weekly →「每周」，custom:18000 →「5 小时」。suffixes 用于切换语言单位。 */
export function windowKeyLabel(t, key, suffixes) {
  const parsed = parseWindowKey(key);
  if (parsed.kind === "custom") {
    return formatWindowSpan(parsed.seconds, suffixes) || parsed.raw || t("window.unknown");
  }
  if (parsed.kind === "other") return parsed.raw || t("window.unknown");
  return t(`window.${parsed.kind}`);
}

/** 秒数 → 「5 小时」；用于自定义窗口。suffixes 由调用方按语言传入。 */
export function formatWindowSpan(seconds, suffixes) {
  const total = toNumber(seconds);
  if (total <= 0) return "";
  const unit = (key) => (suffixes && suffixes[key]) || DEFAULT_DURATION_SUFFIX[key];
  if (total < 60) return `${Math.round(total)}${unit("second")}`;
  if (total < 3600) return `${Math.round(total / 60)}${unit("minute")}`;
  if (total < 86400) {
    const hours = total / 3600;
    return `${Number.isInteger(hours) ? hours : hours.toFixed(1)}${unit("hour")}`;
  }
  const days = total / 86400;
  return `${Number.isInteger(days) ? days : days.toFixed(1)}${unit("day")}`;
}

/** quota 换算成货币数值；换算比例未知时返回 null，由调用方决定展示方式。 */
export function quotaToAmount(quota, quotaPerUnit) {
  const unit = toNumber(quotaPerUnit);
  if (!(unit > 0)) return null;
  return toNumber(quota) / unit;
}

const CURRENCY_SYMBOLS = Object.freeze({ USD: "$", CNY: "¥", EUR: "€", GBP: "£" });

/** 币种符号：常见币种用符号，其它币种用大写代码加空格，空值回退 USD。 */
export function currencyPrefix(currency) {
  const code = String(currency || "").trim().toUpperCase();
  if (!code) return CURRENCY_SYMBOLS.USD;
  return CURRENCY_SYMBOLS[code] ?? `${code} `;
}

/** 展示币种：站点 quota_display_type 优先，计划 currency 兜底，最终回退 USD。 */
export function resolveCurrency(displayType, planCurrency) {
  // 只认 3 位 ISO 币种码：TOKENS / CUSTOM 等展示类型不属于币种，交给下一级回退。
  const type = String(displayType || "").trim().toUpperCase();
  if (/^[A-Z]{3}$/.test(type)) return type;
  const currency = String(planCurrency || "").trim().toUpperCase();
  return /^[A-Z]{3}$/.test(currency) ? currency : "USD";
}

// token 紧凑单位：与用量页一致，按 B / M / K 缩写，避免长数字撑破浮层。
const TOKEN_UNITS = Object.freeze([
  { value: 1e9, suffix: "B" },
  { value: 1e6, suffix: "M" },
  { value: 1e3, suffix: "K" },
]);

/** 1234567 → 1.23M；999 → 999。非数字按 0 处理，负值归零。 */
export function formatTokens(value) {
  const number = Math.max(0, toNumber(value));
  for (const unit of TOKEN_UNITS) {
    if (number < unit.value) continue;
    const scaled = number / unit.value;
    const digits = scaled >= 100 ? 0 : scaled >= 10 ? 1 : 2;
    return `${scaled.toFixed(digits).replace(/\.0+$/, "")}${unit.suffix}`;
  }
  return String(Math.round(number));
}

/** 金额展示：整数不带小数，>=1 保留两位，<1 保留四位；前缀跟随币种。 */
export function formatMoney(value, currency = "USD") {
  const number = toNumber(value);
  const abs = Math.abs(number);
  const prefix = currencyPrefix(currency);
  if (abs >= 1) {
    return `${prefix}${number.toFixed(2).replace(/\.00$/, "")}`;
  }
  if (abs > 0) {
    return `${prefix}${number.toFixed(4).replace(/0+$/, "").replace(/\.$/, "")}`;
  }
  return `${prefix}0`;
}

function pad2(value) {
  return String(value).padStart(2, "0");
}

/** 订阅页面同款时间：`2026/12/6 21:21:20`（日期不补零，时间补零）。 */
export function formatSlashDateTime(seconds) {
  const value = toNumber(seconds);
  if (value <= 0) return "";
  const date = new Date(value * 1000);
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()} ${pad2(date.getHours())}:${pad2(
    date.getMinutes(),
  )}:${pad2(date.getSeconds())}`;
}

/** 紧凑时间：`12/6 21:21`，用于预测耗尽时间这类不需要年份和秒的位置。 */
export function formatSlashDateTimeShort(seconds) {
  const value = toNumber(seconds);
  if (value <= 0) return "";
  const date = new Date(value * 1000);
  return `${date.getMonth() + 1}/${date.getDate()} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}
