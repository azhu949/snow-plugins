// 站点用量区间：配额窗口与订阅有效期都折算成秒级时间戳，交给 /api/data/self 查询。
// 区间只决定统计范围，真正的 token 合计由站点按小时聚合并返回。

import { parseWindowKey } from "./format.js";

/** 配额窗口起点（秒）：优先用接口给的 window_start，缺失时按窗口周期从结束时间反推。 */
export function windowStartSeconds(window) {
  const start = Number(window && window.startTime);
  if (Number.isFinite(start) && start > 0) return start;
  const end = Number(window && window.endTime);
  if (!Number.isFinite(end) || end <= 0) return 0;
  const parsed = parseWindowKey(window.key);
  if (!(parsed.seconds > 0)) return 0;
  return Math.max(0, end - parsed.seconds);
}

/** 窗口周期（秒）：优先用 key 的标称周期；key 未知时按接口起止时间反推。 */
export function windowPeriodSeconds(window) {
  const parsed = parseWindowKey(window && window.key);
  if (parsed.seconds > 0) return parsed.seconds;
  const start = windowStartSeconds(window);
  const end = Number(window && window.endTime);
  if (!(start > 0) || !Number.isFinite(end) || !(end > start)) return 0;
  return end - start;
}

/**
 * 窗口当前能否构成可查询区间：起点可确定，且结束晚于起点。
 * 请求记录的筛选项与引擎取数共用这一判据，避免界面给出一个点了必然报 no-window 的窗口。
 */
export function windowRangeSeconds(window, nowMs = Date.now()) {
  const start = windowStartSeconds(window);
  if (!(start > 0)) return null;
  const nowSeconds = Math.floor((Number(nowMs) || 0) / 1000);
  const endRaw = Number(window && window.endTime) || 0;
  const end = endRaw > 0 ? Math.min(endRaw, nowSeconds) : nowSeconds;
  if (!(end > start)) return null;
  return { startTime: start, endTime: end };
}

/**
 * 窗口的查询区间：窗口起点到当前时间（已结束的窗口截到结束时间）。
 * overrideStartMs 用于站点提前清零该窗口已用量的场景：token 只能从清零时刻算起，
 * 否则会把清零前的消耗算进当前额度，和「剩余百分比」对不上。只允许把起点往后挪。
 */
export function windowUsageRange(window, nowMs = Date.now(), overrideStartMs = 0) {
  const derived = windowStartSeconds(window);
  const override = Math.floor(Number(overrideStartMs) || 0);
  const start = override > 0 && Math.floor(override / 1000) > derived ? Math.floor(override / 1000) : derived;
  if (!(start > 0)) return null;
  const nowSeconds = Math.floor(nowMs / 1000);
  const end = Number(window && window.endTime);
  // 窗口已结束就截到结束时间，否则会把下一个窗口的消耗算进这一行。
  const untilSeconds = Math.max(start, end > 0 ? Math.min(nowSeconds, end) : nowSeconds);
  return { startTime: start, endTime: untilSeconds };
}

/** 订阅的查询区间：从这份订阅的开始时间起算（已过期则截到结束时间）。 */
export function subscriptionUsageRange(subscription, nowMs = Date.now()) {
  const start = Number(subscription && subscription.startTime);
  if (!(start > 0)) return null;
  const nowSeconds = Math.floor(nowMs / 1000);
  const end = Number(subscription && subscription.endTime);
  const untilSeconds = Math.max(start, end > 0 ? Math.min(nowSeconds, end) : nowSeconds);
  return { startTime: start, endTime: untilSeconds };
}
