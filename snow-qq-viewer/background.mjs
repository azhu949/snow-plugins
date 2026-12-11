// 常驻后台模块：读取本机 QQ 数据库副本并解密，向面板提供只读 HTTP 接口。
// 运行在 Electron 主进程，拥有 Node 全权限；只监听 127.0.0.1。
// build-tag: 2026-12-03-paged-query
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { access, mkdir, readdir, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { platform as nodePlatform } from "node:process";

const HOST = "127.0.0.1";
const PORT_FIRST = 37301;
const PORT_LAST = 37310;
const CHANNEL_HEADER = "x-snow-qq-channel";
const CHANNEL_HEADER_VALUE = "panel-rpc-v1";
const CHANNEL_TOKEN_HEADER = "x-snow-qq-token";
const CHANNEL_ENDPOINT_STORAGE_KEY = "channelEndpoint";
const SETTINGS_STORAGE_KEY = "settings";
const KEY_SECRET_NAME = "db-key";
const SYNC_TIMEOUT_MS = 180000;
// [修复]: 单会话同步最多翻 10 批、每批重启一次 sqlcipher，180s 容易被 taskkill 强杀；
// 仅单会话同步放宽到 5 分钟，全量同步保持原预算。
const CONVERSATION_SYNC_TIMEOUT_MS = 300000;
// [修复]: 脚本内部等待（模块 120s + 断点 330s）与 lldb 超时都从同一预算派生，
// 后台只在内部超时后再留出清理时间，避免 240s 先 SIGKILL 导致 finally 不执行。
const KEY_WAIT_SECONDS = 450;
const KEY_LLDB_GRACE_SECONDS = 20;
const KEY_CLEANUP_GRACE_SECONDS = 30;
const KEY_SCRIPT_TIMEOUT_SECONDS = KEY_WAIT_SECONDS + KEY_LLDB_GRACE_SECONDS;
const KEY_TIMEOUT_MS = (KEY_SCRIPT_TIMEOUT_SECONDS + KEY_CLEANUP_GRACE_SECONDS) * 1000;
const POLL_INTERVAL_MS = 8000;
// [修复]: 自动同步改为"数据库静置 + 最小间隔"双重门限。此前每 8s 只要 nt_msg.db
// 的 mtime 变化就触发同步，而单次同步会把 1GB 级主库与 WAL 整份复制到插件数据目录，
// 持续聊天时几乎背靠背全量写盘。手动同步与启动同步不受这两个门限限制。
const AUTO_SYNC_QUIET_MS = 60000;
const AUTO_SYNC_MIN_INTERVAL_MS = 180000;
const MAX_BODY_BYTES = 64 * 1024;
// [修复]: 宿主 api.net.fetch 的响应体上限是 5MB（按原始字节计），而 /api/media 返回
// base64 JSON（体积约为原图的 1.33 倍）。按 3MB 原图限制，最终响应体约 4MB，留出安全余量。
const MAX_MEDIA_BYTES = 3 * 1024 * 1024;
const MAX_MEDIA_RESPONSE_BYTES = 4.5 * 1024 * 1024;
// [修复]: 单会话同步与全量同步共用同一个每会话上限，避免合并后缓存无限增长。
const MAX_MESSAGES_PER_CONVERSATION = 500;
const MEDIA_MIME = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
};

const moduleDir = (() => {
  try {
    return dirname(fileURLToPath(import.meta.url));
  } catch {
    return process.cwd();
  }
})();

const defaultSettings = () => ({ dbDir: "", account: "", autoSync: true });

const normalizeSettings = (value) => {
  const source = value && typeof value === "object" ? value : {};
  return {
    dbDir: typeof source.dbDir === "string" ? source.dbDir.trim() : "",
    account: typeof source.account === "string" ? source.account.trim() : String(source.account ?? "").trim(),
    autoSync: source.autoSync !== false,
  };
};

const resolveDataDir = (ctx) => {
  const installPath = typeof ctx.installPath === "string" ? ctx.installPath : "";
  const pluginsDir = installPath ? dirname(installPath) : "";
  const appDataDir =
    pluginsDir && basename(pluginsDir) === "plugins" ? dirname(pluginsDir) : join(homedir(), ".snowapp");
  const pluginId = typeof ctx.id === "string" && ctx.id ? ctx.id : "com.snow.qq-viewer";
  return join(appDataDir, "plugin-data", pluginId);
};

const fileExists = async (path) => {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
};

const json = (value) => JSON.stringify(value ?? null);

// [macOS 支持]: Windows 检查 bundled sqlcipher.exe 是否存在；macOS 是用户用 brew
// 安装的命令。宿主为 GUI 进程，PATH 往往不含 /opt/homebrew/bin，因此显式尝试常见
// 路径，并对结果做 30s 缓存，避免状态轮询反复探测。
const SQLCIPHER_CANDIDATES = [
  "/opt/homebrew/bin/sqlcipher",
  "/usr/local/bin/sqlcipher",
  "/opt/local/bin/sqlcipher",
];
const SQLCIPHER_PROBE_TTL_MS = 30000;
let sqlcipherProbe = { at: 0, path: "" };

const resolveSqlcipherPath = async () => {
  if (nodePlatform !== "darwin") return "";
  const now = Date.now();
  if (now - sqlcipherProbe.at < SQLCIPHER_PROBE_TTL_MS) return sqlcipherProbe.path;
  const candidates = [];
  const envValue = String(process.env.SQLCIPHER || "").trim();
  if (envValue) candidates.push(envValue);
  for (const dir of String(process.env.PATH || "").split(":")) {
    if (dir) candidates.push(join(dir, "sqlcipher"));
  }
  candidates.push(...SQLCIPHER_CANDIDATES);
  let found = "";
  for (const candidate of candidates) {
    if (await fileExists(candidate)) {
      found = candidate;
      break;
    }
  }
  sqlcipherProbe = { at: now, path: found };
  return found;
};

const checkSqlcipherReady = async (sqlcipherPath) => {
  if (nodePlatform === "darwin") return Boolean(await resolveSqlcipherPath());
  return fileExists(sqlcipherPath);
};

const sendJson = (res, status, payload) => {
  const body = json(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
};

const sendError = (res, status, code, message) =>
  sendJson(res, status, { ok: false, error: { code, message } });

const readBody = (req) =>
  new Promise((resolve, reject) => {
    let size = 0;
    const parts = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("请求体过大"));
        req.destroy();
        return;
      }
      parts.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(parts).toString("utf8")));
    req.on("error", reject);
  });

