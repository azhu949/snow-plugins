// DeepSeek 模型峰谷时段：与站点 /api/pricing 的 billing_expr 同口径（Asia/Shanghai，UTC+8 无夏令时）。
// deepseek-v4-pro / deepseek-flash 等 DS 模型：周一至周五 9:00–12:00、14:00–18:00 为峰时（peak），
// 其余时段（含周末全天）为谷时（off_peak / offpeak）；谷时单价为峰时的一半（5 折）。
// 这里只做本地时间推算，不请求接口；站点调整时段后需要同步修改本文件。

const SHANGHAI_OFFSET_MS = 8 * 3600 * 1000;

// 峰时时段（上海本地小时，左闭右开）：9:00–12:00、14:00–18:00。
const PEAK_RANGES = [
  [9, 12],
  [14, 18],
];
// 每个工作日的峰时起点：谷时时从这些时刻里找最近的下一次切换。
const PEAK_START_HOURS = [9, 14];

// 把时间戳平移成「UTC 字段即上海本地时间」的 Date，避免依赖本机时区。
function shiftedDate(ms) {
  return new Date(ms + SHANGHAI_OFFSET_MS);
}

function pad2(value) {
  return String(value).padStart(2, "0");
}

// 站点表达式里的 weekday 1..5 对应周一至周五（Date#getUTCDay：0 周日 … 6 周六）。
function isWeekday(day) {
  return day >= 1 && day <= 5;
}

// 以上海本地日期为基准，取 dayOffset 天后 hour 点整的时间戳（毫秒）。
function shanghaiTimestamp(base, dayOffset, hour) {
  return (
    Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate() + dayOffset, hour, 0, 0, 0) -
    SHANGHAI_OFFSET_MS
  );
}

/**
 * 当前峰谷状态与下一次切换时间。
 * 返回 { isPeak, nextAt, nextIsPeak }：nextAt 为下一次切换的毫秒时间戳，nextIsPeak 为切换后的档位。
 */
export function peakStateAt(nowMs = Date.now()) {
  const value = Number(nowMs);
  const ms = Number.isFinite(value) ? value : Date.now();
  const base = shiftedDate(ms);
  const weekday = isWeekday(base.getUTCDay());
  const hour = base.getUTCHours();
  const currentRange = PEAK_RANGES.find(([start, end]) => hour >= start && hour < end) || null;
  const isPeak = weekday && Boolean(currentRange);

  if (isPeak) {
    // 峰时只会在该时段结束的整点切换（12:00 / 18:00）。
    return { isPeak: true, nextAt: shanghaiTimestamp(base, 0, currentRange[1]), nextIsPeak: false };
  }

  // 谷时：往后最多找 8 天，取最近的峰时起点（工作日 9:00 / 14:00）。
  for (let offset = 0; offset <= 7; offset += 1) {
    const day = new Date(base.getTime() + offset * 86400000).getUTCDay();
    if (!isWeekday(day)) continue;
    for (const start of PEAK_START_HOURS) {
      const nextAt = shanghaiTimestamp(base, offset, start);
      if (nextAt > ms) return { isPeak: false, nextAt, nextIsPeak: true };
    }
  }
  // 一周内必然存在峰时，这里只做兜底，不让界面拿到空时间。
  return { isPeak: false, nextAt: ms, nextIsPeak: true };
}

/** 上海时区的切换时刻文案：当天显示 HH:MM，跨天显示 M/D HH:MM。 */
export function formatPeakMoment(nextAtMs, nowMs = Date.now()) {
  const nextValue = Number(nextAtMs);
  if (!Number.isFinite(nextValue) || nextValue <= 0) return "";
  const nowValue = Number(nowMs);
  const next = shiftedDate(nextValue);
  const now = shiftedDate(Number.isFinite(nowValue) ? nowValue : Date.now());
  const clock = `${pad2(next.getUTCHours())}:${pad2(next.getUTCMinutes())}`;
  const sameDay =
    next.getUTCFullYear() === now.getUTCFullYear() &&
    next.getUTCMonth() === now.getUTCMonth() &&
    next.getUTCDate() === now.getUTCDate();
  return sameDay ? clock : `${next.getUTCMonth() + 1}/${next.getUTCDate()} ${clock}`;
}
