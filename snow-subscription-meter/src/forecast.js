// 用量采样与预测。
// 采样只保留同一窗口周期内的点（window_start 相同）：窗口滚动后旧点立刻失效，
// 否则上一周期的已用量会让斜率变成负数。预测只用于展示，不参与任何写入。

export const HISTORY_MAX_AGE_MS = 48 * 60 * 60 * 1000;
export const HISTORY_MAX_SAMPLES = 240;

// 拟合下限：至少 3 个样本、且采样跨度不少于 5 分钟。
// 窗口刚重置时一两个点就能外推出离谱的耗尽时间，必须等曲线稳定后再给预测。
const MIN_FIT_SAMPLES = 3;
const MIN_SAMPLE_SPAN_MS = 5 * 60 * 1000;
// 只取最近的样本做拟合：更早的数据对当前窗口的消耗速度没有意义。
const MAX_FIT_SAMPLES = 24;

export function emptyHistory() {
  return { updatedAt: 0, windows: {} };
}

// 同一采样键：起点变化或已用量回退（接口没给起点时的兜底）时视为新周期，旧点一律丢弃，
// 避免上一周期的已用量把斜率压成负数。
// 回退只用于重置采样，不能当作「站点清零时刻」：并发刷新或接口抖动也会让 used 短暂变小，
// 一旦记成起点就会把 token 统计永久截短，所以这里只清旧点。
function pushSample(windows, key, start, used, nowMs) {
  const previous = windows[key];
  const samples = previous && Array.isArray(previous.samples) ? previous.samples : [];
  const last = samples.length > 0 ? samples[samples.length - 1] : null;
  const startChanged = Boolean(previous) && start > 0 && Number(previous.start) !== start;
  const usedRegressed =
    !startChanged && Boolean(last) && Number.isFinite(last.used) && used < last.used;
  const restarted =
    !previous || !Array.isArray(previous.samples) || startChanged || usedRegressed;
  let next = restarted ? [] : samples.slice();
  next.push({ t: nowMs, used });
  next = next
    .filter((item) => item && Number.isFinite(item.t) && Number.isFinite(item.used))
    .filter((item) => nowMs - item.t <= HISTORY_MAX_AGE_MS)
    .slice(-HISTORY_MAX_SAMPLES);
  const entry = previous && typeof previous === "object" ? { ...previous } : {};
  entry.start = start;
  // 旧版本写入过的清零时刻已不再使用，顺手清掉，避免脏字段继续留在存储里。
  delete entry.usedResetAt;
  entry.samples = next;
  windows[key] = entry;
}

/**
 * 把当前快照的窗口已用量写入历史。
 * 纯函数：返回新的历史对象，不改动入参。
 */
export function recordSamples(history, active, nowMs = Date.now()) {
  const base = history && typeof history === "object" && history.windows && typeof history.windows === "object"
    ? history
    : emptyHistory();
  const windows = { ...base.windows };
  if (!active) return { updatedAt: nowMs, windows };
  if (Array.isArray(active.windows)) {
    for (const window of active.windows) {
      if (!window || !window.key) continue;
      const used = Number(window.used);
      if (!Number.isFinite(used)) continue;
      pushSample(windows, window.key, Number(window.startTime) || 0, used, nowMs);
    }
  }
  return { updatedAt: nowMs, windows };
}

/** 把每个窗口的预测结果挂到快照上（含空结果），供界面直接读取。 */
export function annotateForecast(snapshot, history, nowMs = Date.now()) {
  if (!snapshot || !snapshot.active) return snapshot;
  const windows = history && history.windows && typeof history.windows === "object" ? history.windows : {};
  if (Array.isArray(snapshot.active.windows)) {
    snapshot.active.windows = snapshot.active.windows.map((window) => ({
      ...window,
      forecast: buildForecast(window, windows[window.key], nowMs),
    }));
  }
  // 额度跑满换算只看当前快照里的数字，不需要采样历史。
  annotateTokenForecast(snapshot);
  return snapshot;
}

/**
 * 每个配额窗口「额度跑满大约等于多少 token」。
 * 取站点区间内 token ÷ 同一区间的额度消耗得到的换算比例，再乘上窗口额度上限：
 * 两侧都是站点口径、同一区间的数字，因此不受时间和采样次数影响。
 * 用量读取失败、数值不全或两侧口径对不上时返回 null，界面据此隐藏这一行。
 */