const safeEqual = (left, right) => {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  if (a.length !== b.length) return false;
  try {
    return createHash("sha256").update(a).digest().equals(createHash("sha256").update(b).digest());
  } catch {
    return false;
  }
};

// [修复]: 结束子进程时按进程树处理。Windows 用 taskkill /T /F；
// POSIX（macOS）子进程可能再派生 QQ/sqlcipher，用 setpgid 建进程组后整组结束。
const killProcessTree = (proc) => {
  if (!proc) return;
  try {
    if (proc.pid && nodePlatform !== "win32") {
      try {
        process.kill(-proc.pid, "SIGKILL");
        return;
      } catch {
        // 进程组可能已解散，退回结束直接子进程。
      }
    }
    if (proc.pid && nodePlatform === "win32") {
      const killer = spawn("taskkill", ["/PID", String(proc.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
      killer.on("error", () => {
        try {
          proc.kill();
        } catch {
          // 进程可能已退出。
        }
      });
      return;
    }
    proc.kill();
  } catch {
    // 进程可能已退出。
  }
};

// [修复]: spawn 失败只有 "spawn python ENOENT" 这类英文，这里转成可执行的中文指引。
const describeSpawnError = (error, command) => {
  const code = String(error?.code || "");
  const name = String(command || "python");
  const messages = {
    ENOENT: `未检测到 Python 3：系统找不到命令「${name}」。请安装 Python 3 并勾选加入 PATH，或用环境变量 QQ_VIEW_PYTHON 指定 python${nodePlatform === "win32" ? "" : "3"} 的完整路径。`,
    EACCES: `无法运行「${name}」：权限被拒绝。请检查安全软件是否拦截，或用环境变量 QQ_VIEW_PYTHON 指定可执行的 Python 3。`,
    EPERM: `无法运行「${name}」：操作不被允许。请检查安全软件是否拦截，或用环境变量 QQ_VIEW_PYTHON 指定可执行的 Python 3。`,
  };
  const wrapped = new Error(messages[code] || String(error?.message || error));
  wrapped.code = code || error?.code;
  wrapped.cause = error;
  return wrapped;
};

const runProcess = (command, args, { env = {}, timeoutMs = SYNC_TIMEOUT_MS, signal, onSpawn } = {}) =>
  new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, {
        cwd: moduleDir,
        windowsHide: true,
        detached: nodePlatform !== "win32",
        env: { ...process.env, ...env },
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      reject(error);
      return;
    }
    onSpawn?.(child);
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (error, code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        signal?.removeEventListener?.("abort", onAbort);
      } catch {
        // 忽略清理失败。
      }
      if (error) reject(error);
      else resolve({ code, stdout, stderr });
    };
    const onAbort = () => {
      killProcessTree(child);
      finish(new Error("操作已取消"));
    };
    const timer = setTimeout(() => {
      killProcessTree(child);
      finish(new Error("操作超时"));
    }, timeoutMs);
    signal?.addEventListener?.("abort", onAbort, { once: true });
    child.stdout.on("data", (chunk) => {
      if (stdout.length < 1024 * 1024) stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < 1024 * 1024) stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => finish(describeSpawnError(error, command)));
    child.on("close", (code) => finish(null, code));
  });

const parseLastJsonLine = (text) => {
  const lines = String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      return JSON.parse(lines[index]);
    } catch {
      // 继续向上找。
    }
  }
  return null;
};

const defaultDbRoots = () => {
  const home = homedir();
  // [macOS 支持]: QQ NT 的数据固定在 ~/Library/Application Support/QQ 下，
  // 账号目录是 nt_qq_<hash>，与 Windows 的 Tencent Files 布局完全不同。
  if (nodePlatform === "darwin") {
    return [join(home, "Library", "Application Support", "QQ")];
  }
  const roots = [
    join(home, "Documents", "Tencent Files"),
    join(process.env.PUBLIC || "C:\\Users\\Public", "Documents", "Tencent Files"),
  ];
  for (const drive of ("C:", "D:", "E:", "F:")) {
    roots.push(join(`${drive}/`, "Program Files", "Tencent", "QQNT", "file", "Tencent Files"));
    roots.push(join(`${drive}/`, "soft", "tencent", "QQ", "file", "Tencent Files"));
    roots.push(join(`${drive}/`, "Tencent", "QQ", "file", "Tencent Files"));
  }
  return roots;
};

const collectDbDirs = async (root, account) => {
  if (!root) return [];
  const found = [];
  if (account) {
    found.push(join(root, account, "nt_qq", "nt_db"), join(root, account, "nt_db"));
  }
  found.push(join(root, "nt_qq", "nt_db"), join(root, "nt_db"));
  try {
    const entries = await readdir(root, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      found.push(join(root, entry.name, "nt_qq", "nt_db"), join(root, entry.name, "nt_db"));
    }
  } catch {
    // 目录不存在或不可读。
  }
  return found;
};

/**
 * 选 nt_msg.db 最新的目录：同一个账号可能同时在 Documents 与安装目录下留有旧库，
 * 只按固定顺序取第一个会抓到 2024 年的历史副本。
 */
const guessDbDir = async (settings) => {
  const candidates = [];
  const seen = new Set();
  const add = (dir) => {
    if (!dir || seen.has(dir)) return;
    seen.add(dir);
    candidates.push(dir);
  };
  for (const dir of await collectDbDirs(settings.dbDir || "", settings.account)) add(dir);
  for (const root of defaultDbRoots()) {
    for (const dir of await collectDbDirs(root, settings.account)) add(dir);
  }
  let best = "";
  let bestMtime = -1;
  for (const dir of candidates) {
    try {
      const info = await stat(join(dir, "nt_msg.db"));
      if (info.isFile() && info.mtimeMs > bestMtime) {
        bestMtime = info.mtimeMs;
        best = dir;
      }
    } catch {
      // 该候选没有数据库。
    }
  }
  return best;
};

