// GM_* 持久化：设置、access token 与最近一次成功快照。
// 存储损坏时把原始值备份到 `<key>:corrupt` 并回退默认值，避免脚本启动失败。

import {
  ALERT_LEVELS,
  BAR_MODES,
  DEFAULT_SETTINGS,
  MAX_REFRESH_SEC,
  MIN_REFRESH_SEC,
  STORAGE_KEYS,
} from "./constants.js";

function readRaw(key) {
  try {
    const raw = GM_getValue(key, "");
    if (raw === null || raw === undefined || raw === "") return null;
    return raw;
  } catch {
    return null;
  }
}

function readJson(key) {
  const raw = readRaw(key);
  if (raw === null) return null;
  if (typeof raw === "object") return raw;
  try {
    return JSON.parse(String(raw));
  } catch {
    try {
      GM_setValue(`${key}:corrupt`, JSON.stringify({ storedAt: Date.now(), raw }));
    } catch {
      // 备份失败不影响主流程。
    }
    return null;
  }
}

function writeJson(key, value) {
  try {
    GM_setValue(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

function clampRefresh(value) {
  const seconds = Math.round(Number(value));
  if (!Number.isFinite(seconds) || seconds <= 0) return DEFAULT_SETTINGS.refreshSec;
  return Math.min(MAX_REFRESH_SEC, Math.max(MIN_REFRESH_SEC, seconds));
}

// 档案名集合：去空、去首尾空格、去重，保持用户填写顺序。
function normalizeProfiles(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const result = [];
  for (const item of value) {
    const name = String(item || "").trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    result.push(name);
  }
  return result;
}

export function createStore() {
  return {
    readSettings() {
      const stored = readJson(STORAGE_KEYS.settings);
      const settings = stored && typeof stored === "object" ? stored : {};
      return {
        serverUrl: String(settings.serverUrl || DEFAULT_SETTINGS.serverUrl).trim() || DEFAULT_SETTINGS.serverUrl,
        refreshSec: clampRefresh(settings.refreshSec ?? DEFAULT_SETTINGS.refreshSec),
        autoRefresh:
          settings.autoRefresh === undefined ? DEFAULT_SETTINGS.autoRefresh : Boolean(settings.autoRefresh),
        alertLevel: ALERT_LEVELS.includes(settings.alertLevel) ? settings.alertLevel : DEFAULT_SETTINGS.alertLevel,
        barMode: BAR_MODES.includes(settings.barMode) ? settings.barMode : DEFAULT_SETTINGS.barMode,
        usageProfiles: normalizeProfiles(settings.usageProfiles),
      };
    },
    writeSettings(patch) {
      const current = this.readSettings();
      const next = {
        serverUrl:
          patch && patch.serverUrl !== undefined
            ? String(patch.serverUrl || DEFAULT_SETTINGS.serverUrl).trim() || DEFAULT_SETTINGS.serverUrl
            : current.serverUrl,
        refreshSec:
          patch && patch.refreshSec !== undefined ? clampRefresh(patch.refreshSec) : current.refreshSec,
        autoRefresh:
          patch && patch.autoRefresh !== undefined ? Boolean(patch.autoRefresh) : current.autoRefresh,
        alertLevel:
          patch && ALERT_LEVELS.includes(patch.alertLevel) ? patch.alertLevel : current.alertLevel,
        barMode: patch && BAR_MODES.includes(patch.barMode) ? patch.barMode : current.barMode,
        usageProfiles:
          patch && patch.usageProfiles !== undefined
            ? normalizeProfiles(patch.usageProfiles)
            : current.usageProfiles,
      };
      writeJson(STORAGE_KEYS.settings, next);
      return next;
    },
    readToken() {
      const raw = readRaw(STORAGE_KEYS.token);
      return raw === null ? "" : String(raw).trim();
    },
    writeToken(token) {
      try {
        GM_setValue(STORAGE_KEYS.token, String(token || "").trim());
        return true;
      } catch {
        return false;
      }
    },
    clearToken() {
      try {
        if (typeof GM_deleteValue === "function") GM_deleteValue(STORAGE_KEYS.token);
        else GM_setValue(STORAGE_KEYS.token, "");
        return true;
      } catch {
        return false;
      }
    },
    readPinned() {
      return readRaw(STORAGE_KEYS.pinned) === "1";
    },
    writePinned(pinned) {
      try {
        GM_setValue(STORAGE_KEYS.pinned, pinned ? "1" : "");
        return true;
      } catch {
        return false;
      }
    },
    readCache() {
      const cached = readJson(STORAGE_KEYS.cache);
      if (!cached || typeof cached !== "object" || !cached.snapshot) return null;
      return cached;
    },
    writeCache(snapshot) {
      return writeJson(STORAGE_KEYS.cache, { savedAt: Date.now(), snapshot });
    },
    clearCache() {
      try {
        if (typeof GM_deleteValue === "function") GM_deleteValue(STORAGE_KEYS.cache);
        else GM_setValue(STORAGE_KEYS.cache, "");
      } catch {
        // 缓存清理失败不影响主流程。
      }
    },
    // 采样历史：结构非法时回退空表，避免旧版本或损坏数据影响预测。
    readHistory() {
      const stored = readJson(STORAGE_KEYS.history);
      if (!stored || typeof stored !== "object" || !stored.windows || typeof stored.windows !== "object") {
        return { updatedAt: 0, windows: {} };
      }
      return stored;
    },
    writeHistory(history) {
      return writeJson(STORAGE_KEYS.history, history);
    },
    clearHistory() {
      try {
        if (typeof GM_deleteValue === "function") GM_deleteValue(STORAGE_KEYS.history);
        else GM_setValue(STORAGE_KEYS.history, "");
      } catch {
        // 历史清理失败不影响主流程。
      }
    },
    // 低余量提醒记录：结构形如 { [windowKey]: { start, level } }。
    readAlerts() {
      const stored = readJson(STORAGE_KEYS.alerts);
      if (!stored || typeof stored !== "object") return {};
      return stored;
    },
    writeAlerts(alerts) {
      return writeJson(STORAGE_KEYS.alerts, alerts && typeof alerts === "object" ? alerts : {});
    },
    clearAlerts() {
      try {
        if (typeof GM_deleteValue === "function") GM_deleteValue(STORAGE_KEYS.alerts);
        else GM_setValue(STORAGE_KEYS.alerts, "");
      } catch {
        // 提醒记录清理失败不影响主流程。
      }
    },
  };
}
