// 三语言文案：与其它脚本插件一致，字典放在 locales/*.json 并在构建时打包。
// 占位符统一写作 {{key}}；缺失键回退简体中文，避免出现 undefined。
import zhCN from "../locales/zh-CN.json" with { type: "json" };
import zhTW from "../locales/zh-TW.json" with { type: "json" };
import en from "../locales/en.json" with { type: "json" };

const MESSAGES = {
  "zh-CN": zhCN,
  "zh-TW": zhTW,
  en,
};

function normalizeLocale(locale) {
  const value = String(locale || "").replace("_", "-").trim();
  if (!value) return "zh-CN";
  if (/^zh[-_]?(tw|hk|mo)/i.test(value)) return "zh-TW";
  if (/^zh/i.test(value)) return "zh-CN";
  if (/^en/i.test(value)) return "en";
  return "en";
}

function interpolate(text, params) {
  if (!params) return String(text);
  return String(text).replace(/\{\{(\w+)\}\}/g, (match, key) =>
    Object.prototype.hasOwnProperty.call(params, key) ? String(params[key]) : match,
  );
}

export function createT(readLocale) {
  return function t(key, params) {
    const locale = normalizeLocale(typeof readLocale === "function" ? readLocale() : readLocale);
    const table = MESSAGES[locale] || MESSAGES["zh-CN"];
    const text = table[key] ?? MESSAGES["zh-CN"][key] ?? key;
    return interpolate(text, params);
  };
}

/** 时长单位后缀：界面把 t 传进来，避免 format.js 反向依赖 i18n。 */
export function durationSuffixes(t) {
  return {
    day: t("duration.day"),
    hour: t("duration.hour"),
    minute: t("duration.minute"),
    second: t("duration.second"),
  };
}