export async function start(ctx) {
  const tag = (text) => {
    try {
      ctx.log(`[qq-viewer] ${text}`);
    } catch {
      // 日志失败不影响主流程。
    }
  };

  const dataDir = resolveDataDir(ctx);
  await mkdir(dataDir, { recursive: true });
  // [修复]: 上次同步若被 180s 超时 taskkill /F 强杀，Python 的 finally 不会执行，
  // 这里在启动时回收残留的整库副本目录；10 分钟门限避免误删其他实例正在使用的目录。
  for (const name of ["work", "conv-sync"]) {
    const staleDir = join(dataDir, name);
    try {
      const info = await stat(staleDir);
      if (Date.now() - info.mtimeMs < 10 * 60 * 1000) continue;
      await rm(staleDir, { recursive: true, force: true });
    } catch {
      // 不存在、被占用或权限不足都跳过。
    }
  }
  const viewPath = join(dataDir, "qq_view.json");
  const settingsPath = join(dataDir, "settings-backup.json");
  const keySummaryDir = join(dataDir, "key-export");
  // [修复]: 上次提取被强杀时 lldb 中间文件会留在 key-export，同样按 10 分钟门限回收。
  for (const name of ["macos_key.json", "lldb_hook.py", "lldb-key.log"]) {
    const staleFile = join(keySummaryDir, name);
    try {
      const info = await stat(staleFile);
      if (Date.now() - info.mtimeMs < 10 * 60 * 1000) continue;
      await unlink(staleFile);
    } catch {
      // 不存在、被占用或权限不足都跳过。
    }
  }
  const syncScript = join(ctx.installPath || moduleDir, "sidecar", "sync.py");
  // [macOS 支持]: 密钥提取脚本按平台选择。Windows 走 Win32 调试器，
  // macOS 走 lldb + Mach-O 静态分析（Apple Silicon）。
  const keyScript =
    nodePlatform === "darwin"
      ? join(ctx.installPath || moduleDir, "sidecar", "qqnt_macos_export.py")
      : join(ctx.installPath || moduleDir, "sidecar", "qqnt_windows_export.py");
  // [macOS 支持]: Windows 用插件自带的 sqlcipher.exe；macOS 用探测到的绝对路径
  // （brew 目录通常不在 GUI 进程 PATH 中），探测不到时退回命令名交给 sync.py 再解析。
  const sqlcipherPath =
    nodePlatform === "darwin" ? "" : join(ctx.installPath || moduleDir, "sidecar", "sqlcipher", "sqlcipher.exe");
  const sqlcipherArg = async () =>
    nodePlatform === "darwin" ? (await resolveSqlcipherPath()) || "sqlcipher" : sqlcipherPath;
  // [macOS 支持]: macOS 的 python 命令是 python3。
  const pythonCommand = () => process.env.QQ_VIEW_PYTHON || (nodePlatform === "win32" ? "python" : "python3");

  let settings = defaultSettings();
  try {
    const saved = await ctx.storage.getJson(SETTINGS_STORAGE_KEY, null);
    settings = normalizeSettings(saved);
  } catch (error) {
    tag(`读取设置失败：${error?.message || error}`);
  }
  if (!settings.dbDir && (await fileExists(settingsPath))) {
    try {
      settings = normalizeSettings(JSON.parse(await readFile(settingsPath, "utf8")));
    } catch {
      // 备份不可读时保持默认值。
    }
  }

  let view = null;
  try {
    if (await fileExists(viewPath)) view = JSON.parse(await readFile(viewPath, "utf8"));
  } catch (error) {
    tag(`读取缓存失败：${error?.message || error}`);
  }

  let state = "idle";
  let lastError = "";
  // [修复]: 密钥提取失败原因单独记录，避免与同步失败共用 lastError 而互相覆盖；
  // 无密钥时 /api/status 的 state 仍是 no-key，面板靠这两个字段区分「从未提取」与「提取失败」。
  let lastKeyError = "";
  let lastKeyErrorAt = "";
  // [修复]: 缓存由最近一次成功同步原子写出，generatedAt 即上次同步时间；启动时据此回填，
  // 避免关闭自动同步或无密钥时副标题恒显示「尚未同步」。旧缓存缺失或值不可解析时保持留空。
  let lastSyncAt =
    typeof view?.generatedAt === "string" && !Number.isNaN(Date.parse(view.generatedAt))
      ? view.generatedAt
      : "";
  let sourceMtime = 0;
  let syncing = false;
  let extracting = false;
  // [修复]: 同步与提取可能先后启动，单个 child 变量会被覆盖、先结束的任务还会把它置空，
  // 停止插件时只能结束其中一个进程树。这里用集合登记所有活跃子进程。
  const children = new Set();
  const trackChild = (proc) => {
    children.add(proc);
    const drop = () => children.delete(proc);
    proc.once("close", drop);
    proc.once("error", drop);
  };
  // [修复]: 同步与密钥提取共用一把锁，且「判空 + 置位」在调用方首个 await 之前同步完成。
  const busyError = () => (extracting ? "密钥提取正在进行" : "同步正在进行");
  const claimSync = ({ allowDuringExtract = false } = {}) => {
    if (syncing) return false;
    if (extracting && !allowDuringExtract) return false;
    syncing = true;
    return true;
  };
  const claimExtract = () => {
    if (syncing || extracting) return false;
    extracting = true;
    return true;
  };
  // [修复]: 单会话同步改为后台任务后，面板通过 /api/status 读取最近一次结果。
  let lastConversationSync = null;
  // [修复]: 自动同步的静置/间隔状态。pendingMtimeChange 表示源库已变化但还没同步，
  // 任何一次成功的全量同步都会清掉它，避免紧接着再复制一次整库。
  let pendingMtimeChange = false;
  let lastMtimeChangeAt = 0;
  let lastAutoSyncAt = 0;

  const persistSettings = async (next) => {
    settings = normalizeSettings(next);
    try {
      await ctx.storage.setJson(SETTINGS_STORAGE_KEY, settings);
    } catch (error) {
      tag(`保存设置失败：${error?.message || error}`);
    }
    try {
      await writeFile(settingsPath, JSON.stringify(settings), "utf8");
    } catch {
      // 备份失败不影响主流程。
    }
  };

  const readKey = async () => {
    try {
      const value = await ctx.secrets.get(KEY_SECRET_NAME);
      // [macOS 支持]: key 长度随平台/版本而异，不再假设 16 字节；
      // 是否真的可用由 SQLCipher 解密结果决定。
      return typeof value === "string" && value.trim() ? value : "";
    } catch (error) {
      tag(`读取密钥失败：${error?.message || error}`);
      return "";
    }
  };

  // [macOS 支持]: 手动密钥兜底入口。接受 8-128 个可打印 ASCII（不含空格），
  // 平台/版本的 key 长度不一致，是否可用由 SQLCipher 解密结果决定。
  const isManualKeyValue = (value) =>
    typeof value === "string" && /^[\x21-\x7e]{8,128}$/.test(value);

  // [修复]: 先用候选密钥试解密当前库，成功后才写入 ctx.secrets，避免误粘贴覆盖可用密钥。
  const verifyManualKey = async (value, dbDir) => {
    const result = await runProcess(
      pythonCommand(),
      [
        syncScript,
        "--verify-key",
        "--outdir",
        keySummaryDir,
        "--db-dir",
        dbDir,
        "--sqlcipher",
        await sqlcipherArg(),
      ],
      {
        env: { QQ_VIEW_KEY: value },
        timeoutMs: 30000,
        signal: ctx.signal,
        onSpawn: trackChild,
      }
    );
    const payload = parseLastJsonLine(result.stdout);
    if (result.code === 0 && payload?.ok) return { ok: true };
    return { ok: false, error: payload?.error || result.stderr.trim() || "密钥验证失败" };
  };

  const saveManualKey = async (body) => {
    const value = typeof body?.key === "string" ? body.key.trim() : "";
    if (!isManualKeyValue(value)) {
      return { ok: false, error: { code: "MANUAL_KEY_INVALID", message: "密钥应为 8-128 个可打印字符（不含空格）" } };
    }
    const dbDir = await guessDbDir(settings);
    if (!dbDir) {
      return { ok: false, error: { code: "DB_MISSING", message: "未找到 nt_msg.db，请先填写 QQ 数据目录" } };
    }
    const verified = await verifyManualKey(value, dbDir);
    if (!verified.ok) {
      return {
        ok: false,
        error: { code: "MANUAL_KEY_REJECTED", message: `密钥无法解密当前数据库，已保留原密钥：${verified.error}` },
      };
    }
    try {
      await ctx.secrets.set(KEY_SECRET_NAME, value);
    } catch (error) {
      return { ok: false, error: { code: "MANUAL_KEY_SAVE_FAILED", message: `保存密钥失败：${error?.message || error}` } };
    }
    tag("已保存手动密钥，开始同步");
    // [修复]: 保存成功立即返回，同步交给后台任务，面板改为轮询 /api/status。
    const started = await startSync();
    return { ok: true, saved: true, started: started?.ok === true, syncError: started?.ok ? "" : started?.error };
  };

  const statusPayload = async () => {
    const key = await readKey();
    const dbDir = view?.dbDir || settings.dbDir || "";
    return {
      ok: true,
      state: syncing ? "syncing" : extracting ? "extracting" : !key ? "no-key" : lastError ? "error" : "ready",
      keyPresent: Boolean(key),
      account: settings.account,
      dbDir,
      autoSync: settings.autoSync,
      lastSync: lastSyncAt,
      lastError,
      keyError: lastKeyError,
      keyErrorAt: lastKeyErrorAt,
      stats: view?.stats ?? null,
      generatedAt: view?.generatedAt ?? null,
      lastConversationSync,
      scriptReady: await fileExists(syncScript),
      sqlcipherReady: await checkSqlcipherReady(sqlcipherPath),
      pythonHint: pythonCommand(),
      // [macOS 支持]: 面板据此显示对应的前置条件提示（brew / SIP）。
      platform: nodePlatform,
    };
  };

  // [修复]: QQ NT 使用 WAL，聊天写入先落 nt_msg.db-wal，主库 mtime 往往只在 checkpoint 时变化。
  // 只比较主库会让自动同步长期不触发，因此按「主库 + WAL」取最大 mtime 作为源时间线。
  const sourceFileMtime = async (filePath) => {
    try {
      const info = await stat(filePath);
      return info.isFile() ? info.mtimeMs : 0;
    } catch {
      return 0;
    }
  };

  const refreshSourceMtime = async () => {
    const dbDir = view?.dbDir || settings.dbDir || "";
    if (!dbDir) return 0;
    const values = await Promise.all([
      sourceFileMtime(join(dbDir, "nt_msg.db")),
      sourceFileMtime(join(dbDir, "nt_msg.db-wal")),
    ]);
    return Math.max(...values);
  };

  const syncInner = async ({ force = false } = {}) => {
    const key = await readKey();
    if (!key) {
      lastError = "还没有数据库密钥，请先提取";
      state = "no-key";
      return { ok: false, error: lastError };
    }
    if (!(await fileExists(syncScript))) {
      lastError = `同步脚本不存在: ${syncScript}`;
      return { ok: false, error: lastError };
    }
    const dbDir = await guessDbDir(settings);
    if (!dbDir) {
      lastError = "未找到 nt_msg.db，请在设置里填写 QQ 数据目录";
      state = "error";
      return { ok: false, error: lastError };
    }
    if (!settings.dbDir) {
      await persistSettings({ ...settings, dbDir });
    }
    state = "syncing";
    lastError = "";
    try {
      const args = [
        syncScript,
        "--outdir",
        dataDir,
        // [临时诊断]: 全量同步的 --outdir 已是持久目录，显式写出便于统一。
        "--debug-out",
        dataDir,
        "--account",
        settings.account,
        "--db-dir",
        dbDir,
        "--sqlcipher",
        await sqlcipherArg(),
      ];
      const python = pythonCommand();
      const result = await runProcess(python, args, {
        env: { QQ_VIEW_KEY: key },
        timeoutMs: SYNC_TIMEOUT_MS,
        signal: ctx.signal,
        onSpawn: trackChild,
      });
      const payload = parseLastJsonLine(result.stdout);
      // [临时诊断]: 把 sidecar 原始输出留在插件数据目录，失败时能直接看到 stderr。
      await writeFile(
        join(dataDir, "sync-last.log"),
        JSON.stringify(
          {
            at: new Date().toISOString(),
            code: result.code,
            stdout: result.stdout.slice(-8000),
            stderr: result.stderr.slice(-8000),
          },
          null,
          2
        ),
        "utf8"
      ).catch(() => {});
      if (!payload?.ok) {
        lastError = payload?.error || result.stderr.trim() || `同步脚本退出码 ${result.code}`;
        state = "error";
        return { ok: false, error: lastError };
      }
      view = JSON.parse(await readFile(viewPath, "utf8"));
      const baselineMtime = sourceMtime;
      sourceMtime = await refreshSourceMtime();
      // [修复]: 同步期间源库仍可能有写入（WAL 场景更常见），本次新建的基线不算「已同步」，
      // 需要重新置位 pending，由静置 + 最小间隔门限决定下一次同步。
      pendingMtimeChange = sourceMtime > baselineMtime;
      if (pendingMtimeChange) lastMtimeChangeAt = Date.now();
      lastAutoSyncAt = Date.now();
      lastSyncAt = new Date().toISOString();
      state = "ready";
      tag(`同步完成：${view?.stats?.conversations ?? 0} 个会话，${view?.stats?.messages ?? 0} 条消息`);
      return { ok: true, stats: view.stats };
    } catch (error) {
      lastError = String(error?.message || error);
      state = "error";
      tag(`同步失败：${lastError}`);
      return { ok: false, error: lastError };
    }
  };

  const doSync = async (options = {}) => {
    const { allowDuringExtract = false, ...rest } = options;
    if (!claimSync({ allowDuringExtract })) return { ok: false, error: busyError() };
    try {
      return await syncInner(rest);
    } finally {
      syncing = false;
    }
  };

  const extractKeyInner = async ({ account } = {}) => {
    if (!(await fileExists(keyScript))) {
      lastError = `取密钥脚本不存在: ${keyScript}`;
      lastKeyError = lastError;
      lastKeyErrorAt = new Date().toISOString();
      return { ok: false, error: lastError };
    }
    const targetAccount = String(account || settings.account || "").trim();
    // [macOS 支持]: macOS 的账号目录是 nt_qq_<hash>，账号只用于日志，不再强制要求。
    if (!targetAccount && nodePlatform !== "darwin") {
      lastError = "请先在设置里填写 QQ 号";
      lastKeyError = lastError;
      lastKeyErrorAt = new Date().toISOString();
      return { ok: false, error: lastError };
    }
    state = "extracting";
    lastError = "";
    const summaryPath = join(keySummaryDir, "windows_qq_key_summary.json");
    try {
      await mkdir(keySummaryDir, { recursive: true });
      try {
        await unlink(summaryPath);
      } catch {
        // 旧摘要不存在。
      }
      const python = pythonCommand();
      const result = await runProcess(
        python,
        [
          keyScript,
          "--kill-qq-first",
          "--account",
          targetAccount,
          "--outdir",
          keySummaryDir,
          "--no-copy-db",
          "--no-decrypt",
          "--no-extract",
          "--keep-qq-after-key",
          // [修复]: 只在 macOS 传预算，Windows 脚本保持自己的 180s 默认值。
          ...(nodePlatform === "darwin" ? ["--timeout", String(KEY_SCRIPT_TIMEOUT_SECONDS)] : []),
        ],
        {
          timeoutMs: KEY_TIMEOUT_MS,
          signal: ctx.signal,
          onSpawn: trackChild,
        }
      );
      // [修复]: 密钥只经 sidecar 的 stdout 单次传出；摘要文件不再承载明文密钥。
      const payload = parseLastJsonLine(result.stdout);
      const key = typeof payload?.key === "string" ? payload.key : "";
      // [macOS 支持]: key 长度随平台/版本而异，这里只做形态校验；
      // 真实可用性由随后的 SQLCipher 解密结果验证。
      if (!key || key.length < 8 || key.length > 128) {
        lastError = payload?.error || "没有从 QQ 进程中捕获到数据库密钥";
        lastKeyError = lastError;
        lastKeyErrorAt = new Date().toISOString();
        state = "error";
        return { ok: false, error: lastError };
      }
      await ctx.secrets.set(KEY_SECRET_NAME, key);
      if (!settings.account) await persistSettings({ ...settings, account: targetAccount });
      tag("已捕获数据库密钥并写入加密存储");
      const syncResult = await doSync({ force: true, allowDuringExtract: true });
      return syncResult.ok ? { ok: true } : syncResult;
    } catch (error) {
      lastError = String(error?.message || error);
      lastKeyError = lastError;
      lastKeyErrorAt = new Date().toISOString();
      state = "error";
      tag(`提取密钥失败：${lastError}`);
      return { ok: false, error: lastError };
    } finally {
      // [修复]: 成功、失败与异常路径都删除摘要文件与 lldb 中间产物，避免密钥残留。
      await Promise.all(
        ["windows_qq_key_summary.json", "macos_key.json", "lldb_hook.py", "lldb-key.log"].map((name) =>
          unlink(join(keySummaryDir, name)).catch(() => {})
        )
      );
    }
  };

  const doExtractKey = async (options = {}) => {
    if (!claimExtract()) return { ok: false, error: busyError() };
    // [修复]: 新一轮提取开始时清掉上一轮失败原因，成功后再写入新的结果。
    lastKeyError = "";
    lastKeyErrorAt = "";
    try {
      return await extractKeyInner(options);
    } finally {
      extracting = false;
    }
  };

  const startSync = async () => {
    if (!claimSync()) return { ok: false, error: busyError() };
    let handedOff = false;
    try {
      if (!(await readKey())) {
        lastError = "还没有数据库密钥，请先提取";
        state = "no-key";
        return { ok: false, error: lastError };
      }
      handedOff = true;
      void syncInner({ force: true })
        .catch(() => null)
        .finally(() => {
          syncing = false;
        });
      return { ok: true, started: true };
    } finally {
      if (!handedOff) syncing = false;
    }
  };

  const recomputeStats = () => {
    if (!view) return;
    const byConversation = view.messages && typeof view.messages === "object" ? view.messages : {};
    let total = 0;
    let textTotal = 0;
    for (const items of Object.values(byConversation)) {
      if (!Array.isArray(items)) continue;
      total += items.length;
      for (const item of items) if (item?.kind === "text") textTotal += 1;
    }
    view.stats = {
      ...(view.stats || {}),
      conversations: Array.isArray(view.conversations) ? view.conversations.length : 0,
      messages: total,
      textMessages: textTotal,
    };
  };

  const sortConversations = () => {
    if (!view || !Array.isArray(view.conversations)) return;
    view.conversations = [...view.conversations].sort(
      (left, right) =>
        (Number(right?.lastTime) || 0) - (Number(left?.lastTime) || 0) ||
        (Number(right?.messageCount) || 0) - (Number(left?.messageCount) || 0)
    );
  };

  // [修复]: 单会话同步只拿得到样本窗口内的消息，写回时必须与已有缓存按消息 id 合并，
  // 用本次解析的副本覆盖同 id 旧数据，绝不让空数组或残片子集冲掉历史记录。
  const mergeConversationMessages = (existing, incoming) => {
    const merged = [];
    const indexById = new Map();
    for (const item of Array.isArray(existing) ? existing : []) {
      if (!item || typeof item !== "object") continue;
      const id = item.id ? String(item.id) : "";
      if (id && indexById.has(id)) continue;
      if (id) indexById.set(id, merged.length);
      merged.push(item);
    }
    for (const item of Array.isArray(incoming) ? incoming : []) {
      if (!item || typeof item !== "object") continue;
      const id = item.id ? String(item.id) : "";
      if (id && indexById.has(id)) {
        merged[indexById.get(id)] = item;
        continue;
      }
      if (id) indexById.set(id, merged.length);
      merged.push(item);
    }
    merged.sort(
      (left, right) =>
        (Number(left?.ts) || 0) - (Number(right?.ts) || 0) ||
        String(left?.id || "").localeCompare(String(right?.id || ""))
    );
    return merged;
  };

  const syncConversationInner = async (conversationId) => {
    if (!view) return { ok: false, error: "请先执行一次全量同步" };
    const convId = String(conversationId || "").trim();
    if (!convId) return { ok: false, error: "缺少 conversationId" };
    const key = await readKey();
    if (!key) {
      lastError = "还没有数据库密钥，请先提取";
      state = "no-key";
      return { ok: false, error: lastError };
    }
    if (!(await fileExists(syncScript))) {
      lastError = `同步脚本不存在: ${syncScript}`;
      return { ok: false, error: lastError };
    }
    const dbDir = await guessDbDir(settings);
    if (!dbDir) {
      lastError = "未找到 nt_msg.db，请在设置里填写 QQ 数据目录";
      state = "error";
      return { ok: false, error: lastError };
    }
    const tempDir = join(dataDir, "conv-sync");
    state = "syncing";
    lastError = "";
    try {
      await rm(tempDir, { recursive: true, force: true });
      await mkdir(tempDir, { recursive: true });
      const args = [
        syncScript,
        "--outdir",
        tempDir,
        // [临时诊断]: tempDir 同步结束会整目录删除，诊断必须写到持久目录 dataDir。
        "--debug-out",
        dataDir,
        "--account",
        settings.account,
        "--db-dir",
        dbDir,
        "--sqlcipher",
        await sqlcipherArg(),
        "--conversation",
        convId,
        "--max-messages",
        String(MAX_MESSAGES_PER_CONVERSATION),
        "--sample",
        "20000",
      ];
      const python = pythonCommand();
      const result = await runProcess(python, args, {
        env: { QQ_VIEW_KEY: key },
        timeoutMs: CONVERSATION_SYNC_TIMEOUT_MS,
        signal: ctx.signal,
        onSpawn: trackChild,
      });
      const payload = parseLastJsonLine(result.stdout);
      const scan = payload?.stats?.scan || null;
      if (!payload?.ok) {
        lastError = payload?.error || result.stderr.trim() || `同步脚本退出码 ${result.code}`;
        state = "error";
        return { ok: false, error: lastError };
      }
      const patch = JSON.parse(await readFile(join(tempDir, "qq_view.json"), "utf8"));
      const items = Array.isArray(patch?.messages?.[convId]) ? patch.messages[convId] : [];
      const existing = Array.isArray(view.messages?.[convId]) ? view.messages[convId] : [];
      if (!items.length) {
        // [修复]: 目标会话不在最近样本内时保留已缓存的历史消息，并明确告知本轮没有取到内容。
        state = "ready";
        lastConversationSync = {
          conversationId: convId,
          messages: existing.length,
          added: 0,
          empty: true,
          ok: true,
          // [修复]: 把扫描上限与截断事实回传面板，便于区分「真的没有消息」与「没扫到底」。
          truncated: Boolean(scan?.truncated),
          scanned: Number.isFinite(Number(scan?.scanned)) ? Number(scan.scanned) : null,
          at: new Date().toISOString(),
        };
        tag(`会话同步完成：${convId}，样本内没有消息，保留原有 ${existing.length} 条`);
        return {
          ok: true,
          conversationId: convId,
          messages: existing.length,
          added: 0,
          empty: true,
          stats: view.stats,
        };
      }
      const mergedAll = mergeConversationMessages(existing, items);
      // [修复]: 与全量同步的每会话上限保持一致；merge 已按 (ts, id) 升序，取尾部即最新 N 条。
      const merged =
        mergedAll.length > MAX_MESSAGES_PER_CONVERSATION
          ? mergedAll.slice(-MAX_MESSAGES_PER_CONVERSATION)
          : mergedAll;
      view.messages = view.messages && typeof view.messages === "object" ? view.messages : {};
      view.messages[convId] = merged;
      const patchMeta = Array.isArray(patch?.conversations)
        ? patch.conversations.find((item) => item.id === convId)
        : null;
      const currentMeta = Array.isArray(view.conversations)
        ? view.conversations.find((item) => item.id === convId)
        : null;
      const meta = patchMeta || currentMeta;
      if (meta) {
        meta.messageCount = merged.length;
        meta.lastTime = merged.length
          ? Number(merged[merged.length - 1]?.ts) || 0
          : Number(meta.lastTime) || 0;
        view.conversations = [...(view.conversations || []).filter((item) => item.id !== convId), meta];
      }
      sortConversations();
      recomputeStats();
      view.generatedAt = new Date().toISOString();
      await writeFile(viewPath, JSON.stringify(view), "utf8");
      lastSyncAt = new Date().toISOString();
      state = "ready";
      lastConversationSync = {
        conversationId: convId,
        messages: merged.length,
        added: items.length,
        empty: false,
        ok: true,
        at: new Date().toISOString(),
      };
      tag(`会话同步完成：${convId}，本次 ${items.length} 条，合计 ${merged.length} 条`);
      return {
        ok: true,
        conversationId: convId,
        messages: merged.length,
        added: items.length,
        stats: view.stats,
      };
    } catch (error) {
      lastError = String(error?.message || error);
      state = "error";
      lastConversationSync = {
        conversationId: convId,
        messages: 0,
        added: 0,
        empty: false,
        ok: false,
        error: lastError,
        at: new Date().toISOString(),
      };
      tag(`会话同步失败：${lastError}`);
      return { ok: false, error: lastError };
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  };

  const startSyncConversation = async (conversationId) => {
    if (!claimSync()) return { ok: false, error: busyError() };
    let handedOff = false;
    try {
      if (!view) return { ok: false, error: "请先执行一次全量同步" };
      const convId = String(conversationId || "").trim();
      if (!convId) return { ok: false, error: "缺少 conversationId" };
      const key = await readKey();
      if (!key) {
        lastError = "还没有数据库密钥，请先提取";
        state = "no-key";
        return { ok: false, error: lastError };
      }
      if (!(await fileExists(syncScript))) {
        lastError = `同步脚本不存在: ${syncScript}`;
        return { ok: false, error: lastError };
      }
      const dbDir = await guessDbDir(settings);
      if (!dbDir) {
        lastError = "未找到 nt_msg.db，请在设置里填写 QQ 数据目录";
        state = "error";
        return { ok: false, error: lastError };
      }
      // [修复]: 单会话同步可能超过宿主单次请求 120s 上限，改为后台任务立即返回，面板轮询状态。
      // 先置为同步中，避免面板首次轮询在任务真正开始前看到旧的 ready 状态而提前结束。
      state = "syncing";
      lastError = "";
      handedOff = true;
      void syncConversationInner(convId)
        .catch(() => null)
        .finally(() => {
          syncing = false;
        });
      return { ok: true, started: true, conversationId: convId };
    } finally {
      if (!handedOff) syncing = false;
    }
  };

  const startExtractKey = async () => {
    if (!claimExtract()) return { ok: false, error: busyError() };
    let handedOff = false;
    lastKeyError = "";
    lastKeyErrorAt = "";
    try {
      let account = settings.account;
      // [macOS 支持]: nt_qq_<hash> 目录名不是 QQ 号，不能拿它反推账号；
      // macOS 的提取脚本也不需要账号，因此这里跳过推断与强制校验。
      if (!account && nodePlatform !== "darwin") {
        const dbDir = await guessDbDir(settings);
        if (dbDir) {
          account = basename(dirname(dirname(dbDir)));
          if (account) await persistSettings({ ...settings, account, dbDir });
        }
      }
      if (!account && nodePlatform !== "darwin") {
        lastError = "请先在设置里填写 QQ 号";
        return { ok: false, error: lastError };
      }
      handedOff = true;
      void extractKeyInner({ account })
        .catch(() => null)
        .finally(() => {
          extracting = false;
        });
      return { ok: true, started: true };
    } finally {
      if (!handedOff) extracting = false;
    }
  };

  const getMessages = (conversationId, { q = "", limit = 200, before = 0 } = {}) => {
    const items = view?.messages?.[conversationId];
    if (!Array.isArray(items)) return { messages: [], hasMore: false };
    const keyword = String(q || "").trim().toLowerCase();
    let filtered = items;
    if (keyword) filtered = items.filter((item) => String(item.text || "").toLowerCase().includes(keyword));
    if (before) filtered = filtered.filter((item) => item.ts < before);
    const size = Math.max(1, Math.min(500, Number(limit) || 200));
    const slice = filtered.slice(-size);
    return { messages: slice, hasMore: filtered.length > slice.length };
  };

  // [修复]: QQ 把原图放在 nt_data/Pic/<月>/Ori/<md5>.<ext>，同月 Thumb 下有 <md5>_720/_0 缩略图。
  // 原图超过预览上限或格式不支持时回退到缩略图，避免面板出现永久空白。
  const MEDIA_THUMB_TIERS = ["_720", "_0"];
  const MEDIA_THUMB_EXTS = [".jpg", ".png"];
  const mediaThumbCandidates = (target) => {
    const ext = extname(target).toLowerCase();
    const stem = basename(target, extname(target)).toLowerCase();
    if (!/^[0-9a-f]{32}$/.test(stem)) return [];
    if (basename(dirname(target)).toLowerCase() !== "ori") return [];
    const thumbDir = join(dirname(dirname(target)), "Thumb");
    const exts = [ext, ...MEDIA_THUMB_EXTS].filter(
      (item, index, list) => item && list.indexOf(item) === index
    );
    const out = [];
    for (const tier of MEDIA_THUMB_TIERS) {
      for (const suffix of exts) {
        const candidate = join(thumbDir, `${stem}${tier}${suffix}`);
        if (!out.includes(candidate)) out.push(candidate);
      }
    }
    return out;
  };

  const isInsideRoot = (root, target) => {
    const relToRoot = relative(root, target);
    return Boolean(relToRoot) && relToRoot !== ".." && !relToRoot.startsWith(`..${sep}`) && !isAbsolute(relToRoot);
  };

  const readMedia = async (rawPath) => {
    const value = String(rawPath || "").trim();
    if (!value) return { status: 400, code: "BAD_REQUEST", message: "缺少 path" };
    // [安全修复]: 只接受本机文件路径。任何 URL（包括 QQ 图片 CDN 域名）一律拒绝，
    // 保证面板永远不会因为媒体预览而访问外网。
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
      return { status: 403, code: "MEDIA_FORBIDDEN", message: "不允许读取网络地址" };
    }
    let dbDir = view?.dbDir || settings.dbDir || "";
    if (!dbDir) dbDir = await guessDbDir(settings);
    if (!dbDir) return { status: 404, code: "DB_MISSING", message: "未找到 QQ 数据目录" };
    const root = dirname(dbDir);
    const target = resolve(value);
    const rel = relative(root, target);
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      return { status: 403, code: "MEDIA_FORBIDDEN", message: "不允许读取该路径" };
    }
    const candidates = [target, ...mediaThumbCandidates(target)];
    const seenPaths = new Set();
    let sawTooLarge = false;
    let sawNotImage = false;
    for (const candidate of candidates) {
      const candidateKey = candidate.toLowerCase();
      if (seenPaths.has(candidateKey)) continue;
      seenPaths.add(candidateKey);
      if (!isInsideRoot(root, candidate)) continue;
      const mime = MEDIA_MIME[extname(candidate).toLowerCase()];
      let info;
      try {
        info = await stat(candidate);
      } catch {
        continue;
      }
      if (!info.isFile() || info.size <= 0) continue;
      if (!mime) {
        sawNotImage = true;
        continue;
      }
      if (info.size > MAX_MEDIA_BYTES) {
        sawTooLarge = true;
        continue;
      }
      const data = await readFile(candidate);
      const base64 = data.toString("base64");
      // [修复]: 宿主按最终响应体的原始字节计 5MB 上限；超限时继续尝试更小的缩略图。
      if (Buffer.byteLength(base64) > MAX_MEDIA_RESPONSE_BYTES) {
        sawTooLarge = true;
        continue;
      }
      return { status: 200, payload: { ok: true, mime, size: info.size, data: base64 } };
    }
    if (sawTooLarge) return { status: 413, code: "MEDIA_TOO_LARGE", message: "原图过大，无法预览" };
    if (sawNotImage) return { status: 415, code: "MEDIA_TYPE", message: "不是可预览的图片" };
    return { status: 404, code: "MEDIA_MISSING", message: "原图不在本机" };
  };

  const requestHandler = async (req, res) => {
    try {
      if (!safeEqual(req.headers[CHANNEL_HEADER], CHANNEL_HEADER_VALUE)) {
        sendError(res, 403, "FORBIDDEN", "通道头不匹配");
        return;
      }
      if (!safeEqual(req.headers[CHANNEL_TOKEN_HEADER], token)) {
        sendError(res, 403, "FORBIDDEN", "令牌不匹配");
        return;
      }
      const url = new URL(req.url || "/", `http://${HOST}:${port}`);
      const pathname = url.pathname.replace(/\/+$/, "") || "/";

      if (req.method === "GET" && pathname === "/api/status") {
        sendJson(res, 200, await statusPayload());
        return;
      }
      if (req.method === "GET" && pathname === "/api/conversations") {
        sendJson(res, 200, {
          ok: true,
          generatedAt: view?.generatedAt ?? null,
          conversations: view?.conversations ?? [],
        });
        return;
      }
      if (req.method === "GET" && pathname === "/api/messages") {
        const conversationId = url.searchParams.get("conversationId") || "";
        if (!conversationId) {
          sendError(res, 400, "BAD_REQUEST", "缺少 conversationId");
          return;
        }
        sendJson(res, 200, {
          ok: true,
          ...getMessages(conversationId, {
            q: url.searchParams.get("q") || "",
            limit: url.searchParams.get("limit") || 200,
            before: url.searchParams.get("before") || 0,
          }),
        });
        return;
      }
      if (req.method === "GET" && pathname === "/api/media") {
        const result = await readMedia(url.searchParams.get("path") || "");
        if (result.payload) sendJson(res, result.status, result.payload);
        else sendError(res, result.status, result.code, result.message);
        return;
      }
      if (req.method === "GET" && pathname === "/api/settings") {
        sendJson(res, 200, { ok: true, settings });
        return;
      }
      if (req.method === "POST" && pathname === "/api/settings") {
        const body = JSON.parse((await readBody(req)) || "{}");
        await persistSettings({ ...settings, ...body });
        sendJson(res, 200, { ok: true, settings });
        return;
      }
      if (req.method === "POST" && pathname === "/api/sync") {
        sendJson(res, 200, await startSync());
        return;
      }
      if (req.method === "POST" && pathname === "/api/sync-conversation") {
        const body = JSON.parse((await readBody(req)) || "{}");
        sendJson(res, 200, await startSyncConversation(body.conversationId));
        return;
      }
      if (req.method === "POST" && pathname === "/api/extract-key") {
        sendJson(res, 200, await startExtractKey());
        return;
      }
      // [macOS 支持]: 手动密钥兜底入口。
      if (req.method === "POST" && pathname === "/api/manual-key") {
        const body = JSON.parse((await readBody(req)) || "{}");
        sendJson(res, 200, await saveManualKey(body));
        return;
      }
      sendError(res, 404, "NOT_FOUND", `未知接口: ${pathname}`);
    } catch (error) {
      sendError(res, 500, "INTERNAL", String(error?.message || error));
    }
  };

  const token = randomBytes(32).toString("hex");
  let port = 0;
  const server = createServer((req, res) => {
    void requestHandler(req, res);
  });

  await new Promise((resolve, reject) => {
    let current = PORT_FIRST;
    const tryListen = () => {
      server.once("error", (error) => {
        if (current < PORT_LAST) {
          current += 1;
          setImmediate(tryListen);
          return;
        }
        reject(error);
      });
      server.listen(current, HOST, () => {
        port = server.address()?.port ?? current;
        resolve();
      });
    };
    tryListen();
  });

  await ctx.storage.setJson(CHANNEL_ENDPOINT_STORAGE_KEY, { port, token });
  tag(`本地服务已启动 ${HOST}:${port}`);

  const stopPolling = ctx.every(POLL_INTERVAL_MS, async () => {
    if (!settings.autoSync || syncing || extracting) return;
    const key = await readKey();
    if (!key) return;
    const mtime = await refreshSourceMtime();
    if (!mtime) return;
    if (mtime !== sourceMtime) {
      // 数据库仍在变化：只记录变化时间，等它静置下来再同步，避免聊天期间反复整库复制。
      sourceMtime = mtime;
      pendingMtimeChange = true;
      lastMtimeChangeAt = Date.now();
      return;
    }
    if (!pendingMtimeChange) return;
    const now = Date.now();
    if (now - lastMtimeChangeAt < AUTO_SYNC_QUIET_MS) return;
    if (now - lastAutoSyncAt < AUTO_SYNC_MIN_INTERVAL_MS) return;
    // 同步可能耗时很久，间隔从开始时刻算，避免结束后立刻又触发一次。
    lastAutoSyncAt = now;
    tag("数据库已静置，开始自动同步");
    const result = await doSync({ force: true });
    // 失败时保留待同步标记，由最小间隔限制后续重试频率。
    if (result?.ok) pendingMtimeChange = false;
  });

  if (settings.autoSync) {
    const key = await readKey();
    if (key) {
      sourceMtime = await refreshSourceMtime();
      setTimeout(() => {
        if (ctx.signal?.aborted) return;
        // [修复]: 启动同步计入自动同步间隔，避免启动后紧接着又整库复制一次。
        lastAutoSyncAt = Date.now();
        void doSync({ force: true });
      }, 1200);
    }
  }

  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    try {
      stopPolling();
    } catch {
      // 已清理。
    }
    try {
      // [修复]: 并发任务的子进程全部按进程树结束，不再只依赖最后一个 child。
      for (const proc of children) killProcessTree(proc);
      children.clear();
    } catch {
      // 已退出。
    }
    try {
      server.close();
    } catch {
      // 已关闭。
    }
    tag("已停止");
  };
}