export function annotateTokenForecast(snapshot) {
  if (!snapshot || !snapshot.active) return snapshot;
  const active = snapshot.active;
  if (Array.isArray(active.windows)) {
    active.windows = active.windows.map((window) => {
      const local = window.localTokens;
      if (!local || !local.ok) return window;
      // 日志截断时 token 与额度都只是下界，比例不可靠，不给出“额度跑满”换算。
      if (local.truncated) {
        return { ...window, localTokens: { ...local, projectedTokens: null } };
      }
      // 只认同一统计区间的站点额度（Σquota）：回退到窗口已用额度会让 quota/used
      // 恒为 1，使下面的对齐校验失效；配额缺失（0 或非法）时宁可隐藏换算。
      const quota = Number(local.quota);
      // 同区间的额度消耗与本窗口已用对不上，说明 token 区间比实扣区间长
      //（站点提前清零而 window_start 没跟着走）。此时换算会和剩余百分比自相矛盾，先不显示。
      // 比较对象必须是采集 token 那一刻的窗口已用：采集结果会被复用最长 15 分钟，
      // 期间 window.used 仍在增长，用最新值比对旧 Σquota 会把正确的换算误判成口径不一致。
      const usedAtFetch = Number(local.usedAtFetch);
      const aligned = quotaAlignedWithWindow(
        quota,
        Number.isFinite(usedAtFetch) && usedAtFetch >= 0 ? usedAtFetch : window.used,
      );
      return {
        ...window,
        localTokens: {
          ...local,
          projectedTokens: aligned ? projectQuotaTokens(local.used, quota, window.limit) : null,
        },
      };
    });
  }
  return snapshot;
}

// 站点额度与窗口已用同源同区间时比值接近 1（整点聚合与实时扣费之间略有滞后）。
// 超出这个范围只说明口径不一致，不能拿来做换算。
const QUOTA_RATIO_MIN = 0.5;
const QUOTA_RATIO_MAX = 2;

function quotaAlignedWithWindow(quota, used) {
  const consumed = Number(used);
  if (!(consumed > 0) || !(quota > 0)) return false;
  const ratio = quota / consumed;
  return ratio >= QUOTA_RATIO_MIN && ratio <= QUOTA_RATIO_MAX;
}

// 本机 token ÷ 本窗口已用额度 × 额度上限。分母为 0、上限缺失或结果异常时不给数字。
function projectQuotaTokens(tokens, used, limit) {
  const tokenCount = Number(tokens);
  const usedQuota = Number(used);
  const limitQuota = Number(limit);
  if (!(tokenCount > 0) || !(usedQuota > 0) || !(limitQuota > 0)) return null;
  const value = (tokenCount / usedQuota) * limitQuota;
  return Number.isFinite(value) && value > 0 ? value : null;
}

function buildForecast(window, entry, nowMs) {
  if (!window || !(Number(window.limit) > 0)) return null;
  const limit = Number(window.limit);
  const used = Math.max(0, Number(window.used) || 0);
  const remaining = Math.max(0, limit - used);
  const hasReset = Number(window.endTime) > 0;
  const resetMs = hasReset ? window.endTime * 1000 - nowMs : 0;
  if (remaining <= 0) return { exhausted: true, resetMs };
  // 结束时间已过：这个窗口的数据马上就要被新窗口替换，预测没有意义。
  if (hasReset && resetMs <= 0) return null;
  const fit = fitRate(entry && entry.samples);
  if (!fit) return null;
  // 速率为 0 表示这段时间用量没有增长，无法预测耗尽时间。
  if (!(fit.ratePerMs > 0)) return { idle: true, resetMs, resetKnown: hasReset, samples: fit.count };
  const exhaustMs = Math.round(remaining / fit.ratePerMs);
  // 剩余过半却在观测跨度内就会耗尽：多为窗口重置后的短样本或单次用量突增，
  // 这类外推没有参考价值，宁可暂时不显示预测。
  if (
    Number.isFinite(window.remainingPercent) &&
    window.remainingPercent > 0.5 &&
    exhaustMs < fit.spanMs
  ) {
    return null;
  }
  return {
    exhaustMs,
    // 绝对时间：界面按当前时间重新换算剩余时长，浮层停留时倒计时也能走。
    exhaustAt: nowMs + exhaustMs,
    // 只有拿到重置时间才能判断「是否早于重置」。
    beforeReset: hasReset && exhaustMs < resetMs,
    resetKnown: hasReset,
    resetMs,
    ratePerHour: fit.ratePerMs * 3600000,
    samples: fit.count,
    spanMs: fit.spanMs,
  };
}

// 最小二乘拟合已用量对时间（分钟）的斜率：比首尾两点更抗单次抖动。
export function fitRate(samples) {
  if (!Array.isArray(samples)) return null;
  const recent = samples
    .filter((item) => item && Number.isFinite(item.t) && Number.isFinite(item.used))
    .slice(-MAX_FIT_SAMPLES);
  if (recent.length < MIN_FIT_SAMPLES) return null;
  const first = recent[0];
  const last = recent[recent.length - 1];
  const spanMs = last.t - first.t;
  if (spanMs < MIN_SAMPLE_SPAN_MS) return null;
  const count = recent.length;
  let sumX = 0;
  let sumY = 0;
  let sumXY = 0;
  let sumXX = 0;
  for (const item of recent) {
    const x = (item.t - first.t) / 60000;
    sumX += x;
    sumY += item.used;
    sumXY += x * item.used;
    sumXX += x * x;
  }
  const denominator = count * sumXX - sumX * sumX;
  if (!(Math.abs(denominator) > 1e-9)) return null;
  const slopePerMinute = (count * sumXY - sumX * sumY) / denominator;
  if (!Number.isFinite(slopePerMinute)) return null;
  return { ratePerMs: slopePerMinute / 60000, count, spanMs };
}
