// 浮层与请求记录弹窗共用的展示辅助：错误文案与配额金额换算。
import { formatMoney, fullNumber, quotaToAmount, resolveCurrency } from "../format.js";

export function errorMessage(t, error) {
  if (!error) return "";
  if (error.code === "unauthorized") return t("error.unauthorized");
  if (error.code === "rate-limit") return t("error.rateLimit");
  if (error.code === "http") return t("error.http", { status: error.status });
  if (error.code === "api") return t("error.api", { message: error.message });
  if (error.code === "network") return t("error.network", { message: error.message });
  if (error.code === "timeout") return t("error.timeout");
  if (error.code === "invalid-url") return t("login.invalidUrl");
  if (error.code === "insecure-url") return t("error.insecureUrl");
  if (error.code === "missing-token") return t("login.required");
  return error.message || t("error.shape");
}

// 配额展示口径：TOKENS 直接显示原始额度；其余按 quota_per_unit 换算成站点币种。
// 换算比例未知时标记 amountsUnknown，由界面决定提示，不按默认值猜测。
export function resolveQuotaDisplay(snapshot, plan) {
  const quotaPerUnit =
    snapshot && typeof snapshot.quotaPerUnit === "number" && snapshot.quotaPerUnit > 0
      ? snapshot.quotaPerUnit
      : null;
  const displayType = String((snapshot && snapshot.quotaDisplayType) || "").trim().toUpperCase();
  const tokensMode = displayType === "TOKENS";
  return {
    quotaPerUnit,
    tokensMode,
    currency: resolveCurrency(displayType, plan ? plan.currency : ""),
    amountsUnknown: !tokensMode && quotaPerUnit === null,
  };
}

export function quotaAmountText(t, display, quota) {
  if (display.tokensMode) return t("panel.tokens", { amount: fullNumber(quota) });
  const value = quotaToAmount(quota, display.quotaPerUnit);
  return value === null ? "—" : formatMoney(value, display.currency);
}
