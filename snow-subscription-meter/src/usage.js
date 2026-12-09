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

/** 窗口的查询区间：窗口起点到当前时间（已结束的窗口截到结束时间）。 */
export function windowUsageRange(window, nowMs = Date.now()) {
  const start = windowStartSeconds(window);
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
