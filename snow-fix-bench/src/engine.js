// 引擎：项目树、Git 审查请求、会话跟踪、issue 持久化与清理动作。
import {
  STORE_PREFIX,
  SETTINGS_KEY,
  PROJECT_SETTINGS_PREFIX,
  REVIEW_IDLE_TIMEOUT_MS,
  REVIEW_MAX_TIMEOUT_MS,
  FIX_IDLE_TIMEOUT_MS,
  FIX_MAX_TIMEOUT_MS,
  UNKNOWN_RUNTIME_IDLE_TIMEOUT_MS,
  POLL_INTERVAL_MS,
  STREAM_MESSAGE_READ_MS,
  IDLE_MESSAGE_READ_MS,
  RUNTIME_READ_MS,
  WATCH_ABORTED_POLLS,
  WATCH_EMPTY_POLLS,
  WATCH_EMPTY_GRACE_MS,
  WATCH_UNKNOWN_STABLE_POLLS,
  WATCH_NO_NEW_REPLY_POLLS,
  WATCH_NO_NEW_REPLY_GRACE_MS,
  WATCH_RETRY_NOT_STARTED_POLLS,
  WATCH_RETRY_NOT_STARTED_MS,
  WATCH_RETRY_STREAMING_POLLS,
  WATCH_RETRY_UNCONFIRMED_MS,
  COMMIT_LIMIT,
  COMMIT_COMMAND_LIMIT,
  COMMIT_FIELD_SEP,
  BASH_TOOL_NAMES,
  TREE_IGNORED_DIRS,
  TREE_LOAD_LIMIT,
  SESSION_MISSING_POLLS,
  SESSION_MISSING_RECHECK_POLLS,
  STAGE_RUN_STALE_MS,
  ISSUE_STATUS,
  MAX_VERIFY_BATCH_ISSUES,
  MAX_VERIFY_PROMPT_CHARS,
} from "./constants.js";
import {
  nowMs,
  sleep,
  shouldReadMessages,
  shouldReadRuntime,
  isWatchTimedOut,
  resolveWatchIdleTimeoutMs,
  normalizeWatchTimeouts,
  buildRuntimeProgressSignature,
  formatStamp,
  parseLocation,
  resolveIssueFilePath,
  encodeReviewTag,
} from "./util.js";
import {
  createIssueState,
  normalizeIssueState,
  mergeReviewIssues,
  applyFixResults,
  applyVerifyResults,
  isFixSelectable,
  isVerifySelectable,
  markIssuesFixing,
  restoreFixingIssues,
  restoreFixingIssuesForConversations,
  rebindFixingIssues,
  removeIssues,
  findConversationInDomain,
  shouldDeclareSessionMissing,
  planFixBatches,
  planVerifyBatches,
  takeNextFixBatch,
  isSessionPossiblyRunning,
  isStructuredRetryError,
  issueLocationFiles,
  archiveIssueRecord,
  restoreIssueRecord,
  appendConversationLog,
  conversationsForKind,
  conversationCleanupGroups,
  removeConversationsFromLog,
  clearIssueSourceConversations,
  currentStep,
  normalizeStatusFilter,
  normalizeSeverityFilter,
  resolveStageRunState,
  isStageRecoverable,
  fixHistoryIssueSnapshot,
  pushFixHistory,
  updateFixHistory,
  removeFixHistory,
} from "./issues.js";
import {
  buildReviewPrompt,
  buildFixPrompt,
  buildVerifyPrompt,
  estimateVerifyIssueChars,
  buildStructuredRetryPrompt,
  langText,
} from "./prompts.js";
import {
  parseReviewResultDetailed,
  parseFixResultsDetailed,
  parseVerifyResultsDetailed,
  normalizeSeverityScope,
} from "./parse.js";
import { createStore } from "./store.js";
import { createT } from "./i18n.js";
import {
  DEFAULT_SETTINGS,
  DEFAULT_REVIEW_MODE,
  normalizeParallelLimit,
  normalizeApiProfile,
  normalizeModel,
  normalizeExecutionOverride,
  mergeExecutionSettings,
  hasExecutionOverride,
  dropScopeDraft,
  normalizeCleanupSessionKinds,
  normalizeCustomPrompts,
  normalizeCustomPromptSlot,
  sameCustomPromptSlot,
  normalizeReviewMode,
  normalizeSettings,
} from "./settings.js";
import { CUSTOM_PROMPT_SLOTS } from "./constants.js";

const ENGINE_CACHE = new WeakMap();
// 活动指标写盘节流：流式输出期间指标持续变化，不能每轮轮询都整份保存状态。
const ACTIVITY_METRICS_SAVE_MS = 60_000;
// 旧版本审查没有记录待自动修复范围（autoFixIds）时的补做窗口：只自动续跑最近一轮，
// 更早的审查只在列表中保留手动入口，避免升级后对历史轮次批量消耗模型调用。
const REVIEW_AUTOFIX_RECOVER_MS = 24 * 60 * 60 * 1000;
// 自动派发在途租约：会话创建到 sessions.fix 落盘之间，接管该项目的引擎只能看到
// 共享状态里的「派发中」标记。租约避免引擎崩溃 / 被项目切换 fence 后残留的标记
// 让接管方永久 busy。
const AUTO_FIX_DISPATCH_LEASE_MS = 2 * 60 * 1000;
// 命中在途标记时的补做间隔：接管方按 busy 延后重试，而不是直接放弃本轮自动修复。
const AUTO_FIX_DISPATCH_RETRY_MS = 5 * 1000;

// 本轮清理计划：目标 issue、候选会话与审查基准缺失都按冻结在会话上的设置推导。
// 自动清理与监控面板的清理确认共用这一份口径，避免「确认时看到的范围」与「实际执行的范围」不一致。
export function planCleanupRun(snapshot, session) {
  const targetIds = new Set(
    (Array.isArray(session.allIssueIds) && session.allIssueIds.length
      ? session.allIssueIds
      : session.issueIds) || [],
  );
  const cleanupKinds = new Set(normalizeCleanupSessionKinds(session.cleanupSessionKinds));
  // 本轮修复会话始终用于匹配 issue 的修复来源；是否清理由勾选范围决定。
  const fixSessionIds =
    Array.isArray(session.sessionIds) && session.sessionIds.length
      ? session.sessionIds
      : [session.conversationId];
  const fixConversationIds = new Set(fixSessionIds.map((conversationId) => String(conversationId)));
  // 复审会话也属于本轮，按设置是否勾选「复审会话」决定是否一并归档 / 删除。
  const verifySession = snapshot.state.sessions.verify;
  const verifyForRun =
    verifySession && verifySession.fixConversationId === session.conversationId ? verifySession : null;
  // 审查会话按本轮目标 issue 的来源会话收集：只有勾选「审查会话」时才纳入清理。
  // 只处理台账里仍记录的审查会话，避免对已被清理的旧来源重复发起归档 / 删除。
  const knownReviewIds = new Set(
    conversationsForKind(snapshot.state, "review").map((entry) => entry.conversationId),
  );
  // 修复期间用户新发起的审查若通过指纹命中并重开本轮 issue，会把 issue.source 改写为
  // 新审查会话（见 mergeReviewIssues）。因此只收集本轮修复启动前已存在的审查会话，
  // 避免把用户新发起的审查会话当成本轮来源归档 / 删除。
  const reviewCreatedAt = new Map(
    conversationsForKind(snapshot.state, "review").map((entry) => [
      String(entry.conversationId),
      Number(entry.createdAt) || 0,
    ]),
  );
  // 本轮启动时间只使用 startFix 时冻结的事实值：续批会覆盖 startedAt，台账条目也可能
  // 因清理或旧数据迁移缺失、时间失真，从台账反推会得到偏大的基准并扩大清理范围。
  // 旧数据没有该字段时保持为 0，本轮的审查会话清理会保守跳过，避免不可逆误删。
  const fixRunStartedAt = Number(session.runStartedAt) || 0;
  // 自动清理只处理本轮「已修复」且复审未待确认的条目。
  // 「不存在」是未改动代码的取证结论，误判成本不对称：一律保留，交由用户定向审查确认后
  // 再在「处理结果」中显式勾选清理。该断言同时决定来源会话保护范围（见下）。
  const isFixedForRun = (issue) =>
    issue.status === ISSUE_STATUS.fixed &&
    issue.verify?.status !== "uncertain" &&
    fixConversationIds.has(String(issue.fix?.conversationId || ""));
  // 未归档且仍未定论的条目还要靠来源会话取证：只要还有一条这样的条目引用某个审查会话，
  // 该会话就不能清理，否则卡片的「来源会话」入口失效。已归档条目不再阻止清理：删除模式会在
  // 清理成功后清空它们的来源引用（见下面的 delete 分支），入口随之消失，而不是变成死链。
  // 被保留的「不存在」条目会阻止其来源会话被清理，这是保留证据链的预期代价。
  const unresolvedSourceIds = new Set(
    snapshot.state.issues
      .filter((issue) => issue.status !== ISSUE_STATUS.archived && !isFixedForRun(issue))
      .map((issue) => String(issue.source?.conversationId || ""))
      .filter(Boolean),
  );
  // 勾选审查会话时先按台账与来源保护筛出候选会话，再单独判定时间基准：
  // 这样能把「基准缺失（旧版本启动的轮次）」与「被来源保护过滤」区分开，前者必须提示用户。
  const reviewCandidates = cleanupKinds.has("review")
    ? Array.from(
        new Set(
          snapshot.state.issues
            .filter((issue) => targetIds.has(issue.id))
            .map((issue) => String(issue.source?.conversationId || ""))
            .filter(
              (conversationId) =>
                Boolean(conversationId) &&
                knownReviewIds.has(conversationId) &&
                !unresolvedSourceIds.has(conversationId),
            ),
        ),
      )
    : [];
  // 旧版本启动的修复轮次没有 runStartedAt：候选会话无法判定是否早于本轮，只能保守跳过。
  // 这种情况必须计入提示，否则界面显示「处理 N 个会话」却不解释审查会话为何一个都没处理。
  const reviewBaselineMissing = fixRunStartedAt <= 0 && reviewCandidates.length > 0;
  const reviewIds = reviewCandidates.filter((conversationId) => {
    const createdAt = reviewCreatedAt.get(conversationId) || 0;
    // 审查创建时间或本轮启动时间无法确定时保守跳过，避免误删修复期间的新审查。
    return createdAt > 0 && fixRunStartedAt > 0 && createdAt < fixRunStartedAt;
  });
  let sessionIds = Array.from(
    new Set(
      [
        ...(cleanupKinds.has("fix") ? fixSessionIds : []),
        ...(cleanupKinds.has("verify") ? verifyForRun?.sessionIds || [] : []),
        ...reviewIds,
      ].filter(Boolean),
    ),
  );
  return {
    action: session?.cleanupAction === "delete" ? "delete" : "archive",
    targetIds,
    fixConversationIds,
    verifyForRun,
    isFixedForRun,
    sessionIds,
    reviewBaselineMissing,
    reviewCandidateCount: reviewCandidates.length,
    issueCount: snapshot.state.issues.filter(
      (issue) => targetIds.has(issue.id) && isFixedForRun(issue),
    ).length,
  };
}


export function resolveEngine(api) {
  let engine = ENGINE_CACHE.get(api);
  if (!engine) {
    engine = createEngine(api);
    ENGINE_CACHE.set(api, engine);
  }
  return engine;
}

// 后台项目引擎：只负责某一个项目的会话跟踪与结果回写，不渲染界面、不抢占宿主
// 的项目 / 会话切换。悬浮监控面板用它让非当前项目的修复流程继续执行。
export function createHeadlessEngine(api, directoryId) {
  return createEngine(api, { headless: true, directoryId: String(directoryId || "") });
}

// 严重程度范围比较：按归一化结果比对，避免顺序或重复差异被当成用户改动。
function sameSeverityScope(left, right) {
  const a = normalizeSeverityScope(left);
  const b = normalizeSeverityScope(right);
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

// 自动清理会话范围比较：归一化后按固定顺序比对，忽略勾选顺序差异。
function sameCleanupSessionKinds(left, right) {
  const a = normalizeCleanupSessionKinds(left);
  const b = normalizeCleanupSessionKinds(right);
  return a.length === b.length && a.every((kind, index) => kind === b[index]);
}

// projects 域是 live 域：正常由宿主在项目切换后实时推送。这里的轮询只做兜底，
// 覆盖推送丢失、订阅在引擎卸载期间断开的空窗，避免工作台长期停在旧项目上。
const PROJECTS_POLL_MS = 3000;

// 项目列表快照的结构比较：轮询每 3s 会拿到一份新对象，无变化时不能写 store，
// 否则整块面板（文件树、issue 列表）会跟着无谓重渲染。
function sameProjectsSnapshot(left, right) {
  if (!left || !right) return false;
  if (left.activeId !== right.activeId) return false;
  if (left.directories.length !== right.directories.length) return false;
  if (left.collections.length !== right.collections.length) return false;
  for (let index = 0; index < left.directories.length; index += 1) {
    const a = left.directories[index];
    const b = right.directories[index];
    if (a.directoryId !== b.directoryId || a.name !== b.name || a.path !== b.path || a.kind !== b.kind) {
      return false;
    }
  }
  for (let index = 0; index < left.collections.length; index += 1) {
    const a = left.collections[index];
    const b = right.collections[index];
    if (
      a.collectionId !== b.collectionId ||
      a.name !== b.name ||
      a.color !== b.color ||
      a.memberDirectoryIds.join(",") !== b.memberDirectoryIds.join(",")
    ) {
      return false;
    }
  }
  return true;
}

function normalizeProjects(domain) {
  const directories = (Array.isArray(domain?.directories) ? domain.directories : [])
    .map((item) => ({
      directoryId: String(item?.directoryId || ""),
      name: String(item?.name || item?.path || ""),
      path: String(item?.path || ""),
      kind: String(item?.kind || "local"),
      isActive: Boolean(item?.isActive),
      sortOrder: Number(item?.sortOrder) || 0,
    }))
    .filter((item) => item.directoryId)
    .sort((left, right) => left.sortOrder - right.sortOrder);
  const collections = (Array.isArray(domain?.collections) ? domain.collections : [])
    .map((item) => ({
      collectionId: String(item?.collectionId || ""),
      name: String(item?.name || ""),
      color: String(item?.color || ""),
      sortOrder: Number(item?.sortOrder) || 0,
      memberDirectoryIds: Array.isArray(item?.memberDirectoryIds) ? item.memberDirectoryIds.map(String) : [],
      linkedDirectoryIds: Array.isArray(item?.linkedDirectoryIds) ? item.linkedDirectoryIds.map(String) : [],
    }))
    .filter((item) => item.collectionId)
    .sort((left, right) => left.sortOrder - right.sortOrder);
  return {
    loading: false,
    directories,
    collections,
    activeId: String(domain?.active?.directoryId || ""),
  };
}

function toTreeNodes(entries) {
  return (Array.isArray(entries) ? entries : []).map((entry) => ({
    name: entry.name,
    path: entry.path,
    isDirectory: Boolean(entry.isDirectory),
    children: null,
    loaded: false,
    error: "",
  }));
}

function updateTreeNodes(nodes, path, updater) {
  if (!Array.isArray(nodes)) return nodes;
  let changed = false;
  const next = nodes.map((node) => {
    if (node.path === path) {
      changed = true;
      return updater(node);
    }
    if (node.children && node.children.length) {
      const children = updateTreeNodes(node.children, path, updater);
      if (children !== node.children) {
        changed = true;
        return { ...node, children };
      }
    }
    return node;
  });
  return changed ? next : nodes;
}

// 沙箱档借内置终端 MCP 工具执行只读 git log：命令本身只读取历史，不改动仓库。
function buildCommitLogCommand(limit) {
  const count = Math.max(1, Number(limit) || COMMIT_COMMAND_LIMIT);
  return (
    `git log -n ${count} ` +
    '--date="format:%Y-%m-%d %H:%M" ' +
    '--pretty=format:"%H%x1f%h%x1f%an%x1f%ad%x1f%s"'
  );
}

// 不能安全带进命令行的字符：控制字符、引号与反引号、shell 元字符，以及 CMD 的
// %VAR% 展开与延迟展开的 !VAR!（双引号内同样生效）。
const STAGE_PATH_UNSAFE_CHARS = /[\u0000-\u001F\u007F"'`$;&|<>%!]/;

// 命令行参数安全性判定：git status 返回的文件名同属不可信数据（仓库内容），
// 与模型输出的路径共用这一判定。拒绝绝对路径、盘符、git pathspec magic 前缀、
// 上级目录与无法安全带进命令行的字符。
function isStagePathSafe(value) {
  const file = String(value ?? "");
  if (!file || file.length > 300) return false;
  if (file.startsWith("/") || file.startsWith("~") || file.startsWith(":")) return false;
  if (/^[A-Za-z]:/.test(file)) return false;
  if (STAGE_PATH_UNSAFE_CHARS.test(file)) return false;
  return !file.split("/").some((segment) => segment === "..");
}

// 自动暂存只接受相对路径：修复结果里的 files 来自模型输出，属于不可信数据。
// 拒绝绝对路径、盘符、上级目录与 git pathspec magic；控制字符、引号与 shell 元字符
// 无法安全带进命令行，同样拒绝。其余字符原样保留（如 Next.js 的 [id]、(group)、
// 含空格的路径），git add 一侧用 --literal-pathspecs 关闭通配符与排除语义。
// CMD 的 %VAR% 展开与延迟展开的 !VAR! 即便在双引号内也会生效，因此同样拒绝。
// 被拒绝的候选由调用方收集并提示，不能静默丢弃。
function normalizeStagePath(value) {
  const file = String(value ?? "").trim().replace(/\\/g, "/");
  if (!file || file.length > 300) return "";
  if (
    file.startsWith("/") ||
    file.startsWith("~") ||
    file.startsWith(":") ||
    /^[A-Za-z]:/.test(file)
  ) {
    return "";
  }
  if (STAGE_PATH_UNSAFE_CHARS.test(file)) return "";
  const segments = file.split("/").filter((segment) => segment && segment !== ".");
  if (!segments.length || segments.some((segment) => segment === "..")) return "";
  return segments.join("/");
}

// 比较用的路径键：只做与 normalizeStagePath 同一基准的归一（trim、反斜杠转斜杠、
// 折叠 ./ 与重复斜杠），不做安全判定。用于把 git status 侧被拒绝的路径与候选
// 原始字符串对齐，避免同一路径既算候选失败又算仓库级提示。
function stagePathKey(value) {
  return String(value ?? "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/\/{2,}/g, "/")
    .replace(/^\.\//, "");
}

// git add 命令行：--literal-pathspecs 关闭 pathspec 的通配符、排除与 magic 语义，
// 让 [id]、(group)、*.ts 这类文件名按字面量处理；-- 之后不会再把路径解析成选项。
// 路径已通过 normalizeStagePath 过滤并按仓库根归一，并用双引号包裹：双引号在 CMD /
// PowerShell / Bash 下都是引号，含空格的路径不会被拆词；单引号只被 Bash / PowerShell
// 识别，终端为 CMD 时连不含空格的路径都会因为引号进入 pathspec 而整批失败。
function buildGitAddCommand(files) {
  return `git --literal-pathspecs add -- ${files.map((file) => `"${file}"`).join(" ")}`;
}

// git status --porcelain=v1 -z 输出：每条记录为 `XY path`，以 NUL 分隔；
// 重命名 / 复制记录后面紧跟一条旧路径，必须跳过，避免把旧路径当成本轮改动。
// 若终端通道剥掉了 NUL，退化为按行解析（此时只接受最后一段路径，宁可少暂存）。
// 暂存只使用解析出的路径集合，仍保留 X / Y 两位状态，便于区分索引与工作区改动。
function parseStatusEntries(stdout) {
  const entries = new Map();
  const text = String(stdout || "");
  if (text.includes("\u0000")) {
    const parts = text.split("\u0000");
    for (let index = 0; index < parts.length; index += 1) {
      const entry = parts[index];
      if (!entry || entry.length < 4) continue;
      const status = entry.slice(0, 2);
      const file = entry.slice(3);
      if (!file) continue;
      if (status[0] === "R" || status[0] === "C") index += 1;
      entries.set(file, { indexStatus: status[0], workdirStatus: status[1] });
    }
    return entries;
  }
  for (const line of text.split(/\r?\n/)) {
    if (!line || line.length < 4) continue;
    const status = line.slice(0, 2);
    let file = line.slice(3);
    const arrow = file.indexOf(" -> ");
    if (arrow >= 0) file = file.slice(arrow + 4);
    if (file.startsWith('"') && file.endsWith('"') && file.length >= 2) {
      file = file.slice(1, -1);
    }
    if (file) {
      entries.set(file.replace(/\\/g, "/"), { indexStatus: status[0], workdirStatus: status[1] });
    }
  }
  return entries;
}

// 单条命令的字符预算：改动文件多时合并成尽量少的终端调用（命令行长度上限内）。
// Windows 命令行上限 8191 字符，6000 给引号与路径转义留足余量；每次终端调用都有
// 固定往返开销，预算越小收尾暂存的轮次越多。
const STAGE_COMMAND_CHARS = 6000;

// 按字符预算把路径切成若干批：每个路径按自身长度计费（路径两端的引号与分隔空格共 3 个字符），
// 避免一批命令超过命令行上限。
function chunkStagePaths(files) {
  const chunks = [];
  let current = [];
  let size = 0;
  for (const file of files) {
    const cost = file.length + 3;
    if (current.length && size + cost > STAGE_COMMAND_CHARS) {
      chunks.push(current);
      current = [];
      size = 0;
    }
    current.push(file);
    size += cost;
  }
  if (current.length) chunks.push(current);
  return chunks;
}

// 修复结果里的 files 没有声明基准：既可能相对仓库根（与审查提示词的 location 约定一致），
// 也可能相对项目目录（与插件打开 issue 位置时一致）。只接受在当前改动集合里存在的候选；
// 两个基准同时命中时无法判定，宁可跳过也不把仓库根下的同名文件加入索引。
function resolveStagePaths(files, prefix, changed) {
  const resolved = [];
  const ambiguous = [];
  const unconfirmed = [];
  // 候选 -> 判定结果（picked 为仓库根相对路径）：只被「待处理」条目声明的候选
  // 要与最终真正暂存的路径对齐，而两者基准不同，不能直接比较原始字符串。
  const pairs = new Map();
  const seen = new Set();
  for (const file of files) {
    // 两个基准独立构造：不能用 startsWith(prefix) 预判基准，否则项目相对路径本身
    // 以 prefix 开头时两个候选会被合并成同一个键，歧义在判定前就被消除。
    const projectRelative = prefix ? `${prefix}${file}` : file;
    const rootHit = changed.has(file);
    const projectHit = changed.has(projectRelative);
    let picked = "";
    if (rootHit && projectHit) {
      if (file === projectRelative) {
        picked = file;
      } else {
        pairs.set(file, { picked: "", reason: "ambiguous" });
        ambiguous.push(file);
        continue;
      }
    } else if (rootHit) {
      picked = file;
    } else if (projectHit) {
      picked = projectRelative;
    } else {
      pairs.set(file, { picked: "", reason: "unconfirmed" });
      unconfirmed.push(file);
      continue;
    }
    pairs.set(file, { picked, reason: "resolved" });
    if (seen.has(picked)) continue;
    seen.add(picked);
    resolved.push(picked);
  }
  return { resolved, ambiguous, unconfirmed, pairs };
}

// 解析 git log 的 %x1f 分隔输出，容忍空行与提交信息内的分隔符。
export function parseCommitLog(stdout, limit) {
  const commits = [];
  const seen = new Set();
  const max = Math.max(1, Number(limit) || COMMIT_COMMAND_LIMIT);
  for (const line of String(stdout || "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split(COMMIT_FIELD_SEP);
    if (parts.length < 5) continue;
    const hash = String(parts[0] || "").trim();
    if (!hash || seen.has(hash)) continue;
    seen.add(hash);
    commits.push({
      hash,
      shortHash: String(parts[1] || hash.slice(0, 7)).trim(),
      author: String(parts[2] || "").trim(),
      date: String(parts[3] || "").trim(),
      message: parts.slice(4).join(COMMIT_FIELD_SEP).trim(),
    });
    if (commits.length >= max) break;
  }
  return commits;
}

// MCP 工具结果由 native 以 JSON 字符串返回，兼容对象形态。
function readToolPayload(data) {
  if (!data) return null;
  if (typeof data === "string") {
    try {
      return JSON.parse(data);
    } catch {
      return null;
    }
  }
  return typeof data === "object" ? data : null;
}

function isStagedFile(file) {
  return file.indexStatus !== " " && file.indexStatus !== "?" && file.indexStatus !== "";
}

function isUnstagedFile(file) {
  return file.workdirStatus === "?" || (file.workdirStatus !== " " && file.workdirStatus !== "");
}

function createEngine(api, options = {}) {
  const t = createT(() => api.locale);
  const headless = options.headless === true;
  const headlessProjectId = String(options.directoryId || "");
  // 主引擎切换到某个项目前，监控面板先让出该项目的后台引擎：
  // 否则后台引擎可能在主引擎读取状态之后继续写入，造成旧快照覆盖新进度。
  let projectSwitchHook =
    typeof options.onProjectSwitch === "function" ? options.onProjectSwitch : null;
  const store = createStore({
    status: "loading",
    error: "",
    // 项目状态读取失败：项目本身可用（仍为 ready），但 state 只是空台账。
    // 只放在快照顶层，不写入持久化 state：监控据此避免把空台账当成会话已退休。
    stateUnavailable: false,
    project: null,
    state: createIssueState(null),
    git: {
      loading: false,
      error: "",
      status: null,
      commits: [],
      panelOpen: false,
      commandLoading: false,
      commandError: "",
    },
    tree: { root: "", nodes: [], expanded: {}, loading: {}, error: "", unavailable: false },
    projects: { loading: false, directories: [], collections: [], activeId: "" },
    statusFilter: "all",
    severityFilter: "all",
    searchQuery: "",
    settings: DEFAULT_SETTINGS,
    // 全局默认设置：项目执行覆盖未涉及的非执行字段与设置在弹窗里都以它为基线。
    settingsGlobal: DEFAULT_SETTINGS,
    // 当前项目的执行覆盖（可只含 apiProfile / parallelLimit 之一）；null 表示沿用全局默认。
    settingsOverride: null,
    // 项目执行覆盖读取失败的原因（{ code, message, key }）；null 表示读取正常。
    // 失败时生效值已回退全局默认，设置弹窗据此提示，不能当成「本项目没有覆盖」静默处理。
    settingsOverrideError: null,
    // 设置读取失败时默认值不可信：自动修复必须先等待用户确认。
    settingsLoadFailed: false,
    selected: [],
    dialog: null,
    activity: null,
    // 清理在途状态：只放在快照顶层，不写入持久化 state，重载后不会残留。
    cleanupInFlight: null,
    // 用户在活动卡片上点过「关闭」的会话：监控面板据此同步移除对应条目。
    dismissedActivity: null,
    // 审查完成时若用户正在使用其它弹窗，本次自动修复范围暂存到这里，等待列表入口重新打开。
    pendingAutoFix: null,
    toast: null,
    // 最近几条提示的堆叠展示：一次收尾会连续出现「修复完成 → 暂存失败 → 复审启动」，
    // 单槽提示会让后一条瞬间盖住前一条，错误信息根本来不及看。
    toasts: [],
  });

  let mounted = 0;
  let projectSubscription = null;
  let projectSubscriptionPromise = null;
  let saving = Promise.resolve();
  let projectEpoch = 0;
  // 在途装载目标：setProject 进入时写入、装载结束（含早退与异常）时清除。
  // 装载窗口内 store.project 仍指向上一个项目，项目对齐必须据此挡住同一目标的重复装载。
  let pendingProjectId = "";
  let projectRequestSeq = 0;
  // 引擎生命周期代次：unmount 到 0 时递增。发起于停止之前、仍在 await 的收尾链
  // 据此在写盘前失去资格，把该项目交给接管方，避免旧快照覆盖新进度。
  let stopEpoch = 0;
  const tracking = new Map();
  const starting = new Map();
  // 每个会话最近一次活动指标落盘时间：按 conversationId 独立节流，互不抑制。
  const metricsSavedAt = new Map();
  // 每个会话尚未落盘的活动指标：流式期间只更新内存，保存时再合并进 state.sessions。
  const sessionMetrics = new Map();
  let toastTimer = null;
  // 堆叠提示各自独立计时：错误提示停留更久，连续提示不会互相覆盖。
  let toastSeq = 0;
  const toastTimers = new Map();
  const TOAST_MS = 4500;
  const TOAST_ERROR_MS = 9000;
  const TOAST_STACK_MAX = 3;
  // 已判失效的 API 档案名：createConversation 回退成功后记录，本运行期间
  // 后续批次（续批/复审）直接跳过绑定，避免写盘失败（设置仍残留失效档案名）时
  // 每批都先失败一次再回退、重复无效创建调用与重复提示。
  const invalidApiProfiles = new Set();
  // 已执行过自动暂存的本轮修复：复审收尾与修复收尾共用同一把去重键（修复会话集合），
  // 避免同一轮改动被 git add 两次、提示重复弹出。
  const stagedRuns = new Set();
  // 清理在途槽位：同一轮复用同一个任务，不同轮次串行，避免重复写宿主与项目状态。
  let cleanupInFlight = null;
  // 「请 AI 重发结果」的在途会话：从入口到 sendMessage 之间有多处 await，
  // 期间 activity.phase 与按钮状态都不变，双击会各发一条追问、白烧两次模型调用。
  // 以会话 id 为键：切项目或重建会话后旧键不影响新会话。
  const structuredRetryInFlight = new Set();
  // 自动收尾补做的单飞标记：mount / 切换项目连续触发时只跑一次。
  let pendingFinishRunning = false;
  // 补做任务的代次：切换项目 / 卸载后旧任务的 finally 不能清掉新任务的单飞标记。
  let pendingFinishSeq = 0;
  // staging 被切项目中断后的延迟补做：等到统一超时口径再重试，避免与原 git add 并发。
  let pendingFinishTimer = 0;
  // 待自动修复的恢复任务单飞标记：挂载 / 切回项目连续触发时只启动一次修复。
  let pendingAutoFixRunning = false;
  let pendingAutoFixSeq = 0;
  // 修复 / 复审收尾后的补做触发：收尾运行在 track 的 try 内，此刻 tracking 仍持有
  // 当前 token，直接调用 resumePendingAutoFix 会被 busy 分支拒绝，因此推迟到收尾任务之后。
  // timer 单飞：同一轮多个结束事件只安排一次；seq 用于卸载 / 切项目后作废旧回调。
  let pendingAutoFixKicker = 0;
  let pendingAutoFixKickSeq = 0;
  let persistBlocked = false;

  let gitSeq = 0;
  let treeSeq = 0;
  let commandSeq = 0;
  const childSeq = new Map();
  // 自动补提交记录的一次性开关：每次打开弹窗 / 刷新 / 切换项目重置。
  let commitAutoTried = false;
  // 终端工具确定性不可用（未启用 / 无权限）时记住结果，避免每次打开弹窗都重复失败调用。
  // 仅由用户刷新或切换项目重置，不写入持久化数据。
  let commitCommandUnavailable = false;

  function currentProjectId() {
    return store.get().project?.directoryId || "";
  }

  function setProjectSwitchHook(hook) {
    projectSwitchHook = typeof hook === "function" ? hook : null;
  }

  // 项目域快照的唯一入口：实时推送、轮询兜底与挂载对齐都走这里。
  // 目录列表无变化时不写 store；宿主 active 与工作台当前项目不同才重新装载。
  function applyProjectsDomain(domain, seq = ++projectDomainSeq) {
    if (!domain) return;
    // 序号由调用方在请求发出时取得：晚于最新推送的旧读取结果直接丢弃，
    // 避免把工作台切回上一个项目并取消新项目刚启动的跟踪。
    if (seq < projectDomainApplied) return;
    projectDomainApplied = seq;
    const next = normalizeProjects(domain);
    if (!sameProjectsSnapshot(store.get().projects, next)) store.set({ projects: next });
    const active = domain.active;
    if (!active?.directoryId) return;
    // 装载窗口内 store.project 还是上一个项目：用在途目标挡住同一目标的重复装载，
    // 否则每次轮询 / 推送都会重入 setProject，反复取消跟踪并重复 hook 与读盘。
    const currentId = pendingProjectId || store.get().project?.directoryId;
    if (active.directoryId === currentId) return;
    void setProject(active);
  }

  // 域快照序号：主动读取的结果可能晚于更新的订阅推送到达，晚到的旧快照不得回切项目。
  let projectDomainSeq = 0;
  let projectDomainApplied = 0;
  let activeProjectSync = null;

  // 主动向宿主对齐一次当前项目：订阅只能覆盖建立之后的事件，浮层关闭 / 引擎
  // 卸载期间发生的切换没有事件可以回放，重新挂载时必须补这一次读取。
  function syncActiveProject() {
    if (activeProjectSync) return activeProjectSync;
    // 序号在请求发出前取得：期间若有更新的订阅推送，本次响应回来时会被丢弃。
    const requestSeq = ++projectDomainSeq;
    activeProjectSync = Promise.resolve()
      .then(() => api.metadata.get("projects"))
      .then((response) => {
        applyProjectsDomain(response?.domains?.projects, requestSeq);
      })
      .catch(() => {
        // 读取失败保持现状：下一次 context 事件或轮询会再次对齐。
      })
      .finally(() => {
        activeProjectSync = null;
      });
    return activeProjectSync;
  }

  function captureProject() {
    const project = store.get().project;
    if (!project?.directoryId) return null;
    return {
      directoryId: project.directoryId,
      name: project.name,
      path: project.path,
      epoch: projectEpoch,
      stopEpoch,
    };
  }

  function isProjectCurrent(token) {
    const project = store.get().project;
    const directoryId = token?.directoryId || token?.projectId;
    if (!project || !directoryId || project.directoryId !== directoryId) return false;
    if (token.epoch !== undefined && token.epoch !== projectEpoch) return false;
    // 停止前发起的 token 与当前生命周期代次不符：停止后不再写盘、不再续批。
    if (token.stopEpoch !== undefined && token.stopEpoch !== stopEpoch) return false;
    return true;
  }

  function cancelToken(token) {
    if (!token) return;
    token.cancelled = true;
    if (tracking.get(token.kind) === token) tracking.delete(token.kind);
  }

  function isCurrentToken(token) {
    return Boolean(token) && !token.cancelled && tracking.get(token.kind) === token;
  }

  function cancelAllTracking() {
    for (const token of tracking.values()) token.cancelled = true;
    tracking.clear();
  }

  function reserveStart(kind) {
    const active = tracking.get(kind);
    if (active && !active.cancelled) return null;
    const pending = starting.get(kind);
    if (pending && pending.epoch === projectEpoch) return null;
    const reservation = { kind, epoch: projectEpoch };
    starting.set(kind, reservation);
    return reservation;
  }

  function releaseStart(kind, reservation) {
    if (starting.get(kind) === reservation) starting.delete(kind);
  }

  // 会话认领的 issue 文件快照：issue 被删除后，仍需据此判断旧会话可能修改的文件范围。
  function claimIssueFiles(issues) {
    const files = {};
    for (const issue of Array.isArray(issues) ? issues : []) {
      if (!issue?.id) continue;
      files[String(issue.id)] = issueLocationFiles(issue.location);
    }
    return files;
  }

  function fixSessionClaimIds(session) {
    return Array.from(
      new Set(
        [
          ...(Array.isArray(session?.allIssueIds) ? session.allIssueIds : []),
          ...(Array.isArray(session?.issueIds) ? session.issueIds : []),
          ...(Array.isArray(session?.queue) ? session.queue : []),
        ]
          .map(String)
          .filter(Boolean),
      ),
    );
  }

  // 删除 issue 前把其文件位置写入会话快照；旧版本会话没有快照时同样能补齐。
  // 不能直接从认领列表移除已删除的 id：旧会话可能仍在运行并修改该文件。
  function recordDeletedIssueClaims(session, issues, deletedIds) {
    if (!session) return session;
    const deleted = new Set((Array.isArray(deletedIds) ? deletedIds : []).map(String));
    if (!deleted.size) return session;
    const claimed = new Set(fixSessionClaimIds(session));
    const snapshot =
      session.claimedIssueFiles && typeof session.claimedIssueFiles === "object"
        ? { ...session.claimedIssueFiles }
        : {};
    let changed = false;
    for (const issue of Array.isArray(issues) ? issues : []) {
      if (!issue?.id || !deleted.has(issue.id) || !claimed.has(issue.id)) continue;
      if (Object.prototype.hasOwnProperty.call(snapshot, issue.id)) continue;
      snapshot[issue.id] = issueLocationFiles(issue.location);
      changed = true;
    }
    return changed ? { ...session, claimedIssueFiles: snapshot } : session;
  }

  // 会话是否仍未结束：detached / dismissed 只停止跟踪，宿主会话可能仍在读写工作区。
  // 修复与复审之间的互斥必须共用这一口径，避免“停止跟踪”被当成会话已结束。
  function isSessionUnsettled(session, activity) {
    if (!session) return false;
    if (session.status === "detached" || session.status === "dismissed") return true;
    return isSessionPossiblyRunning(session, activity);
  }

  // 修复中或可能仍在运行的修复会话会与新修复并发修改同一批文件。
  // 停止跟踪只停止读取，不会中止宿主会话，因此必须先处理旧会话；
  // 旧会话的当前批次与尚未派发的队列都属于在途工作范围。
  function hasFixConflict(issueIds) {
    const snapshot = store.get();
    const ids = new Set(Array.isArray(issueIds) ? issueIds.map(String) : []);
    if (
      snapshot.state.issues.some(
        (issue) => ids.has(issue.id) && issue.status === ISSUE_STATUS.fixing,
      )
    ) {
      return true;
    }
    const session = snapshot.state.sessions.fix;
    if (!session) return false;
    // 续批会从 queue 取 issue：停止跟踪 / 关闭卡片只停止读取，旧会话仍可能继续处理队列，
    // 因此重叠判断必须覆盖当前批次与尚未派发的队列。allIssueIds 含已完成批次，仅作文件兜底。
    const claimed = new Set(
      [
        ...(Array.isArray(session.issueIds) ? session.issueIds : []),
        ...(Array.isArray(session.queue) ? session.queue : []),
      ]
        .map(String)
        .filter(Boolean),
    );
    // 关闭运行中的卡片只停止跟踪，不会中止宿主会话：dismissed 与 detached 一样
    // 必须继续阻挡可能仍在运行的旧会话，避免两个 AI 并发修改同一批文件。
    const possiblyRunning = isSessionUnsettled(session, snapshot.activity);
    if (!possiblyRunning) return false;
    if (Array.from(ids).some((id) => claimed.has(id))) return true;
    // 不同 issue 也可能落在同一文件：按 location 的文件路径判断重叠。
    // 关闭卡片后 issueIds / queue 会被清空，此时用 allIssueIds 兜底；
    // 同一 issue 的重新修复沿用现有“关闭即释放”语义，不在这里重复拦截。
    const fileClaimIds = claimed.size
      ? Array.from(claimed)
      : (Array.isArray(session.allIssueIds) ? session.allIssueIds : [])
          .map(String)
          .filter((id) => id && !ids.has(id));
    if (!fileClaimIds.length) return false;
    const claimedFiles = new Set();
    const claimedIssueFiles =
      session.claimedIssueFiles && typeof session.claimedIssueFiles === "object"
        ? session.claimedIssueFiles
        : {};
    const issuesById = new Map(snapshot.state.issues.map((issue) => [issue.id, issue]));
    let unknownClaim = false;
    for (const issueId of fileClaimIds) {
      const issue = issuesById.get(issueId);
      // issue 已删除时使用删除前保存的文件快照；两者都没有则无法证明安全。
      const files = issue ? issueLocationFiles(issue.location) : claimedIssueFiles[issueId];
      if (!Array.isArray(files) || !files.length) {
        unknownClaim = true;
        continue;
      }
      for (const file of files) claimedFiles.add(file);
    }
    if (unknownClaim) return true;
    if (!claimedFiles.size) return false;
    const selectedFiles = new Set();
    for (const issue of snapshot.state.issues) {
      if (!ids.has(issue.id)) continue;
      for (const file of issueLocationFiles(issue.location)) selectedFiles.add(file);
    }
    // 本次选择没有可解析的位置时同样无法证明安全。
    if (!selectedFiles.size) return true;
    return Array.from(selectedFiles).some((file) => claimedFiles.has(file));
  }

  // 供 UI 预判冲突：空集合不构成冲突，避免未结束的修复会话把空分组误判为阻塞。
  function previewFixConflict(issueIds) {
    const ids = (Array.isArray(issueIds) ? issueIds : []).filter(Boolean);
    if (!ids.length) return false;
    return hasFixConflict(ids);
  }

  // 后台引擎的这条会话是项目被接管时遗留的交接产物：它从未写入 state，也没有任何一方继续跟踪。
  // 此时不能硬删除：宿主删除会连同刚启动的回合与记录一起丢弃，用户事后无从追溯这一批是否执行过。
  // 归档保留会话与已产生的内容，符合「交接」而非「用户主动清理」的语义；归档同样会中止回合，
  // 因此这里保住的是记录，而不是这次模型调用。
  // 主引擎路径仍是用户明确放弃的一次性会话，沿用硬删除，避免归档列表堆积。
  async function closeConversation(conversationId) {
    if (!conversationId) return;
    if (headless) {
      // 归档失败也不降级为删除：交接场景宁可留下一条未归档会话，也不能不可恢复地删。
      await runWrite("conversations.archive", { conversationIds: [conversationId] });
      return;
    }
    const removed = await runWrite("conversations.remove", { conversationId });
    if (!removed.ok) await runWrite("conversations.archive", { conversationIds: [conversationId] });
  }

  // 新建会话后把宿主界面切到该会话：宿主的 conversations.create 只负责写库，
  // 不会改变当前选中会话，用户原本需要自己在侧栏再点一次。
  // 切换失败不应影响已创建的会话与跟踪流程，因此只返回结果不抛错。
  async function activateConversation(conversationId) {
    if (!conversationId) return false;
    const result = await runWrite("conversations.activate", { conversationId });
    return Boolean(result.ok);
  }

  // 后台引擎创建续批 / 复审会话时不能切换宿主界面，否则用户正在看的项目会被悄悄换走；
  // 结果仍会写入项目状态，监控面板上的进度继续更新。
  async function activateCreatedConversation(conversationId) {
    if (headless) return true;
    return activateConversation(conversationId);
  }

  async function runWrite(actionId, params) {
    try {
      return await api.write.run(actionId, params);
    } catch (error) {
      return { ok: false, action: actionId, error: String(error?.message || error) };
    }
  }

  // 创建会话：宿主的 conversations.create 会先校验档案是否存在，档案被删除或改名时
  // 抛 "Unknown API profile" 且不建会话（校验在建会话之前，重试不会留下重复会话）。
  // 只对这种失败去掉绑定重试一次，避免审查 / 修复 / 续批 / 复审全部无法启动；
  // 其余失败原样返回，调用方现有的错误处理语义不变。
  async function createConversation(params) {
    const bound = normalizeApiProfile(params?.apiProfile);
    // 去掉档案绑定时模型一并清空：模型属于档案所在的渠道，换成别的渠道后旧模型
    // 可能不存在，会话能建成但首个回合会失败，用户只看到「会话已建立但拿不到结果」。
    const unboundParams = { ...params, apiProfile: "", model: "" };
    // 已判失效的档案跳过首次带绑定尝试：回退逻辑已判定过该档案不可用，直接以
    // 空档案创建，避免写盘失败（设置仍残留失效档案名）时续批/复审每批都先失败
    // 一次再回退、重复无效创建调用；首次回退时已提示过，这里不再重复提示。
    if (bound && invalidApiProfiles.has(bound)) {
      // 设置当前仍指向该档案才视为残留失效值，跳过绑定避免重复失败重试；
      // 设置已改选其它档案或已清空时缓存不再适用，删除后走正常绑定路径，
      // 防止用户重新绑定后被静默忽略。
      if (normalizeApiProfile(store.get().settings?.apiProfile) === bound) {
        return runWrite("conversations.create", unboundParams);
      }
      invalidApiProfiles.delete(bound);
    }
    const created = await runWrite("conversations.create", params);
    if (created.ok || !bound) return created;
    if (!/Unknown API profile/i.test(String(created.error || ""))) return created;
    const fallback = await runWrite("conversations.create", unboundParams);
    if (!fallback.ok) return fallback;
    // 回退说明随结果返回，由调用方并入随后的成功提示：直接在这里写 toast 会被
    // 创建成功后的提示覆盖，用户几乎看不到回退原因。
    const cleared = await clearInvalidApiProfile(bound);
    // 设置未能清空（写盘失败、store 回滚保留失效档案名）时记录该档案：
    // 本运行期间后续批次命中缓存直接跳过绑定，避免重复失败重试。
    if (!cleared) invalidApiProfiles.add(bound);
    return { ...fallback, apiProfileFallback: bound, apiProfileCleared: cleared };
  }

  // 回退成功说明生效设置里的档案绑定已失效：清空实际生效来源（项目覆盖或全局），
  // 避免之后每轮创建会话都先失败再重试。只清理仍然是同一个档案名的值，
  // 避免覆盖用户在等待期间做出的新选择。
  async function clearInvalidApiProfile(name) {
    const snapshot = store.get();
    const override = snapshot.settingsOverride || null;
    const scoped = hasExecutionOverride(override, "apiProfile");
    const globalProfile = normalizeApiProfile(
      snapshot.settingsGlobal?.apiProfile ?? snapshot.settings?.apiProfile,
    );
    const effective = normalizeApiProfile(scoped ? override.apiProfile : globalProfile);
    if (effective !== name) {
      invalidApiProfiles.delete(name);
      return true;
    }
    // 模型与档案属于同一条渠道绑定：档案失效后设置里残留的旧模型仍会被后续会话
    // 下发，会话能建成但首个回合会失败，因此清档案时把同一作用域的模型一并清空
    // （存储层把空模型归一化为「跟随渠道默认」）。没有显式模型时不写这个键。
    const profileClear = normalizeModel(snapshot.settings?.model)
      ? { apiProfile: "", model: "" }
      : { apiProfile: "" };
    // 项目覆盖里的「跟随全局设置」是删除这条字段：空串在存储层会被当作「未覆盖」，
    // 而会话创建时的空串表示「跟随宿主当前激活档案」，用它清项目层会把全局选定的档案压掉。
    if (scoped) {
      const projectResult = await setSettings(profileClear, { scope: "project" });
      // 与下方全局清理同口径：persisted === false 且无 error 表示设置读取失败、只改了内存，
      // 本次运行仍已生效；有 error 表示写盘失败且内存已回滚，交给提示文案让用户手动处理。
      const projectCleared =
        projectResult.ok || (projectResult.persisted === false && !projectResult.error);
      if (!projectCleared) return false;
      // 全局层没有指向同一个失效档案时，删除项目覆盖已经回到有效的全局选择，到此结束。
      if (globalProfile !== name) {
        invalidApiProfiles.delete(name);
        const projectDialog = store.get().dialog;
        if (
          projectDialog &&
          projectDialog.type === "settings" &&
          projectDialog.settingsScope === "project" &&
          normalizeApiProfile(projectDialog.apiProfile) === name
        ) {
          // 覆盖已删除：表单回到全局选择，避免用户再次保存时把失效档案写回覆盖。
          // 项目作用域草稿里的失效档案名同样丢弃，否则切回项目会把已失效的选择重新填回。
          // 项目覆盖的模型随档案一并清除：表单回到全局模型（全局档案也失效时回到渠道默认）。
          store.set({
            dialog: {
              ...projectDialog,
              apiProfile: globalProfile,
              projectApiProfile: null,
              model: normalizeModel(projectDialog.globalModel),
              projectModel: null,
              scopeDrafts: dropScopeDraft(
                dropScopeDraft(projectDialog.scopeDrafts, "project", "apiProfile"),
                "project",
                "model",
              ),
            },
          });
        }
        return true;
      }
    }
    const result = await setSettings(profileClear, { scope: "global" });
    // persisted === false 且无 error 表示设置读取失败、只改了内存，本次运行仍已生效；
    // 有 error 表示写盘失败且内存已回滚，交给提示文案让用户手动处理。
    const cleared = result.ok || (result.persisted === false && !result.error);
    if (!cleared) return false;
    // 设置已成功清空：移除失效缓存，用户重新绑定同名档案后不再被误判跳过绑定。
    invalidApiProfiles.delete(name);
    const dialog = store.get().dialog;
    // 设置弹窗同时打开时同步对应作用域的选择与基线，避免用户保存弹窗时把失效值再写回去。
    if (dialog && dialog.type === "settings" && normalizeApiProfile(dialog.apiProfile) === name) {
      // 全局清理已落盘：store.settings 是按最新全局设置重算的生效值。
      const effectiveModel = normalizeModel(store.get().settings?.model);
      // 项目没有模型覆盖时，表单模型只是全局模型的快照（见 openSettingsDialog 的
      // `projectModel ?? globalModel`）：全局模型已清空，表单必须同步，否则弹窗会立刻
      // 出现「未保存的改动」，保存时把失效渠道的模型写成项目覆盖。
      const projectHasModel = dialog.projectModel !== null && dialog.projectModel !== undefined;
      // 全局档案被清空时基线与全局选择一并清空，弹窗保存不会按旧基线写回失效值；
      // 项目作用域只清该项目的覆盖值（null 表示没有覆盖，即跟随全局选择），全局基线保持不变。
      // 对应作用域的草稿也一并丢弃该字段：草稿里仍是失效档案名时，切回作用域会把它填回，
      // 保存时又会被写回设置，与本次清空的目的相反。
      // 全局档案已清空，全局模型同口径清掉：项目作用域弹窗只同步全局值，
      // 项目覆盖是否一并删除取决于本次是否清过项目层（scoped）。
      const patch =
        dialog.settingsScope === "project"
          ? {
              apiProfile: "",
              // 全局档案已被清空：项目作用域弹窗里的全局快照必须一起清空。否则模型下拉会
              // 按已删除的档案请求 apiModels（settingsModelProfile 在项目作用域、表单档案
              // 为空时回落 globalApiProfile），切回「全局默认」也会预填这个已不存在的档案。
              globalApiProfile: "",
              projectApiProfile: null,
              globalModel: "",
              // 「当前生效」行同步为清空后的模型，不再显示已失效渠道的模型名。
              effectiveModel,
              ...(scoped
                ? {
                    model: "",
                    projectModel: null,
                    scopeDrafts: dropScopeDraft(
                      dropScopeDraft(dialog.scopeDrafts, "project", "apiProfile"),
                      "project",
                      "model",
                    ),
                  }
                : {
                    ...(projectHasModel ? {} : { model: effectiveModel }),
                    // 项目模型草稿只是全局旧模型的副本时一并丢弃：切回项目会把旧模型
                    // 填回表单，保存时同样会写成项目覆盖。
                    scopeDrafts: projectHasModel
                      ? dropScopeDraft(dialog.scopeDrafts, "project", "apiProfile")
                      : dropScopeDraft(
                          dropScopeDraft(dialog.scopeDrafts, "project", "apiProfile"),
                          "project",
                          "model",
                        ),
                  }),
            }
          : {
              apiProfile: "",
              globalApiProfile: "",
              // 全局模型随失效档案一并清空：表单回到「跟随供应商默认模型」。
              model: "",
              globalModel: "",
              effectiveModel,
              baseline: { ...dialog.baseline, apiProfile: "" },
              scopeDrafts: dropScopeDraft(
                dropScopeDraft(dialog.scopeDrafts, "global", "apiProfile"),
                "global",
                "model",
              ),
            };
      store.set({ dialog: { ...dialog, ...patch } });
    }
    return true;
  }

  // 把 API 档案回退说明并入本次成功提示：创建成功的提示由调用方统一发出，
  // 这里只做文案拼接，避免回退提示被随后的成功提示覆盖。
  function withApiProfileFallback(created, text) {
    const name = normalizeApiProfile(created?.apiProfileFallback);
    if (!name) return text;
    const key =
      created.apiProfileCleared === false
        ? "fx.toast.apiProfileFallbackManual"
        : "fx.toast.apiProfileFallback";
    return `${text} ${t(key, { name })}`;
  }

  // 展示栈满时优先淘汰最早的非错误条目：一次收尾会连续产生「修复完成 → 暂存失败 →
  // 清理完成」，按插入顺序截断会让错误提示被随后的成功提示挤掉。全部是错误时仍淘汰
  // 最早一条，避免提示层与计时器无界增长；刚插入的条目不会被自己挤掉。
  function pruneToasts(list, keepId) {
    while (list.length > TOAST_STACK_MAX) {
      let index = list.findIndex((item) => item.id !== keepId && item.kind !== "error");
      if (index < 0) index = list.findIndex((item) => item.id !== keepId);
      if (index < 0) break;
      const [dropped] = list.splice(index, 1);
      const timer = toastTimers.get(dropped.id);
      if (timer) {
        clearTimeout(timer);
        toastTimers.delete(dropped.id);
      }
    }
    return list;
  }

  // 同一句提示文案在展示栈里只保留一份：连续操作重复触发同一提示时，只比较
  // 最后一条会把同一句话以不同 kind 再入栈一次（中间插入过别的提示时更明显），
  // 界面上表现为最底部那条提示出现两次。被移除条目的停留计时一并清理。
  function dropToastsByText(list, text, keepId) {
    const kept = [];
    for (const item of list) {
      if (item.id === keepId || item.text !== text) {
        kept.push(item);
        continue;
      }
      const timer = toastTimers.get(item.id);
      if (timer) {
        clearTimeout(timer);
        toastTimers.delete(item.id);
      }
    }
    return kept;
  }

  function setToast(kind, text) {
    if (!text) return;
    const id = ++toastSeq;
    store.set({ toast: { kind, text } });
    // 展示栈保留最近几条，其中错误条目优先保留。
    const stack = store.get().toasts || [];
    const last = stack[stack.length - 1];
    if (last && last.text === text && last.kind === kind) {
      // 最后一条已经完全相同：不重复入栈，也不重置它的停留计时；
      // 但仍清掉更早的同文本残留（旧数据或同文案换过 kind 的情形）。
      const cleaned = dropToastsByText(stack, text, last.id);
      if (cleaned.length !== stack.length) store.set({ toasts: cleaned });
    } else {
      const kept = dropToastsByText(stack, text, "");
      store.set({ toasts: pruneToasts([...kept, { id, kind, text }], id) });
      const timer = setTimeout(() => {
        toastTimers.delete(id);
        const current = store.get().toasts || [];
        const next = current.filter((item) => item.id !== id);
        if (next.length !== current.length) store.set({ toasts: next });
      }, kind === "error" ? TOAST_ERROR_MS : TOAST_MS);
      toastTimers.set(id, timer);
    }
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      const current = store.get().toast;
      if (current && current.text === text) store.set({ toast: null });
    }, 6000);
  }

  // 供监控面板等外部控制器显示提示：后台引擎的 toast 不会渲染在界面上，
  // 由主引擎统一提示，避免用户点了按钮却看不到执行结果。
  function showToast(kind, text) {
    setToast(kind, text);
  }

  function clearToast() {
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    for (const timer of toastTimers.values()) clearTimeout(timer);
    toastTimers.clear();
    if (store.get().toast || (store.get().toasts || []).length) {
      store.set({ toast: null, toasts: [] });
    }
  }

  // 弹窗内的动作失败同时写入 dialog.error：toast 会消失，内联错误必须保留到用户重试或关闭。
  function setDialogError(type, message) {
    const dialog = store.get().dialog;
    if (!dialog || dialog.type !== type) return;
    store.set({ dialog: { ...dialog, error: message } });
  }

  function setActivity(patch) {
    const current = store.get().activity;
    if (!current) return;
    store.set({ activity: { ...current, ...patch } });
  }

  function updateActivityProgress(conversationId, phase, message) {
    const current = store.get().activity;
    if (!current || current.conversationId !== conversationId) return;
    if (current.phase === phase && current.message === message) return;
    store.set({ activity: { ...current, phase, message } });
  }

  // 活动卡片的进度指标：已接收字符数取正文 + 思考内容，最后更新时间只在
  // 正文、思考、工具调用参数或 runtime token / message 计数确实变化时刷新。
  // 仅宿主持续报告 running 而没有可观测进展时不刷新，卡片才能显示“多久没更新”。
  // 指标只更新 store.activity：state.sessions 里的同一份指标改为落盘时合并，
  // 避免流式期间每轮进展都替换整份 state 引用、触发面板全量重渲染。
  function updateActivityMetrics(conversationId, patch, guard) {
    const current = store.get().activity;
    if (!current || current.conversationId !== conversationId) return;
    const next = { ...current };
    let changed = false;
    if (Number.isFinite(patch?.receivedChars)) {
      const receivedChars = Math.max(0, Math.floor(patch.receivedChars));
      if (receivedChars !== current.receivedChars) {
        next.receivedChars = receivedChars;
        changed = true;
      }
    }
    if (Number.isFinite(patch?.lastUpdateAt) && patch.lastUpdateAt !== current.lastUpdateAt) {
      next.lastUpdateAt = patch.lastUpdateAt;
      changed = true;
    }
    if (!changed) return;
    // 一次指标变化只产生一次 store 通知：界面按活动切片重渲染，issue 列表依赖的集合不变。
    store.set({ activity: next });

    const sessionKey = sessionKeyOf(next.kind);
    const latest = store.get();
    const session = latest.state.sessions[sessionKey];
    if (!session || session.conversationId !== conversationId || session.status !== "running") return;
    // 内存暂存最近指标：saveState 落盘时统一并进 state.sessions，重开工作台仍能恢复真实龄期。
    sessionMetrics.set(conversationId, {
      receivedChars: Number.isFinite(next.receivedChars) ? Math.max(0, Math.floor(next.receivedChars)) : 0,
      lastUpdateAt: Number.isFinite(next.lastUpdateAt) ? next.lastUpdateAt : 0,
    });
    const at = nowMs();
    if (at - (metricsSavedAt.get(conversationId) || 0) < ACTIVITY_METRICS_SAVE_MS) return;
    // 停止后仍在途的指标写盘会用旧快照覆盖接管方的新进度：只接受发起时冻结的代次。
    if (guard && !isProjectCurrent(guard)) return;
    metricsSavedAt.set(conversationId, at);
    // 写盘按会话节流：saveState 内部合并最新指标，终态迁移的保存也会带走最新值。
    void saveState({ projectId: latest.project?.directoryId, lifecycle: guard?.stopEpoch });
  }

  // 落盘前把内存指标合并进待写入的 state：只在保存路径发生，不参与逐轮通知。
  // 指标必须属于同一会话且不早于本批启动时间：续批与旧数据残留值不参与合并。
  function applySessionMetrics(state) {
    const sessions = state?.sessions;
    if (!sessions || !sessionMetrics.size) return state;
    let nextSessions = null;
    for (const key of Object.keys(sessions)) {
      const session = sessions[key];
      if (!session?.conversationId) continue;
      const metrics = sessionMetrics.get(session.conversationId);
      if (!metrics) continue;
      if (metrics.lastUpdateAt < (Number(session.startedAt) || 0)) continue;
      if (session.receivedChars === metrics.receivedChars && session.lastUpdateAt === metrics.lastUpdateAt) {
        continue;
      }
      if (!nextSessions) nextSessions = { ...sessions };
      nextSessions[key] = {
        ...session,
        receivedChars: metrics.receivedChars,
        lastUpdateAt: metrics.lastUpdateAt,
      };
    }
    return nextSessions ? { ...state, sessions: nextSessions } : state;
  }

  async function saveState(scope = {}) {
    const snapshot = store.get();
    const projectId = String(scope.projectId || snapshot.project?.directoryId || "");
    if (!projectId) return { ok: false };
    // 停止后的在途收尾不再写盘：调用方显式传入发起时的生命周期代次，
    // 代次不符即放弃本次写入，交给接管该项目的引擎。
    // 例外：force 表示宿主副作用已经发生（如会话已删除 / 归档），
    // 这笔记录不能丢弃，否则本地状态会与宿主永久不一致。
    if (scope.force !== true && scope.lifecycle !== undefined && scope.lifecycle !== stopEpoch) {
      return { ok: false, stopped: true };
    }
    // 落盘前把内存中的活动指标并进 state：指标只在这里进入持久化与内存态。
    const state = applySessionMetrics(scope.state || snapshot.state);
    const payload = { ...state, projectId, updatedAt: nowMs() };
    // 只有当前项目与目标项目一致时才更新内存态；跨项目写入仍落到捕获项目的 key。
    if (snapshot.project?.directoryId === projectId) store.set({ state: payload });
    if (persistBlocked) {
      setToast("error", t("fx.error.storageBlocked"));
      return { ok: false, blocked: true };
    }
    const key = STORE_PREFIX + projectId;
    saving = saving
      .catch(() => null)
      .then(() => api.storage.setJson(key, payload))
      .then(() => ({ ok: true }))
      .catch((error) => {
        setToast(
          "error",
          t("fx.error.saveFailed", { error: String(error?.cause?.message || error?.message || error) }),
        );
        return { ok: false, error };
      });
    return saving;
  }

  // 清理写盘前的基线读取：同一项目的主引擎与后台引擎各有一份内存状态，
  // 动作前冻结的基线可能早于接管方写入的新进度。这里读取盘上最新状态，
  // 仅在调用方确认它确实更新时作为合并基座；读取失败或没有数据时返回 null。
  async function readPersistedProjectState(projectId, fallbackState) {
    try {
      const raw = await api.storage.getJson(STORE_PREFIX + projectId);
      if (!raw || typeof raw !== "object") return null;
      // normalizeIssueState 会收敛版本与字段，并补齐会话台账。
      const normalized = normalizeIssueState(raw, {
        directoryId: projectId,
        name: String(fallbackState?.projectName || ""),
        path: String(fallbackState?.projectPath || ""),
      });
      // 归一化会给缺失 updatedAt 的历史 / 损坏数据补 nowMs()：那会让旧快照被误判成
      // 「盘上更新」并顶掉内存里更新的进度。这里还原真实时间戳，缺失按 0 处理。
      normalized.updatedAt = Number(raw.updatedAt) || 0;
      return normalized;
    } catch {
      return null;
    }
  }

  // 脚本级设置与项目 issue 分开存储：读取失败时保留默认值，不打断工作台启动。
  async function readSettingsFromStorage() {
    return normalizeSettings(await api.storage.getJson(SETTINGS_KEY));
  }

  // 项目执行覆盖：只含 API 档案与并行上限。单个项目的数据损坏按「没有覆盖」处理，
  // 不能因为一个项目读不出来就让整个工作台回退默认值。
  // strict 用于写盘前重读基线：此时必须区分「读取失败」与「没有覆盖」，读取失败要抛出
  // 让调用方中止保存，否则会以空对象为基线把磁盘上的其它执行字段整份抹掉。
  // 数据损坏不抛出：损坏的原始内容已由存储层备份到 `:corrupt` 键，此时磁盘上已没有
  // 可保留的执行字段，继续写入才能让该项目恢复可用。
  async function readProjectExecutionOverride(projectId, options = {}) {
    if (!projectId) return null;
    try {
      return normalizeExecutionOverride(await api.storage.getJson(PROJECT_SETTINGS_PREFIX + projectId));
    } catch (error) {
      if (options?.strict === true && error?.code !== "parse") throw error;
      return null;
    }
  }

  // 读取结果额外区分「没有覆盖」与「读取失败」：两者都按未覆盖生效，但失败必须留下标记，
  // 否则用户设置过的「仅当前项目」API 档案与并行上限会静默回退到全局默认，界面还提示
  // 「本项目尚未设置独立执行参数」。数据损坏（parse）同样走这个标记：原始内容已被存储层
  // 备份到 `<key>:corrupt`，磁盘上没有可保留的执行字段，本次读取按未覆盖处理但不静默。
  async function readProjectExecutionOverrideResult(projectId) {
    if (!projectId) return { override: null, error: null };
    try {
      const override = normalizeExecutionOverride(
        await api.storage.getJson(PROJECT_SETTINGS_PREFIX + projectId),
      );
      return { override, error: null };
    } catch (error) {
      return {
        override: null,
        error: {
          code: error?.code === "parse" ? "parse" : "read",
          message: String(error?.cause?.message || error?.message || error || ""),
          key: String(error?.storageKey || PROJECT_SETTINGS_PREFIX + projectId),
        },
      };
    }
  }

  // 全局设置变化后重算生效值：项目覆盖优先，其余字段继续取全局默认。
  function applyGlobalSettings(value) {
    store.set({
      settingsGlobal: value,
      settings: mergeExecutionSettings(value, store.get().settingsOverride),
    });
  }

  // 生效设置 = 全局默认 + 当前项目覆盖。项目切换后必须重载，否则会沿用上一个项目的
  // API 档案与并发上限；但项目切换不能重读全局设置：启动时的一次瞬时读取失败会在
  // 第二次读取成功后被静默清除，settingsLoadFailed 契约（首次读取失败即需用户确认）
  // 随之失效。全局设置由启动 / reload 读取一次，之后以内存与 setSettings 落盘结果为准。
  async function loadSettings() {
    let global = DEFAULT_SETTINGS;
    let failed = false;
    try {
      global = await readSettingsFromStorage();
    } catch {
      failed = true;
    }
    const { override, error: overrideError } = await readProjectExecutionOverrideResult(currentProjectId());
    store.set({
      settingsGlobal: global,
      settingsOverride: override,
      settings: mergeExecutionSettings(global, override),
      settingsLoadFailed: failed,
      // 项目覆盖读取失败时生效值已回退到全局默认：单独记录原因，设置弹窗据此提示，
      // 不再把「读取失败」显示成「本项目尚未设置独立执行参数」。
      settingsOverrideError: overrideError,
    });
    return true;
  }

  // 项目覆盖只接受执行字段：弹窗按作用域分开发起，其余设置仍走全局设置。
  // 先读后合，避免读取失败时把磁盘上的其它字段抹掉。
  async function setProjectSettings(patch, options = {}) {
    // 写盘键必须绑定调用方冻结的项目 token：设置弹窗的保存流程在项目侧写入之前
    // 还有一次全局写盘 await，期间切换项目会让 captureProject() 拿到新项目，把本项目的
    // 执行字段或清除覆盖的空对象写到另一个项目上。带 guard 时一律用它，写盘键与
    // 落盘前后的代次校验都落在同一个项目生命周期上。
    const guard = options?.guard || captureProject();
    // 返回结果的 persisted 只表示「是否写盘成功」，各类失败都带 error，据此与 persisted 区分：
    // 1) 项目已切换（前置校验）：未写盘、未改内存，persisted 为 false；
    // 2) 读取基线失败（strict 重读）：未写盘、未改内存，persisted 为 false；
    // 3) 写盘抛错：磁盘保持旧值、内存未改，persisted 为 false。
    // 另有一个落盘成功但内存未更新的分支：写盘完成后才发现项目已切换，其 persisted 为 true
    // （键冻结在旧项目，磁盘确已写入），ok 为 false 只表示内存未更新。
    if (!guard || !isProjectCurrent(guard)) {
      return { ok: false, persisted: false, error: new Error(t("fx.error.projectSwitched")) };
    }
    const before = store.get();
    // 不含任何执行字段的 patch 视为清除：写入空对象，读取侧按「未覆盖」处理。
    const patchHasFields =
      Object.prototype.hasOwnProperty.call(patch, "apiProfile") ||
      Object.prototype.hasOwnProperty.call(patch, "model") ||
      Object.prototype.hasOwnProperty.call(patch, "parallelLimit");
    let base = before.settingsOverride;
    // 只有需要按现有记录合并时才读盘。读取失败不能当成「没有覆盖」：否则本次只改一个
    // 字段会以空对象为基线合并，把磁盘上的其它字段（例如 API 档案覆盖）整份抹掉，
    // 该项目之后会静默改用全局 API 档案。这里中止保存，让用户检查后重试。
    if (patchHasFields && (base === undefined || base === null)) {
      try {
        base = await readProjectExecutionOverride(guard.directoryId, { strict: true });
      } catch (error) {
        setToast(
          "error",
          t("fx.settings.overrideReadFailed", {
            error: String(error?.cause?.message || error?.message || error),
          }),
        );
        return { ok: false, persisted: false, error };
      }
    }
    const merged = patchHasFields ? { ...(base || {}) } : {};
    if (Object.prototype.hasOwnProperty.call(patch, "apiProfile")) {
      merged.apiProfile = normalizeApiProfile(patch.apiProfile);
    }
    if (Object.prototype.hasOwnProperty.call(patch, "model")) {
      merged.model = normalizeModel(patch.model);
    }
    if (Object.prototype.hasOwnProperty.call(patch, "parallelLimit")) {
      // 原样透传：空值/非法值交给下面的 normalizeExecutionOverride 统一丢弃（回退全局），
      // 这里提前归一化会把它变成默认上限并固化进项目覆盖。
      merged.parallelLimit = patch.parallelLimit;
    }
    const next = normalizeExecutionOverride(merged);
    const global = before.settingsGlobal || DEFAULT_SETTINGS;
    try {
      // 清除时写入空对象：读取侧把「没有任何执行字段」视为未覆盖。
      await api.storage.setJson(PROJECT_SETTINGS_PREFIX + guard.directoryId, next || {});
    } catch (error) {
      // 保存流程里的「清除项目覆盖」失败时全局设置可能已经落盘，通用失败文案会误导用户；
      // 这类调用方传 silentToast，改为自己给出区分过的提示。
      if (!options?.silentToast) {
        setToast(
          "error",
          t("fx.settings.failed", {
            error: String(error?.cause?.message || error?.message || error),
          }),
        );
      }
      // 写盘失败：磁盘仍是旧值，本函数又在写盘成功之后才改内存，此处磁盘与内存都未变，
      // persisted 必须为 false。带 error 即区别于 setSettings 的「仅内存生效」返回。
      return { ok: false, persisted: false, error };
    }
    // 写盘期间切换了项目：写入键冻结的是发起时的 directoryId，磁盘内容属于旧项目，
    // 这次落盘本身是正确的；但此刻内存里的 project 已经换成新项目，继续写 store 会把
    // 上一个项目的执行覆盖套成新项目的生效设置（旧 API 档案 / 旧并行上限），并一直残留
    // 到下次切换项目或重开工作台。与 loadSettings 同口径：await 之后再校验一次代次，
    // 失配时只保留落盘结果，不改内存。refreshAutoFixEntry 同样跳过，新项目由自己的
    // loadSettings 重新判定入口。
    if (!isProjectCurrent(guard)) {
      return { ok: false, persisted: true, error: new Error(t("fx.error.projectSwitched")) };
    }
    const effective = mergeExecutionSettings(global, next);
    // 本次保存已成功落盘：读取失败的标记随之失效，否则弹窗会一直提示回退到全局默认。
    store.set({ settingsOverride: next, settings: effective, settingsOverrideError: null });
    refreshAutoFixEntry();
    return { ok: true, persisted: true, settings: effective, override: next };
  }

  // 清除当前项目的执行覆盖：回到完全跟随全局默认。
  async function clearProjectExecutionOverride() {
    const result = await setProjectSettings({});
    if (result.ok) {
      setToast("success", t("fx.settings.projectOverrideCleared"));
      // 只刷新与项目覆盖相关的字段：弹窗里其它未保存的编辑（修复范围、自动化开关、
      // 审查方式等）不能因为这次清除被静默回滚，所以不能用 openSettingsDialog 整体重建。
      const snapshot = store.get();
      if (snapshot.dialog?.type === "settings") {
        const globalSettings = snapshot.settingsGlobal || snapshot.settings || DEFAULT_SETTINGS;
        const effective = result.settings || snapshot.settings || DEFAULT_SETTINGS;
        const globalApiProfile = normalizeApiProfile(globalSettings.apiProfile);
        const globalModel = normalizeModel(globalSettings.model);
        const globalParallelLimit = normalizeParallelLimit(globalSettings.parallelLimit);
        // 覆盖已删除：作用域与 openSettingsDialog 的口径一致回到全局默认，
        // 执行字段一并展示全局值，避免保存时把项目作用域的草稿写进全局设置。
        updateDialog({
          settingsScope: "global",
          hasProjectOverride: false,
          // 项目覆盖已清除：项目作用域的草稿随之失效，否则切回「仅当前项目」会看到
          // 已被清除的旧值，并在保存时静默重建刚删除的覆盖。全局草稿不受影响。
          scopeDrafts: dropScopeDraft(snapshot.dialog.scopeDrafts, "project"),
          // 清除成功即恢复为正常的「跟随全局」：上一轮读取失败的告警随之失效。
          overrideUnavailable: false,
          overrideError: "",
          overrideErrorKey: "",
          projectApiProfile: null,
          projectModel: null,
          projectParallelLimit: null,
          effectiveApiProfile: normalizeApiProfile(effective.apiProfile),
          effectiveModel: normalizeModel(effective.model),
          effectiveParallelLimit: normalizeParallelLimit(effective.parallelLimit),
          apiProfile: globalApiProfile,
          model: globalModel,
          parallelLimit: globalParallelLimit,
          // 清除成功即回到「跟随全局」：上一轮失败留下的内联错误随之失效。
          error: "",
        });
      }
    } else {
      // 失败必须在弹窗内说明原因：项目已切换等分支此前只返回结果，按钮看起来毫无反应。
      const detail = String(result?.error?.cause?.message || result?.error?.message || result?.error || "");
      setDialogError(
        "settings",
        detail === t("fx.error.projectSwitched")
          ? t("fx.error.projectSwitched")
          : t("fx.settings.projectOverrideClearFailed", {
              error: detail || t("fx.error.projectSwitched"),
            }),
      );
    }
    return result;
  }

  async function setSettings(patch, options = {}) {
    if (options?.scope === "project") {
      // guard 由调用方在发起写入时冻结：省略时按调用时的当前项目取键，与既有语义一致。
      return await setProjectSettings(patch, {
        guard: options?.guard,
        silentToast: options?.silentToast,
      });
    }
    const before = store.get();
    let base = before.settingsGlobal || before.settings;
    let loaded = !before.settingsLoadFailed;
    // 读取失败时内存里是默认值：写盘前再读一次，避免把默认值整份覆盖用户配置。
    if (!loaded) {
      try {
        base = await readSettingsFromStorage();
        loaded = true;
        store.set({ settingsGlobal: base, settings: mergeExecutionSettings(base, before.settingsOverride), settingsLoadFailed: false });
      } catch {
        // 仍读不到：本次只更新内存，不落盘，保留读取失败标记。
      }
    }
    // customPrompts 需要按槽位深层合并：弹窗可能只提交改动的槽位，
    // 直接整份覆盖会把未提交槽位的用户配置重置为默认空值。
    const merged = { ...base, ...patch };
    if (patch.customPrompts) {
      merged.customPrompts = { ...base.customPrompts, ...patch.customPrompts };
    }
    const next = normalizeSettings(merged);
    // 显式确认自动修复才写入确认凭据：确认框点开始，或在设置里把开关打开。
    // 关闭开关不再算确认，避免「关闭后又被当成已确认」被后台路径继承。
    if (patch?.autoFixOptIn === true || patch?.autoFixAfterReview === true) {
      next.autoFixOptIn = true;
      next.autoFixOptInConfirmedAt = nowMs();
    }
    if (!loaded) {
      applyGlobalSettings(next);
      refreshAutoFixEntry();
      return { ok: false, persisted: false, settings: next };
    }
    applyGlobalSettings(next);
    refreshAutoFixEntry();
    try {
      await api.storage.setJson(SETTINGS_KEY, next);
      // 设置已成功落盘，读取失败的降级状态随之解除。
      store.set({ settingsLoadFailed: false });
      // 关闭自动修复即作废当前审查尚未派发的范围：派发与恢复共用「当前开关可否决」的口径，
      // 避免用户重新开启后补派发本轮已经取消的自动修复。没有范围时不会产生额外写盘。
      if (next.autoFixAfterReview !== true) {
        try {
          await clearReviewAutoFixIds(captureProject());
        } catch {
          // 项目状态写失败不能反过来让设置保存显示失败：当前开关关闭时范围同样无法被恢复。
        }
      }
      // settingsLoadFailed 解除后才能重新判定入口：设置恢复时旧轮次可能应重新显示。
      refreshAutoFixEntry();
      return { ok: true, persisted: true, settings: next };
    } catch (error) {
      // 写盘失败时回滚到本次合并前的可信基底，避免未保存的值继续参与后续逻辑。
      applyGlobalSettings(base);
      setToast(
        "error",
        t("fx.settings.failed", {
          error: String(error?.cause?.message || error?.message || error),
        }),
      );
      return { ok: false, persisted: false, error };
    }
  }

  // 自动修复的显式确认凭据：旧版本推断出的 autoFixOptIn 不能证明用户在新版本确认过，
  // 只有确认框 / 显式开启开关写入的时间戳才算，避免升级后无人值守地修改工作区。
  function hasConfirmedAutoFix(settings) {
    return (
      settings?.autoFixAfterReview === true &&
      settings?.autoFixOptIn === true &&
      Number(settings?.autoFixOptInConfirmedAt) > 0
    );
  }

  // 开关变化后立即同步列表入口：关闭自动修复时收起「开始自动修复」，避免误导。
  // 只收起不创建：入口的创建仍由 setProject / 审查收尾负责，避免脱离上下文复活旧轮次。
  function refreshAutoFixEntry() {
    const snapshot = store.get();
    if (snapshot.status !== "ready") return;
    if (resolveAutoFixRound(snapshot.state, snapshot).enabled) return;
    if (snapshot.pendingAutoFix) store.set({ pendingAutoFix: null });
  }

  async function readDirectory(path) {
    const snow = window.snow;
    if (!snow || typeof snow.readDirectoryEntries !== "function") {
      throw new Error("readDirectoryEntries unavailable");
    }
    const entries = await snow.readDirectoryEntries(path);
    return (Array.isArray(entries) ? entries : [])
      .filter((entry) => !(entry.isDirectory && TREE_IGNORED_DIRS.has(entry.name)))
      .sort((left, right) => {
        if (left.isDirectory !== right.isDirectory) return left.isDirectory ? -1 : 1;
        return String(left.name).localeCompare(String(right.name), "zh-CN");
      })
      .slice(0, TREE_LOAD_LIMIT);
  }

  // 让已打开的审查弹窗跟随 Git 数据刷新：只保留仍然存在的勾选项。
  function syncReviewDialog() {
    const snapshot = store.get();
    const dialog = snapshot.dialog;
    if (!dialog || dialog.type !== "review") return;
    // 弹窗属于打开它的项目：切换项目后旧弹窗的勾选不能回填到新项目。
    if (dialog.directoryId && dialog.directoryId !== snapshot.project?.directoryId) return;
    const git = snapshot.git;
    const files = git.status?.files || [];
    const stagedKeys = new Set(files.filter(isStagedFile).map((file) => `staged:${file.path}`));
    const unstagedKeys = new Set(files.filter(isUnstagedFile).map((file) => `unstaged:${file.path}`));
    const commitKeys = new Set((git.commits || []).map((commit) => `commit:${commit.hash}`));
    // 沙箱档先拿到仓库状态、git log 稍后才返回：提交列表未就绪时不能把「未知」
    // 当成「提交都已消失」，否则刷新会清空用户已勾选的提交。
    const commitsReady = Boolean(git.panelOpen) || Boolean(git.commandLoading);
    store.set({
      dialog: {
        ...dialog,
        staged: dialog.staged.filter((key) => stagedKeys.has(key)),
        unstaged: dialog.unstaged.filter((key) => unstagedKeys.has(key)),
        commits: commitsReady ? dialog.commits.filter((key) => commitKeys.has(key)) : dialog.commits,
        loading: Boolean(git.loading),
      },
    });
  }

  // 统一合并 git 片段：避免整对象替换丢掉命令通道的加载/错误状态。
  function setGit(patch, expectedProjectId) {
    if (expectedProjectId && currentProjectId() !== expectedProjectId) return false;
    store.set({ git: { ...store.get().git, ...patch } });
    return true;
  }

  async function loadGit() {
    const seq = ++gitSeq;
    const project = store.get().project;
    const directoryId = project?.directoryId || "";
    const stale = () => seq !== gitSeq || (directoryId && currentProjectId() !== directoryId);
    if (!project?.path) {
      setGit({ loading: false, error: "", status: null, commits: [], panelOpen: false });
      syncReviewDialog();
      return;
    }
    const appSnow = typeof window !== "undefined" ? window.snow : null;
    setGit({ loading: true, error: "" }, directoryId);
    try {
      if (appSnow && typeof appSnow.gitStatus === "function") {
        const [status, commits] = await Promise.all([
          appSnow.gitStatus(project.path),
          typeof appSnow.gitLog === "function" ? appSnow.gitLog(project.path, 0, COMMIT_LIMIT) : Promise.resolve([]),
        ]);
        if (stale()) return;
        setGit(
          {
            loading: false,
            error: "",
            status,
            commits: Array.isArray(commits) ? commits : [],
            panelOpen: true,
          },
          directoryId,
        );
        syncReviewDialog();
        return;
      }
      // 沙箱档拿不到 window.snow：仓库状态走脚本元数据 git 域，
      // 提交记录只来自只读 git log 命令通道；命令返回前不预置提交。
      const response = await api.metadata.get("git", {
        params: { projectPath: project.path, projectId: project.directoryId },
      });
      if (stale()) return;
      const status = response?.domains?.git?.status || null;
      setGit(
        {
          loading: false,
          error: "",
          status,
          commits: [],
          panelOpen: false,
        },
        directoryId,
      );
      syncReviewDialog();
      void autoLoadCommits({ directoryId, epoch: projectEpoch });
    } catch (error) {
      if (stale()) return;
      setGit(
        {
          loading: false,
          error: String(error?.message || error),
          status: null,
          commits: [],
          panelOpen: false,
        },
        directoryId,
      );
      syncReviewDialog();
    }
  }

  // 沙箱档没有 git IPC：借宿主内置终端 MCP 工具执行只读 git log，取回 stdout。
  // 命令固定、只读，不接受自由输入。
  // silent=true 时不弹 toast：自动补数据不应该打断用户。
  async function loadCommitsViaCommand(options) {
    const silent = Boolean(options?.silent);
    const snapshot = store.get();
    const project = snapshot.project;
    if (!project?.path) {
      if (!silent) setToast("error", t("fx.toast.noProject"));
      return;
    }
    // 必须先检查在途命令再取序号：被 commandLoading 拦下的重复调用若推进 commandSeq，
    // 会让真正在途的调用变成 stale，结果被丢弃且 loading 永远不复位。
    if (snapshot.git.commandLoading) return;
    const seq = ++commandSeq;
    const directoryId = project?.directoryId || "";
    const stale = () => seq !== commandSeq || (directoryId && currentProjectId() !== directoryId);
    store.set({ git: { ...store.get().git, commandLoading: true, commandError: "" } });

    const args = {
      command: buildCommitLogCommand(COMMIT_COMMAND_LIMIT),
      description: t("fx.review.commitsDescription"),
      workingDirectory: project.path,
      timeout: 20000,
    };

    // native 只认内部全名；公开名在旧宿主/新宿主上可能被直接透传，逐个尝试。
    let result = null;
    let lastError = "";
    for (const toolFullName of BASH_TOOL_NAMES) {
      result = await runWrite("mcpTools.call", { toolFullName, projectId: project.directoryId, args });
      // 项目在等待期间被切换：丢弃本次结果，避免写错项目。
      if (stale()) return;
      if (result.ok) break;
      lastError = String(result.error || "");
      // 只有「名字解析不到」才换下一个名字；权限/启用状态问题换名字也没用。
      if (!/no longer available|Invalid MCP tool name|Unknown tool/i.test(lastError)) break;
    }

    const fail = (message) => {
      if (stale()) return;
      store.set({ git: { ...store.get().git, commandLoading: false, commandError: message } });
      if (!silent) setToast("error", t("fx.review.commitsFailed", { error: message }));
    };

    if (!result || !result.ok) {
      const denied = result?.denied?.reason;
      if (denied === "write-declaration-missing") {
        commitCommandUnavailable = true;
        fail(t("fx.review.commitsDenied"));
        return;
      }
      const unavailable =
        /no longer available|Unknown tool|Invalid MCP tool name|is disabled by default|is disabled for the current project|disabled by Lite mode/i.test(
          lastError,
        );
      if (unavailable) commitCommandUnavailable = true;
      fail(unavailable ? t("fx.review.commitsToolUnavailable") : lastError || "mcpTools.call failed");
      return;
    }

    const payload = readToolPayload(result.data);
    if (!payload) {
      fail("empty tool result");
      return;
    }
    const stdout = String(payload.stdout || "");
    const stderr = String(payload.stderr || "");
    const exitCode = payload.exitCode;
    if (payload.error || (typeof exitCode === "number" && exitCode !== 0)) {
      const detail = String(payload.error || stderr || `exit code ${exitCode}`).trim();
      fail(detail.split(/\r?\n/)[0] || "git log failed");
      return;
    }

    if (stale()) return;
    const commits = parseCommitLog(stdout, COMMIT_COMMAND_LIMIT);
    store.set({
      git: {
        ...store.get().git,
        commandLoading: false,
        commandError: "",
        commits,
        panelOpen: true,
      },
    });
    syncReviewDialog();
    if (!silent) setToast("info", t("fx.review.commitsLoaded", { count: commits.length }));
  }

  // 打开审查弹窗 / 刷新时自动补提交记录：同一轮只尝试一次，避免和宿主渲染互相触发。
  // 只在审查弹窗打开时执行，避免用户没看审查面板时也跑命令。
  async function autoLoadCommits(options) {
    if (commitCommandUnavailable) return;
    if (commitAutoTried) return;
    const snapshot = store.get();
    if (snapshot.dialog?.type !== "review") return;
    // status 为 null 表示 git 元数据暂时读不到，仍允许命令通道尝试；
    // 只有明确不是 Git 仓库时才跳过，避免每次打开弹窗都执行注定失败的 git log。
    if (snapshot.git.status?.isRepo === false) return;
    if (!canRunCommitCommand()) return;
    if (!snapshot.project?.path) return;
    if (options?.directoryId && currentProjectId() !== options.directoryId) return;
    if (options?.epoch !== undefined && options.epoch !== projectEpoch) return;
    if (snapshot.git.commandLoading) return;
    if ((snapshot.git.commits || []).length > 0) return;
    commitAutoTried = true;
    await loadCommitsViaCommand({ silent: true });
  }

  // 完全权限档能直接调 gitLog 时不需要这条命令通道。
  function canRunCommitCommand() {
    const appSnow = typeof window !== "undefined" ? window.snow : null;
    return !(appSnow && typeof appSnow.gitLog === "function");
  }

  async function loadRootTree() {
    const seq = ++treeSeq;
    const project = store.get().project;
    if (!project?.path) return;
    const directoryId = project.directoryId;
    const rootPath = project.path;
    const stale = () => seq !== treeSeq || currentProjectId() !== directoryId || store.get().tree.root !== rootPath;
    const appSnow = typeof window !== "undefined" ? window.snow : null;
    const canRead = Boolean(appSnow && typeof appSnow.readDirectoryEntries === "function");
    store.set({
      tree: { root: rootPath, nodes: [], expanded: {}, loading: {}, error: "", unavailable: !canRead },
    });
    if (project.kind !== "local" || !canRead) return;
    try {
      const entries = await readDirectory(project.path);
      if (stale()) return;
      store.set({ tree: { ...store.get().tree, nodes: toTreeNodes(entries), error: "" } });
    } catch (error) {
      if (stale()) return;
      store.set({ tree: { ...store.get().tree, error: String(error?.message || error) } });
    }
  }

  async function toggleDirectory(node) {
    const tree = store.get().tree;
    const expanded = { ...tree.expanded };
    if (expanded[node.path]) {
      delete expanded[node.path];
      store.set({ tree: { ...tree, expanded } });
      return;
    }
    expanded[node.path] = true;
    store.set({ tree: { ...tree, expanded } });
    if (node.loaded || node.loading) return;
    await loadChildren(node.path);
  }

  async function loadChildren(path) {
    const directoryId = currentProjectId();
    const rootPath = store.get().tree.root;
    const seq = (childSeq.get(path) || 0) + 1;
    childSeq.set(path, seq);
    const stale = () =>
      currentProjectId() !== directoryId ||
      store.get().tree.root !== rootPath ||
      childSeq.get(path) !== seq;
    const tree = store.get().tree;
    store.set({ tree: { ...tree, loading: { ...tree.loading, [path]: true } } });
    try {
      const entries = await readDirectory(path);
      if (stale()) return;
      const current = store.get().tree;
      const loading = { ...current.loading };
      delete loading[path];
      const nodes = updateTreeNodes(current.nodes, path, (node) => ({
        ...node,
        children: toTreeNodes(entries),
        loaded: true,
        error: "",
      }));
      store.set({ tree: { ...current, nodes, loading } });
    } catch (error) {
      if (stale()) return;
      const current = store.get().tree;
      const loading = { ...current.loading };
      delete loading[path];
      const nodes = updateTreeNodes(current.nodes, path, (node) => ({
        ...node,
        loaded: false,
        error: String(error?.message || error),
      }));
      store.set({ tree: { ...current, nodes, loading } });
    } finally {
      if (childSeq.get(path) === seq) childSeq.delete(path);
    }
  }

  // 活动 / 会话类型与 state.sessions 的键一一对应。
  function sessionKeyOf(kind) {
    return kind === "verify" ? "verify" : kind === "fix" ? "fix" : "review";
  }

  function sessionActivityBase(kind, session) {
    return {
      kind,
      conversationId: session.conversationId,
      startedAt: session.startedAt,
      // 两级计时：flowStartedAt 是整条流程起点（审查开始），stageStartedAt 是当前阶段
      // （审查 / 修复 / 复审）的起点，二者都跨批次稳定；0 表示旧数据未记录，按本批起点展示。
      flowStartedAt: Number(session.flowStartedAt) || 0,
      stageStartedAt: Number(session.stageStartedAt) || 0,
      phase: "waiting",
      message: "",
      error: "",
      issueIds: session.issueIds || [],
      batchNumber: session.batchNumber || 1,
      batchTotal: session.batchTotal || 1,
      receivedChars: Math.max(0, Math.floor(Number(session.receivedChars) || 0)),
      // 续批与旧数据可能残留上一批的最后更新时刻：展示龄期不得早于本批启动时间。
      lastUpdateAt:
        Math.max(Number(session.lastUpdateAt) || 0, Number(session.startedAt) || 0) || nowMs(),
    };
  }

  // 解析失败原因：把结构化 reason 翻成一句可执行的话，并附上解析器给出的位置信息。
  // 同一份回复再解析一次仍是同样的坏 JSON，用户真正需要的是「哪里不对」与下一步。
  const PARSE_REASON_KEYS = {
    "fence-missing": "fx.parse.reason.fenceMissing",
    "json-invalid": "fx.parse.reason.jsonInvalid",
    "shape-mismatch": "fx.parse.reason.shapeMismatch",
    "rows-unusable": "fx.parse.reason.rowsUnusable",
    "no-usable-rows": "fx.parse.reason.rowsUnusable",
    "empty-array": "fx.parse.reason.emptyArray",
    "output-truncated": "fx.parse.reason.truncated",
  };

  // 解析失败的原因细节：JSON.parse 的英文报错不直接展示，只用于换算出可定位的本地化说明。
  // 没有可用细节时返回空串，调用方改用不含原因段的完整句，避免出现「…不合法：」这类断句。
  function localizeParseDetail(source) {
    const reason = String(source?.reason || "");
    if (reason === "json-invalid") {
      if (String(source?.detailCode || "") === "empty-content") return t("fx.parse.reason.detailEmpty");
      const line = Number(source?.detailLine) || 0;
      const column = Number(source?.detailColumn) || 0;
      if (line > 0 && column > 0) {
        // 修复变体的行列按修复后的文本换算：文案必须说明基准，否则用户按原回复数行会对不上。
        return t(source?.detailRepaired ? "fx.parse.reason.detailAtRepaired" : "fx.parse.reason.detailAt", {
          line,
          column,
        });
      }
      return t("fx.parse.reason.detailUnknown");
    }
    if (reason === "rows-unusable" || reason === "no-usable-rows") return String(source?.detail || "");
    return "";
  }

  function describeParseFailure(source, fence, fallbackKey) {
    const reasonKey = PARSE_REASON_KEYS[String(source?.reason || "")] || "";
    if (!reasonKey) return t(fallbackKey);
    const detail = localizeParseDetail(source);
    const reasonText = detail ? t(reasonKey, { fence, detail }) : t(reasonKey, { fence });
    return `${t(fallbackKey)} ${reasonText}`;
  }

  function describeSessionError(lastError, lastErrorDetail) {
    if (!lastError || lastError === "timeout") return "";
    // 解析失败时持久化的说明已含基础提示与原因：重开工作台后直接复用，避免重复拼接。
    const detail = String(lastErrorDetail || "").trim();
    if (detail) return detail;
    if (lastError === "parse-failed") return t("fx.toast.fixParseFailed");
    if (lastError === "verify-parse-failed") return t("fx.toast.verifyParseFailed");
    if (lastError === "verify-expired") return t("fx.toast.verifyExpired");
    if (lastError === "verify-batch-create-failed") return t("fx.activity.verifyBatchFailed");
    if (lastError === "review-parse-failed") return t("fx.toast.reviewParseFailed");
    if (lastError === "session-interrupted") return t("fx.activity.sessionInterrupted");
    if (lastError === "session-empty-response") return t("fx.activity.sessionEmptyResponse");
    if (lastError === "no-new-reply") return t("fx.activity.noNewReply");
    if (lastError === "reply-not-started") return t("fx.activity.replyNotStarted");
    if (lastError === "reply-unconfirmed") return t("fx.activity.replyUnconfirmed");
    return t("fx.activity.failed", { error: lastError });
  }

  // 重开工作台或切回项目时从持久化会话重建活动卡片：
  // 运行中的继续自动跟踪；未被用户关闭的已停止/报错会话保留卡片，供用户「继续跟踪」重试。
  function buildActivityFromState(state) {
    const fix = state?.sessions?.fix;
    const review = state?.sessions?.review;
    const verify = state?.sessions?.verify;
    if (fix && fix.status === "running") return { ...sessionActivityBase("fix", fix), phase: "waiting" };
    if (verify && verify.status === "running") {
      return { ...sessionActivityBase("verify", verify), phase: "waiting" };
    }
    if (review && review.status === "running") return { ...sessionActivityBase("review", review), phase: "waiting" };
    if (fix && (fix.status === "detached" || fix.status === "error") && !fix.activityDismissed) {
      return {
        ...sessionActivityBase("fix", fix),
        phase: fix.status === "detached" ? "detached" : "error",
        error: describeSessionError(fix.lastError, fix.lastErrorDetail),
        timedOut: fix.lastError === "timeout",
      };
    }
    if (verify && (verify.status === "detached" || verify.status === "error") && !verify.activityDismissed) {
      return {
        ...sessionActivityBase("verify", verify),
        phase: verify.status === "detached" ? "detached" : "error",
        error: describeSessionError(verify.lastError, verify.lastErrorDetail),
        timedOut: verify.lastError === "timeout",
      };
    }
    if (review && (review.status === "detached" || review.status === "error") && !review.activityDismissed) {
      return {
        ...sessionActivityBase("review", review),
        phase: review.status === "detached" ? "detached" : "error",
        error: describeSessionError(review.lastError, review.lastErrorDetail),
        timedOut: review.lastError === "timeout",
      };
    }
    return null;
  }

  async function setProject(directory) {
    const projectId = String(directory?.directoryId || "");
    // 与 loadProject 内的入口守卫同口径：只有真正会装载的目标才登记在途标记。
    if (!projectId) return;
    const requestId = ++projectRequestSeq;
    pendingProjectId = projectId;
    try {
      await loadProject(directory);
    } finally {
      // 并发重入时只有最后一次请求可以清除标记：先结束的旧请求不能抹掉
      // 仍在途的新目标，否则守卫又被打开。
      if (requestId === projectRequestSeq) pendingProjectId = "";
    }
  }

  async function loadProject(directory) {
    const project = {
      directoryId: String(directory?.directoryId || ""),
      name: String(directory?.name || directory?.path || ""),
      path: String(directory?.path || ""),
      kind: String(directory?.kind || "local"),
    };
    if (!project.directoryId) return;
    // 切项目后旧项目的延迟补做不再适用于新项目：只保留新项目自己的收尾。
    if (pendingFinishTimer) {
      clearTimeout(pendingFinishTimer);
      pendingFinishTimer = 0;
    }
    // 旧项目的补做任务会通过代次守卫自行退出；允许新项目立即开始自己的补做。
    pendingFinishSeq += 1;
    pendingFinishRunning = false;
    cancelResumePendingAutoFix();
    if (projectSwitchHook) {
      try {
        // 接管前先等后台引擎把已入队的写盘完成：hook 返回 unmount 的 flush。
        await projectSwitchHook(project.directoryId);
      } catch {
        // 监控侧异常不影响工作台自身的项目切换。
      }
    }
    const epoch = ++projectEpoch;
    // 切换项目时停止所有跟踪并作废在途启动，避免上一项目的会话结果写入新项目状态。
    cancelAllTracking();
    starting.clear();
    persistBlocked = false;
    commitAutoTried = false;
    commitCommandUnavailable = false;
    let raw = null;
    let loadError = null;
    try {
      raw = await api.storage.getJson(STORE_PREFIX + project.directoryId);
    } catch (error) {
      loadError = error;
    }
    // 读取期间又切换了项目：丢弃本次加载，避免旧项目晚到覆盖新项目。
    if (epoch !== projectEpoch) return;
    if (loadError) {
      if (loadError.code === "parse") {
        if (loadError.backupError) {
          // 原始数据既损坏又备份失败：暂停写入，避免下次保存覆盖仅存的原始内容。
          persistBlocked = true;
          setToast(
            "error",
            t("fx.error.storageBackup", {
              error: String(loadError.backupError?.message || loadError.backupError),
            }),
          );
        } else {
          setToast("error", t("fx.error.loadCorrupt", { key: `${STORE_PREFIX}${project.directoryId}:corrupt` }));
        }
      } else {
        persistBlocked = true;
        setToast(
          "error",
          t("fx.error.storageRead", {
            error: String(loadError?.cause?.message || loadError?.message || loadError),
          }),
        );
      }
      raw = null;
    }
    let state = normalizeIssueState(raw, project);
    // 旧版本关闭超时 / 未知错误卡片时只写了 activityDismissed，会话 claim 仍会阻挡重试；
    // 加载时补做一次释放，避免升级后同一批 issue 仍然无法再次修复。
    const dismissedFix = state.sessions.fix;
    if (dismissedFix?.activityDismissed && shouldReleaseFixLock(dismissedFix)) {
      state = {
        ...state,
        issues: restoreFixingIssues(state.issues, dismissedFix.conversationId),
        sessions: { ...state.sessions, fix: releaseFixSession(dismissedFix) },
      };
    }
    // 项目执行覆盖与 project/state 同批发布：先发布 ready 快照再回填设置，会让 store.settings
    // 在这段时间里仍是上一个项目的 API 档案与并行上限——设置弹窗的「当前生效」与自动修复入口
    // 都会按旧值求值，此时新建的会话也会用错渠道与并发上限。
    const { override: settingsOverride, error: settingsOverrideError } =
      await readProjectExecutionOverrideResult(project.directoryId);
    // 读取期间又切换了项目：丢弃本次加载，避免旧项目晚到覆盖新项目。
    if (epoch !== projectEpoch) return;
    const settingsGlobal = store.get().settingsGlobal || DEFAULT_SETTINGS;
    const settings = mergeExecutionSettings(settingsGlobal, settingsOverride);
    store.set({
      project,
      state,
      status: "ready",
      error: "",
      stateUnavailable: Boolean(loadError),
      settingsOverride,
      settings,
      settingsOverrideError,
      selected: [],
      statusFilter: "all",
      severityFilter: "all",
      searchQuery: "",
      dialog: null,
      activity: buildActivityFromState(state),
      // 审查完成但自动修复未派发（未确认 / 互斥 / 设置读取失败）时恢复列表入口；
      // autoFixIds 随项目状态持久化，切回项目或重载后都不会丢失。
      // 按本项目刚合并的生效设置求值：restorePendingAutoFix 默认读 store，此刻里面还是上一个项目。
      pendingAutoFix: restorePendingAutoFix(state, { ...store.get(), settings }),
      tree: { root: project.path, nodes: [], expanded: {}, loading: {}, error: "", unavailable: false },
      git: {
        loading: true,
        error: "",
        status: null,
        commits: [],
        panelOpen: false,
        commandLoading: false,
        commandError: "",
      },
    });
    // 项目级执行覆盖已随上面的 ready 快照一并发布：快照发布后 store.settings 立即属于本项目，
    // 不再有「先 ready 后回填」的窗口。
    if (epoch !== projectEpoch) return;
    // 后台引擎只维护会话状态，不读取 Git / 文件树，避免切换项目时为非当前项目
    // 产生多余的终端与文件系统调用。
    if (!headless) {
      void loadGit();
      void loadRootTree();
    }
    // 旧项目在途的自动修复补做已随代次失效：新项目必须能立即发起自己的补做，
    // 否则旧任务的 finally 之前，这里的 resume 会被单飞标记直接拒绝且没有重试点。
    // 递增代次让旧任务的 finally 因 seq 不匹配自动失效，不能用它清掉新的标记。
    pendingAutoFixSeq += 1;
    pendingAutoFixRunning = false;
    if (mounted > 0) {
      resumeTracking();
      // 切回 / 重新挂载后补做此前被代次守卫中止的自动收尾。
      void resumePendingFinish();
      // 后台引擎接管 / 切回项目后继续本轮尚未派发的自动修复。
      void resumePendingAutoFix().catch(() => {});
    }
  }

  function ensureProjectSubscription() {
    if (projectSubscription || projectSubscriptionPromise) return projectSubscriptionPromise;
    const attach = (subscription) => {
      if (!subscription || typeof subscription.unsubscribe !== "function") return null;
      projectSubscription = subscription;
      if (mounted === 0) {
        subscription.unsubscribe();
        projectSubscription = null;
      }
      return subscription;
    };
    let subscription = null;
    try {
      subscription = api.metadata.subscribe(
        "projects",
        (next) => applyProjectsDomain(next?.domains?.projects),
        // live 域本身实时推送；intervalMs 只作为兜底，保证推送丢失时也能在
        // 几秒内对齐到宿主当前项目。
        { intervalMs: PROJECTS_POLL_MS },
      );
    } catch {
      return null;
    }
    // 脚本插件的 snow.metadata.subscribe 同步返回 { unsubscribe }；
    // 旧宿主 / 面板 API 可能返回 Promise，这里同时兼容两种形态。
    if (subscription && typeof subscription.then === "function") {
      projectSubscriptionPromise = Promise.resolve(subscription)
        .then(attach)
        .catch(() => null)
        .finally(() => {
          projectSubscriptionPromise = null;
        });
      return projectSubscriptionPromise;
    }
    attach(subscription);
    return projectSubscriptionPromise;
  }

  async function init() {
    if (!api?.write?.run || !api?.metadata?.get) {
      store.set({ status: "unsupported" });
      return;
    }
    if (!api.storage?.getJson || !api.storage?.setJson) {
      store.set({ status: "unsupported" });
      return;
    }
    await loadSettings();
    try {
      const response = await api.metadata.get("projects");
      const domain = response?.domains?.projects;
      const normalized = normalizeProjects(domain);
      store.set({ projects: normalized });
      if (headless) {
        // 后台引擎绑定固定项目：不跟随宿主当前项目，也不订阅项目切换。
        const target = normalized.directories.find((item) => item.directoryId === headlessProjectId);
        if (!target) {
          store.set({ status: "error", error: "project-missing" });
          return;
        }
        await setProject(target);
        return;
      }
      const active = domain?.active;
      if (!active?.directoryId) {
        store.set({ status: "no-project" });
        ensureProjectSubscription();
        return;
      }
      await setProject(active);
      ensureProjectSubscription();
    } catch (error) {
      store.set({ status: "error", error: String(error?.message || error) });
    }
  }

  async function mount() {
    mounted += 1;
    if (mounted !== 1) return;
    if (store.get().status === "loading") {
      await init();
      return;
    }
    if (store.get().status === "no-project") {
      // 浮层不在的这段时间宿主可能已经打开了项目：重新走一次初始化，
      // 否则面板会一直停在「请先打开项目」。
      await init();
      return;
    }
    if (store.get().status === "ready") {
      ensureProjectSubscription();
      // 订阅只覆盖建立之后的事件：挂载后主动对齐一次宿主当前项目，
      // 补上浮层关闭 / 引擎卸载期间发生的项目切换。
      void syncActiveProject();
      resumeTracking();
      // 页面重载后后台引擎接管项目时同样补做未完成的自动收尾。
      void resumePendingFinish();
      // 审查已完成但自动修复尚未派发的轮次由接管引擎继续。
      void resumePendingAutoFix().catch(() => {});
    }
  }

  function unmount() {

    mounted = Math.max(0, mounted - 1);
    if (mounted > 0) return null;
    // 必须先递增代次再取消跟踪：在途 await 恢复后即使重新 mount，
    // 旧 token 的 stopEpoch 也不会再匹配当前值。
    stopEpoch += 1;
    cancelAllTracking();
    if (pendingFinishTimer) {
      clearTimeout(pendingFinishTimer);
      pendingFinishTimer = 0;
    }
    // 卸载后旧补做任务即使晚到也不能清掉下一次挂载的标记。
    pendingFinishSeq += 1;
    pendingFinishRunning = false;
    // 自动修复补做同样按代次失效：重新挂载时要能立刻开始本项目的补做。
    pendingAutoFixSeq += 1;
    pendingAutoFixRunning = false;
    cancelResumePendingAutoFix();
    if (projectSubscription) {
      projectSubscription.unsubscribe();
      projectSubscription = null;
    }
    // 返回已入队的写盘链：接管方在读取本项目状态前先等它完成，
    // 避免后台引擎的在途保存与接管方读盘交错后被旧快照覆盖。
    return saving.catch(() => null);
  }

  async function loadProjects() {
    try {
      const response = await api.metadata.get("projects");
      store.set({ projects: normalizeProjects(response?.domains?.projects) });
    } catch {
      // 项目列表刷新失败不阻断当前工作。
    }
  }

  async function activateProject(directoryId) {
    const targetId = String(directoryId || "");
    if (!targetId || targetId === store.get().project?.directoryId) return;
    const result = await runWrite("projects.activate", { directoryId: targetId });
    if (!result.ok) {
      setToast("error", result.error || "projects.activate failed");
      return;
    }
    const response = await api.metadata.get("projects").catch(() => null);
    const domain = response?.domains?.projects;
    if (domain) store.set({ projects: normalizeProjects(domain) });
    const active = domain?.active;
    if (active?.directoryId) await setProject(active);
  }

  function refresh() {
    // 用户主动刷新时允许重新自动尝试一次提交读取（例如刚在 MCP 面板启用 Terminal）。
    commitAutoTried = false;
    commitCommandUnavailable = false;
    void loadGit();
    void loadRootTree();
    void loadProjects();
  }

  async function reload() {
    store.set({ status: "loading", error: "" });
    await init();
  }

  function setStatusFilter(value) {
    const next = normalizeStatusFilter(value);
    if (next === store.get().statusFilter) return;
    // 筛选条件变化会改变可见集合，清空选择，避免对隐藏项执行修复或删除；
    // 重复设置同一值不算变化，不能悄悄清掉已有勾选。
    store.set({ statusFilter: next, selected: [] });
  }

  function setSeverityFilter(value) {
    const next = normalizeSeverityFilter(value);
    if (next === store.get().severityFilter) return;
    store.set({ severityFilter: next, selected: [] });
  }

  function setSearchQuery(value) {
    const next = String(value || "").slice(0, 200);
    if (next === store.get().searchQuery) return;
    store.set({ searchQuery: next, selected: [] });
  }

  function toggleSelected(issueId) {
    const selected = store.get().selected.slice();
    const index = selected.indexOf(issueId);
    if (index >= 0) selected.splice(index, 1);
    else selected.push(issueId);
    store.set({ selected });
  }

  // 全选当前结果与已有选择取并集：筛选之外的已选项保持不变，清空选择走 clearSelection。
  function selectMany(issueIds) {
    const ids = Array.isArray(issueIds) ? issueIds.map(String) : [];
    if (!ids.length) return;
    const selected = new Set(store.get().selected.map(String));
    for (const id of ids) selected.add(id);
    store.set({ selected: Array.from(selected) });
  }

  // 反选只翻转当前筛选结果；不在结果中的已选项保持不变。
  function invertSelection(issueIds) {
    const ids = Array.from(new Set((Array.isArray(issueIds) ? issueIds : []).map(String)));
    if (!ids.length) return;
    const selected = new Set(store.get().selected.map(String));
    for (const id of ids) {
      if (selected.has(id)) selected.delete(id);
      else selected.add(id);
    }
    store.set({ selected: Array.from(selected) });
  }

  function clearSelection() {
    store.set({ selected: [] });
  }

  function openDialog(dialog) {
    store.set({ dialog });
  }

  // 关闭弹窗。自动修复确认框只有在用户于弹窗内主动取消 / 关闭时才视为放弃本轮派发：
  // 收起工作台、展开监控等界面操作必须走 decline:false，否则拒绝标记会把后台补做
  // 与切回项目的恢复一并挡住。默认不写拒绝标记，避免新的关闭入口重复踩坑。
  function closeDialog(options = {}) {
    const dialog = store.get().dialog;
    if (dialog?.type === "fix" && dialog.autoFixOptIn === true) {
      store.set({ dialog: null });
      // 列表入口保留：取消只放弃自动派发，范围仍可由用户手动重开确认框。
      holdPendingAutoFix(dialog.issueIds, dialog.notice || t("fx.toast.autoFixConfirm"));
      if (options.decline === true) void writeAutoFixDeclinedAt(null, nowMs()).catch(() => {});
      return;
    }
    store.set({ dialog: null });
  }

  function buildScopeSelection(dialog) {
    const git = store.get().git;
    const files = git.status?.files || [];
    const stagedKeys = new Set(dialog?.staged || []);
    const unstagedKeys = new Set(dialog?.unstaged || []);
    const commitKeys = new Set(dialog?.commits || []);
    const stagedFiles = files.filter((file) => {
      const key = `staged:${file.path}`;
      return stagedKeys.has(key) && file.indexStatus !== " " && file.indexStatus !== "?" && file.indexStatus !== "";
    });
    const unstagedFiles = files.filter((file) => {
      const key = `unstaged:${file.path}`;
      return (
        unstagedKeys.has(key) &&
        (file.workdirStatus === "?" || (file.workdirStatus !== " " && file.workdirStatus !== ""))
      );
    });
    const commits = (git.commits || []).filter((commit) => commitKeys.has(`commit:${commit.hash}`));
    return { stagedFiles, unstagedFiles, commits };
  }

  function gitFileLabel(file) {
    return file.oldPath ? `${file.status} ${file.oldPath} -> ${file.path}` : `${file.status} ${file.path}`;
  }

  function gitCommitLabel(commit) {
    return `${commit.shortHash} ${commit.date} - ${commit.message}（${commit.author}）`;
  }

  // diff 读取失败不应中断整次审查：逐项捕获并把失败项降级为清单备注。
  async function readDiffItem(label, read) {
    try {
      const result = await read();
      if (!result || typeof result !== "object") {
        return { label, diff: "", isBinary: false, failed: true, error: "" };
      }
      const error = String(result.error || "").trim();
      if (error) {
        return { label, diff: "", isBinary: false, failed: true, error };
      }
      return {
        label,
        diff: result.content || "",
        isBinary: Boolean(result.isBinary),
        failed: false,
        error: "",
      };
    } catch (error) {
      return {
        label,
        diff: "",
        isBinary: false,
        failed: true,
        error: String(error?.message || error || "").trim(),
      };
    }
  }

  async function buildReviewRequest(dialog) {
    const project = store.get().project;
    const token = captureProject();
    const git = store.get().git;
    const appSnow = typeof window !== "undefined" ? window.snow : null;
    const selection = buildScopeSelection(dialog);
    const statusLimitHit = Boolean(git.status?.statusLimitHit);
    // 只有按文件范围审查时，Git 清单截断才会造成漏审；只选提交记录时不受影响。
    const scopeTruncated =
      statusLimitHit && selection.stagedFiles.length + selection.unstagedFiles.length > 0;
    const sections = [];
    const diffFailures = [];
    const count = selection.stagedFiles.length + selection.unstagedFiles.length + selection.commits.length;
    let scopeLabel = t("fx.review.scopeCurrent");

    if (count > 0 && appSnow && typeof appSnow.gitFileDiff === "function") {
      const staged = await Promise.all(
        selection.stagedFiles.map((file) =>
          readDiffItem(gitFileLabel(file), () => appSnow.gitFileDiff(project.path, file.path, true)),
        ),
      );
      const unstaged = await Promise.all(
        selection.unstagedFiles.map((file) =>
          readDiffItem(gitFileLabel(file), () => appSnow.gitFileDiff(project.path, file.path, false)),
        ),
      );
      const commits =
        typeof appSnow.gitCommitDiff === "function"
          ? await Promise.all(
              selection.commits.map((commit) =>
                readDiffItem(gitCommitLabel(commit), () => appSnow.gitCommitDiff(project.path, commit.hash)),
              ),
            )
          : [];
      const pushSection = (title, items) => {
        if (!items.length) return;
        for (const item of items) {
          if (item.failed) diffFailures.push({ label: item.label, error: item.error });
        }
        const readable = items.filter((item) => !item.failed);
        if (readable.length) sections.push({ title, items: readable });
      };
      pushSection(langText(api.locale).staged, staged);
      pushSection(langText(api.locale).unstaged, unstaged);
      pushSection(langText(api.locale).commits, commits);
    }
    if (count > 0) scopeLabel = t("fx.review.scopeChanges", { count });
    // diff 读取期间可能已经切换项目：丢弃旧项目的审查范围。
    if (token && !isProjectCurrent(token)) throw new Error(t("fx.error.projectSwitched"));

    // 沙箱档拿不到 diff：把选中的文件与提交清单交给 AI，由它自行读取文件并执行 git diff / git show。
    const scopeFiles = [];
    if (sections.length === 0 && count > 0) {
      const labels = langText(api.locale);
      for (const file of selection.stagedFiles) scopeFiles.push(`${labels.staged}: ${gitFileLabel(file)}`);
      for (const file of selection.unstagedFiles) scopeFiles.push(`${labels.unstaged}: ${gitFileLabel(file)}`);
      for (const commit of selection.commits) {
        scopeFiles.push(`${labels.commits}: ${gitCommitLabel(commit)}`);
      }
    }

    const currentCode = sections.length === 0 && scopeFiles.length === 0;
    // 提示词与完成解析共用同一份范围快照：运行中改设置不能改变本次审查的合法结论。
    const settings = store.get().settings;
    const severities = normalizeSeverityScope(settings.issueSeverities);
    const prompt = buildReviewPrompt({
      locale: api.locale,
      repoPath: project.path,
      branch: git.status?.currentBranch || "",
      sections,
      scopeFiles,
      diffFailures,
      note: dialog?.note || "",
      currentCode,
      scopeTruncated,
      severities,
      customPrompts: settings.customPrompts,
    });
    return {
      prompt,
      severities: [...severities],
      scopeLabel,
      summary: `${t("fx.review.title")} · ${scopeLabel}`,
      currentCode,
      repoMissing: git.status?.isRepo === false,
      statusLimitHit,
      scopeTruncated,
      diffFailures: diffFailures.length,
    };
  }

  async function startReview(dialog) {
    const token = captureProject();
    if (!token) throw new Error(t("fx.toast.noProject"));
    const reservation = reserveStart("review");
    if (!reservation) {
      setToast("error", t("fx.toast.reviewBusy"));
      setDialogError("review", t("fx.toast.reviewBusy"));
      return;
    }
    try {
      const built = await buildReviewRequest(dialog);
      if (!isProjectCurrent(token)) throw new Error(t("fx.error.projectSwitched"));
      const title = t("fx.title.review", { project: token.name, time: formatStamp(new Date()) });
      // 走宿主官方 review 标签：消息显示为审查 chip，后端发送时展开为完整提示词。
      const reviewText = encodeReviewTag({
        prompt: built.prompt,
        summary: built.summary,
        charCount: built.prompt.length,
        branch: store.get().git.status?.currentBranch || "",
        repoPath: token.path,
      });
      const created = await createConversation({
        directoryId: token.directoryId,
        title,
        text: reviewText,
        autoReply: true,
        // 会话绑定设置中的 API 档案；空串表示跟随全局激活档案。
        apiProfile: normalizeApiProfile(store.get().settings?.apiProfile),
        // 首个回合指定的模型；空串沿用档案主模型。
        model: normalizeModel(store.get().settings?.model),
      });
      if (!created.ok) {
        throw new Error(t("fx.toast.reviewFailed", { error: created.error || "conversations.create failed" }));
      }
      const conversationId = created.data?.conversationId;
      if (!conversationId) throw new Error("conversations.create returned no id");
      if (!isProjectCurrent(token)) {
        await closeConversation(conversationId);
        throw new Error(t("fx.error.projectSwitched"));
      }
      // 会话创建成功后就切过去，避免用户还要在侧栏手动点一次。
      await activateCreatedConversation(conversationId);
      // activate 是宿主 IPC 往返：期间可能切换项目，必须重新校验后再读取当前状态。
      if (!isProjectCurrent(token)) {
        await closeConversation(conversationId);
        throw new Error(t("fx.error.projectSwitched"));
      }
      const current = store.get();
      const at = nowMs();
      const state = {
        ...current.state,
        sessions: {
          ...current.state.sessions,
          review: {
            conversationId,
            title,
            startedAt: at,
            // 审查就是整条流程的起点：后续由本轮审查触发的修复与自动复审都从这里累计总耗时。
            flowStartedAt: at,
            stageStartedAt: at,
            status: "running",
            scopeLabel: built.scopeLabel,
            // 冻结本次审查实际使用的严重度范围，完成解析时不读取可能已改动的设置。
            issueSeverities: [...built.severities],
            // 冻结本轮是否开启自动修复：收尾派发、列表入口与后台补做共用这一份判定；
            // 设置读取失败时不冻结，收尾回退当前设置并走「先确认」分支。
            autoFixEnabled: current.settingsLoadFailed
              ? null
              : current.settings?.autoFixAfterReview === true,
            autoFixReadyAt: 0,
            autoFixDispatchingAt: 0,
            issueIds: [],
            lastError: "",
          },
        },
        conversationLog: appendConversationLog(current.state.conversationLog, {
          conversationId,
          kind: "review",
          title,
          createdAt: at,
        }),
      };
      store.set({
        state,
        selected: [],
        dialog: null,
        activity: {
          kind: "review",
          conversationId,
          startedAt: at,
          flowStartedAt: at,
          stageStartedAt: at,
          phase: "waiting",
          message: "",
          error: "",
          issueIds: [],
        },
      });
      setToast(
        "info",
        withApiProfileFallback(
          created,
          built.currentCode
            ? t(built.repoMissing ? "fx.toast.gitUnavailable" : "fx.review.noChanges")
            : t("fx.toast.reviewStartedScope", { scope: built.scopeLabel }),
        ),
      );
      const saved = await saveState({
        projectId: token.directoryId,
        state,
        lifecycle: token.stopEpoch,
      });
      if (saved?.stopped) {
        // 写盘前已被停止：会话已经创建并 autoReply 发出提示词，不能留下无人跟踪的孤儿。
        await closeConversation(conversationId);
        throw new Error(t("fx.error.projectSwitched"));
      }
      void track({
        kind: "review",
        conversationId,
        projectId: token.directoryId,
        epoch: token.epoch,
        stopEpoch: token.stopEpoch,
      });
    } finally {
      releaseStart("review", reservation);
    }
  }

  async function readConversationText(conversationId) {
    const response = await api.metadata.get(["messages"], { params: { conversationId } });
    const domain = response?.domains?.messages;
    const items = domain?.items;
    // live 是该会话的实时状态，用于判断停止跟踪后宿主是否仍在运行。
    const live = domain?.live && typeof domain.live === "object" ? domain.live : null;
    if (!Array.isArray(items)) return { text: "", live };
    // 错误状态的助手消息不是有效结果：重新解析时必须跳过，否则会把错误文本当审查结果。
    const isErrorStatus = (message) =>
      ["error", "failed"].includes(String(message?.status || "").toLowerCase());
    return {
      text: items
        .filter(
          (message) =>
            message.role === "assistant" &&
            String(message.content || "").trim() &&
            !isErrorStatus(message),
        )
        .map((message) => message.content)
        .join("\n\n"),
      live,
    };
  }

  // 用 conversations 域确认会话是否还在宿主里：true 存在，false 不存在，undefined 无法确认。
  async function readSessionExists(conversationId, directoryId) {
    if (!directoryId) return undefined;
    try {
      const response = await api.metadata.get(["conversations"], { params: { directoryId } });
      return findConversationInDomain(response?.domains?.conversations, conversationId);
    } catch {
      // 读取失败不等于会话不存在，交给旧逻辑兜底。
      return undefined;
    }
  }

  // 停止跟踪只停止读取，宿主会话可能仍在运行：返回 streaming / idle / unknown 三态。
  async function readSessionRunState(conversationId, live) {
    const isRunning = (value) =>
      Boolean(value) &&
      (value.isStreaming === true || Number(value.pendingMessageCount) > 0);
    if (live && String(live.conversationId || "") === conversationId) {
      return isRunning(live) ? "streaming" : "idle";
    }
    try {
      const response = await api.metadata.get(["runtime"]);
      const runtime = response?.domains?.runtime;
      if (!runtime) return "unknown";
      const streaming = (Array.isArray(runtime.streamingSessions) ? runtime.streamingSessions : []).some(
        (session) => String(session?.conversationId || "") === conversationId,
      );
      if (streaming) return "streaming";
      const focused = runtime.conversation;
      if (focused && String(focused.conversationId || "") === conversationId) {
        return isRunning(focused) ? "streaming" : "idle";
      }
      // runtime 可读且该会话不在运行中列表里，视为已结束；runtime 不可读则无法确认。
      return "idle";
    } catch {
      return "unknown";
    }
  }

  // 清理前一次性读取 runtime，核对全部待处理会话（含历史台账）是否仍在运行。
  // 历史条目没有运行状态；runtime 不可读时 known=false，由调用方要求用户显式确认。
  async function readCleanupRunState(conversationIds) {
    const wanted = new Set((Array.isArray(conversationIds) ? conversationIds : []).map(String));
    try {
      const response = await api.metadata.get(["runtime"]);
      const runtime = response?.domains?.runtime;
      if (!runtime || !Array.isArray(runtime.streamingSessions)) {
        return { known: false, runningIds: new Set() };
      }
      const runningIds = new Set(
        runtime.streamingSessions
          .map((session) => String(session?.conversationId || ""))
          .filter((conversationId) => wanted.has(conversationId)),
      );
      const focused = runtime.conversation;
      const focusedId = String(focused?.conversationId || "");
      if (
        wanted.has(focusedId) &&
        (focused.isStreaming === true || Number(focused.pendingMessageCount) > 0)
      ) {
        runningIds.add(focusedId);
      }
      return { known: true, runningIds };
    } catch {
      return { known: false, runningIds: new Set() };
    }
  }

  async function watchConversation(conversationId, timeouts, token, options = {}) {
    // 入口统一校验阈值：漏传、字段改名或写入非法值时回退到对应任务的默认阈值，
    // 不能因为参数问题让空闲 / 绝对超时检查静默失效。
    const watchTimeouts = normalizeWatchTimeouts(
      timeouts,
      token.kind === "fix"
        ? { idleMs: FIX_IDLE_TIMEOUT_MS, maxMs: FIX_MAX_TIMEOUT_MS }
        : { idleMs: REVIEW_IDLE_TIMEOUT_MS, maxMs: REVIEW_MAX_TIMEOUT_MS },
    );
    if (watchTimeouts.usedFallback) {
      console.warn("[snow-fix-bench] invalid watch timeouts, fallback applied", {
        kind: token.kind,
        idleMs: timeouts?.idleMs,
        maxMs: timeouts?.maxMs,
        usedIdleMs: watchTimeouts.idleMs,
        usedMaxMs: watchTimeouts.maxMs,
      });
    }
    const startedAt = nowMs();
    // 恢复跟踪时用持久化的最后更新时间作为展示基线；首个 runtime / 消息快照只建立观测基线，
    // 不能当成新进展，否则重开工作台后卡片会立刻显示“刚刚”。
    const resumed = Boolean(options.resumed);
    const resumedSession = resumed ? store.get().state.sessions[sessionKeyOf(token.kind)] : null;
    const restoredUpdateAt =
      resumedSession && resumedSession.conversationId === conversationId
        ? Number(resumedSession.lastUpdateAt)
        : 0;
    let displayUpdateAt =
      Number.isFinite(restoredUpdateAt) && restoredUpdateAt > 0 ? restoredUpdateAt : startedAt;
    // 最近一次“有新进展”的时刻：正文变化、消息行变化与 runtime 可观测进展都算进展。
    // 超时只看这个时间与绝对上限，不再使用固定总时长。
    let lastActivityAt = startedAt;
    // 上一轮 runtime 是否可读；runtime 不可读时无法确认会话是否仍在执行工具，
    // 因此不能沿用常规的 idle 阈值（首轮未知，此时尚无空闲，不影响判定）。
    let runtimeKnown = false;
    // 恢复跟踪时首轮签名从 null 开始，只用于建立基线；新建会话保持原行为。
    let lastMessageSignature = resumed ? null : "";
    // 上一轮 runtime 进展签名；签名不变说明没有新 token / 新消息 / 新 run 起点。
    let lastRuntimeProgress = resumed ? null : "";
    // 恢复跟踪时首轮正文同样只建立基线：历史正文不是新进展，不能刷新龄期。
    let lastCombined = resumed ? null : "";
    // 追问 / 重发场景：发送前的历史正文不是本次要收的结果，必须等正文变化后才允许收尾。
    // 默认 null：新建会话与继续跟踪保持原行为（用户点「继续跟踪」就是要读已有回复）。
    const replyBaseline = typeof options.replyBaseline === "string" ? options.replyBaseline : null;
    let replyFresh = replyBaseline === null;
    let stable = 0;
    // runtime 不可读期间的独立稳定计数：不能复用 stable，否则可读 / 未知切换会沿用旧计数。
    let stableUnknown = 0;
    let wasRuntimeKnown = null;
    let errorCandidate = "";
    let errorSeen = 0;
    let emptyPolls = 0;
    let nextMissingCheck = 0;
    let lastMessagesAt = 0;
    let hasMessages = false;
    // runtime 快照按间隔节流读取；缓存用于其余轮次判断运行状态。
    let lastRuntimeAt = 0;
    let runtimeDomain = null;
    let wasStreaming = false;
    // 中止或空响应的终态判定：只在 runtime 明确可读、会话明确空闲且没有有效正文时累计。
    let abortedPolls = 0;
    let emptyResponsePolls = 0;
    // 追问后「宿主已空闲但正文始终未变」的连续轮次：session-error 与正文变化这两条快路径
    // 都不命中时用它兜底，避免退化成等 20 / 30 分钟的空闲超时。
    let noFreshReplyPolls = 0;
    // 追问后「本轮是否真的跑起来」的正向证据：只有观测到运行中的回合，才能把正文没有变化
    // 判成没有新回复；没有该证据时只给出「尚未开始」的非终态结论。
    let streamingPolls = 0;
    let notStartedPolls = 0;
    let sawStreaming = false;
    let sawAssistantRow = false;
    const isErrorStatus = (message) =>
      ["error", "failed"].includes(String(message?.status || "").toLowerCase());
    while (true) {
      if (token.cancelled) throw new Error("cancelled");
      if (
        isWatchTimedOut({
          now: nowMs(),
          startedAt,
          lastActivityAt,
          // runtime 不可读时没有可观察的运行状态信号，长工具阶段会长时间没有正文变化：
          // 使用放大后的未知态阈值（且不小于常规阈值），避免被误判为空闲超时。
          idleTimeoutMs: resolveWatchIdleTimeoutMs({
            runtimeKnown,
            idleTimeoutMs: watchTimeouts.idleMs,
            unknownIdleTimeoutMs: UNKNOWN_RUNTIME_IDLE_TIMEOUT_MS,
          }),
          maxTimeoutMs: watchTimeouts.maxMs,
        })
      ) {
        throw new Error("timeout");
      }
      await sleep(POLL_INTERVAL_MS);
      if (token.cancelled) throw new Error("cancelled");
      // runtime 是轻量快照：按 RUNTIME_READ_MS 节流读取，其余轮次复用上次快照。
      // 不订阅 live 域：宿主在流式期间约每 250ms 更新快照，订阅推送反而比轮询更频繁。
      const runtimeAt = nowMs();
      // 终态确认期间每轮刷新 runtime：避免缓存中的空闲状态把新启动的 run 误判为结束。
      const confirmRuntime = abortedPolls > 0 || emptyResponsePolls > 0 || errorSeen > 0;
      if (
        confirmRuntime ||
        shouldReadRuntime({
          // 缓存缺少 streamingSessions 时视为未知：下一轮立即重试，避免停用节流判断。
          known: Boolean(runtimeDomain && Array.isArray(runtimeDomain.streamingSessions)),
          sinceLastReadMs: lastRuntimeAt ? runtimeAt - lastRuntimeAt : Number.POSITIVE_INFINITY,
          intervalMs: RUNTIME_READ_MS,
        })
      ) {
        try {
          const runtimeResponse = await api.metadata.get(["runtime"]);
          runtimeDomain = runtimeResponse?.domains?.runtime || null;
        } catch {
          runtimeDomain = null;
        }
        lastRuntimeAt = nowMs();
      }
      // streamingSessions 是判断任意会话（包括非焦点会话）是否仍在运行的主信号。
      runtimeKnown = Boolean(runtimeDomain && Array.isArray(runtimeDomain.streamingSessions));
      if (wasRuntimeKnown !== null && wasRuntimeKnown !== runtimeKnown) {
        stable = 0;
        stableUnknown = 0;
      }
      wasRuntimeKnown = runtimeKnown;
      const liveConversation = runtimeDomain?.conversation;
      const focusedConversation =
        liveConversation && String(liveConversation.conversationId || "") === conversationId
          ? liveConversation
          : null;
      // pendingMessageCount 是输入区排队消息数：大于 0 时随时可能开启新一轮 run，不能判定终态。
      const pendingMessageCount = focusedConversation
        ? Math.max(0, Number(focusedConversation.pendingMessageCount) || 0)
        : 0;
      const streamingSession =
        (Array.isArray(runtimeDomain?.streamingSessions) ? runtimeDomain.streamingSessions : []).find(
          (session) => String(session?.conversationId || "") === conversationId,
        ) || null;
      const isStreaming = Boolean(
        streamingSession || (focusedConversation && focusedConversation.isStreaming),
      );
      const busy = isStreaming || pendingMessageCount > 0;
      if (isStreaming) {
        sawStreaming = true;
        streamingPolls += 1;
      }
      // 会话仍在运行不代表仍有进展：暂停等待授权、streamStartedAt 未清理或 run 卡死时，
      // 宿主会持续报告流式 / 排队，但没有新的 token、消息或 run 起点。
      // 只有可观测进展才刷新活动时间，空闲看门狗才能按 20 / 30 分钟阈值生效。
      const runtimeProgress = runtimeKnown
        ? buildRuntimeProgressSignature({ streamingSession, focusedConversation })
        : "";
      if (runtimeProgress) {
        if (lastRuntimeProgress === null) {
          lastRuntimeProgress = runtimeProgress;
        } else if (runtimeProgress !== lastRuntimeProgress) {
          lastRuntimeProgress = runtimeProgress;
          if (busy) {
            lastActivityAt = nowMs();
            displayUpdateAt = lastActivityAt;
            updateActivityMetrics(conversationId, { lastUpdateAt: displayUpdateAt }, token);
          }
        }
      } else if (busy) {
        // 旧宿主未提供 tokenCount / messageCount / startedAt：没有可观测进展信号，
        // 保持原有等待行为，避免把没有可观测指标的长工具阶段误判为空闲。
        lastActivityAt = nowMs();
      }
      // 流式刚结束的一轮必须立即补读一次消息：空闲间隔不能让已完成结果多等一轮。
      const streamingChangedToIdle = wasStreaming && runtimeKnown && !isStreaming;
      wasStreaming = isStreaming;
      if (busy || !runtimeKnown) {
        // runtime 不可读时无法确认会话已空闲，保持原有等待行为。
        abortedPolls = 0;
        emptyResponsePolls = 0;
      }
      // 终态确认轮次强制读取：流式转空闲、已发现中止/空响应/错误候选或消息为空时
      // 不能等空闲间隔，避免把会话缺失与新 run 的终态判定推迟。
      const forceMessagesRead =
        streamingChangedToIdle ||
        abortedPolls > 0 ||
        emptyResponsePolls > 0 ||
        errorSeen > 0 ||
        emptyPolls > 0;
      if (
        !shouldReadMessages({
          // runtime 不可读时传 null：保持原有“未知状态立即读取”的判定节奏。
          streaming: isStreaming ? true : runtimeKnown ? false : null,
          hasMessages,
          sinceLastReadMs: lastMessagesAt ? nowMs() - lastMessagesAt : Number.POSITIVE_INFINITY,
          fallbackMs: STREAM_MESSAGE_READ_MS,
          idleFallbackMs: IDLE_MESSAGE_READ_MS,
          force: forceMessagesRead,
        })
      ) {
        // 已有助手正文时才是 streaming；只有用户消息或工具调用时保持等待文案。
        if (lastCombined) updateActivityProgress(conversationId, "streaming", "");
        else updateActivityProgress(conversationId, "waiting", t("fx.activity.waiting"));
        continue;
      }
      let response = null;
      try {
        response = await api.metadata.get(["messages"], { params: { conversationId } });
      } catch {
        response = null;
      }
      if (!response) {
        abortedPolls = 0;
        emptyResponsePolls = 0;
        updateActivityProgress(conversationId, "waiting", t("fx.activity.waiting"));
        continue;
      }
      lastMessagesAt = nowMs();
      const rawItems = response.domains?.messages?.items;
      const items = Array.isArray(rawItems) ? rawItems : [];
      const messagesKnown = Array.isArray(rawItems);
      hasMessages = items.length > 0;
      // 消息行数量、末条 id / 状态 / 正文长度、思维链与工具调用参数长度的变化都说明会话仍在推进。
      const lastRow = items[items.length - 1] || null;
      const messageSignature = `${items.length}|${String(lastRow?.id || "")}|${String(
        lastRow?.status || "",
      )}|${String(lastRow?.content || "").length}|${String(lastRow?.thinking || "").length}|${String(
        lastRow?.toolCallsJson || "",
      ).length}`;
      if (lastMessageSignature === null) {
        lastMessageSignature = messageSignature;
      } else if (messageSignature !== lastMessageSignature) {
        lastMessageSignature = messageSignature;
        lastActivityAt = nowMs();
        displayUpdateAt = lastActivityAt;
        updateActivityMetrics(conversationId, { lastUpdateAt: displayUpdateAt }, token);
      }
      // 会话可能在中途被删除：连续为空达到阈值后用 conversations 域确认存在性，
      // 首次跟踪与重连恢复都适用；确认不存在时立即结束，避免修复中状态挂到超时。
      if (items.length) {
        emptyPolls = 0;
        nextMissingCheck = 0;
      } else {
        emptyPolls += 1;
        if (emptyPolls >= SESSION_MISSING_POLLS && emptyPolls >= nextMissingCheck) {
          const exists = await readSessionExists(conversationId, token.directoryId);
          if (token.cancelled) throw new Error("cancelled");
          if (shouldDeclareSessionMissing(emptyPolls, options.resumed, exists)) {
            throw new Error("session-missing");
          }
          nextMissingCheck = emptyPolls + SESSION_MISSING_RECHECK_POLLS;
        }
      }
      const assistantItems = items.filter((message) => message.role === "assistant");
      const lastAssistant = assistantItems[assistantItems.length - 1] || null;
      if (lastAssistant) sawAssistantRow = true;
      // 已接收字符数：正文 + 思考内容。错误消息不是有效输出，不计入进度。
      const receivedChars = assistantItems.reduce((total, message) => {
        if (isErrorStatus(message)) return total;
        return total + String(message.content || "").length + String(message.thinking || "").length;
      }, 0);
      updateActivityMetrics(conversationId, { receivedChars, lastUpdateAt: displayUpdateAt }, token);
      // 只把尾部、非流式、空内容的错误消息视为当前失败；历史错误或已重试成功不算。
      if (
        !isStreaming &&
        lastAssistant &&
        isErrorStatus(lastAssistant) &&
        !String(lastAssistant.content || "").trim()
      ) {
        const candidateId = String(lastAssistant.id || `${lastAssistant.status}:${lastAssistant.createdAt || ""}`);
        if (candidateId === errorCandidate) errorSeen += 1;
        else {
          errorCandidate = candidateId;
          errorSeen = 1;
        }
        if (errorSeen >= 2) throw new Error("session-error");
        updateActivityProgress(conversationId, "waiting", t("fx.activity.waiting"));
        continue;
      }
      errorCandidate = "";
      errorSeen = 0;
      const assistants = assistantItems.filter(
        (message) => String(message.content || "").trim() && !isErrorStatus(message),
      );
      const combined = assistants.map((message) => message.content).join("\n\n");
      // 只有正文相对发送前基线发生变化（新 assistant 行，或既有行内容增长）才算新回复。
      if (!replyFresh && combined && combined !== replyBaseline) replyFresh = true;
      if (combined) {
        if (lastCombined === null) {
          // 恢复后的首个正文快照只建立基线，不刷新 lastActivityAt / displayUpdateAt。
          lastCombined = combined;
        } else if (combined === lastCombined) {
          stable += 1;
          if (!runtimeKnown) stableUnknown += 1;
        } else {
          lastCombined = combined;
          stable = 0;
          stableUnknown = 0;
          lastActivityAt = nowMs();
          displayUpdateAt = lastActivityAt;
          updateActivityMetrics(conversationId, { lastUpdateAt: displayUpdateAt }, token);
        }
        abortedPolls = 0;
        emptyResponsePolls = 0;
        updateActivityProgress(conversationId, "streaming", "");
        if (!busy && replyFresh) {
          // runtime 可读且确认空闲时才允许快速收尾；不可读时必须经过更长稳定窗口，
          // 避免工具调用期间正文不变就把半成品交给解析器。
          // replyFresh 为 false 时正文还是发问前那份，收尾只会再次解析失败。
          noFreshReplyPolls = 0;
          notStartedPolls = 0;
          if (runtimeKnown && stable >= 1) return combined;
          if (!runtimeKnown && stableUnknown >= WATCH_UNKNOWN_STABLE_POLLS) return combined;
        } else if (!busy && runtimeKnown) {
          // 追问后正文仍是发问前那一份，宿主又已确认空闲：只有确实观测到本轮运行
          // （同一轮里流式快照至少出现两次，排除上一轮遗留的流式条目）才能判定「没有新回复」。
          // 未观测到本轮时给出「尚未开始」的非终态结论：宿主可能只是还没启动回合，
          // 此时若提前释放修复中占位，模型随后真的开跑就会与新一轮修复并发修改同一批文件。
          if (streamingPolls >= WATCH_RETRY_STREAMING_POLLS) {
            notStartedPolls = 0;
            noFreshReplyPolls += 1;
            if (
              noFreshReplyPolls >= WATCH_NO_NEW_REPLY_POLLS &&
              nowMs() - startedAt >= WATCH_NO_NEW_REPLY_GRACE_MS
            ) {
              throw new Error("no-new-reply");
            }
          } else {
            noFreshReplyPolls = 0;
            notStartedPolls += 1;
            if (
              notStartedPolls >= WATCH_RETRY_NOT_STARTED_POLLS &&
              nowMs() - startedAt >= WATCH_RETRY_NOT_STARTED_MS
            ) {
              throw new Error("reply-not-started");
            }
          }
        } else if (!busy && !replyFresh && nowMs() - startedAt >= WATCH_RETRY_UNCONFIRMED_MS) {
          // runtime 不可读时没有可观察的运行状态信号：凭正文稳定既不能认定没有新回复，
          // 也不该退化成 60 分钟的未知态空闲超时，到点给出「未确认」的非终态结论。
          throw new Error("reply-unconfirmed");
        } else {
          // 会话仍在运行（或在排队）：本轮已经跑起来，之前的「尚未开始」计数作废。
          noFreshReplyPolls = 0;
          notStartedPolls = 0;
        }
      } else {
        noFreshReplyPolls = 0;
        const lastContent = String(lastAssistant?.content || "");
        const lastStatus = String(lastAssistant?.status || "").toLowerCase();
        const interruptionReason = String(lastAssistant?.interruptionReason || "").trim();
        // 宿主中止会话时通常落库为 cancelled + 空正文 + interruptionReason=null。
        const explicitlyAborted =
          Boolean(lastAssistant) &&
          !lastContent.trim() &&
          (lastStatus === "cancelled" || lastStatus === "canceled");
        if (explicitlyAborted) {
          abortedPolls = runtimeKnown && !busy ? abortedPolls + 1 : 0;
          emptyResponsePolls = 0;
          if (abortedPolls >= WATCH_ABORTED_POLLS) throw new Error("session-interrupted");
        } else {
          abortedPolls = 0;
          // 终端状态或明确的中断原因 + 空正文；没有 assistant 行时需要更长的启动宽限期。
          const terminalEmpty =
            Boolean(lastAssistant) &&
            !lastContent.trim() &&
            (Boolean(interruptionReason) ||
              ["completed", "incomplete", "length", "max_tokens"].includes(lastStatus));
          const gracePassed =
            Boolean(lastAssistant) ||
            sawAssistantRow ||
            sawStreaming ||
            nowMs() - startedAt >= WATCH_EMPTY_GRACE_MS;
          if (
            runtimeKnown &&
            messagesKnown &&
            !busy &&
            gracePassed &&
            (terminalEmpty || !lastAssistant)
          ) {
            emptyResponsePolls += 1;
            if (emptyResponsePolls >= WATCH_EMPTY_POLLS) {
              throw new Error("session-empty-response");
            }
          } else {
            emptyResponsePolls = 0;
          }
        }
        updateActivityProgress(conversationId, "waiting", t("fx.activity.waiting"));
      }
    }
  }

  async function finishReview(conversationId, text, token, guardOverride) {
    const snapshot = store.get();
    if (token && (!isCurrentToken(token) || !isProjectCurrent(token))) return false;
    // 入口冻结的生命周期代次：收尾内部重新 captureProject() 会在停止后拿到新代次，
    // 等于绕开栅栏，因此续批 / 自动修复与写盘都必须沿用这一份。
    const guard = token || guardOverride || captureProject();
    const session = snapshot.state.sessions.review;
    if (!session || session.conversationId !== conversationId) return false;
    const parsedResult = parseReviewResultDetailed(text, {
      // 旧会话没有范围快照时回退当前设置，保持升级前的行为。
      severities:
        Array.isArray(session.issueSeverities) && session.issueSeverities.length
          ? session.issueSeverities
          : snapshot.settings.issueSeverities,
    });
    // 只有显式空结果才是「未发现问题」；缺少结构化块或内容无法解析必须显式报错，
    // 否则真实缺陷会被静默丢弃，工作台给出错误的干净结论。
    if (parsedResult.status === "failed") {
      // 「重新解析」读的是同一份回复，原因必须当场说清：缺围栏、JSON 非法还是字段形状不对。
      const failureText = describeParseFailure(parsedResult, "snow-issues", "fx.toast.reviewParseFailed");
      const failedState = {
        ...snapshot.state,
        sessions: {
          ...snapshot.state.sessions,
          review: {
            ...session,
            status: "error",
            lastError: "review-parse-failed",
            lastErrorDetail: failureText,
          },
        },
      };
      store.set({
        state: failedState,
        activity:
          snapshot.activity?.conversationId === conversationId
            ? { ...snapshot.activity, phase: "error", message: "", error: failureText }
            : snapshot.activity,
      });
      setToast("error", failureText);
      await saveState({
        projectId: snapshot.project?.directoryId,
        state: failedState,
        lifecycle: guard?.stopEpoch,
      });
      return true;
    }
    const parsed = parsedResult.issues;
    // 本轮是否开启自动修复：冻结值决定本轮资格，当前开关只能否决、不能启用。
    // 旧数据没有冻结标记时回退当前设置，由内层「未确认」分支继续拦住静默执行。
    const roundAutoFix = shouldAutoFixRound(session, snapshot.settings);
    // 落盘、派发与恢复共用同一口径：审查期间关闭开关的轮次不再保留待自动修复范围，
    // 避免重新开启后由恢复链路补派发本轮已经取消的自动修复。
    const autoFixNow = roundAutoFix && store.get().settings?.autoFixAfterReview === true;
    // 待自动修复范围随审查收尾一起落盘：本轮审查新增 / 重开的 issue 由接管该项目的
    // 引擎（主引擎或后台引擎）继续修复；未确认自动修复时先保留，回到项目后可恢复入口。
    const nextState = {
      ...snapshot.state,
      sessions: {
        ...snapshot.state.sessions,
        review: {
          ...session,
          status: "done",
          lastError: "",
          lastErrorDetail: "",
          autoFixIds: [],
          autoFixReadyAt: 0,
          autoFixDispatchingAt: 0,
        },
      },
    };
    const activityDone =
      snapshot.activity?.conversationId === conversationId

        ? { ...snapshot.activity, phase: "done", message: "" }
        : snapshot.activity;
    let added = 0;
    let updated = 0;
    let reopened = 0;
    // 本次审查新增 / 重开的 issue：自动修复只处理这批，避免把历史 open 项一并交给 AI。
    let autoFixIds = [];
    if (parsed.length) {
      const merged = mergeReviewIssues(snapshot.state.issues, parsed, {
        conversationId,
        scopeLabel: session.scopeLabel || "",
      });
      nextState.issues = merged.issues;
      nextState.lastReviewAt = nowMs();
      added = merged.added;
      updated = merged.updated;
      reopened = merged.reopened;
      autoFixIds = Array.from(new Set([...merged.addedIds, ...merged.reopenedIds]));
      nextState.sessions = {
        ...nextState.sessions,
        review: {
          ...nextState.sessions.review,
          // 本轮未开启自动修复：不记录范围，避免之后重新开启开关时把旧轮次当成待确认。
          autoFixIds: autoFixNow ? autoFixIds : [],
          autoFixReadyAt: autoFixNow && autoFixIds.length ? nowMs() : 0,
          // 新一轮范围覆盖上一轮的拒绝标记：拒绝只作用于当时那批目标。
          autoFixDeclinedAt: 0,
          // 新一轮收尾不继承上一轮可能残留的派发中标记。
          autoFixDispatchingAt: 0,
        },
      };
      store.set({ state: nextState, activity: activityDone, selected: [] });
      setToast("success", t("fx.toast.reviewDone", { added, updated, reopened }));
    } else {
      store.set({ state: nextState, activity: activityDone });
      // 有合法结论但全部落在范围外时，不能与「确实没有发现问题」共用同一提示。
      setToast(
        "info",
        parsedResult.filtered
          ? t("fx.toast.reviewFiltered", { count: parsedResult.filtered })
          : t("fx.toast.reviewEmpty"),
      );
    }
    await saveState({
      projectId: snapshot.project?.directoryId,
      state: nextState,
      lifecycle: guard?.stopEpoch,
    });
    // 自动修复：默认开启，但未确认过 opt-in 时先等待确认，避免升级后静默修改工作区。
    // 设置读取失败时内存值为默认 true，内层确认分支会拦住静默修改；
    // 外层只看开关本身，用户在会话内关闭后不再重复弹确认框。
    // 仅修复本次审查新增或重开的 issue；保存期间可能被归档 / 删除，
    // 因此以最新状态复核后仍为 open 才启动。
    // 已确认自动修复（autoFixOptIn）时后台引擎同样启动：多个项目并行时，宿主当前选中的
    // 项目不能决定另一个项目的自动化链是否继续。后台没有确认界面，未确认时只保留
    // autoFixIds（已随本次审查收尾落盘），用户回到项目后由 setProject 恢复列表入口，
    // 不会在无人值守时静默消耗模型调用。
    if (
      autoFixNow &&
      autoFixIds.length &&
      store.get().settings?.autoFixAfterReview === true &&
      (!guard || isProjectCurrent(guard))
    ) {
      const current = store.get();
      const openIds = new Set(
        current.state.issues
          .filter((issue) => issue.status === ISSUE_STATUS.open)
          .map((issue) => issue.id),
      );
      const targets = autoFixIds.filter((id) => openIds.has(id));
      if (targets.length) {
        const notice = t("fx.toast.autoFixConfirm");
        if (current.settingsLoadFailed || !hasConfirmedAutoFix(current.settings)) {
          if (headless) {
            // 后台不能替用户确认：范围已随审查结果落盘，切回项目后列表会恢复入口。
            setToast("info", t("fx.toast.autoFixDeferredHeadless", { count: targets.length }));
          } else {
            // 设置读取失败或用户尚未确认自动修复：只预选本次范围，等待确认后再修改工作区。
            const verifyUnsettled = isSessionUnsettled(current.state.sessions.verify, current.activity);
            if (!current.dialog && !verifyUnsettled) {
              // 打开失败说明存在修复冲突：同样把范围留在列表中，避免关闭提示后无从恢复。
              if (!openFixDialog(targets, { notice, autoFixOptIn: true })) {
                holdPendingAutoFix(targets, notice);
              }
            } else {
              // 用户正在使用设置 / 清理 / 删除弹窗，或复审尚未结束：不覆盖现有界面，改为保留范围并在列表提供入口。
              holdPendingAutoFix(targets, notice);
              setToast(
                "info",
                current.dialog
                  ? t("fx.toast.autoFixPending", { count: targets.length })
                  : t("fx.toast.autoFixDeferred", { count: targets.length }),
              );
            }
          }
        } else {
          void startFix(targets, { auto: true })
            .then((started) => {
              if (started) {
                // 本轮待自动修复范围已派发：清空记录，重载或切回项目后不会重复启动。
                void clearReviewAutoFixIds(guard, conversationId);
                return;
              }
              if (guard && !isProjectCurrent(guard)) return;
              // 启动被复审 / 修复互斥拒绝时保留本轮范围，用户可在列表入口稍后重试。
              const latest = store.get();
              const stillFixable = targets.filter((id) =>
                latest.state.issues.some((issue) => issue.id === id && isFixSelectable(issue)),
              );
              holdPendingAutoFix(stillFixable, notice);
            })
            .catch((error) => {
              setToast("error", String(error?.message || error));
            });
        }
      }
    }
    return true;
  }

  // 「修复记录」条目的主键：首批会话 id；旧数据缺失 historyId 时回退首批 sessionIds。
  function runHistoryId(session) {
    return (
      String(session?.historyId || "") ||
      String((Array.isArray(session?.sessionIds) ? session.sessionIds[0] : "") || session?.conversationId || "")
    );
  }

  // 修复结果回写到「修复记录」：只更新本轮 issue 快照的结论字段，
  // 不改历史条目的时间与范围；分批修复只有本批命中的条目会变化。
  function syncFixHistory(history, session, conversationId, results) {
    const historyId = runHistoryId(session);
    if (!historyId) return history;
    const at = nowMs();
    const byIssue = new Map(
      (Array.isArray(results) ? results : []).map((result) => [String(result.issueId), result]),
    );
    return updateFixHistory(history, historyId, (record) => ({
      ...record,
      // 收到任一新批次的结果都说明整轮仍在进行：分批修复每批结束会先写 done，
      // 若重载时条目被收敛成终态，这里必须拉回运行并清空完成时刻，否则后续
      // finalizeFixHistory 会拒绝覆盖 done，记录将长期与真实结果矛盾。
      status: "running",
      finishedAt: 0,
      sessionIds: Array.from(new Set([...(record.sessionIds || []), conversationId].map(String).filter(Boolean))),
      issues: record.issues.map((item) => {
        const result = byIssue.get(item.id);
        if (!result) return item;
        return {
          ...item,
          status:
            result.status === "fixed"
              ? ISSUE_STATUS.fixed
              : result.status === "not_found"
                ? ISSUE_STATUS.notFound
                : ISSUE_STATUS.open,
          result: String(result.status || ""),
          summary: String(result.summary || ""),
          files: Array.isArray(result.files) ? result.files : [],
          verification: String(result.verification || ""),
          at,
        };
      }),
    }));
  }

  // 修复记录终态收敛：中断 / 解析失败 / 手动收尾都要把条目从「进行中」切到终态，
  // 否则「修复记录」页会一直提示结论还会继续回写。已完成（done）的轮次不再被覆盖。
  function finalizeFixHistory(history, session, status) {
    const historyId = runHistoryId(session);
    if (!historyId) return history;
    return updateFixHistory(history, historyId, (record) =>
      record.status === "done" ? record : { ...record, status, finishedAt: nowMs() },
    );
  }

  // 继续跟踪 / 重发结果会把会话从终态拉回运行：条目同步回到「进行中」，
  // 避免记录状态与卡片不一致；已完成轮次不参与恢复。
  function reopenFixHistory(history, session) {
    const historyId = runHistoryId(session);
    if (!historyId) return history;
    return updateFixHistory(history, historyId, (record) =>
      record.status === "running" || record.status === "done"
        ? record
        : { ...record, status: "running", finishedAt: 0 },
    );
  }

  async function finishFix(conversationId, text, token, options = {}) {

    const snapshot = store.get();
    if (token && (!isCurrentToken(token) || !isProjectCurrent(token))) return false;
    const guard = token || options.guard || captureProject();
    const session = snapshot.state.sessions.fix;
    if (!session || session.conversationId !== conversationId) return false;
    const parsedFix = parseFixResultsDetailed(text);
    const parsedResults = parsedFix.results;
    // 只接受 session.issueIds 白名单内的结果，避免模型越界改写其它 issue。
    // 旧数据没有 issueIds 时，退回本会话正在修复的 issue，与 restoreFixingIssues 同口径。
    const allowedIds = (
      Array.isArray(session.issueIds) && session.issueIds.length
        ? session.issueIds
        : snapshot.state.issues
            .filter(
              (issue) =>
                issue.status === ISSUE_STATUS.fixing && issue.fix?.conversationId === conversationId,
            )
            .map((issue) => issue.id)
    ).map(String);
    const allowedSet = new Set(allowedIds);
    const results = parsedResults.filter((result) => allowedSet.has(result.issueId));
    const ignoredResults = parsedResults.filter((result) => !allowedSet.has(result.issueId));
    if (ignoredResults.length) {
      console.warn("[snow-fix-bench] ignored out-of-batch fix results", {
        conversationId,
        count: ignoredResults.length,
        issueIds: ignoredResults.slice(0, 10).map((result) => result.issueId),
      });
    }
    const activityDone =
      snapshot.activity?.conversationId === conversationId
        ? { ...snapshot.activity, phase: "done", message: "" }
        : snapshot.activity;
    if (!results.length) {
      // 手动重新解析已停止跟踪的修复会话时，宿主可能仍在运行：保留 fixing，等待会话结束。
      const keepFixing = options.preserveFixing === true;
      // 结果带了 id 但都不在本批白名单时，问题不在 JSON 语法，提示要说清是哪一类偏差。
      const failureText = ignoredResults.length
        ? t("fx.toast.fixParseIgnored", { count: ignoredResults.length })
        : describeParseFailure(parsedFix, "snow-fix-results", "fx.toast.fixParseFailed");
      const restored = keepFixing
        ? snapshot.state.issues
        : restoreFixingIssues(snapshot.state.issues, conversationId);
      const nextState = {
        ...snapshot.state,
        // 手动重新解析仍失败时保留 fixing 等于继续等待宿主，记录写「已停止」；
        // 其余解析失败路径会话已进入 error，记录同步写「已中断」。
        fixHistory: finalizeFixHistory(snapshot.state.fixHistory, session, keepFixing ? "stopped" : "error"),
        issues: restored,
        sessions: {
          ...snapshot.state.sessions,
          fix: {
            ...session,
            // 旧会话没有 issueIds 时把本次推导出的白名单固化进会话：否则重发成功后
            // 既无法重新占位，下一次 finishFix 的兜底也会取到空集并丢弃全部结果。
            ...(allowedIds.length ? { issueIds: allowedIds } : {}),
            status: keepFixing ? "detached" : "error",
            lastError: "parse-failed",
            lastErrorDetail: failureText,
          },
        },
      };
      store.set({
        state: nextState,
        activity:
          snapshot.activity?.conversationId === conversationId
            ? {
                ...snapshot.activity,
                phase: keepFixing ? "detached" : "error",
                error: failureText,
              }
            : snapshot.activity,
      });
      setToast("error", failureText);
      await saveState({
        projectId: snapshot.project?.directoryId,
        state: nextState,
        lifecycle: guard?.stopEpoch,
      });
      return true;
    }
    const applied = applyFixResults(snapshot.state.issues, results, {
      conversationId,
      issueIds: allowedIds,
    });
    // 未返回结果的条目仍停在 fixing：按进入修复前的快照恢复，
    // 不能一律回落 open，否则已定论条目的结论与取证记录会被覆盖。
    const issues = restoreFixingIssues(applied.issues, conversationId);
    const syncedHistory = syncFixHistory(snapshot.state.fixHistory, session, conversationId, results);
    // 手动重新解析不自动续批：队列里还有可派发条目说明本轮停在半途，否则整轮已结束。
    // 这里不写终态时条目会一直停在「进行中」，页面也会一直提示结论还会继续回写。
    const pendingBatch = takeNextFixBatch(
      session.queue,
      issues,
      Math.max(1, Number(session.batchSize) || 1),
    ).batchIds.length;
    const nextHistory =
      options.skipContinue === true
        ? finalizeFixHistory(syncedHistory, session, pendingBatch ? "stopped" : "done")
        : syncedHistory;
    const nextState = {
      ...snapshot.state,
      issues,
      fixHistory: nextHistory,
      sessions: {
        ...snapshot.state.sessions,
        fix: { ...session, status: "done", lastError: "", lastErrorDetail: "" },
      },
    };
    store.set({ state: nextState, activity: activityDone });
    setToast(
      "success",
      t("fx.toast.fixDone", {
        fixed: applied.fixed,
        notFound: applied.notFound,
        blocked: applied.blocked,
      }),
    );
    await saveState({
      projectId: snapshot.project?.directoryId,
      state: nextState,
      lifecycle: guard?.stopEpoch,
    });

    // 分批修复：本批完成后继续下一批；队列为空时收尾并按需自动清理。
    // 手动重新解析的路径不自动续批，避免与可能仍在运行的旧会话并发修改同一批文件。
    if (options.skipContinue === true) return true;
    // 保存期间可能已被停止跟踪：剩余队列交给接管方，不再新建会话。
    if (guard && !isProjectCurrent(guard)) return true;
    const latest = store.get();
    const currentSession = latest.state.sessions.fix;
    if (currentSession && currentSession.conversationId === conversationId) {
      const outcome = await continueFixQueue(latest, currentSession, guard);
      if (outcome === "empty") await finishFixRun(currentSession, guard);
    }
    return true;
  }

  // 续批创建失败：保留剩余队列，将会话与活动卡片一起切到 error，
  // 避免界面停在上一批的 done、刷新后也没有可恢复的卡片。
  function failFixQueue(latest, currentSession, errorMessage) {
    const failedState = {
      ...latest.state,
      fixHistory: updateFixHistory(latest.state.fixHistory, runHistoryId(currentSession), {
        status: "error",
        finishedAt: nowMs(),
      }),
      sessions: {
        ...latest.state.sessions,
        fix: {
          ...currentSession,
          status: "error",
          lastError: "batch-create-failed",
          // 续批失败的原因就是卡片上展示的那句：一并持久化，重开工作台后不会退化成错误码。
          lastErrorDetail: String(errorMessage || ""),
          activityDismissed: false,
        },
      },
    };
    const base =
      latest.activity?.conversationId === currentSession.conversationId
        ? latest.activity
        : sessionActivityBase("fix", currentSession);
    store.set({
      state: failedState,
      activity: {
        ...base,
        phase: "error",
        message: "",
        error: errorMessage,
        timedOut: false,
      },
    });
    return failedState;
  }

  // 取下一批 issue 新建会话；返回 empty 表示队列已耗尽，error 表示创建失败。
  async function continueFixQueue(snapshot, session, token) {
    // guard 用于 directoryId + epoch 校验；project 提供标题所需的名称与路径。
    const guard = token || captureProject();
    const project = snapshot.project;
    if (
      !guard?.directoryId ||
      !project?.directoryId ||
      project.directoryId !== guard.directoryId ||
      !isProjectCurrent(guard)
    ) {
      return "error";
    }
    const batchSize = Math.max(1, Number(session.batchSize) || 1);
    const next = takeNextFixBatch(session.queue, snapshot.state.issues, batchSize);
    // 旧版本留下的队列可能含已定论条目：取批时再次过滤，避免重新标记为修复中。
    const issues = snapshot.state.issues.filter(
      (issue) => next.batchIds.includes(issue.id) && isFixSelectable(issue),
    );
    if (!issues.length) return "empty";
    const batchNumber = Math.min(session.batchTotal, Number(session.batchNumber || 0) + 1);
    const prompt = buildFixPrompt({
      locale: api.locale,
      issues,
      parallelLimit: batchSize,
      customPrompts: snapshot.settings?.customPrompts,
    });
    const title = t("fx.title.fixBatch", {
      project: project.name || project.path,
      count: issues.length,
      batch: batchNumber,
      total: session.batchTotal,
      time: formatStamp(new Date()),
    });
    const created = await createConversation({
      directoryId: project.directoryId,
      title,
      text: prompt,
      autoReply: true,
      // 续批沿用同一份设置快照之外的实时设置：档案变更在下一批生效。
      apiProfile: normalizeApiProfile(snapshot.settings?.apiProfile),
      model: normalizeModel(snapshot.settings?.model),
    });
    if (!created.ok) {
      if (!isProjectCurrent(guard)) return "error";
      const latest = store.get();
      const currentSession = latest.state.sessions.fix;
      if (!currentSession || currentSession.conversationId !== session.conversationId) return "error";
      // 等待创建期间用户已停止跟踪 / 关闭：不要用失败卡片覆盖用户操作。
      if (["detached", "dismissed"].includes(currentSession.status)) return "error";
      const message = created.error || "conversations.create failed";
      const failedState = failFixQueue(
        latest,
        currentSession,
        t("fx.activity.failed", { error: message }),
      );
      setToast("error", t("fx.toast.fixFailed", { error: message }));
      await saveState({
        projectId: project.directoryId,
        state: failedState,
        lifecycle: guard.stopEpoch,
      });
      return "error";
    }
    const conversationId = created.data?.conversationId;
    if (!conversationId) {
      if (!isProjectCurrent(guard)) return "error";
      const latest = store.get();
      const currentSession = latest.state.sessions.fix;
      if (!currentSession || currentSession.conversationId !== session.conversationId) return "error";
      if (["detached", "dismissed"].includes(currentSession.status)) return "error";
      const message = "conversations.create returned no id";
      const failedState = failFixQueue(
        latest,
        currentSession,
        t("fx.activity.failed", { error: message }),
      );
      setToast("error", t("fx.toast.fixFailed", { error: message }));
      await saveState({
        projectId: project.directoryId,
        state: failedState,
        lifecycle: guard.stopEpoch,
      });
      return "error";
    }
    // 创建期间后台引擎被接管（stopEpoch 递增）时，这条新会话已经用 autoReply 发出提示词：
    // closeConversation 在后台只归档，保留本次派发的记录，不做不可恢复的删除。
    if (!isProjectCurrent(guard)) {
      await closeConversation(conversationId);
      return "error";
    }
    // 续批同样切换到新会话，用户可以立即看到下一批的执行过程。
    await activateCreatedConversation(conversationId);
    // activate 也是异步等待：期间可能切换项目、刷新或审查完成，必须重新校验。
    if (!isProjectCurrent(guard)) {
      await closeConversation(conversationId);
      return "error";
    }
    const latest = store.get();
    const currentSession = latest.state.sessions.fix;
    if (
      !currentSession ||
      currentSession.conversationId !== session.conversationId ||
      ["detached", "dismissed", "error"].includes(currentSession.status)
    ) {
      await closeConversation(conversationId);
      return "error";
    }
    // 基于最新状态只更新本批 issue、sessions.fix 与 conversationLog，避免整份旧快照覆盖。
    const batchIds = new Set(issues.map((issue) => issue.id));
    const liveIssues = latest.state.issues.filter(
      (issue) => batchIds.has(issue.id) && issue.status !== ISSUE_STATUS.archived,
    );
    if (!liveIssues.length) {
      await closeConversation(conversationId);
      return "error";
    }
    const at = nowMs();
    const nextSession = {
      ...currentSession,
      conversationId,
      title,
      // 新批次重新计时：上一批的字符数与最后更新时刻不能带入本批，否则重开后卡片显示矛盾。
      startedAt: at,
      // 本轮启动时间不随续批变化：自动清理据此区分修复期间新发起的审查会话。
      runStartedAt: Number(currentSession.runStartedAt) || 0,
      receivedChars: 0,
      lastUpdateAt: at,
      status: "running",
      scopeLabel: t("fx.fix.scopeBatch", {
        count: liveIssues.length,
        batch: batchNumber,
        total: currentSession.batchTotal,
      }),
      issueIds: liveIssues.map((issue) => issue.id),
      batchNumber,
      queue: next.remainingIds,
      sessionIds: [...(currentSession.sessionIds || []), conversationId],
      activityDismissed: false,
      lastError: "",
    };
    const nextState = {
      ...latest.state,
      issues: markIssuesFixing(latest.state.issues, nextSession.issueIds, conversationId),
      sessions: { ...latest.state.sessions, fix: nextSession },
      conversationLog: appendConversationLog(latest.state.conversationLog, {
        conversationId,
        kind: "fix",
        title,
        createdAt: at,
      }),
    };
    store.set({
      state: nextState,
      activity: {
        kind: "fix",
        conversationId,
        startedAt: at,
        // 续批沿用流程起点与修复节点起点，换批只刷新本批 startedAt。
        flowStartedAt: Number(currentSession.flowStartedAt) || 0,
        stageStartedAt:
          Number(currentSession.stageStartedAt) || Number(currentSession.runStartedAt) || 0,
        phase: "waiting",
        message: "",
        error: "",
        issueIds: nextSession.issueIds,
        batchNumber,
        batchTotal: currentSession.batchTotal,
      },
    });
    setToast(
      "info",
      withApiProfileFallback(
        created,
        t("fx.toast.fixBatchStarted", {
          batch: batchNumber,
          total: currentSession.batchTotal,
          count: nextSession.issueIds.length,
        }),
      ),
    );
    const saved = await saveState({
      projectId: project.directoryId,
      state: nextState,
      lifecycle: guard.stopEpoch,
    });
    if (saved?.stopped) {
      // 续批会话已 autoReply 发出提示词，但状态没能落盘：归档这条孤儿会话。
      // 盘上仍是上一批的 done + 非空 queue，由下一次装载的显式中断分支提示用户。
      await closeConversation(conversationId);
      return "error";
    }
    // 写盘成功后若已被停止：盘上是 running + 新会话，交给接管方恢复跟踪，
    // 旧引擎不能再挂轮询（track 会用冻结代次拒绝）。
    if (!isProjectCurrent(guard)) return "error";
    void track({
      kind: "fix",
      conversationId,
      projectId: project.directoryId,
      epoch: guard.epoch ?? projectEpoch,
      stopEpoch: guard.stopEpoch,
    });
    return "started";
  }

  // 借宿主内置终端 MCP 工具执行插件固定的命令：两个工具名都试，结果统一解析。
  // 与提交记录读取一致，命令只由插件生成，不接受用户自由输入。
  async function callTerminalTool(project, args) {
    let result = null;
    let lastError = "";
    for (const toolFullName of BASH_TOOL_NAMES) {
      result = await runWrite("mcpTools.call", {
        toolFullName,
        projectId: project.directoryId,
        args,
      });
      if (result.ok) break;
      lastError = String(result.error || "");
      if (!/no longer available|Invalid MCP tool name|Unknown tool/i.test(lastError)) break;
    }
    if (!result || !result.ok) {
      if (result?.denied?.reason === "write-declaration-missing") {
        return { ok: false, error: t("fx.review.commitsDenied") };
      }
      const unavailable =
        /no longer available|Unknown tool|Invalid MCP tool name|is disabled by default|is disabled for the current project|disabled by Lite mode/i.test(
          lastError,
        );
      return {
        ok: false,
        error: unavailable ? t("fx.review.commitsToolUnavailable") : lastError || "mcpTools.call failed",
      };
    }
    const payload = readToolPayload(result.data);
    if (!payload) return { ok: false, error: "empty tool result" };
    const stdout = String(payload.stdout || "");
    const stderr = String(payload.stderr || "");
    const exitCode = payload.exitCode;
    if (payload.error || (typeof exitCode === "number" && exitCode !== 0)) {
      const detail = String(payload.error || stderr || `exit code ${exitCode}`).trim();
      return { ok: false, error: detail.split(/\r?\n/)[0] || "command failed" };
    }
    return { ok: true, stdout, stderr };
  }

  // 本轮实际改动的文件：按修复会话归属收集，覆盖分批的所有批次。
  // 按修复结论收窄候选：not_found 表示复核后问题不存在、代码未改动（见 issues.js），
  // 它声明的文件只作提示、不进入 git add；blocked 可能是部分改动或未完成，
  // 候选保留但单独计数，让用户知道这些文件的改动归属不确定。
  // 同一路径被多条记录声明时按路径合并：只要有一条非 not_found 记录声明，
  // 仍按候选处理；未知或历史结论一律保留为候选，避免误排除。
  // 被路径过滤拒绝的候选单独返回：它们不会进入 git add，但必须让用户看到，
  // 否则「已自动暂存 N 个文件」的提示会掩盖本轮仍有文件未暂存。
  function collectRunChangedFiles(session) {
    const snapshot = store.get();
    const runIds = new Set(
      (Array.isArray(session.sessionIds) && session.sessionIds.length
        ? session.sessionIds
        : [session.conversationId]
      )
        .map((conversationId) => String(conversationId || ""))
        .filter(Boolean),
    );
    const files = [];
    const rejected = [];
    // 路径 -> 声明过它的结论集合（不含 not_found），用于找出只被 blocked 声明的候选。
    const candidateResults = new Map();
    const notFoundFiles = new Set();
    const seen = new Set();
    const rejectedSeen = new Set();
    const rememberResult = (file, result) => {
      const results = candidateResults.get(file) || new Set();
      if (result) results.add(result);
      candidateResults.set(file, results);
    };
    for (const issue of snapshot.state.issues) {
      if (!runIds.has(String(issue.fix?.conversationId || ""))) continue;
      const result = String(issue.fix?.result || "");
      const notFound = result === "not_found";
      for (const raw of Array.isArray(issue.fix?.files) ? issue.fix.files : []) {
        const file = normalizeStagePath(raw);
        if (!file) {
          // 「不存在」条目通常不改动代码：其非法路径不计入候选失败，避免提示误导。
          if (notFound) continue;
          const shown = String(raw ?? "").trim();
          if (shown && !rejectedSeen.has(shown)) {
            rejectedSeen.add(shown);
            rejected.push(shown);
          }
          continue;
        }
        if (notFound) {
          notFoundFiles.add(file);
          continue;
        }
        rememberResult(file, result);
        if (seen.has(file)) continue;
        seen.add(file);
        files.push(file);
      }
    }
    // 只被「不存在」记录声明的路径：不进入 git add，仅用于提示。
    const notFoundOnly = Array.from(notFoundFiles).filter((file) => !seen.has(file));
    // 只被「待处理」记录声明的候选：仍参与暂存（这些条目可能只改了一部分），
    // 因此提示必须能按文件名定位：分别列出实际暂存与未暂存的部分。
    const blockedOnly = files.filter((file) => {
      const results = candidateResults.get(file);
      return results?.size === 1 && results.has("blocked");
    });
    return { files, rejected, notFoundOnly, blockedOnly };
  }

  // 读取工作区改动清单：仓库根相对路径集合。候选确认与 git add 共用这一基准，
  // 避免同一批模型输出的路径在不同命令里按不同目录解析。
  // Git 文件名来自仓库内容，属于不可信数据：只有通过命令行安全判定的路径才进入
  // 候选确认；被拒绝的路径单独返回，收尾只把与本轮候选无关的这类路径
  // 作为仓库级信息说明，不计入候选失败。
  async function readWorktreeChanges(project, repoRoot) {
    const result = await callTerminalTool(project, {
      command: "git status --porcelain=v1 -z -uall",
      description: t("fx.stage.statusDescription"),
      workingDirectory: repoRoot,
      timeout: 30000,
    });
    if (!result.ok) {
      return {
        ok: false,
        paths: new Set(),
        entries: new Map(),
        rejected: [],
        error: result.error || "git status failed",
      };
    }
    const entries = new Map();
    const rejected = [];
    for (const [file, entry] of parseStatusEntries(result.stdout)) {
      if (isStagePathSafe(file)) entries.set(file, entry);
      else rejected.push(String(file));
    }
    return { ok: true, paths: new Set(entries.keys()), entries, rejected, error: "" };
  }

  // 提示中的文件名列表：只列前几个，避免 toast 过长；空列表返回空串。
  const STAGE_FILE_LIST_MAX = 4;
  function formatStageFileList(files) {
    const list = (Array.isArray(files) ? files : []).filter(Boolean);
    if (!list.length) return "";
    const shown = list.slice(0, STAGE_FILE_LIST_MAX);
    const separator = /^zh/i.test(String(api.locale || "")) ? "、" : ", ";
    const names = shown.join(separator);
    return list.length > shown.length
      ? t("fx.stage.fileListMore", { names, count: list.length - shown.length })
      : names;
  }

  // 全部批次完成后的自动暂存：只暂存「修复结果里声明的文件」中当前确有改动的条目，
  // 不使用 git add -A，也不提交。候选先按修复结论收窄（not_found 排除、blocked 保留并计数），
  // files 来自模型输出，可能未改动或路径基准不一致：无法确认的条目只提示，不执行 git add。
  // 启动阶段不采集任何内容基线，因此同一文件里修复前已有的改动会随本轮改动一起进入索引，
  // 成功提示会明确说明这一点。
  async function stageRunChanges(session, project) {
    if (!session || session.stageEnabled !== true) return "empty";
    const projectId = project?.directoryId;
    if (!projectId) return "empty";
    const guard = captureProject();
    if (!guard?.directoryId || guard.directoryId !== projectId) return "empty";
    if (String(project.path || "").startsWith("ssh://")) {
      setToast("error", t("fx.stage.sshUnsupported"));
      return "error";
    }
    const { files, rejected: rejectedCandidates, notFoundOnly, blockedOnly } =
      collectRunChangedFiles(session);
    // 候选拒绝与仓库级拒绝分账：只有本轮修复声明的候选路径被安全判定拒绝，
    // 才算「候选未暂存」；git status 里与本轮无关的特殊文件名只做中性说明。
    const candidateRejected = [];
    const candidateRejectedKeys = new Set();
    for (const raw of rejectedCandidates) {
      const shown = String(raw ?? "").trim();
      if (!shown) continue;
      const key = stagePathKey(shown);
      if (candidateRejectedKeys.has(key)) continue;
      candidateRejectedKeys.add(key);
      candidateRejected.push(shown);
    }
    const repoRejected = [];
    const repoRejectedKeys = new Set();
    const addRepoRejected = (list) => {
      for (const file of Array.isArray(list) ? list : []) {
        const shown = String(file ?? "").trim();
        if (!shown) continue;
        const key = stagePathKey(shown);
        if (candidateRejectedKeys.has(key) || repoRejectedKeys.has(key)) continue;
        repoRejectedKeys.add(key);
        repoRejected.push(shown);
      }
    };
    if (!files.length) {
      // 全部候选都被路径过滤拒绝时不能静默返回：用户需要知道本轮有文件未暂存。
      if (candidateRejected.length) {
        setToast(
          "error",
          t("fx.toast.stagePathRejected", {
            count: candidateRejected.length,
            files: formatStageFileList(candidateRejected),
          }),
        );
        return "error";
      }
      // 候选只剩「不存在」条目声明的文件：按结论不暂存，但必须让用户知道并保留手动入口。
      if (notFoundOnly.length) {
        setToast(
          "info",
          t("fx.toast.stageNotFoundSkipped", {
            count: notFoundOnly.length,
            files: formatStageFileList(notFoundOnly),
          }),
        );
        return "empty";
      }
      return "empty";
    }
    const description = t("fx.stage.description");
    // 一次取仓库根与项目相对仓库根的前缀：files 可能按任一基准给出，
    // 后续用真实改动集合判定，统一换算为仓库根相对路径后再 git add。
    const root = await callTerminalTool(project, {
      command: "git rev-parse --show-toplevel --show-prefix",
      description,
      workingDirectory: project.path,
      timeout: 20000,
    });
    if (!isProjectCurrent(guard)) return "empty";
    const rootLines = String(root.ok ? root.stdout || "" : "").split(/\r?\n/);
    const repoRoot = String(rootLines[0] || "").trim();
    const prefix = String(rootLines[1] || "").trim().replace(/\\/g, "/");
    if (!root.ok || !repoRoot) {
      setToast(
        "error",
        t("fx.toast.stageFailed", { error: root.error || "git rev-parse returned no path" }),
      );
      return "error";
    }
    const changes = await readWorktreeChanges(project, repoRoot);
    if (!isProjectCurrent(guard)) return "empty";
    if (!changes.ok) {
      setToast("error", t("fx.toast.stageStatusUnavailable", { error: changes.error }));
      return "error";
    }
    // 仓库内与本轮候选无关的特殊文件名：只做中性附注，不计入失败统计。
    addRepoRejected(changes.rejected);
    const { resolved, ambiguous, unconfirmed, pairs } = resolveStagePaths(
      files,
      prefix,
      changes.paths,
    );
    const skipped = [...ambiguous, ...unconfirmed];
    // 路径过滤拒绝的候选同样未暂存：计入失败数，并在提示里说明原因。
    // 按结论收窄的说明：只被「待处理」条目声明 / 只被「不存在」条目声明，
    // 两类都不计入暂存失败，只作为候选口径说明拼进提示。
    // 「待处理」候选会按整文件暂存：提示必须列出文件名，否则用户无法定位
    // 哪些既有改动随本轮进了索引，也就无法及时 git restore --staged 回退。
    const formatBlockedNotice = (list) =>
      list.length
        ? t("fx.stage.blockedNotice", {
            count: list.length,
            files: formatStageFileList(list),
          })
        : "";
    const notFoundNote = notFoundOnly.length
      ? t("fx.stage.notFoundSkipped", { count: notFoundOnly.length })
      : "";
    const filteredNote = candidateRejected.length
      ? t("fx.stage.pathFiltered", { count: candidateRejected.length })
      : "";
    const repoFilteredNote = repoRejected.length
      ? t("fx.stage.repoPathFiltered", { count: repoRejected.length })
      : "";
    const otherNotes = notFoundNote + filteredNote + repoFilteredNote;
    if (!resolved.length) {
      setToast(
        "error",
        t("fx.toast.stageUnconfirmed", {
          count: files.length,
          files: formatStageFileList(skipped.length ? skipped : files),
          filtered: formatBlockedNotice(blockedOnly) + otherNotes,
        }),
      );
      return "error";
    }
    // 候选已确认在当前改动集合里：没有启动基线可比，整文件暂存。
    const fresh = resolved;
    const add = (paths) =>
      callTerminalTool(project, {
        command: buildGitAddCommand(paths),
        description,
        workingDirectory: repoRoot,
        timeout: 60000,
      });
    const staged = [];
    let firstError = "";
    // 按字符预算分批提交：改动文件多时一条 git add 会超过命令行长度上限，
    // 整批失败又退化成逐文件串行调用（收尾长时间卡住）。分片失败时在分片内二分重试，
    // 只有确实无法暂存的单个路径记为失败，调用次数停在分片数加对数级。
    const pending = chunkStagePaths(fresh);
    while (pending.length) {
      const chunk = pending.shift();
      const result = await add(chunk);
      if (!isProjectCurrent(guard)) return "empty";
      if (result.ok) {
        staged.push(...chunk);
        continue;
      }
      if (!firstError) firstError = result.error;
      if (chunk.length === 1) continue;
      // 左半先入队：暂存顺序与 fresh 一致，提示里的文件列表不变。
      const middle = Math.ceil(chunk.length / 2);
      pending.unshift(chunk.slice(0, middle), chunk.slice(middle));
    }
    const notes = [];
    // 整文件暂存：没有启动基线，无法区分文件内哪些改动属于本轮。
    if (staged.length) notes.push(t("fx.stage.wholeFileNotice"));
    // 只被「待处理」条目声明的候选：按 resolveStagePaths 的映射与最终 staged 集合对齐。
    // 已进索引的部分明确列出文件名（文件里修复前已有的改动也一并暂存），
    // 没进索引的仍按未暂存说明，避免把未暂存的候选误报成已暂存。
    const stagedKeys = new Set(staged);
    const blockedStaged = [];
    const blockedUnstaged = [];
    const blockedStagedKeys = new Set();
    for (const candidate of blockedOnly) {
      const hit = pairs.get(candidate);
      const picked = hit?.reason === "resolved" ? hit.picked : "";
      if (!picked || !stagedKeys.has(picked)) {
        blockedUnstaged.push(candidate);
        continue;
      }
      if (blockedStagedKeys.has(picked)) continue;
      blockedStagedKeys.add(picked);
      blockedStaged.push(picked);
    }
    if (blockedStaged.length) {
      notes.push(t("fx.stage.blockedStaged", { files: formatStageFileList(blockedStaged) }));
    }
    // 未暂存的部分同样优先按仓库根相对路径展示，与已暂存列表保持同一基准；
    // 无法换算的候选（歧义、未确认）保留原写法，避免给出错误路径。
    const blockedUnstagedPaths = blockedUnstaged.map((candidate) => {
      const hit = pairs.get(candidate);
      return hit?.picked || candidate;
    });
    const blockedNote = formatBlockedNotice(blockedUnstagedPaths);
    if (blockedNote) notes.push(blockedNote);
    if (otherNotes) notes.push(otherNotes);
    const noteText = notes.join("");
    // 只有「本该暂存的候选没进索引」才算失败，无法确认的候选同样计入未暂存数量。
    const failed = fresh.length - staged.length + skipped.length + candidateRejected.length;
    if (!failed) {
      setToast(
        "success",
        t("fx.toast.stagedFiles", {
          count: staged.length,
          files: formatStageFileList(staged),
          skipped: noteText,
        }),
      );
      return "done";
    }
    if (staged.length) {
      setToast(
        "error",
        t("fx.toast.stagedPartialFiles", {
          staged: staged.length,
          files: formatStageFileList(staged),
          failed,
          filtered: noteText,
        }),
      );
    } else {
      setToast("error", t("fx.toast.stageFailed", { error: firstError || "git add failed" }));
    }
    return "error";
  }

  // 全部批次完成：收尾会话状态；开启复审时先只读复核，再按需自动清理。
  async function finishFixRun(session, guard) {
    if (guard && !isProjectCurrent(guard)) return;
    const snapshot = store.get();
    const projectId = snapshot.project?.directoryId;
    if (!projectId) return;
    if (snapshot.state.sessions.fix?.conversationId !== session.conversationId) return;
    const doneState = {
      ...snapshot.state,
      fixHistory: updateFixHistory(snapshot.state.fixHistory, runHistoryId(session), {
        status: "done",
        finishedAt: nowMs(),
      }),
      sessions: {
        ...snapshot.state.sessions,
        fix: { ...session, status: "done", lastError: "", lastErrorDetail: "", queue: [] },
      },
    };
    store.set({ state: doneState });
    setToast("success", t("fx.toast.fixAllDone", { batches: session.batchTotal }));
    await saveState({ projectId, state: doneState, lifecycle: guard?.stopEpoch });
    // 开了复审时，暂存与清理都等复审结束再执行：整条自动化链的最后一步才改写索引，
    // 修复刚结束就把改动塞进索引会让复审期间的 git 状态和用户预期不一致。
    // 保存期间可能已被停止跟踪：不再启动复审，交给接管方继续。
    if (guard && !isProjectCurrent(guard)) return;
    let verifyOutcome = "empty";
    if (shouldVerifyRound(session, store.get().settings)) {
      verifyOutcome = await startVerify(session);
      // 复审已接管收尾：暂存与清理都由复审收尾触发。
      if (verifyOutcome === "started") return;
    }
    // 复审没有接管（关闭 / 本轮没有可复核目标 / 启动失败）：自动化链到此结束，先暂存再清理。
    // 启动失败时仍不自动清理：未完成复核的修复结论不能被自动归档 / 删除。
    if (guard && !isProjectCurrent(guard)) return;
    await stageFixRun(session, store.get().project, guard);
    if (verifyOutcome === "empty" && session.autoCleanup) {
      if (!guard || isProjectCurrent(guard)) await autoCleanupFixRun(session);
    }
  }

  // 一轮修复的会话集合：修复会话用自身会话集合，复审会话用启动时冻结的修复会话集合。
  function stageRunIdsOf(session) {
    const source =
      Array.isArray(session?.fixSessionIds) && session.fixSessionIds.length
        ? session.fixSessionIds
        : Array.isArray(session?.sessionIds) && session.sessionIds.length
          ? session.sessionIds
          : [session?.conversationId];
    const ids = source.map(String).filter(Boolean);
    return Array.from(new Set(ids)).sort();
  }

  function stageRunKeyOf(ids) {
    return Array.isArray(ids) ? ids.join("|") : "";
  }

  // 读取暂存状态时按时间戳收敛：超时口径统一由 resolveStageRunState 提供，
  // 避免归一化、引擎去重与面板展示三处各写一份判断。
  // 未超时的 staging 仍按已处理去重，避免把随后改动再次推进索引。
  function stageRunStateWithAge(session) {
    return resolveStageRunState(session, nowMs());
  }

  // 本轮已持久化的暂存状态；没有记录时返回空串。
  // 面板据此区分「从未暂存」与「暂存失败」：后者仍要给出重试入口。
  function stageRunStateOf(ids) {
    const target = stageRunKeyOf(ids);
    if (!target) return "";
    const sessions = store.get().state.sessions;
    for (const kind of ["fix", "verify"]) {
      const session = sessions[kind];
      if (!session || !session.stageRunState) continue;
      const recorded =
        Array.isArray(session.stageRunIds) && session.stageRunIds.length
          ? stageRunKeyOf(session.stageRunIds)
          : stageRunKeyOf(stageRunIdsOf(session));
      if (recorded === target) return stageRunStateWithAge(session);
    }
    return "";
  }

  // 已持久化的暂存结果：staging / done / error / empty 都表示本轮已经处理过。
  // 重载后不重放本轮暂存，避免把用户随后的改动再次推进索引。
  // 「暂存失败后由用户点重试」是唯一例外，由 stageFixRun 的 allowRetryFailed 放开。
  function isStageRunRecorded(ids) {
    return Boolean(stageRunStateOf(ids));
  }

  // 把暂存状态写回本轮会话：只更新三个标记字段，其余字段以最新快照为准，
  // 避免用调用方传入的旧会话对象覆盖并发写入的状态。
  async function markStageRun(ids, outcome, guard) {
    if (guard && !isProjectCurrent(guard)) return;
    const snapshot = store.get();
    const projectId = snapshot.project?.directoryId;
    if (!projectId) return;
    const projectGuard = guard || captureProject();
    if (!projectGuard || projectGuard.directoryId !== projectId || !isProjectCurrent(projectGuard)) return;
    const target = stageRunKeyOf(ids);
    const nextSessions = { ...snapshot.state.sessions };
    let changed = false;
    for (const kind of ["fix", "verify"]) {
      const session = nextSessions[kind];
      if (!session || stageRunKeyOf(stageRunIdsOf(session)) !== target) continue;
      nextSessions[kind] = {
        ...session,
        stageRunIds: ids,
        stageRunState: outcome,
        stageRunAt: nowMs(),
      };
      changed = true;
    }
    if (!changed) return;
    const nextState = { ...snapshot.state, sessions: nextSessions };
    store.set({ state: nextState });
    await saveState({ projectId, state: nextState, lifecycle: projectGuard.stopEpoch });
  }

  // 自动暂存统一入口：一轮修复只暂存一次。复审开启时由复审收尾调用，
  // 关闭复审（或本轮没有可复核目标）时由修复收尾调用，保证暂存永远是自动化链的最后一步。
  // 开关在本轮启动时冻结（stageEnabled），主引擎与后台引擎按同一份授权执行：
  // 项目切走后由后台引擎接管，收尾不会因为宿主当前项目不是它而跳过。
  async function stageFixRun(session, project, guard, options = {}) {
    if (guard && !isProjectCurrent(guard)) return "deferred";
    if (!session || session.stageEnabled !== true) return "empty";
    const ids = stageRunIdsOf(session);
    const runKey = stageRunKeyOf(ids);
    if (!runKey) return "empty";
    // 用户显式点「重试暂存」时，只有持久化状态确实是 error 才放开去重：
    // done / staging / empty 仍然不重复执行 git add，避免把后续改动再次推进索引。
    const retryFailed = options.allowRetryFailed === true && stageRunStateOf(ids) === "error";
    if (retryFailed) stagedRuns.delete(runKey);
    if (!retryFailed && stagedRuns.has(runKey)) return "done";
    // 已持久化的暂存结果同样算已完成：重载、恢复跟踪与重新解析都不会重复 git add。
    if (!retryFailed && isStageRunRecorded(ids)) {
      stagedRuns.add(runKey);
      return "done";
    }

    // 先占位再执行：复审收尾与修复收尾不会因为并发回调各跑一次 git add。
    stagedRuns.add(runKey);
    let outcome = "error";
    try {
      // 执行前落盘占位：暂存途中重载也不会把本轮当成未处理而重放。
      await markStageRun(ids, "staging", guard);
      outcome = (await stageRunChanges(session, project)) || "error";
    } catch (error) {
      setToast("error", t("fx.toast.stageFailed", { error: String(error?.message || error) }));
    } finally {
      await markStageRun(ids, outcome, guard);
    }
    return outcome;
  }

  // 监控面板上的显式补做暂存：本轮冻结的开关就是用户的授权，因此后台引擎也可以执行。
  // 只处理已完成的修复轮次；自动清理由 cleanupRunManually 单独处理。
  async function stageRunManually() {
    const snapshot = store.get();
    if (snapshot.status !== "ready") return "deferred";
    const project = snapshot.project;
    if (!project?.directoryId) return "deferred";
    const guard = captureProject();
    if (!guard || !isProjectCurrent(guard)) return "deferred";
    const fixSession = snapshot.state.sessions.fix;
    const verifySession = snapshot.state.sessions.verify;
    let target = null;
    if (fixSession && fixSession.status === "done" && fixSession.stageEnabled === true) {
      target = fixSession;
    }
    if (
      !target &&
      verifySession &&
      verifySession.status === "done" &&
      verifySession.stageEnabled === true &&
      verifySession.fixConversationId
    ) {
      // 修复会话可能已被清理：复审会话冻结了同一轮修复的会话集合，用它作为去重键。
      target = {
        conversationId: verifySession.fixConversationId,
        sessionIds: verifySession.fixSessionIds,
        stageEnabled: true,
      };
    }
    if (!target) return "empty";
    const outcome = await stageFixRun(target, project, guard, {
      // 面板上的「重试暂存」只在收尾失败后出现：用户点击即授权重跑一次 git add。
      allowRetryFailed: true,
    });
    // 执行期间项目被停止跟踪或引擎被卸载时，stageFixRun 会返回 empty：
    // 这不是「没有可暂存的改动」，按未执行提示，避免误导。
    if (outcome === "empty" && !isProjectCurrent(guard)) return "deferred";
    return outcome;
  }

  // 复审结束后的收尾暂存：只读复审不改工作区，所以把暂存放到整条自动化链的最后。
  // 暂存只依赖复审会话启动时冻结的修复轮次上下文（会话集合与暂存开关）：
  // 用户在复审期间清理已结束的修复会话，不会让本轮暂存静默失效。
  async function stageAfterVerify(verifySession) {
    if (!verifySession || verifySession.stageEnabled !== true) return;
    if (!verifySession.fixConversationId) return;
    const snapshot = store.get();
    const project = snapshot.project;
    if (!project?.directoryId) return;
    const guard = captureProject();
    if (guard && !isProjectCurrent(guard)) return;
    const fixConversationId = String(verifySession.fixConversationId);
    const fixSession = snapshot.state.sessions.fix;
    // 新一轮修复已接管时，旧轮的暂存不能落到新轮的改动上。
    if (fixSession && fixSession.conversationId !== fixConversationId) return;
    // 修复会话已被清理时，仍要排除新一轮修复正在启动、尚未写入会话的窗口。
    if (!fixSession) {
      if (starting.has("fix")) return;
      const activity = snapshot.activity;
      if (
        activity?.kind === "fix" &&
        !["done", "error", "detached", "dismissed"].includes(activity.phase)
      ) {
        return;
      }
    }
    await stageFixRun(
      {
        conversationId: fixConversationId,
        sessionIds: verifySession.fixSessionIds,
        stageEnabled: verifySession.stageEnabled,
      },
      project,
      guard,
    );
  }

  // 复审启动互斥：检查与创建之间没有 await，先用预约同步占位，避免重复创建会话。
  async function startVerify(scope) {
    const manual = scope?.manual === true;
    if (manual && (!Array.isArray(scope.issueIds) || !scope.issueIds.length)) return "empty";
    if (!manual && !scope?.conversationId) return "empty";
    if (!manual && !shouldVerifyRound(scope, store.get().settings)) return "empty";
    // 复审读取期间不允许修复会话改写工作区：结论可能建立在半成品代码上。
    // finishFixRun 会先把 fix 置为 done，因此正常的“修复结束立即复审”不受影响。
    const before = store.get();
    if (isSessionUnsettled(before.state.sessions.fix, before.activity)) {
      setToast("error", t("fx.toast.verifyWaitFix"));
      return "error";
    }
    const reservation = reserveStart("verify");
    if (!reservation) {
      setToast("error", t("fx.toast.verifyBusy"));
      return "error";
    }
    try {
      return await runVerifyStart(scope, { manual });
    } finally {
      releaseStart("verify", reservation);
    }
  }

  // 手动复审入口：针对已修复且复审未确认的条目重新发起只读复核。
  function retryVerify(issueIds) {
    const snapshot = store.get();
    const ids =
      Array.isArray(issueIds) && issueIds.length
        ? issueIds
        : snapshot.state.issues.filter(isVerifySelectable).map((issue) => issue.id);
    const unique = Array.from(new Set(ids.map(String))).filter(Boolean);
    if (!unique.length) {
      setToast("error", t("fx.toast.verifyNoTarget"));
      return Promise.resolve("empty");
    }
    return startVerify({ manual: true, issueIds: unique });
  }

  // 复审预算与批次规划：确认框与实际启动共用同一口径，避免展示的批次与实际不一致。
  function planVerifyScope(issues) {
    // 头部预算同样计入自定义复审附加要求：否则启用后实际提示词会超出规划预算。
    const headerChars = buildVerifyPrompt({
      locale: api.locale,
      issues: [],
      customPrompts: store.get().settings?.customPrompts,
    }).length;
    return planVerifyBatches(issues, {
      maxIssues: MAX_VERIFY_BATCH_ISSUES,
      maxChars: MAX_VERIFY_PROMPT_CHARS,
      headerChars,
      estimate: (issue) => estimateVerifyIssueChars(issue, api.locale),
    });
  }

  // 复核目标构成：verify=仅「已修复」，recheck=仅「不存在」，mixed=两者都有。
  // 三类共用同一套只读会话管道，只在标题、确认文案与结果提示上区分语义。
  function verifyModeOf(issues) {
    const list = Array.isArray(issues) ? issues : [];
    const notFound = list.filter((issue) => issue.status === ISSUE_STATUS.notFound).length;
    if (!notFound) return "verify";
    return notFound === list.length ? "recheck" : "mixed";
  }

  // 列表「复审 / 定向审查」入口：先确认条数与批次数，再创建会话，避免一键批量消耗模型调用。
  function openVerifyDialog(issueIds) {
    const snapshot = store.get();
    if (snapshot.dialog) return false;
    const fallback = Array.isArray(snapshot.selected) ? snapshot.selected : [];
    const ids = new Set(
      (Array.isArray(issueIds) && issueIds.length ? issueIds : fallback).map(String).filter(Boolean),
    );
    if (!ids.size) {
      setToast("error", t("fx.toast.verifyNoTarget"));
      return false;
    }
    const issues = snapshot.state.issues.filter(
      (issue) => ids.has(issue.id) && isVerifySelectable(issue),
    );
    if (!issues.length) {
      setToast("error", t("fx.toast.verifyNoTarget"));
      return false;
    }
    const batches = planVerifyScope(issues);
    store.set({
      dialog: {
        type: "verify",
        // 目标构成在打开时固定：确认框据此选择「复审 / 定向审查 / 混合复核」文案。
        mode: verifyModeOf(issues),
        issueIds: issues.map((issue) => issue.id),
        batchTotal: Math.max(1, batches.length),
        error: "",
      },
    });
    return true;
  }

  // 全部批次修复完成后启动只读复审：只复核本轮最终为「已修复」的条目。
  async function runVerifyStart(fixSession, options = {}) {
    const manual = options.manual === true;
    const guard = captureProject();
    const snapshot = store.get();
    const project = snapshot.project;
    if (!guard?.directoryId || !project?.directoryId || project.directoryId !== guard.directoryId) {
      return "error";
    }
    if (!manual && !shouldVerifyRound(fixSession, store.get().settings)) return "empty";
    if (store.get().state.sessions.verify?.status === "running") {
      setToast("error", t("fx.toast.verifyBusy"));
      return "error";
    }
    let fixSessionIds;
    let allIssueIds;
    let issues;
    if (manual) {
      // 手动复审从目标 issue 的修复轮次反推白名单，不依赖可能已被清理的 sessions.fix。
      const manualIds = new Set((Array.isArray(fixSession.issueIds) ? fixSession.issueIds : []).map(String));
      issues = snapshot.state.issues.filter(
        (issue) => manualIds.has(issue.id) && isVerifySelectable(issue),
      );
      allIssueIds = issues.map((issue) => issue.id);
      fixSessionIds = new Set(
        issues.map((issue) => String(issue.fix?.conversationId || "")).filter(Boolean),
      );
      const currentFix = snapshot.state.sessions.fix;
      if (currentFix && fixSessionIds.has(String(currentFix.conversationId || ""))) {
        for (const id of Array.isArray(currentFix.sessionIds) ? currentFix.sessionIds : []) {
          fixSessionIds.add(String(id));
        }
      }
    } else {
      fixSessionIds = new Set(
        [fixSession.conversationId, ...(Array.isArray(fixSession.sessionIds) ? fixSession.sessionIds : [])]
          .map(String)
          .filter(Boolean),
      );
      allIssueIds = (
        Array.isArray(fixSession.allIssueIds) && fixSession.allIssueIds.length
          ? fixSession.allIssueIds
          : Array.isArray(fixSession.issueIds)
            ? fixSession.issueIds
            : []
      ).map(String);
      const targetIds = new Set(allIssueIds);
      issues = snapshot.state.issues.filter(
        (issue) =>
          targetIds.has(issue.id) &&
          // 自动复审只复核本轮修复产出的结论；「不存在」条目属于取证结论，
          // 必须由用户显式发起定向审查，不能在修复收尾时顺带消耗一次会话。
          issue.status === ISSUE_STATUS.fixed &&
          // 已确认的条目不再重复送审：遗漏结论不能把 confirmed 降级为 uncertain。
          isVerifySelectable(issue) &&
          fixSessionIds.has(String(issue.fix?.conversationId || "")),
      );
    }
    if (!issues.length) return "empty";
    // 目标构成在启动时固定：续批与结果提示沿用同一口径，避免按最新 issue 状态漂移。
    const verifyMode = verifyModeOf(issues);
    const recheckOnly = verifyMode === "recheck";
    const mixedMode = verifyMode === "mixed";
    // 标题按目标构成选择：定向审查不声称复核「已修复」条目，混合复核也不声称只含已修复条目。
    const titleKeyOf = (batch) => {
      if (recheckOnly) return batch ? "fx.title.recheckBatch" : "fx.title.recheck";
      if (mixedMode) return batch ? "fx.title.verifyBatch" : "fx.title.verifyMixed";
      return batch ? "fx.title.verifyBatch" : "fx.title.verify";
    };
    // 复审按条数与字符预算拆批：单会话容纳全部 issue 会先撞上模型输出上限。
    const batches = planVerifyScope(issues);
    const firstBatch = batches[0] || [];
    const queue = batches.slice(1).flat().map((issue) => issue.id);
    const batchTotal = Math.max(1, batches.length);
    const prompt = buildVerifyPrompt({ locale: api.locale, issues: firstBatch, customPrompts: snapshot.settings?.customPrompts });
    const title = t(titleKeyOf(batchTotal > 1), {
      project: project.name || project.path,
      count: firstBatch.length,
      batch: 1,
      total: batchTotal,
      time: formatStamp(new Date()),
    });
    const created = await createConversation({
      directoryId: project.directoryId,
      title,
      text: prompt,
      autoReply: true,
      apiProfile: normalizeApiProfile(snapshot.settings?.apiProfile),
      model: normalizeModel(snapshot.settings?.model),
    });
    if (!created.ok) {
      setToast(
        "error",
        t("fx.toast.verifyFailed", { error: created.error || "conversations.create failed" }),
      );
      return "error";
    }
    const conversationId = created.data?.conversationId;
    if (!conversationId) {
      setToast("error", t("fx.toast.verifyFailed", { error: "conversations.create returned no id" }));
      return "error";
    }
    if (!isProjectCurrent(guard)) {
      await closeConversation(conversationId);
      return "error";
    }
    await activateCreatedConversation(conversationId);
    if (!isProjectCurrent(guard)) {
      await closeConversation(conversationId);
      return "error";
    }
    const latest = store.get();
    // 创建 / 切换会话期间可能有新的修复启动：关闭本次复审，避免读取半成品代码。
    if (isSessionUnsettled(latest.state.sessions.fix, latest.activity)) {
      await closeConversation(conversationId);
      setToast("error", t("fx.toast.verifyWaitFix"));
      return "error";
    }
    // 创建期间可能已开始新的修复：旧一轮的复审不再启动。
    if (!manual && latest.state.sessions.fix?.conversationId !== fixSession.conversationId) {
      await closeConversation(conversationId);
      return "error";
    }
    // 创建期间目标可能已被归档、重开或新一轮修复接管：以最新状态复核后再写入会话。
    const firstBatchIds = new Set(firstBatch.map((issue) => issue.id));
    const stillIssues = latest.state.issues.filter(
      (issue) =>
        firstBatchIds.has(issue.id) &&
        isVerifySelectable(issue) &&
        (!fixSessionIds.size || fixSessionIds.has(String(issue.fix?.conversationId || ""))),
    );
    if (!stillIssues.length) {
      await closeConversation(conversationId);
      return "error";
    }
    // 队列同样按最新状态过滤：期间被归档 / 重开 / 接管的目标不再派发。
    const queuedIds = new Set(queue);
    const liveQueue = latest.state.issues
      .filter(
        (issue) =>
          queuedIds.has(issue.id) &&
          isVerifySelectable(issue) &&
          (!fixSessionIds.size || fixSessionIds.has(String(issue.fix?.conversationId || ""))),
      )
      .map((issue) => issue.id);
    const liveTotal = liveQueue.length ? batchTotal : 1;
    const at = nowMs();
    // 自动复审是本轮自动化链的收尾：流程起点沿用修复链（审查开始），节点起点是本批复审启动；
    // 手动复审 / 定向审查由用户独立发起，流程与节点都以本次启动为准。
    const flowStartedAt = manual
      ? at
      : Number(fixSession.flowStartedAt) ||
        Number(fixSession.runStartedAt) ||
        Number(fixSession.startedAt) ||
        at;
    const verifySession = {
      conversationId,
      title,
      startedAt: at,
      flowStartedAt,
      stageStartedAt: at,
      status: "running",
      scopeLabel: recheckOnly
        ? liveTotal > 1
          ? t("fx.verify.recheckScopeBatch", { count: stillIssues.length, batch: 1, total: liveTotal })
          : t("fx.verify.recheckScope", { count: stillIssues.length })
        : mixedMode
          ? liveTotal > 1
            ? t("fx.verify.mixedScopeBatch", { count: stillIssues.length, batch: 1, total: liveTotal })
            : t("fx.verify.mixedScope", {
                count: stillIssues.length,
                fixed: stillIssues.filter((issue) => issue.status === ISSUE_STATUS.fixed).length,
                notFound: stillIssues.filter((issue) => issue.status === ISSUE_STATUS.notFound).length,
              })
          : liveTotal > 1
            ? t("fx.verify.scopeBatch", { count: stillIssues.length, batch: 1, total: liveTotal })
            : t("fx.verify.scope", { count: stillIssues.length }),
      issueIds: stillIssues.map((issue) => issue.id),
      sessionIds: [conversationId],
      batchNumber: 1,
      batchTotal: liveTotal,
      batchSize: MAX_VERIFY_BATCH_ISSUES,
      queue: liveQueue,
      // 本轮目标构成：verify / mixed / recheck。续批据此沿用对应标题与提示文案。
      mode: verifyMode,
      // 复审完成后据此恢复本轮修复的自动清理目标；手动复审不参与自动清理。
      fixConversationId: manual ? "" : fixSession.conversationId,
      fixSessionIds: Array.from(fixSessionIds),
      fixIssueIds: manual ? stillIssues.map((issue) => issue.id) : allIssueIds,
      autoCleanup: manual ? false : Boolean(fixSession.autoCleanup),
      cleanupAction: manual ? "archive" : fixSession.cleanupAction === "delete" ? "delete" : "archive",
      cleanupSessionKinds: fixSession.cleanupSessionKinds,
      // 自动暂存随复审一起收尾：开关随复审会话持久化，复审分批 / 重开工作台后
      // 仍能在最后一步按同一范围暂存本轮修复结果里声明的文件。
      stageEnabled: manual ? false : fixSession.stageEnabled === true,
      confirmedCount: 0,
      stillPresentCount: 0,
      uncertainCount: 0,
      lastError: "",
    };
    const nextState = {
      ...latest.state,
      sessions: { ...latest.state.sessions, verify: verifySession },
      conversationLog: appendConversationLog(latest.state.conversationLog, {
        conversationId,
        kind: "verify",
        title,
        createdAt: at,
      }),
    };
    store.set({
      state: nextState,
      activity: {
        kind: "verify",
        conversationId,
        startedAt: at,
        flowStartedAt,
        stageStartedAt: at,
        phase: "waiting",
        message: "",
        error: "",
        issueIds: verifySession.issueIds,
        batchNumber: 1,
        batchTotal: liveTotal,
      },
    });
    setToast(
      "info",
      withApiProfileFallback(
        created,
        liveTotal > 1
          ? t(recheckOnly ? "fx.toast.recheckBatchStarted" : "fx.toast.verifyBatchStarted", {
              batch: 1,
              total: liveTotal,
              count: stillIssues.length,
            })
          : manual
            ? t(recheckOnly ? "fx.toast.recheckStarted" : "fx.toast.verifyRestarted", {
                count: stillIssues.length,
              })
            : t("fx.toast.verifyStarted", { count: stillIssues.length }),
      ),
    );
    const saved = await saveState({
      projectId: project.directoryId,
      state: nextState,
      lifecycle: guard.stopEpoch,
    });
    if (saved?.stopped) {
      // 续批会话已 autoReply 发出提示词，但状态没能落盘：归档这条孤儿会话，
      // 盘上保留上一批的已完成状态，接管方不会误以为还有可恢复的轮询。
      await closeConversation(conversationId);
      return "error";
    }
    if (!isProjectCurrent(guard)) return "error";
    void track({
      kind: "verify",
      conversationId,
      projectId: project.directoryId,
      epoch: guard.epoch ?? projectEpoch,
      stopEpoch: guard.stopEpoch,
    });
    return "started";
  }

  // 复审批次续跑：当前批完成后按同一预算取下一批，只创建新会话，不修改修复结论。
  // 返回 started（已启动下一批）/ empty（没有可继续的目标）/ error（已保留队列并报错）。
  async function continueVerifyQueue(snapshot, session, token) {
    const guard = token || captureProject();
    const project = snapshot.project;
    if (
      !guard?.directoryId ||
      !project?.directoryId ||
      project.directoryId !== guard.directoryId ||
      !isProjectCurrent(guard)
    ) {
      return "error";
    }
    // 本轮目标构成沿用启动时记录：定向审查的续批仍用定向审查标题与提示文案。
    const recheckOnly = session.mode === "recheck";
    const mixedMode = session.mode === "mixed";
    const fixSessionIds = new Set(
      (Array.isArray(session.fixSessionIds) ? session.fixSessionIds : []).map(String).filter(Boolean),
    );
    const inFixRound = (issue) =>
      !fixSessionIds.size || fixSessionIds.has(String(issue.fix?.conversationId || ""));
    const queuedIds = new Set((Array.isArray(session.queue) ? session.queue : []).map(String));
    const candidates = snapshot.state.issues.filter(
      (issue) => queuedIds.has(issue.id) && isVerifySelectable(issue) && inFixRound(issue),
    );
    if (!candidates.length) return "empty";
    const headerChars = buildVerifyPrompt({
      locale: api.locale,
      issues: [],
      customPrompts: snapshot.settings?.customPrompts,
    }).length;
    const batches = planVerifyBatches(candidates, {
      maxIssues: MAX_VERIFY_BATCH_ISSUES,
      maxChars: MAX_VERIFY_PROMPT_CHARS,
      headerChars,
      estimate: (issue) => estimateVerifyIssueChars(issue, api.locale),
    });
    const batch = batches[0] || [];
    if (!batch.length) return "empty";
    const remainingIds = batches.slice(1).flat().map((issue) => issue.id);
    const batchNumber = Math.max(1, Number(session.batchNumber) || 1) + 1;
    const batchTotal = batchNumber + Math.max(0, batches.length - 1);
    const prompt = buildVerifyPrompt({ locale: api.locale, issues: batch, customPrompts: snapshot.settings?.customPrompts });
    const title = t(
      recheckOnly
        ? batchTotal > 1
          ? "fx.title.recheckBatch"
          : "fx.title.recheck"
        : batchTotal > 1
          ? "fx.title.verifyBatch"
          : mixedMode
            ? "fx.title.verifyMixed"
            : "fx.title.verify",
      {
        project: project.name || project.path,
        count: batch.length,
        batch: batchNumber,
        total: batchTotal,
        time: formatStamp(new Date()),
      },
    );
    const created = await createConversation({
      directoryId: project.directoryId,
      title,
      text: prompt,
      autoReply: true,
      apiProfile: normalizeApiProfile(snapshot.settings?.apiProfile),
      model: normalizeModel(snapshot.settings?.model),
    });
    if (!created.ok) {
      if (!isProjectCurrent(guard)) return "error";
      await failVerify(
        snapshot,
        session,
        session.conversationId,
        "verify-batch-create-failed",
        t("fx.toast.verifyBatchCreateFailed", { error: created.error || "conversations.create failed" }),
        guard,
      );
      return "error";
    }
    const conversationId = created.data?.conversationId;
    if (!conversationId) {
      if (!isProjectCurrent(guard)) return "error";
      await failVerify(
        snapshot,
        session,
        session.conversationId,
        "verify-batch-create-failed",
        t("fx.toast.verifyBatchCreateFailed", { error: "conversations.create returned no id" }),
        guard,
      );
      return "error";
    }
    if (!isProjectCurrent(guard)) {
      await closeConversation(conversationId);
      return "error";
    }
    await activateCreatedConversation(conversationId);
    if (!isProjectCurrent(guard)) {
      await closeConversation(conversationId);
      return "error";
    }
    const latest = store.get();
    const current = latest.state.sessions.verify;
    // 创建期间可能被新一轮修复 / 复审接管：不覆盖已更新的会话状态。
    if (
      !current ||
      current.conversationId !== session.conversationId ||
      current.status !== "running"
    ) {
      await closeConversation(conversationId);
      return "error";
    }
    const batchIds = new Set(batch.map((issue) => issue.id));
    const liveIssues = latest.state.issues.filter(
      (issue) => batchIds.has(issue.id) && isVerifySelectable(issue) && inFixRound(issue),
    );
    if (!liveIssues.length) {
      await closeConversation(conversationId);
      await failVerify(
        latest,
        current,
        session.conversationId,
        "verify-batch-create-failed",
        t("fx.toast.verifyBatchEmpty"),
        guard,
      );
      return "error";
    }
    const at = nowMs();
    const nextSession = {
      ...current,
      conversationId,
      title,
      // 新批次重新计时：上一批的字符数与最后更新时刻不能带入本批，否则重开后卡片显示矛盾。
      startedAt: at,
      receivedChars: 0,
      lastUpdateAt: at,
      status: "running",
      scopeLabel: recheckOnly
        ? batchTotal > 1
          ? t("fx.verify.recheckScopeBatch", { count: liveIssues.length, batch: batchNumber, total: batchTotal })
          : t("fx.verify.recheckScope", { count: liveIssues.length })
        : mixedMode
          ? batchTotal > 1
            ? t("fx.verify.mixedScopeBatch", { count: liveIssues.length, batch: batchNumber, total: batchTotal })
            : t("fx.verify.mixedScope", {
                count: liveIssues.length,
                fixed: liveIssues.filter((issue) => issue.status === ISSUE_STATUS.fixed).length,
                notFound: liveIssues.filter((issue) => issue.status === ISSUE_STATUS.notFound).length,
              })
          : batchTotal > 1
            ? t("fx.verify.scopeBatch", { count: liveIssues.length, batch: batchNumber, total: batchTotal })
            : t("fx.verify.scope", { count: liveIssues.length }),
      issueIds: liveIssues.map((issue) => issue.id),
      sessionIds: [
        ...(Array.isArray(current.sessionIds) ? current.sessionIds : [current.conversationId]),
        conversationId,
      ],
      batchNumber,
      batchTotal,
      batchSize: MAX_VERIFY_BATCH_ISSUES,
      queue: remainingIds,
      activityDismissed: false,
      lastError: "",
    };
    const nextState = {
      ...latest.state,
      sessions: { ...latest.state.sessions, verify: nextSession },
      conversationLog: appendConversationLog(latest.state.conversationLog, {
        conversationId,
        kind: "verify",
        title,
        createdAt: at,
      }),
    };
    store.set({
      state: nextState,
      activity: {
        kind: "verify",
        conversationId,
        startedAt: at,
        // 续批沿用流程起点与复审节点起点，换批只刷新本批 startedAt。
        flowStartedAt: Number(current.flowStartedAt) || 0,
        stageStartedAt: Number(current.stageStartedAt) || 0,
        phase: "waiting",
        message: "",
        error: "",
        issueIds: nextSession.issueIds,
        batchNumber,
        batchTotal,
      },
    });
    setToast(
      "info",
      withApiProfileFallback(
        created,
        t(recheckOnly ? "fx.toast.recheckBatchStarted" : "fx.toast.verifyBatchStarted", {
          batch: batchNumber,
          total: batchTotal,
          count: liveIssues.length,
        }),
      ),
    );
    await saveState({
      projectId: project.directoryId,
      state: nextState,
      lifecycle: guard.stopEpoch,
    });
    if (!isProjectCurrent(guard)) return "error";
    void track({
      kind: "verify",
      conversationId,
      projectId: project.directoryId,
      epoch: guard.epoch ?? projectEpoch,
      stopEpoch: guard.stopEpoch,
    });
    return "started";
  }

  // 复审失败收尾：保留会话与重解析入口，不标记完成、不触发自动清理。
  async function failVerify(snapshot, session, conversationId, lastError, message, guard, detail = "") {
    if (guard && !isProjectCurrent(guard)) return true;
    const nextState = {
      ...snapshot.state,
      sessions: {
        ...snapshot.state.sessions,
        verify: { ...session, status: "error", lastError, lastErrorDetail: detail || message },
      },
    };
    store.set({
      state: nextState,
      activity:
        snapshot.activity?.conversationId === conversationId
          ? { ...snapshot.activity, phase: "error", error: message }
          : snapshot.activity,
    });
    setToast("error", message);
    await saveState({
      projectId: snapshot.project?.directoryId,
      state: nextState,
      lifecycle: guard?.stopEpoch,
    });
    // 复审的三种终态失败（解析失败 / 结论过期 / 续批会话创建失败）都不会走到
    // finishVerify 的暂存，按文档「中断即暂存」在这里补一次自动化链收尾。
    // stageAfterVerify 自带开关、同一轮修复与换代轮次守卫；复审不改工作区，
    // 提前暂存不会漏掉落盘改动，重新解析成功后也只会暂存一次。
    if (guard && !isProjectCurrent(guard)) return true;
    await stageAfterVerify(nextState.sessions.verify);
    return true;
  }

  // 复审完成：回写结论；解析失败时保留修复结论，不自动清理，等待用户重试。
  // 分批时每批只回写本批白名单，队列清空后才标记完成并触发自动清理。
  async function finishVerify(conversationId, text, token, guardOverride) {
    const snapshot = store.get();
    if (token && (!isCurrentToken(token) || !isProjectCurrent(token))) return false;
    const guard = token || guardOverride || captureProject();
    const session = snapshot.state.sessions.verify;
    if (!session || session.conversationId !== conversationId) return false;
    const parsedVerify = parseVerifyResultsDetailed(text);
    const results = parsedVerify.results;
    // 至少一条结论必须命中本次复审的 issue 白名单；全部不匹配时按解析失败处理，
    // 保留会话与重解析入口，避免把无效输出当成复审完成并触发自动清理。
    const allowedIds = new Set(
      (Array.isArray(session.issueIds) ? session.issueIds : []).map(String),
    );
    const matched = results.filter((result) => allowedIds.has(String(result.issueId)));
    if (!matched.length) {
      // 有结论但都不属于本批：问题在 id，不在 JSON 语法，提示要分开说。
      const failureText = results.length
        ? t("fx.toast.verifyParseIgnored", { count: results.length })
        : describeParseFailure(parsedVerify, "snow-verify-results", "fx.toast.verifyParseFailed");
      return failVerify(
        snapshot,
        session,
        conversationId,
        "verify-parse-failed",
        failureText,
        guard,
        failureText,
      );
    }
    // 续批创建失败后重新解析同一批：结论已经写过，不能再按“过期”拒绝，否则队列无法继续。
    const alreadyApplied =
      allowedIds.size > 0 &&
      Array.from(allowedIds).every((id) => {
        const issue = snapshot.state.issues.find((item) => item.id === id);
        return Boolean(issue) && issue.verify?.conversationId === conversationId;
      });
    const applied = applyVerifyResults(snapshot.state.issues, matched, {
      conversationId,
      issueIds: session.issueIds,
      // 只回写被复审那一轮修复产生的结论，忽略期间新一轮修复的结果。
      fixSessionIds: session.fixSessionIds,
    });
    if (!applied.applied && !alreadyApplied) {
      // 结果可解析但全部属于过期轮次或被新审查重开：保留会话等待重新解析，不能标记完成。
      return failVerify(
        snapshot,
        session,
        conversationId,
        "verify-expired",
        t("fx.toast.verifyExpired"),
        guard,
      );
    }
    const countedSession = {
      ...session,
      confirmedCount: (Number(session.confirmedCount) || 0) + (alreadyApplied ? 0 : applied.confirmed),
      stillPresentCount:
        (Number(session.stillPresentCount) || 0) + (alreadyApplied ? 0 : applied.stillPresent),
      uncertainCount: (Number(session.uncertainCount) || 0) + (alreadyApplied ? 0 : applied.uncertain),
      lastError: "",
      lastErrorDetail: "",
    };
    const countedState = {
      ...snapshot.state,
      issues: applied.issues,
      sessions: { ...snapshot.state.sessions, verify: countedSession },
    };
    store.set({
      state: countedState,
      activity:
        snapshot.activity?.conversationId === conversationId
          ? { ...snapshot.activity, phase: "done", message: "" }
          : snapshot.activity,
    });
    await saveState({
      projectId: snapshot.project?.directoryId,
      state: countedState,
      lifecycle: guard?.stopEpoch,
    });
    // 还有后续批次时继续创建会话；只有队列耗尽或无可继续目标才收尾。
    const latest = store.get();
    const current = latest.state.sessions.verify;
    if (!current || current.conversationId !== conversationId) return true;
    if (Array.isArray(current.queue) && current.queue.length) {
      const outcome = await continueVerifyQueue(latest, current, guard);
      if (outcome !== "empty") return true;
    }
    // 续批期间可能已被停止跟踪：不再写终态，交给接管方。
    if (guard && !isProjectCurrent(guard)) return true;
    const finalSnapshot = store.get();
    const finishedBase = finalSnapshot.state.sessions.verify;
    if (!finishedBase || finishedBase.conversationId !== conversationId) return true;
    const finishedSession = { ...finishedBase, status: "done", queue: [], lastError: "", lastErrorDetail: "" };
    const doneState = {
      ...finalSnapshot.state,
      sessions: { ...finalSnapshot.state.sessions, verify: finishedSession },
    };
    store.set({
      state: doneState,
      activity:
        finalSnapshot.activity?.conversationId === conversationId
          ? { ...finalSnapshot.activity, phase: "done", message: "" }
          : finalSnapshot.activity,
    });
    setToast(
      finishedSession.stillPresentCount ? "error" : "success",
      t(
        finishedSession.mode === "recheck"
          ? "fx.toast.recheckDone"
          : finishedSession.mode === "mixed"
            ? "fx.toast.mixedDone"
            : "fx.toast.verifyDone",
        {
          confirmed: finishedSession.confirmedCount,
          still: finishedSession.stillPresentCount,
          uncertain: finishedSession.uncertainCount,
        },
      ),
    );
    await saveState({
      projectId: finalSnapshot.project?.directoryId,
      state: doneState,
      lifecycle: guard?.stopEpoch,
    });
    // 复审是自动化链的最后一环：先暂存本轮改动，再按需自动清理（清理会删掉本轮 issue，
    // 暂存必须排在它前面才能读到本轮改动的文件清单）。
    if (guard && !isProjectCurrent(guard)) return true;
    await stageAfterVerify(finishedSession);
    if (finishedSession.autoCleanup) {
      if (!guard || isProjectCurrent(guard)) await autoCleanupAfterVerify(finishedSession);
    }
    // 手动重新解析路径（retryParse）不经过 track 的 finally：这里同样补一次。
    // 已由 track 安排过时会被单飞标记合并，不会重复派发。
    scheduleResumePendingAutoFix();
    return true;
  }

  // 复审结束后恢复本轮修复的自动清理：fix 会话必须仍是同一轮，避免清理新一轮的结果。
  async function autoCleanupAfterVerify(verifySession) {
    // 仍有未派发的复审批次时不能清理：未复核的修复结论不能被归档 / 删除。
    if (Array.isArray(verifySession.queue) && verifySession.queue.length) return;
    const snapshot = store.get();
    const fixSession = snapshot.state.sessions.fix;
    if (!fixSession || fixSession.conversationId !== verifySession.fixConversationId) return;
    await autoCleanupFixRun({
      ...fixSession,
      conversationId: verifySession.fixConversationId,
      sessionIds: verifySession.fixSessionIds,
      allIssueIds: verifySession.fixIssueIds,
      autoCleanup: verifySession.autoCleanup,
      cleanupAction: verifySession.cleanupAction,
      cleanupSessionKinds: verifySession.cleanupSessionKinds,
    });
  }

  // 自动清理本轮已修复 issue 与本轮会话，动作为归档或删除。
  // 会话范围由设置里的「自动清理会话范围」决定：未勾选的类型保留，可在「处理结果」中手动清理。
  // 自动清理与面板清理共用同一在途任务：同一轮后到调用直接等待并复用结果，
  // 不同轮次则串行等待，避免同一批会话被重复归档 / 删除。
  async function autoCleanupFixRun(session) {
    const fixConversationId = String(session?.conversationId || "");
    if (cleanupInFlight) {
      if (cleanupInFlight.fixConversationId === fixConversationId) {
        return cleanupInFlight.task || { status: "running" };
      }
      if (cleanupInFlight.task) await cleanupInFlight.task.catch(() => null);
      // 等待期间可能已有新的清理开始：本轮不再并入，交给下一次收尾。
      if (cleanupInFlight) return { status: "deferred" };
    }
    const token = { fixConversationId, task: null };
    cleanupInFlight = token;
    store.set({
      cleanupInFlight: { fixConversationId, startedAt: nowMs() },
    });
    const task = performAutoCleanupFixRun(session).finally(() => {
      if (cleanupInFlight === token) {
        cleanupInFlight = null;
        store.set({ cleanupInFlight: null });
      }
    });
    token.task = task;
    return task;
  }

  async function performAutoCleanupFixRun(session) {
    // 自动清理按本轮启动时冻结的开关与动作执行（autoCleanup / cleanupAction /
    // cleanupSessionKinds），用户关闭开关时不会走到这里。主引擎与后台引擎一致：
    // 项目切走后由后台引擎接管，收尾不会因为宿主当前项目不是它而跳过。
    // 不可逆动作的既有安全门保持不变：会话运行状态由 runtime 核对，无法确认时
    // 跳过会话、删除降级为归档；旧轮次缺少启动基准时跳过审查会话。
    if (!session) return { status: "empty" };
    const snapshot = store.get();
    const projectId = snapshot.project?.directoryId;
    if (!projectId) return { status: "deferred" };
    if (snapshot.state.sessions.fix?.conversationId !== session.conversationId) {
      return { status: "empty" };
    }
    // 本轮已在「处理结果」中被显式处置（含只保留修复会话）：cleanupRun 指向本轮时，
    // 冻结的 delete / archive 已不再代表用户意图，复审收尾不得重放自动清理。
    // 与 cleanupRunManually 的幂等口径一致，命中时零宿主副作用。
    if (String(snapshot.state.cleanupRun?.fixConversationId || "") === String(session.conversationId)) {
      return { status: "empty" };
    }
    const guard = captureProject();
    if (!guard || !isProjectCurrent(guard)) return { status: "deferred" };
    const plan = planCleanupRun(snapshot, session);
    const {
      targetIds,
      fixConversationIds,
      verifyForRun,
      isFixedForRun,
      reviewBaselineMissing,
      reviewCandidateCount,
    } = plan;
    let sessionIds = plan.sessionIds;
    // 审查会话是普通会话，用户可继续追问触发新一轮输出：清理前必须用 runtime 核对运行状态，
    // 与「处理结果」手动清理的规则保持一致；修复 / 复审的旧批次同样核对，避免被重开时误删。
    let skippedSessionCount = 0;
    // runtime 不可读时无法证明任何待清理会话已结束：用独立标志记录，供后面降级删除动作使用。
    // 不能复用 skippedSessionCount 判断：runtime 可读、个别会话仍在运行时也会累加它。
    let runtimeUnreadable = false;
    if (sessionIds.length) {
      const runState = await readCleanupRunState(sessionIds);
      // runtime 读取是异步往返：期间可能切换项目或被卸载，必须重新校验。
      // 这一步仍在不可逆动作之前，守卫失败不会产生任何宿主副作用。
      if (!isProjectCurrent(guard)) return { status: "deferred" };
      // runtime 不可读时无法证明任何待清理会话已结束：修复 / 复审会话同样可被用户在宿主
      // 重开后继续运行，持久化状态与台账无法替代宿主运行状态。此时不再整体暂停本轮清理，
      // 降级为「跳过全部会话、仅继续处理 issue」：会话交给「处理结果」手动确认（与手动清理
      // 需显式确认的规则一致），issue 的归档仍按本轮修复结论执行，避免受限权限环境下
      // 自动清理连同已确认的修复结论一起失效。删除动作不可恢复，另行降级为归档（见下）。
      if (!runState.known) {
        runtimeUnreadable = true;
        skippedSessionCount = sessionIds.length;
        sessionIds = [];
      }
      const blockedIds = runState.runningIds;
      if (blockedIds.size) {
        const kept = sessionIds.filter((conversationId) => blockedIds.has(String(conversationId)));
        if (kept.length) {
          skippedSessionCount = kept.length;
          sessionIds = sessionIds.filter((conversationId) => !blockedIds.has(String(conversationId)));
        }
      }
    }
    // 不可逆动作发出后无法回滚：先冻结属于本项目的状态基线。
    // 等待 runWrite 期间项目可能被切换，届时 store 里已是另一个项目，
    // 不能再拿它作为本次写入的 base。
    const runBase = store.get();
    const sessionIdSet = new Set(sessionIds.map((conversationId) => String(conversationId)));
    const requestedAction = session.cleanupAction === "delete" ? "delete" : "archive";
    // 删除不可恢复，且此时用户没有任何确认机会：runtime 不可读时把删除降级为归档，
    // 与手动清理必须勾选风险确认的策略保持一致；用户仍可在「处理结果」中确认后删除。
    const action = requestedAction === "delete" && runtimeUnreadable ? "archive" : requestedAction;
    const downgradedToArchive = requestedAction === "delete" && runtimeUnreadable;
    // 旧轮次缺少启动时间基准而被跳过的审查会话同样要计入提示，否则用户无从得知原因。
    // 该数量必须与仍在运行被保留的 skippedSessionCount 分开统计：基准缺失文案声称
    // 「N 个审查会话」，混入修复 / 复审会话会让数字与「处理结果」的实际遗留不符。
    const baselineSkippedCount = reviewBaselineMissing ? reviewCandidateCount : 0;
    let cleanupError = "";
    const cleanedIds = new Set();
    if (action === "delete") {
      for (const conversationId of sessionIds) {
        const result = await runWrite("conversations.remove", { conversationId });
        if (result.ok) cleanedIds.add(conversationId);
        else if (!cleanupError) cleanupError = result.error || "conversations.remove failed";
      }
    } else if (sessionIds.length) {
      // 归档优先一次性批量完成；批量失败时逐项回退，避免个别会话异常把整批一起放弃
      // （与删除分支的逐项执行、以及 runtime 不可读时的「仅跳过会话」原则一致）。
      const result = await runWrite("conversations.archive", { conversationIds: sessionIds });
      if (result.ok) {
        for (const conversationId of sessionIds) cleanedIds.add(conversationId);
      } else {
        cleanupError = result.error || "conversations.archive failed";
        for (const conversationId of sessionIds) {
          const retry = await runWrite("conversations.archive", { conversationIds: [conversationId] });
          if (retry.ok) cleanedIds.add(conversationId);
        }
        // 逐项重试后全部成功时不再报告失败，避免没有失败项却提示「未完全成功」。
        if (cleanedIds.size === sessionIds.length) cleanupError = "";
      }
    }
    // 会话清理失败不再阻断 issue 的归档 / 删除：未成功的会话保留在台账与 conversationLog 中，
    // 交给「处理结果」手动重试，本轮已确认的修复结论仍照常写入，避免一次会话清理失败让
    // 整轮自动清理看似什么都没做。
    // 宿主会话已经删除 / 归档：副作用既已发生，状态就必须记录，不能再以项目切换为由丢弃。
    const latest = store.get();
    const sameProject = latest.project?.directoryId === projectId;
    // 项目已切换时 store 里是接管方的状态，不能作为本项目的 base；
    // 动作前冻结的 runBase 同样不能整份覆盖：接管该项目的引擎（主引擎或后台引擎）
    // 可能在等待宿主动作期间写入了新进度（issue 状态、sessions、conversationLog）。
    // 因此写盘前重新读取本项目的持久化状态，只在其确实更新时作为合并基座。
    const memoryBase = sameProject ? latest : runBase;
    const persisted = await readPersistedProjectState(projectId, memoryBase.state);
    const baseState =
      persisted && Number(persisted.updatedAt) > Number(memoryBase.state?.updatedAt)
        ? persisted
        : memoryBase.state;
    // 把本轮清理结果投影到给定基座：基座可能来自内存，也可能是写盘前重新读回的盘上状态。
    // 除 issues / conversationLog / sessions / cleanupRun 外整份继承基座，
    // 以盘上状态重建时才不会丢掉接管方刚写入的进度。
    const projectCleanup = (base) => {
      // 清理写会话期间可能已有审查完成并重新打开某个 issue：必须以基座的最新状态重新筛选，
      // 只处理仍是 fixed 且修复会话属于本轮的条目，避免误删回归项或归档为错误来源状态。
      // 修复来源始终以本轮修复会话判定，与是否勾选「修复会话」清理无关。
      const fixedIssues = base.issues.filter(
        // 复审未通过的条目已退回待修复；待确认的条目保留，避免把未验证的结论自动归档。
        // 只收「已修复」：保留的「不存在」条目不在自动清理范围内。
        (issue) => targetIds.has(issue.id) && isFixedForRun(issue),
      );
      const fixedIds = new Set(fixedIssues.map((issue) => issue.id));
      let issues = base.issues;
      if (action === "delete") {
        issues = issues.filter((issue) => !fixedIds.has(issue.id));
        // 删除不可恢复：清空仍引用被删会话的条目来源（含已归档条目），
        // 避免卡片留下必然打开失败的「来源会话」入口。
        issues = clearIssueSourceConversations(issues, cleanedIds);
      } else {
        issues = issues.map((issue) => (fixedIds.has(issue.id) ? archiveIssueRecord(issue) : issue));
      }
      // 只有确认处理成功的会话才从台账移除；未成功或未勾选的会话保留供手动清理。
      const sessions = { ...base.sessions };
      const fixSession = sessions.fix;
      if (!fixSession || !fixSession.conversationId || cleanedIds.has(String(fixSession.conversationId))) {
        sessions.fix = null;
      } else {
        sessions.fix = {
          ...fixSession,
          sessionIds: (Array.isArray(fixSession.sessionIds) ? fixSession.sessionIds : []).filter(
            (conversationId) => !cleanedIds.has(String(conversationId)),
          ),
        };
      }
      // 复审会话同样只在确认清理成功后才移除，失败时保留供下一次清理重试。
      // 基座可能来自盘上更新的状态，其中可能已有新一轮复审：只有仍是本轮那一条时才置空。
      if (
        verifyForRun &&
        String(sessions.verify?.conversationId || "") === String(verifyForRun.conversationId) &&
        cleanedIds.has(String(verifyForRun.conversationId))
      ) {
        sessions.verify = null;
      }
      // 审查会话被清理后同步移除记录，避免面板与「处理结果」把已归档会话当成待处理项。
      if (sessions.review && cleanedIds.has(String(sessions.review.conversationId))) {
        sessions.review = null;
      }
      // 基座里可能已有另一轮的清理标记：它指向基座中当前那一轮修复会话时，
      // 不能被本轮覆盖，否则那一轮的面板「清理」入口会重新出现。
      const baseCleanupRun = base.cleanupRun;
      const keepsBaseCleanupRun =
        Boolean(baseCleanupRun?.fixConversationId) &&
        String(baseCleanupRun.fixConversationId) !== String(session.conversationId) &&
        String(baseCleanupRun.fixConversationId) ===
          String(base.sessions?.fix?.conversationId || "");
      const nextState = {
        ...base,
        issues,
        conversationLog: removeConversationsFromLog(base.conversationLog, cleanedIds),
        sessions,
        // 本轮清理结果：面板据此隐藏「清理」入口，重载后也不会重复执行。
        cleanupRun: keepsBaseCleanupRun
          ? baseCleanupRun
          : {
              fixConversationId: String(session.conversationId),
              action,
              at: nowMs(),
            },
      };
      return { fixedIssues, nextState };
    };
    const { fixedIssues, nextState } = projectCleanup(baseState);
    // 只关闭本轮被清理的会话卡片；等待期间新启动的审查卡片不能被一并清掉。
    const activity =
      memoryBase.activity && sessionIdSet.has(String(memoryBase.activity.conversationId || ""))
        ? null
        : memoryBase.activity;
    // 项目已切换时 store 属于接管方：不改动它的界面状态；持久化仍写入本项目键。
    if (sameProject) store.set({ state: nextState, activity, selected: [] });
    // skipped 只统计仍在运行或无法确认状态的会话，baseline 只统计基准缺失的审查会话：
    // 各分支文案各用各的数字，避免合计值在任一文案里被错误归因。
    const toastValues = {
      count: fixedIssues.length,
      sessions: cleanedIds.size,
      skipped: skippedSessionCount,
      baseline: baselineSkippedCount,
    };
    // 提示优先级：清理失败 > 删除降级 > 基准缺失 > 常规归档 / 删除。
    // 降级与基准缺失都必须走 error 级，避免 6 秒后自动消失时用户错过「删除意图被否决」。
    const toastKind =
      cleanupError || downgradedToArchive || reviewBaselineMissing ? "error" : "success";
    const toastText = cleanupError
      ? t("fx.toast.autoCleanupFailed", { error: cleanupError })
      : downgradedToArchive
        ? t("fx.toast.autoCleanupDowngraded", toastValues)
        : reviewBaselineMissing
          ? t(
              skippedSessionCount
                ? action === "delete"
                  ? "fx.toast.autoCleanupBaselineDeletedSkipped"
                  : "fx.toast.autoCleanupBaselineArchivedSkipped"
                : action === "delete"
                  ? "fx.toast.autoCleanupBaselineDeleted"
                  : "fx.toast.autoCleanupBaselineArchived",
              toastValues,
            )
          : action === "delete"
            ? t(
                skippedSessionCount
                  ? "fx.toast.autoCleanupDeletedSkipped"
                  : "fx.toast.autoCleanupDeleted",
                toastValues,
              )
            : t(
                skippedSessionCount ? "fx.toast.autoCleanupDoneSkipped" : "fx.toast.autoCleanupDone",
                toastValues,
              );
    // 写盘前最后一次回读：接管该项目的引擎可能在上面的基座读取之后又写入了新进度。
    // 盘上时间戳确实前进时，以盘上状态重建基座并重新投影本轮清理结果，
    // 避免这次写入把新审查结果 / 修复进度 / 会话台账整份回退。
    const beforeWrite = await readPersistedProjectState(projectId, nextState);
    const beforeWriteUpdatedAt = Number(beforeWrite?.updatedAt) || 0;
    const writeState =
      beforeWrite && beforeWriteUpdatedAt > (Number(baseState.updatedAt) || 0)
        ? projectCleanup(beforeWrite).nextState
        : nextState;
    if (sameProject) setToast(toastKind, toastText);
    // 宿主会话已经删除 / 归档：副作用已发生，必须落盘。
    // force 只表示这笔记录不能丢（跳过生命周期代次校验），基座对齐由上面的回读保证。
    await saveState({ projectId, state: writeState, force: true });
    return {
      status: "done",
      issues: fixedIssues.length,
      sessions: cleanedIds.size,
      error: cleanupError,
      action,
      // 面板「确认清理」据此说明删除为何没执行、哪些会话被保留：
      // action 只表示最终动作，无法区分「本就要归档」与「删除被降级」，因此单独给出 downgraded。
      downgraded: downgradedToArchive,
      skipped: skippedSessionCount,
      baseline: baselineSkippedCount,
    };
  }

  // 监控面板上的显式清理（单条与批量入口共用）：本轮冻结的 autoCleanup / cleanupAction /
  // cleanupSessionKinds 就是用户授权，面板内二次确认后立即执行，后台引擎同样可以执行。
  async function cleanupRunManually(options) {
    const snapshot = store.get();
    if (snapshot.status !== "ready") return { status: "deferred" };
    const project = snapshot.project;
    if (!project?.directoryId) return { status: "deferred" };
    const expectedFixConversationId = String(options?.fixConversationId || "");
    const fixSession = snapshot.state.sessions.fix;
    // 面板确认的是某一轮修复：调用时若当前轮次已变化，直接跳过，
    // 避免清理用户没有在确认页看到的新一轮。
    if (
      expectedFixConversationId &&
      String(fixSession?.conversationId || "") !== expectedFixConversationId
    ) {
      return { status: "stale" };
    }
    if (!fixSession || fixSession.status !== "done" || fixSession.autoCleanup !== true) {
      return { status: "empty" };
    }
    // 已清理过同一轮：按钮应已隐藏，这里再做一次幂等保护。
    if (snapshot.state.cleanupRun?.fixConversationId === String(fixSession.conversationId)) {
      return { status: "empty" };
    }
    const guard = captureProject();
    if (!guard || !isProjectCurrent(guard)) return { status: "deferred" };
    return await autoCleanupFixRun(fixSession);
  }

  async function track(job) {
    // 生命周期代次必须由发起方冻结后显式传入：unmount 后 stopEpoch 已递增，
    // 用实时代次兜底会给已停止的引擎发通行证，让它重新挂起轮询。
    if (mounted === 0 || typeof job.stopEpoch !== "number") return;
    const token = {
      kind: job.kind,
      conversationId: job.conversationId,
      projectId: job.projectId || currentProjectId(),
      directoryId: job.projectId || currentProjectId(),
      epoch: job.epoch ?? projectEpoch,
      stopEpoch: job.stopEpoch,
      cancelled: false,
    };
    // 启动路径在 await saveState 之后才调用 track：保存窗口内用户可能已停止跟踪
    // 或关闭卡片。进入轮询前复核最新状态，避免把结果写回已放弃的会话。
    const latest = store.get();
    const trackedSession = latest.state.sessions[sessionKeyOf(token.kind)];
    const trackedActivity = latest.activity;
    const stoppedByActivity =
      trackedActivity &&
      trackedActivity.conversationId === token.conversationId &&
      (trackedActivity.phase === "detached" || trackedActivity.phase === "dismissed");
    if (
      !trackedSession ||
      trackedSession.conversationId !== token.conversationId ||
      trackedSession.status !== "running" ||
      stoppedByActivity
    ) {
      return;
    }
    const previous = tracking.get(token.kind);
    if (previous && previous.conversationId === token.conversationId && !previous.cancelled) return;
    if (previous) cancelToken(previous);
    tracking.set(token.kind, token);
    if (!isProjectCurrent(token)) {
      if (tracking.get(token.kind) === token) tracking.delete(token.kind);
      return;
    }
    const timeouts =
      job.kind === "fix"
        ? { idleMs: FIX_IDLE_TIMEOUT_MS, maxMs: FIX_MAX_TIMEOUT_MS }
        : { idleMs: REVIEW_IDLE_TIMEOUT_MS, maxMs: REVIEW_MAX_TIMEOUT_MS };
    try {
      const text = await watchConversation(job.conversationId, timeouts, token, {
        resumed: Boolean(job.resumed),
        replyBaseline: typeof job.replyBaseline === "string" ? job.replyBaseline : null,
      });
      if (!isCurrentToken(token) || !isProjectCurrent(token)) return;
      if (job.kind === "review") await finishReview(job.conversationId, text, token);
      else if (job.kind === "verify") await finishVerify(job.conversationId, text, token);
      else await finishFix(job.conversationId, text, token);
    } catch (error) {
      if (!isCurrentToken(token) || !isProjectCurrent(token)) return;
      const message = String(error?.message || error);
      const timedOut = message === "timeout";
      const snapshot = store.get();
      const sessionKey = sessionKeyOf(job.kind);
      const session = snapshot.state.sessions[sessionKey];
      // 失败原因先算出展示文案：会话里一并持久化，重开工作台后卡片文案与当时一致。
      const sessionMissing = message === "session-missing";
      const displayError = timedOut
        ? ""
        : sessionMissing
          ? t("fx.activity.sessionMissing")
          : message === "session-error"
            ? t("fx.activity.sessionError")
            : message === "session-interrupted"
              ? t("fx.activity.sessionInterrupted")
              : message === "session-empty-response"
                ? t("fx.activity.sessionEmptyResponse")
                : message === "no-new-reply"
                  ? t("fx.activity.noNewReply")
                  : message === "reply-not-started"
                    ? t("fx.activity.replyNotStarted")
                    : message === "reply-unconfirmed"
                      ? t("fx.activity.replyUnconfirmed")
                      : t("fx.activity.failed", { error: message });
      const nextState = { ...snapshot.state };
      if (session && session.conversationId === job.conversationId) {
        nextState.sessions = {
          ...nextState.sessions,
          [sessionKey]: {
            ...session,
            status: "error",
            lastError: timedOut ? "timeout" : message,
            // 上一次的解析失败详情不能再留给本次错误使用。
            lastErrorDetail: displayError,
          },
        };
      }
      if (job.kind === "fix") {
        nextState.issues = restoreFixingIssues(snapshot.state.issues, job.conversationId);
        // 超时 / 会话消失 / 会话报错都让修复会话进入 error：记录同步写「已中断」，
        // 否则「修复记录」页会一直显示「进行中」。
        if (session && session.conversationId === job.conversationId) {
          nextState.fixHistory = finalizeFixHistory(snapshot.state.fixHistory, session, "error");
        }
      }
      store.set({
        state: nextState,
        activity:
          snapshot.activity && snapshot.activity.conversationId === job.conversationId
            ? {
                ...snapshot.activity,
                phase: "error",
                error: displayError,
                timedOut,
              }
            : snapshot.activity,
      });
      setToast(
        "error",
        timedOut ? t("fx.activity.timeout") : displayError,
      );
      await saveState({
        projectId: token.projectId,
        state: nextState,
        lifecycle: token.stopEpoch,
      });
      // 复审中断（报错 / 超时）：自动化链无法继续，本轮改动不再等复审结论，直接收尾暂存。
      // 用户之后重新解析成功时，stageFixRun 的去重键会阻止重复 git add。
      if (job.kind === "verify") await stageAfterVerify(nextState.sessions.verify);
    } finally {
      metricsSavedAt.delete(token.conversationId);
      // 终态保存已在 try / catch 中完成，之后不再需要该会话的暂存指标。
      sessionMetrics.delete(token.conversationId);
      if (tracking.get(token.kind) === token) tracking.delete(token.kind);
      // 修复 / 复审自然结束（含正常完成、报错、超时）：本轮审查的自动修复范围
      // 可能因互斥没有派发，这里补一次。必须排在 token 移除之后，否则仍会判 busy。
      if (token.kind === "fix" || token.kind === "verify") scheduleResumePendingAutoFix();
    }
  }

  function resumeTracking() {
    const snapshot = store.get();
    const project = snapshot.project;
    if (!project?.directoryId) return;
    for (const kind of ["review", "fix", "verify"]) {
      const session = snapshot.state.sessions[kind];
      if (!session || session.status !== "running") continue;
      const activity = snapshot.activity;
      if (
        activity?.conversationId === session.conversationId &&
        ["detached", "dismissed"].includes(activity.phase)
      ) {
        continue;
      }
      const existing = tracking.get(kind);
      if (existing && existing.conversationId === session.conversationId && !existing.cancelled) continue;
      if (existing) cancelToken(existing);
      void track({
        kind,
        conversationId: session.conversationId,
        projectId: project.directoryId,
        epoch: projectEpoch,
        stopEpoch,
        resumed: true,
      });
    }
  }

  // 后台引擎挂载 / 切回项目后补做被代次守卫中止的自动收尾：
  // 只处理仍冻结了自动复审、自动暂存或自动清理的已完成修复轮次，顺序与在线收尾一致
  // （先复审，复审接管后暂存与清理都交给 finishVerify）。
  // 暂存只补做「被切换 / 卸载 / 关闭页面打断」的轮次（持久化原文仍是 staging，读取侧超时收敛为
  // error）；持久化原文就是 error 表示 git add 确实失败过，保留给面板「重试暂存」由用户显式授权。
  // 复审未结束、复审批次未派发完时一律等待；本轮应复审却没有复审会话时按 finishFixRun 同口径补做，
  // 补做失败则只完成暂存，绝不对未复核的修复结论执行自动清理。
  async function resumePendingFinish() {
    if (pendingFinishRunning) return "running";
    pendingFinishRunning = true;
    const seq = ++pendingFinishSeq;
    let guard = null;
    try {
      const snapshot = store.get();
      if (
        snapshot.status !== "ready" ||
        snapshot.stateUnavailable === true ||
        snapshot.settingsLoadFailed === true
      ) {
        return "deferred";
      }
      const project = snapshot.project;
      if (!project?.directoryId) return "deferred";
      guard = captureProject();
      if (!guard || !isProjectCurrent(guard)) return "deferred";
      const fixSession = snapshot.state.sessions.fix;
      if (!fixSession || fixSession.status !== "done") return "empty";
      const verifySession = snapshot.state.sessions.verify;
      const verifyForRun =
        verifySession &&
        String(verifySession.fixConversationId || "") === String(fixSession.conversationId)
          ? verifySession
          : null;
      if (verifyForRun && isSessionUnsettled(verifyForRun, snapshot.activity)) return "deferred";
      if (Array.isArray(verifyForRun?.queue) && verifyForRun.queue.length) return "deferred";

      const stageState = resolveStageRunState(fixSession);
      if (stageState === "staging") {
        // staging 未超时说明原调用链可能仍在写索引：等统一超时口径把它判为 error 后再补做，
        // 避免后台引擎与原 git add 并发。项目切走后原调用链已失去写回资格，定时补做即可。
        const elapsed = nowMs() - (Number(fixSession.stageRunAt) || 0);
        const wait = Math.max(1000, STAGE_RUN_STALE_MS - elapsed + 1000);
        if (!pendingFinishTimer && mounted > 0) {
          pendingFinishTimer = setTimeout(() => {
            pendingFinishTimer = 0;
            if (mounted > 0) void resumePendingFinish();
          }, wait);
        }
        return "deferred";
      }
      // 只有持久化原文仍是 staging 才说明原调用链被切换 / 卸载 / 关闭页面打断：
      // 读取侧会把它按超时收敛为 error（resolveStageRunState），持久化本身不写回。
      // 原文就是 error 表示 git add 确实失败过（SSH 项目、git status 不可读、候选无法确认、
      // 路径被拒、分批 add 失败），这些原因不会因为重新挂载而消失；后台重跑没有内容基线，
      // 会按整文件把失败之后用户新做的改动一并推进索引。
      // 这类轮次继续保持「由用户在面板点重试暂存」的授权约定（stageRunManually）。
      // 从未写过暂存占位（空状态）的旧轮次同样按数据年龄收敛：超过补做窗口只保留面板入口，
      // 避免升级 / 重新打开项目时对历史轮次整文件 git add。
      // 窗口是轮次级的收尾时效，下面的补做复审共用同一判定：复审会话会继承 stageEnabled，
      // 复审收尾的 stageAfterVerify 仍会把本轮声明的文件整文件 git add。
      const stageInterrupted = String(fixSession.stageRunState || "") === "staging";
      const roundRecoverable = isStageRecoverable(fixSession);
      const stagePending =
        fixSession.stageEnabled === true &&
        roundRecoverable &&
        (stageState === "" || (stageState === "error" && stageInterrupted));
      // 本轮仍有未完成的自动化收尾才值得补做复审：已收尾完毕的历史轮次不再新建模型会话。
      const cleaned =
        String(snapshot.state.cleanupRun?.fixConversationId || "") === String(fixSession.conversationId);
      const cleanupPending = fixSession.autoCleanup === true && !cleaned;
      // 续批被中断时本轮并未修完：既不补复审，也不能按已完成轮次暂存 / 自动清理。
      // 在线路径（finishFix 的 skipContinue 与代次失效分支）同样不写索引；暂存只保留
      // 面板的显式「暂存改动」入口，避免把半成品与修复前既有改动整文件推进索引。
      const queuePending = Array.isArray(fixSession.queue) && fixSession.queue.length > 0;
      if (queuePending) return "empty";
      // 与 finishFixRun 同序：先补复审，复审接管后暂存与清理都由 finishVerify 收尾。
      // 在线收尾可能在保存或创建复审会话期间被切走，这里按同一口径补做；否则
      // 「应复审却没有复审会话」的轮次会永远停在未复审，也不会触发自动清理。
      // 补做复审同样受轮次级补做窗口约束：历史轮次不再新建模型会话，
      // 也避免复审收尾的 stageAfterVerify 在无人值守时整文件 git add。
      let verifyOutcome = "empty";
      if (
        !verifyForRun &&
        roundRecoverable &&
        shouldVerifyRound(fixSession, store.get().settings) &&
        (stagePending || cleanupPending)
      ) {
        verifyOutcome = await startVerify(fixSession);
        // 补做期间项目被切走 / 引擎被卸载：交给下一次接管。
        if (!isProjectCurrent(guard)) return "deferred";
        // 复审已接管：暂存与清理交给 finishVerify，这里不再重复执行。
        if (verifyOutcome === "started") return "started";
      }
      // 补做复审是异步过程，期间可能已有新一轮修复接管：旧轮的暂存与清理不能落到新轮的工作区上。
      const latestFix = store.get().state.sessions.fix;
      if (!latestFix || String(latestFix.conversationId) !== String(fixSession.conversationId)) {
        return "deferred";
      }
      let stageOutcome = "empty";
      if (stagePending) {
        stageOutcome = await stageFixRun(fixSession, project, guard, {
          // 中断态 staging 在读取侧已是 error，必须放开去重才能补做；
          // 真实失败不会进入这里，去重保持关闭。
          allowRetryFailed: stageInterrupted,
        });
        // 暂存期间项目被切走 / 引擎被卸载：交给下一次接管。
        if (!isProjectCurrent(guard)) return "deferred";
      }
      // 与 finishFixRun / finishVerify 的在线口径保持一致：暂存失败不阻断自动清理
      // （设置说明同样是「暂存失败不影响清理，原因会以提示说明」）。
      // 失败原因已由 stageRunChanges / stageFixRun 的 toast 说明，这里不再重复提示。
      // 只有 deferred（项目已切走 / 守卫失效）才交回下一次接管，避免与原调用链并发写索引。
      if (stageOutcome === "deferred") return "deferred";

      if (fixSession.autoCleanup !== true || cleaned) return stageOutcome;
      // 超出补做窗口的历史轮次同样不自动清理：补做复审已被跳过（或从未执行），
      // 未复核的修复结论不能自动归档 / 删除；面板条目仍保留显式的「清理」入口。
      if (!roundRecoverable) return stageOutcome;
      // 补做复审失败（互斥 / 创建会话失败）：暂存照常完成，但未复核的修复结论不能自动清理。
      // 下一次接管会按同一口径再试；复审成功后由 finishVerify 触发清理。
      if (verifyOutcome === "error") return stageOutcome;
      if (verifyForRun && verifyForRun.status !== "done") return "deferred";
      const result = await autoCleanupFixRun(fixSession);
      return String(result?.status || "empty");
    } catch (error) {
      // 补做链上的意外异常不能变成未处理的 Promise 拒绝（setProject / mount / 定时器
      // 都是 void 调用）。暂存与清理标记都已落盘，保留状态交给下一次接管重试。
      if (!guard || !isProjectCurrent(guard)) return "deferred";
      setToast("error", String(error?.message || error));
      return "error";
    } finally {
      // 切项目 / 卸载已经开启新一轮补做时，旧任务不能清掉新的单飞标记。
      if (seq === pendingFinishSeq) pendingFinishRunning = false;
    }
  }

  async function detachTracking() {
    const snapshot = store.get();
    // 停止跟踪会写回会话状态并可能触发复审收尾暂存：入口冻结代次，停止后不再落盘。
    const guard = captureProject();
    if (!guard || !isProjectCurrent(guard)) return;
    const activity = snapshot.activity;
    if (!activity) return;
    const token = tracking.get(activity.kind);
    if (token && token.conversationId === activity.conversationId) cancelToken(token);
    const sessionKey = sessionKeyOf(activity.kind);
    const session = snapshot.state.sessions[sessionKey];
    if (session && session.conversationId === activity.conversationId && session.status === "running") {
      const state = {
        ...snapshot.state,
        // 停止跟踪即用户主动收尾：修复记录条目同步写「已停止」，不再显示「进行中」。
        ...(sessionKey === "fix"
          ? { fixHistory: finalizeFixHistory(snapshot.state.fixHistory, session, "stopped") }
          : {}),
        sessions: {
          ...snapshot.state.sessions,
          [sessionKey]: { ...session, status: "detached", lastError: "" },
        },
      };
      store.set({ state, activity: { ...activity, phase: "detached", message: "" } });
      await saveState({
        projectId: snapshot.project?.directoryId,
        state,
        lifecycle: guard.stopEpoch,
      });
      // 复审停止跟踪：只读复审不会再改动工作区，本轮暂存不必继续等复审结论。
      if (!isProjectCurrent(guard)) return;
      if (sessionKey === "verify") await stageAfterVerify(state.sessions.verify);
      return;
    }
    setActivity({ phase: "detached", message: "" });
  }

  async function retryParse() {
    const snapshot = store.get();
    // 重新解析会读取宿主、回写结果甚至续批：入口冻结代次，期间被停止 / 接管必须放弃。
    const guard = captureProject();
    if (!guard || !isProjectCurrent(guard)) return;
    const activity = snapshot.activity;
    if (!activity) return;
    const sessionKey = sessionKeyOf(activity.kind);
    const session = snapshot.state.sessions[sessionKey];
    if (!session || session.conversationId !== activity.conversationId) {
      setToast("error", t("fx.activity.sessionError"));
      return;
    }
    // done 会话的结果已经合并过：再次解析会把已修复 issue 标成回归并重新打开。
    if (activity.phase !== "error" && activity.phase !== "detached") return;
    const projectId = guard.directoryId;
    // detached 只表示工作台停止读取，报错 / 超时同样不代表宿主会话已经结束。
    // 重新解析会合并结果，但仍要先确认会话已空闲，避免与仍在运行的宿主会话并发改文件。
    const detachedFix = sessionKey === "fix" && activity.phase === "detached";
    try {
      const { text, live } = await readConversationText(activity.conversationId);
      if (!isProjectCurrent(guard)) return;
      if (store.get().activity?.conversationId !== activity.conversationId) return;
      const runState = await readSessionRunState(activity.conversationId, live);
      if (!isProjectCurrent(guard)) return;
      const latest = store.get();
      const latestSession = latest.state.sessions[sessionKey];
      if (
        latest.activity?.conversationId !== activity.conversationId ||
        latest.activity?.phase !== activity.phase ||
        !latestSession ||
        latestSession.conversationId !== activity.conversationId ||
        latestSession.status !== session.status
      ) {
        return;
      }
      if (runState !== "idle") {
        setToast("error", t("fx.activity.sessionUnsettled"));
        return;
      }
      if (!text) {
        setToast(
          "error",
          t(
            activity.kind === "review"
              ? "fx.toast.reviewParseFailed"
              : activity.kind === "verify"
                ? "fx.toast.verifyParseFailed"
                : "fx.toast.fixParseFailed",
          ),
        );
        return;
      }
      if (!detachedFix) {
        const nextState = {
          ...store.get().state,
          sessions: {
            ...store.get().state.sessions,
            [sessionKey]: { ...session, status: "running", lastError: "", activityDismissed: false },
          },
        };
        store.set({ state: nextState });
      }
      if (activity.kind === "review") await finishReview(activity.conversationId, text, null, guard);
      else if (activity.kind === "verify") await finishVerify(activity.conversationId, text, null, guard);
      else {
        // 手动重新解析只回写本批结果，不自动新建下一批会话。
        // 队列没有可派发的 issue 时仍交给 finishFix 收尾，保留自动清理路径。
        let finishOptions = {};
        if (detachedFix) {
          finishOptions = { preserveFixing: true, skipContinue: true };
        } else {
          const next = takeNextFixBatch(
            latestSession.queue,
            latest.state.issues,
            Math.max(1, Number(latestSession.batchSize) || 1),
          );
          if (next.batchIds.length) finishOptions = { skipContinue: true };
        }
        await finishFix(activity.conversationId, text, null, { ...finishOptions, guard });
      }
    } catch (error) {
      setToast("error", t("fx.activity.failed", { error: String(error?.message || error) }));
    }
  }

  // 解析失败后向同一会话追问一次，让模型只重发结构化结果块。
  // 「重新解析」读的是同一份回复、用的是同一个解析器，坏 JSON 再解析一次仍然坏；
  // 这条追问才是能把结果拿回来的路径，因此做成显式按钮，点了才消耗一次模型调用。
  // 判定带原因：工作台卡片、监控面板与执行入口共用这一处，谁都不另立判据；
  // 返回值是被拦下的文案键，空串表示可以重发。
  function structuredRetryBlock(snapshot = store.get()) {
    const activity = snapshot.activity;
    if (!activity) return "fx.activity.retryStructuredNoActivity";
    // 运行中的卡片已经在等结果，已完成的卡片结果已合并：只有失败 / 停止跟踪需要补发。
    if (activity.phase !== "error" && activity.phase !== "detached") return "fx.activity.retryStructuredSettled";
    const session = snapshot.state.sessions[sessionKeyOf(activity.kind)];
    if (!session || session.conversationId !== activity.conversationId) return "fx.activity.sessionError";
    // 只有「正文已返回但结构化块解析不出来」才值得让模型重发同一块。
    // 超时、会话异常、续批创建失败等状态下重发没有可恢复的结论：
    // 续批失败时上一批结果已合并入库，重发成功会让同一批结果被重复应用并重走续批链路。
    if (!isStructuredRetryError(session.lastError)) return "fx.activity.retryStructuredNotParse";
    return "";
  }

  function canRequestStructuredRetry() {
    return !structuredRetryBlock();
  }

  // 在途标记同步投影到卡片：按钮据此置灰，避免用户以为没反应而连续点击。
  function markStructuredRetryPending(conversationId, pending) {
    const activity = store.get().activity;
    if (!activity || activity.conversationId !== conversationId) return;
    if (Boolean(activity.retrying) === pending) return;
    store.set({ activity: { ...activity, retrying: pending } });
  }

  async function requestStructuredRetry() {
    // 在途判定必须早于任何 await：之后的宿主读取期间 activity 仍是 error / detached，
    // 单靠入口的相位校验拦不住第二次点击。
    const conversationId = String(store.get().activity?.conversationId || "");
    if (conversationId && structuredRetryInFlight.has(conversationId)) {
      // 在途拦截同样要说话：按钮只置灰几百毫秒，用户很可能连点两次。
      setToast("info", t("fx.activity.retryStructuredInFlight"));
      return;
    }
    if (conversationId) {
      structuredRetryInFlight.add(conversationId);
      markStructuredRetryPending(conversationId, true);
    }
    try {
      await runStructuredRetryRequest();
    } finally {
      if (conversationId) {
        structuredRetryInFlight.delete(conversationId);
        markStructuredRetryPending(conversationId, false);
      }
    }
  }

  async function runStructuredRetryRequest() {
    const snapshot = store.get();
    const guard = captureProject();
    if (!guard || !isProjectCurrent(guard)) return;
    // 与工作台卡片、监控面板同一判据：不满足时说明原因，不能静默返回让用户以为追问已发出。
    const blocked = structuredRetryBlock(snapshot);
    if (blocked) {
      setToast("error", t(blocked));
      return;
    }
    const activity = snapshot.activity;
    const sessionKey = sessionKeyOf(activity.kind);
    const session = snapshot.state.sessions[sessionKey];
    try {
      // 会话可能仍在运行：先确认空闲，避免与宿主当前回合并发写同一批文件。
      // text 同时作为新回复的基线：只有正文相对它发生变化才算 AI 已经重发。
      const { live, text: replyBaseline } = await readConversationText(activity.conversationId);
      if (!isProjectCurrent(guard)) return;
      const runState = await readSessionRunState(activity.conversationId, live);
      if (!isProjectCurrent(guard)) return;
      if (runState !== "idle") {
        setToast("error", t("fx.activity.sessionUnsettled"));
        return;
      }
      // 等待宿主读取期间用户可能关闭卡片、重新挂接或发起新一轮：
      // 追问是一次有代价的模型调用，投递前必须复核活动与会话仍是入口时那一个。
      const current = store.get();
      const currentSession = current.state.sessions[sessionKey];
      if (
        current.activity?.conversationId !== activity.conversationId ||
        current.activity?.phase !== activity.phase ||
        !currentSession ||
        currentSession.conversationId !== activity.conversationId ||
        currentSession.status !== session.status
      ) {
        return;
      }
      // 追问同样属于本轮运行：必须带上设置里的执行模型，否则宿主会回落到
      // 会话绑定档案的主模型，这一轮的结果与其它回合用的不是同一个模型。
      const settingsForRetry = store.get().settings || DEFAULT_SETTINGS;
      const sent = await runWrite("conversations.sendMessage", {
        conversationId: activity.conversationId,
        text: buildStructuredRetryPrompt(activity.kind, api.locale),
        // 空串表示不指定，交给宿主沿用会话当前模型。
        model: normalizeModel(settingsForRetry.model),
      });
      if (!isProjectCurrent(guard)) return;
      if (!sent?.ok) {
        setToast("error", t("fx.toast.structuredRetryFailed", { error: String(sent?.error || "") }));
        return;
      }
      // 追问已投递：会话与卡片恢复到运行态，再按常规轮询等待新回复。
      const latest = store.get();
      const latestSession = latest.state.sessions[sessionKey];
      if (!latestSession || latestSession.conversationId !== activity.conversationId) return;
      if (latest.activity?.conversationId !== activity.conversationId) return;
      const at = nowMs();
      // 解析失败时已按快照把本批回滚为待修复：会话恢复 running 后必须重新占位，
      // 否则列表仍显示「待修复」而卡片在等结果，下一次 finishFix 的兜底白名单也会取到空集。
      const retryIds =
        sessionKey === "fix" && Array.isArray(latestSession.issueIds)
          ? latestSession.issueIds
              .map(String)
              .filter((id) => {
                const issue = latest.state.issues.find((item) => item.id === id);
                // 已归档 / 已定论的条目跳过：markIssuesFixing 会无条件改写状态，
                // 归档不在可回滚状态内，占位后再次失败回滚会被错放成待修复。
                return Boolean(issue) && isFixSelectable(issue);
              })
          : [];
      const nextState = {
        ...latest.state,
        issues: retryIds.length
          ? markIssuesFixing(latest.state.issues, retryIds, activity.conversationId)
          : latest.state.issues,
        // 重发成功后同一会话继续运行：记录回到「进行中」，与卡片状态保持一致。
        ...(sessionKey === "fix" ? { fixHistory: reopenFixHistory(latest.state.fixHistory, latestSession) } : {}),
        sessions: {
          ...latest.state.sessions,
          [sessionKey]: {
            ...latestSession,
            status: "running",
            lastError: "",
            lastErrorDetail: "",
            activityDismissed: false,
            lastUpdateAt: at,
          },
        },
      };
      store.set({
        state: nextState,
        activity: {
          ...latest.activity,
          phase: "waiting",
          message: t("fx.activity.waiting"),
          error: "",
          timedOut: false,
          lastUpdateAt: at,
        },
      });
      await saveState({
        projectId: guard.directoryId,
        state: nextState,
        lifecycle: guard.stopEpoch,
      });
      if (!isProjectCurrent(guard)) return;
      setToast("info", t("fx.toast.structuredRetrySent"));
      void track({
        kind: activity.kind,
        conversationId: activity.conversationId,
        projectId: guard.directoryId,
        epoch: guard.epoch,
        stopEpoch: guard.stopEpoch,
        resumed: true,
        replyBaseline: replyBaseline || null,
      });
    } catch (error) {
      setToast("error", t("fx.activity.failed", { error: String(error?.message || error) }));
    }
  }

  // 手动停止跟踪或跟踪报错后，重新挂接同一会话：
  // 先把会话状态恢复为 running、活动回到 waiting，再按原有轮询继续读取结果。
  async function resumeActivityTracking() {
    // 进入时冻结项目与生命周期代次：保存与重新挂接都使用这份 guard，
    // 避免等待期间被主引擎接管 / 卸载后仍用实时代次给旧引擎发通行证。
    const guard = captureProject();
    if (!guard || !isProjectCurrent(guard)) return;
    const snapshot = store.get();
    const activity = snapshot.activity;
    if (!activity) return;
    if (activity.phase === "done" || activity.phase === "dismissed") return;
    const sessionKey = sessionKeyOf(activity.kind);
    const session = snapshot.state.sessions[sessionKey];
    if (!session || session.conversationId !== activity.conversationId) {
      setToast("error", t("fx.activity.sessionError"));
      return;
    }
    const resumedAt = nowMs();
    // 重新挂接沿用上次真实进展时刻：点击「继续跟踪」不是新进展，
    // 把 lastUpdateAt 改成当前时间会让龄期立刻显示“刚刚”，并写回持久化。
    const restoredUpdateAt =
      Number(session.lastUpdateAt) > 0
        ? Number(session.lastUpdateAt)
        : Number(activity.lastUpdateAt) > 0
          ? Number(activity.lastUpdateAt)
          : resumedAt;
    const state = {
      ...snapshot.state,
      // 继续跟踪会把修复会话拉回运行：记录同步回到「进行中」，避免状态自相矛盾。
      ...(sessionKey === "fix" ? { fixHistory: reopenFixHistory(snapshot.state.fixHistory, session) } : {}),
      sessions: {
        ...snapshot.state.sessions,
        [sessionKey]: {
          ...session,
          status: "running",
          lastError: "",
          activityDismissed: false,
          lastUpdateAt: restoredUpdateAt,
          receivedChars: Number.isFinite(activity.receivedChars)
            ? Math.max(0, Math.floor(activity.receivedChars))
            : Number(session.receivedChars) || 0,
        },
      },
    };
    store.set({
      state,
      activity: {
        ...activity,
        phase: "waiting",
        message: t("fx.activity.waiting"),
        error: "",
        timedOut: false,
        startedAt: activity.startedAt || resumedAt,
        // 字符数保留上次值，首次读消息后更新。
        lastUpdateAt: restoredUpdateAt,
      },
    });
    const saved = await saveState({
      projectId: guard.directoryId,
      state,
      lifecycle: guard.stopEpoch,
    });
    // 保存窗口内可能被主引擎接管或卸载：旧引擎必须放弃跟踪，
    // 只由接管方继续轮询同一会话，避免双重解析与重复回写。
    if (saved?.stopped || !isProjectCurrent(guard)) return;
    void track({
      kind: activity.kind,
      conversationId: activity.conversationId,
      projectId: guard.directoryId,
      epoch: guard.epoch,
      stopEpoch: guard.stopEpoch,
      resumed: true,
    });
  }

  // 会话关联兜底：宿主极少数情况下会把工作台与宿主会话对不上（会话列表短暂读不到该 id、
  // 创建回包缺 id、项目切换后恢复失败等）。允许用户从宿主复制会话 id 手动挂接：
  // 先确认该会话在当前宿主可读且归属当前项目，再换绑到活动对应的会话槽，按原有轮询继续跟踪。
  const RELINK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{3,199}$/;
  // 归属无法确认时展示的首条用户消息长度：够用户认出是哪个会话，又不把整段提示词搬进界面。
  const RELINK_PREVIEW_CHARS = 80;

  function normalizeRelinkId(raw) {
    let value = String(raw || "").trim();
    // 容忍从 URL、日志或「conversationId=...」这类片段里复制：只取 id 本体。
    const match = value.match(/(?:conversationId=|\/conversation\/)([A-Za-z0-9._:-]+)/i);
    if (match) value = match[1];
    value = value.replace(/^[<"'`\s]+|[>"'`\s]+$/g, "");
    return RELINK_ID_RE.test(value) ? value : "";
  }

  // 会话归属判定：conversations 域的 items / pinned 由宿主按 directoryId 过滤，且只包含
  // 一部分会话（子代理会话、workflow 节点会话、已归档会话与非 active / 非 pin 状态的会话
  // 都不会出现），列表未命中推不出「属于别的项目」。只有 active 是宿主焦点会话并带着自身
  // directoryId，可以据此下硬结论。返回 "owned"（属于本项目）/ "foreign"（明确属于别处）/
  // "unlisted"（列表可读但未命中）/ "unknown"（字段缺失，无法判断）。
  function ownsConversation(domain, conversationId, directoryId) {
    const id = String(conversationId || "");
    if (!id || !directoryId || !domain || typeof domain !== "object") return "unknown";
    const sameId = (item) => String(item?.conversationId || "") === id;
    const items = Array.isArray(domain.items) ? domain.items : null;
    const pinned = Array.isArray(domain.pinned) ? domain.pinned : null;
    // 列表命中即本项目：宿主已按目录过滤，项自身缺 directoryId 时保留原宽松口径，
    // 避免宿主裁剪字段导致正常换绑被误拒。
    const listedHit = (item) =>
      sameId(item) && (!item.directoryId || String(item.directoryId) === directoryId);
    if ((items || []).some(listedHit) || (pinned || []).some(listedHit)) return "owned";
    if (domain.active && sameId(domain.active)) {
      // active 不按目录过滤，必须自身 directoryId 与当前项目严格相等才算命中；
      // 字段缺失时归属无法确认，不得放行，由调用方提示稍后重试。
      const activeDirectory = String(domain.active.directoryId || "");
      if (activeDirectory === directoryId) return "owned";
      if (activeDirectory) return "foreign";
      return "unknown";
    }
    if (!items && !pinned) return "unknown";
    // 列表可读但未命中不等于「属于别的项目」，交回「无法确认」处理。
    return "unlisted";
  }

  // 目标会话是否可接管：必须同时满足「会话存在」与「归属当前项目」。
  // messages 域按 id 全局可读且不含项目信息（live 只是宿主的焦点会话），单靠它无法判断归属；
  // conversations 域按 directoryId 取当前项目的会话列表，但该列表只是子集，未命中不能当作
  // 「属于别的项目」，只有 active 会话带着明确且不一致的 directoryId 才判 foreign。
  async function readRelinkTarget(conversationId, directoryId) {
    let listed = "unknown";
    try {
      const response = await api.metadata.get(["conversations"], { params: { directoryId } });
      listed = ownsConversation(response?.domains?.conversations, conversationId, directoryId);
    } catch {
      listed = "unknown";
    }
    if (listed === "owned") return { state: "found" };
    if (listed === "foreign") return { state: "foreign" };
    // 归属无法确认：既不能放行，也不能断言不存在，交给调用方提示稍后重试。
    if (listed === "unknown") return { state: "unknown" };
    // 列表未命中：messages 域只能区分「会话里已有内容」与「读不到内容」，不含项目归属。
    // 只把用户能核对的内容当作证据：首条用户消息正文（压缩空白后截断）与消息条数；
    // 取不到任何正文时不给确认入口，避免在零依据的情况下被确认绑入当前项目。
    try {
      const response = await api.metadata.get(["messages"], { params: { conversationId } });
      const domain = response?.domains?.messages;
      const items = Array.isArray(domain?.items) ? domain.items : null;
      const live = domain?.live && typeof domain.live === "object" ? domain.live : null;
      const liveHit = Boolean(live && String(live.conversationId || "") === conversationId);
      if (!items && !liveHit) return { state: "unknown" };
      if ((items && items.length > 0) || liveHit) {
        // 按码点截断，避免把代理对切成半个字符（消息正文可能来自任意宿主会话）。
        const textOf = (message) => {
          const text = String(message?.content || "")
            .replace(/\s+/g, " ")
            .trim();
          return text ? Array.from(text).slice(0, RELINK_PREVIEW_CHARS).join("") : "";
        };
        const firstUser = (items || []).find(
          (message) => String(message?.role || "").toLowerCase() === "user" && textOf(message),
        );
        const firstAny = (items || []).find((message) => textOf(message));
        const preview = textOf(firstUser || firstAny);
        return {
          state: "unconfirmed",
          // 没有任何正文时不给确认入口：调用方按 no-evidence 拒绝，避免零依据放行。
          reason: preview ? "exists" : "no-evidence",
          preview,
          // 条数只用于让用户确认会话规模，不作为归属判据。
          count: items ? items.length : 0,
        };
      }
      return { state: "missing" };
    } catch {
      return { state: "unknown" };
    }
  }

  async function relinkConversation(rawId, options = {}) {
    const guard = captureProject();
    if (!guard || !isProjectCurrent(guard)) {
      return { status: "deferred", message: t("fx.error.projectSwitched") };
    }
    const snapshot = store.get();
    const activity = snapshot.activity;
    if (!activity) return { status: "invalid", message: t("fx.relink.noActivity") };
    // 只接管已停止跟踪 / 跟踪中断的卡片：运行中的会话换绑会丢结果或被并发解析。
    if (activity.phase !== "error" && activity.phase !== "detached") {
      return { status: "busy", message: t("fx.relink.busy") };
    }
    const conversationId = normalizeRelinkId(rawId);
    if (!conversationId) return { status: "invalid", message: t("fx.relink.invalidId") };
    const sessionKey = sessionKeyOf(activity.kind);
    const session = snapshot.state.sessions[sessionKey];
    // 修复 / 复审没有会话目标就无从回写：只有审查允许在创建失败时补建记录。
    if (!session && sessionKey !== "review") {
      return { status: "invalid", message: t("fx.relink.noSession") };
    }
    if (
      session &&
      session.conversationId === conversationId &&
      activity.conversationId === conversationId
    ) {
      return { status: "same", message: t("fx.relink.same") };
    }
    const runningToken = tracking.get(sessionKey);
    if (session && session.status === "running" && runningToken && !runningToken.cancelled) {
      return { status: "busy", message: t("fx.relink.busy") };
    }
    // 同一会话不能被两类执行同时跟踪：否则两边会各自解析、各自回写。
    for (const kind of ["review", "fix", "verify"]) {
      if (kind === sessionKey) continue;
      const other = snapshot.state.sessions[kind];
      if (!other || String(other.conversationId || "") !== conversationId) continue;
      if (other.status === "running") {
        return { status: "conflict", message: t("fx.relink.conflict") };
      }
    }
    const target = await readRelinkTarget(conversationId, guard.directoryId);
    if (!isProjectCurrent(guard)) return { status: "deferred", message: t("fx.error.projectSwitched") };
    if (target.state === "unknown") return { status: "unreadable", message: t("fx.relink.unreadable") };
    if (target.state === "missing") return { status: "not-found", message: t("fx.relink.notFound") };
    // 会话存在但不属于当前项目：换绑会把其它项目的结论写进本项目台账，直接拒绝。
    if (target.state === "foreign") return { status: "foreign", message: t("fx.relink.foreign") };
    // 归属无法确认（宿主列表只是子集，会话本身已有内容）：确认态必须带上可核对内容，
    // 用户才能判断这个会话是不是本项目的。没有任何正文时不提供确认入口：即使调用方强行
    // 带上确认标记，也一律拒绝，避免在零依据的情况下被确认绑入当前项目。
    if (target.state === "unconfirmed") {
      if (!target.preview) {
        return {
          status: "unconfirmed",
          confirmable: false,
          message: t("fx.relink.unconfirmedNoDetail"),
        };
      }
      if (options.confirmUnconfirmed !== true) {
        return {
          status: "unconfirmed",
          confirmable: true,
          preview: target.preview,
          message: t("fx.relink.unconfirmedPreview", {
            preview: target.preview,
            count: Number(target.count) || 0,
          }),
        };
      }
    }
    // 读取期间活动可能已被新一轮执行替换：此时换绑会改错卡片。
    const current = store.get();
    if (
      current.activity?.conversationId !== activity.conversationId ||
      current.activity?.kind !== activity.kind
    ) {
      return { status: "deferred", message: t("fx.error.projectSwitched") };
    }
    const at = nowMs();
    const base = session || {
      title: t("fx.title.review", {
        project: current.project?.name || "",
        time: formatStamp(new Date()),
      }),
      startedAt: at,
      flowStartedAt: at,
      stageStartedAt: at,
      scopeLabel: "",
      issueSeverities: [...normalizeSeverityScope(current.settings?.issueSeverities)],
      autoFixEnabled: false,
      autoFixReadyAt: 0,
      autoFixDispatchingAt: 0,
      issueIds: [],
    };
    const nextSession = {
      ...base,
      conversationId,
      status: "running",
      lastError: "",
      lastErrorDetail: "",
      activityDismissed: false,
      receivedChars: 0,
      // 会话集合同步换绑：planCleanupRun 用 sessionIds 判定「本轮已修复」并决定归档 / 删除
      // 哪些会话，stageRunIdsOf 也用它算暂存去重键。只改 conversationId 会留下旧集合：
      // 新会话既不计入清理计划，本批在换绑后产出的修复结论也会在 isFixedForRun 处全部判否。
      // 保留旧 id（失败的那次尝试仍随本轮一起清理），并追加新 id 使计划与实际会话一致。
      // 审查会话的 sessionIds 不参与清理与暂存口径，保持原值不动。
      sessionIds:
        sessionKey === "review"
          ? base.sessionIds
          : Array.from(
              new Set(
                [...(Array.isArray(base.sessionIds) ? base.sessionIds : []), conversationId]
                  .map(String)
                  .filter(Boolean),
              ),
            ),
      // 新会话的进展时刻从现在起算；startedAt 保留，总耗时仍从本轮开始累计。
      lastUpdateAt: at,
    };
    const nextActivity = {
      ...sessionActivityBase(activity.kind, nextSession),
      phase: "waiting",
      message: t("fx.activity.waiting"),
      error: "",
      timedOut: false,
      retrying: false,
      issueIds:
        Array.isArray(activity.issueIds) && activity.issueIds.length
          ? activity.issueIds
          : nextSession.issueIds || [],
      receivedChars: 0,
    };
    // 换绑把会话 id 从旧值换成新值：本批仍处于修复中的占位必须一起改名，
    // 否则 finishFix、关闭卡片与下一轮修复都按新 id 匹配不到 issue.fix.conversationId，
    // 这批条目会永久停在「修复中」并被 hasFixConflict 挡住重新修复。
    const legacyConversationId = String(session?.conversationId || activity.conversationId || "");
    const rebindBatchIds = [
      ...(Array.isArray(session?.issueIds) ? session.issueIds : []),
      ...(Array.isArray(activity.issueIds) ? activity.issueIds : []),
    ]
      .map(String)
      .filter(Boolean);
    const rebindPlan =
      activity.kind === "fix" && legacyConversationId && legacyConversationId !== conversationId
        ? rebindFixingIssues(current.state.issues, rebindBatchIds, legacyConversationId, conversationId)
        : { issues: current.state.issues, changes: [] };
    const state = {
      ...current.state,
      issues: rebindPlan.issues,
      sessions: { ...current.state.sessions, [sessionKey]: nextSession },
      conversationLog: appendConversationLog(current.state.conversationLog, {
        conversationId,
        kind: activity.kind,
        title: nextSession.title || "",
        createdAt: Number(base.startedAt) || at,
      }),
    };
    store.set({ state, activity: nextActivity });
    const saved = await saveState({
      projectId: guard.directoryId,
      state,
      lifecycle: guard.stopEpoch,
    });
    if (saved?.stopped || !isProjectCurrent(guard)) {
      return { status: "deferred", message: t("fx.error.projectSwitched") };
    }
    // 写盘失败（写入被暂停 / 存储抛错）：磁盘上没有换绑记录，界面若保留换绑结果，
    // 重开工作台后关联就会丢失，还会留下「已关联却无人跟踪」的卡片，因此按失败处理，
    // 不提示成功、不启动 track。只回滚本次写入的会话槽、修复占位、台账与活动卡片，
    // 不覆盖保存窗口内可能发生的其它更新。
    if (saved?.ok !== true) {
      const latest = store.get();
      const latestSession = latest.state.sessions[sessionKey];
      const sessionDirty = Boolean(latestSession) && latestSession.conversationId === conversationId;
      const activityDirty =
        latest.activity?.conversationId === conversationId && latest.activity?.kind === activity.kind;
      // 修复占位要按每条条目自己的旧 id 回收：保存窗口内已被 finishFix 写入终态的
      // 条目不再处于 fixing，函数会自动跳过，不会被退回旧会话。
      const rebindIds = new Set(rebindPlan.changes.map((change) => String(change.issueId)));
      const issuesDirty =
        rebindIds.size > 0 &&
        (Array.isArray(latest.state.issues) ? latest.state.issues : []).some(
          (issue) =>
            issue?.id &&
            rebindIds.has(String(issue.id)) &&
            issue.status === ISSUE_STATUS.fixing &&
            String(issue.fix?.conversationId || "") === conversationId,
        );
      let rolledIssues = latest.state.issues;
      if (issuesDirty) {
        for (const change of rebindPlan.changes) {
          rolledIssues = rebindFixingIssues(
            rolledIssues,
            [change.issueId],
            conversationId,
            change.from,
          ).issues;
        }
      }
      if (sessionDirty || activityDirty || issuesDirty) {
        const sessions = { ...latest.state.sessions };
        if (sessionDirty) {
          // 复审允许在缺少记录时补建：回滚要把这个新建的会话槽一起撤掉。
          if (session) sessions[sessionKey] = session;
          else delete sessions[sessionKey];
        }
        // 只撤销本次追加的那一条台账记录：长度恰好多 1 且尾部就是本次会话。
        const baseLog = Array.isArray(current.state.conversationLog) ? current.state.conversationLog : [];
        const latestLog = Array.isArray(latest.state.conversationLog) ? latest.state.conversationLog : [];
        const logDirty =
          sessionDirty &&
          latestLog.length === baseLog.length + 1 &&
          String(latestLog[latestLog.length - 1]?.conversationId || "") === conversationId;
        store.set({
          state: {
            ...latest.state,
            sessions,
            issues: rolledIssues,
            conversationLog: logDirty ? baseLog : latest.state.conversationLog,
          },
          ...(activityDirty ? { activity } : {}),
        });
      }
      return { status: "failed", message: t("fx.relink.failed") };
    }
    const message = t("fx.relink.linked", { id: conversationId });
    setToast("success", message);
    void track({
      kind: activity.kind,
      conversationId,
      projectId: guard.directoryId,
      epoch: guard.epoch,
      stopEpoch: guard.stopEpoch,
      resumed: true,
    });
    return { status: "linked", message, conversationId };
  }

  // 修复流程起点：选中 issue 全部来自当前审查会话时，沿用该审查的流程起点
  // （审查 → 修复 → 自动复审属于同一条自动化链）；否则（历史 issue、混合来源、
  // 直接修复）本轮修复自身就是流程起点，避免把几天前的审查时长算进来。
  function resolveFixFlowStartedAt(snapshot, issues, fallback) {
    const review = snapshot?.state?.sessions?.review;
    const reviewId = String(review?.conversationId || "");
    if (!reviewId) return fallback;
    const fromReview =
      issues.length > 0 &&
      issues.every((issue) => String(issue.source?.conversationId || "") === reviewId);
    if (!fromReview) return fallback;
    const flow = Number(review.flowStartedAt) || Number(review.startedAt) || fallback;
    return flow > 0 && flow <= fallback ? flow : fallback;
  }

  async function startFix(issueIds, options = {}) {
    // 返回 true 表示首批会话已创建；false 表示在创建前被互斥条件拒绝（原因已写入 toast / 弹窗）。
    const token = captureProject();
    if (!token) throw new Error(t("fx.toast.noProject"));
    const reservation = reserveStart("fix");
    if (!reservation) {
      setToast("error", t("fx.toast.fixBusy"));
      setDialogError("fix", t("fx.toast.fixBusy"));
      return false;
    }
    // 自动派发在途标记的时间戳：0 表示本轮不是自动派发或未写标记。
    let dispatchAt = 0;
    try {
      // 本轮启动时间在首批创建前冻结：续批会覆盖 startedAt，该值只用于判定审查会话是否早于本轮修复。
      const runStartedAt = nowMs();
      const selectedIds = Array.isArray(issueIds) ? issueIds.map(String) : [];
      const snapshot = store.get();
      const issues = snapshot.state.issues.filter(
        (issue) => selectedIds.includes(issue.id) && isFixSelectable(issue),
      );
      if (!issues.length) throw new Error(t("fx.toast.noSelection"));
      // 流程起点：由本轮审查触发的修复沿用审查开始时间，否则以本轮修复启动为准。
      const flowStartedAt = resolveFixFlowStartedAt(snapshot, issues, runStartedAt);
      // 复审读取期间启动修复会让结论建立在半成品代码上：先串行。
      if (isSessionUnsettled(snapshot.state.sessions.verify, snapshot.activity)) {
        setToast("error", t("fx.toast.fixWaitVerify"));
        setDialogError("fix", t("fx.toast.fixWaitVerify"));
        return false;
      }
      // 同一批 issue 仍在修复中（含停止跟踪后旧会话可能继续运行）时拒绝新建会话，
      // 否则两个 AI 会话会并发修改同一批文件。
      if (hasFixConflict(issues.map((issue) => issue.id))) {
        setToast("error", t("fx.toast.fixConflict"));
        setDialogError("fix", t("fx.toast.fixConflict"));
        return false;
      }
      // 并行上限同时决定单会话的 issue 条数：超出的 issue 进入后续批次。
      const batchSize = Math.max(1, Number(snapshot.settings?.parallelLimit) || 1);
      // 自动暂存开关在首批创建前冻结：运行期间改设置不影响本轮。
      // 收尾只对「修复结果里声明的文件」执行 git add，启动时不做任何 Git 采集：
      // 早期实现会在启动前采集内容基线（rev-parse / status / 分批 hash-object），
      // 多轮终端往返把新建会话拖成「点了没反应」。
      const stageEnabled = snapshot.settings?.autoStageAfterFix === true;
      // 修复完成后自动复审的开关同样在首批创建前冻结：在线收尾与后台补做都按本轮的值判定，
      // 运行期间改设置不影响已开始的轮次。
      const verifyEnabled = snapshot.settings?.verifyAfterFix === true;
      if (!isProjectCurrent(token)) throw new Error(t("fx.error.projectSwitched"));
      const batches = planFixBatches(issues.map((issue) => issue.id), batchSize);
      const batchIds = batches[0] || [];
      const queue = batches.slice(1).flat();
      const batchIssues = issues.filter((issue) => batchIds.includes(issue.id));
      const batchTotal = Math.max(1, batches.length);
      const isMultiBatch = batchTotal > 1;
      const prompt = buildFixPrompt({
        locale: api.locale,
        issues: batchIssues,
        parallelLimit: batchSize,
        customPrompts: snapshot.settings?.customPrompts,
      });
      const time = formatStamp(new Date());
      const title = isMultiBatch
        ? t("fx.title.fixBatch", {
            project: token.name,
            count: batchIssues.length,
            batch: 1,
            total: batchTotal,
            time,
          })
        : t("fx.title.fix", {
            project: token.name,
            count: batchIssues.length,
            time,
          });
      // 自动派发：创建会话前先把派发意图落盘。会话创建与 sessions.fix 落盘之间
      // 接管该项目的引擎只能看到上一轮已结束的 sessions.fix 与未清空的
      // autoFixIds，会重复创建修复会话；共享标记让它按 busy 延后重试。
      if (options.auto === true) {
        dispatchAt = await beginAutoFixDispatch(
          token,
          snapshot.state.sessions.review?.conversationId,
          issues.map((issue) => issue.id),
        );
        // 写盘失败 / 已被接管：磁盘上没有标记，接管方无法识别，不能再创建会话。
        if (dispatchAt === null) throw new Error(t("fx.error.projectSwitched"));
        if (!isProjectCurrent(token)) throw new Error(t("fx.error.projectSwitched"));
      }
      const created = await createConversation({
        directoryId: token.directoryId,
        title,
        text: prompt,
        autoReply: true,
        apiProfile: normalizeApiProfile(store.get().settings?.apiProfile),
        model: normalizeModel(store.get().settings?.model),
      });
      if (!created.ok) {
        throw new Error(t("fx.toast.fixFailed", { error: created.error || "conversations.create failed" }));
      }
      const conversationId = created.data?.conversationId;
      if (!conversationId) throw new Error("conversations.create returned no id");
      if (!isProjectCurrent(token)) {
        await closeConversation(conversationId);
        throw new Error(t("fx.error.projectSwitched"));
      }
      // 会话创建成功后就切过去，避免用户还要在侧栏手动点一次。
      await activateCreatedConversation(conversationId);
      // activate 期间可能切换项目，也可能有其他审查完成并更新 store：
      // 先复核项目，再基于最新状态构造本批修改，避免旧快照覆盖并发结果。
      if (!isProjectCurrent(token)) {
        await closeConversation(conversationId);
        throw new Error(t("fx.error.projectSwitched"));
      }
      const current = store.get();
      const liveIssues = current.state.issues.filter(
        (issue) => batchIds.includes(issue.id) && isFixSelectable(issue),
      );
      if (!liveIssues.length) {
        await closeConversation(conversationId);
        throw new Error(t("fx.toast.noSelection"));
      }
      // create / activate 期间可能已有复审启动：关闭本次会话，避免与新复审并存。
      if (isSessionUnsettled(current.state.sessions.verify, current.activity)) {
        await closeConversation(conversationId);
        setToast("error", t("fx.toast.fixWaitVerify"));
        setDialogError("fix", t("fx.toast.fixWaitVerify"));
        return false;
      }
      const at = nowMs();
      // 覆盖已结束的旧修复会话前，释放其残留的修复中状态；可能仍在运行的旧会话
      // 由 hasFixConflict 阻挡，不能在这里提前解锁，否则会允许并发修改同一批文件。
      const previousFix = current.state.sessions.fix;
      const previousFixSettled =
        previousFix &&
        previousFix.conversationId !== conversationId &&
        !["running", "detached", "dismissed"].includes(previousFix.status) &&
        !isSessionPossiblyRunning(previousFix, current.activity);
      const issuesBase = previousFixSettled
        ? restoreFixingIssuesForConversations(current.state.issues, [
            previousFix.conversationId,
            ...(Array.isArray(previousFix.sessionIds) ? previousFix.sessionIds : []),
          ])
        : current.state.issues;
      // 覆盖旧修复会话前先收敛其「修复记录」条目：旧会话被整体替换后
      // finishFix 的会话校验会直接返回，条目否则永久停在「进行中」。
      const previousFixUnfinished =
        previousFix &&
        previousFix.conversationId !== conversationId &&
        isSessionUnsettled(previousFix, current.activity);
      const historyBase = previousFixUnfinished
        ? finalizeFixHistory(current.state.fixHistory, previousFix, "stopped")
        : current.state.fixHistory;
      // 本轮待自动修复范围：本次启动的修复一旦命中其中任意一条，即视为范围已被消费。
      // 手动修复同样消费范围，避免重载 / 切回项目后入口恢复或后台补做再次派发。
      const reviewBefore = current.state.sessions.review;
      const pendingAutoFixIds = new Set(
        Array.isArray(reviewBefore?.autoFixIds) ? reviewBefore.autoFixIds.map(String) : [],
      );
      const consumesAutoFix =
        pendingAutoFixIds.size > 0 && issues.some((issue) => pendingAutoFixIds.has(issue.id));
      // 自动派发成功后，在途标记必须与 sessions.fix 同一次落盘清零：
      // 分两次写会让接管方短暂看到「修复已落盘但标记仍在」，被判成 busy。
      const clearsDispatch = Boolean(
        dispatchAt && reviewBefore && Number(reviewBefore.autoFixDispatchingAt) === dispatchAt,
      );
      const reviewNext =
        consumesAutoFix || clearsDispatch
          ? {
              ...reviewBefore,
              ...(consumesAutoFix
                ? { autoFixIds: [], autoFixReadyAt: 0, autoFixDeclinedAt: 0 }
                : {}),
              ...(clearsDispatch ? { autoFixDispatchingAt: 0 } : {}),
            }
          : null;
      const fixScopeLabel = isMultiBatch
        ? t("fx.fix.scopeBatch", { count: liveIssues.length, batch: 1, total: batchTotal })
        : t("fx.fix.scopeIssues", { count: liveIssues.length });
      // 「修复记录」条目按整轮口径展示：其快照与计数覆盖全部 issue，
      // 批次文案只用于当前会话卡片，两者不能共用（否则完成回看仍停在第一批）。
      const fixHistoryScopeLabel = t("fx.fix.scopeIssues", { count: issues.length });
      // 「修复记录」条目 id 取首批会话 id：续批只追加 sessionIds，不新增条目。
      const historyId = conversationId;
      const nextState = {
        ...current.state,
        issues: markIssuesFixing(issuesBase, liveIssues.map((issue) => issue.id), conversationId),
        fixHistory: pushFixHistory(historyBase, {
          id: historyId,
          conversationId,
          sessionIds: [conversationId],
          startedAt: runStartedAt,
          finishedAt: 0,
          status: "running",
          scopeLabel: fixHistoryScopeLabel,
          batchTotal,
          issueIds: issues.map((issue) => issue.id),
          issues: issues.map(fixHistoryIssueSnapshot),
        }),
        sessions: {
          ...current.state.sessions,
          // 命中本轮待自动修复范围时一并清空：范围已由本次启动的修复消费；
          // 自动派发则在同一次落盘中清掉在途标记，与 sessions.fix 同步生效。
          ...(reviewNext ? { review: reviewNext } : {}),
          fix: {
            conversationId,
            historyId,
            title,
            startedAt: at,
            // 分批修复共用同一本轮启动时间，用于自动清理时区分修复期间新发起的审查会话。
            runStartedAt,
            // 两级计时：流程起点（可能早于修复）与修复节点起点（首批启动）。
            flowStartedAt,
            stageStartedAt: runStartedAt,
            status: "running",
            scopeLabel: fixScopeLabel,
            issueIds: liveIssues.map((issue) => issue.id),
            batchNumber: 1,
            batchTotal,
            batchSize,
            queue,
            allIssueIds: issues.map((issue) => issue.id),
            claimedIssueFiles: claimIssueFiles(issues),
            // 自动暂存的开关随会话持久化：续批与重开都不跟随设置变化。
            stageEnabled,
            // 自动复审的开关随本轮冻结：修复结束后才打开设置，也不会为历史轮次补建复审。
            verifyEnabled,
            sessionIds: [conversationId],
            autoCleanup: Boolean(current.settings?.autoCleanupAfterFix),
            cleanupAction: current.settings?.autoCleanupAction === "delete" ? "delete" : "archive",
            // 本轮冻结自动清理的会话范围：运行期间改设置不影响已开始的修复轮次。
            cleanupSessionKinds: normalizeCleanupSessionKinds(current.settings?.autoCleanupSessionKinds),
            lastError: "",
          },
        },
        conversationLog: appendConversationLog(current.state.conversationLog, {
          conversationId,
          kind: "fix",
          title,
          createdAt: at,
        }),
      };
      store.set({
        state: nextState,
        selected: [],
        dialog: null,
        pendingAutoFix: null,
        activity: {
          kind: "fix",
          conversationId,
          startedAt: at,
          flowStartedAt,
          stageStartedAt: runStartedAt,
          phase: "waiting",
          message: "",
          error: "",
          issueIds: liveIssues.map((issue) => issue.id),
          batchNumber: 1,
          batchTotal,
        },
      });
      setToast(
        "info",
        withApiProfileFallback(
          created,
          options.auto
            ? t("fx.toast.autoFixStarted", { count: issues.length })
            : t("fx.toast.fixStarted"),
        ),
      );
      const saved = await saveState({
        projectId: token.directoryId,
        state: nextState,
        lifecycle: token.stopEpoch,
      });
      if (saved?.stopped) {
        // 写盘前已被停止：会话已经创建并 autoReply 发出提示词，不能留下无人跟踪的孤儿。
        await closeConversation(conversationId);
        throw new Error(t("fx.error.projectSwitched"));
      }
      void track({
        kind: "fix",
        conversationId,
        projectId: token.directoryId,
        epoch: token.epoch,
        stopEpoch: token.stopEpoch,
      });
      return true;
    } finally {
      // 派发结束（成功 / 失败 / 被项目切换中止）都清掉共享标记：成功路径已在
      // sessions.fix 的同一次落盘中清零，这里兜底失败分支；项目已切换时不动盘，
      // 标记随租约自然过期，接管方最多延迟一个租约即可重试。
      if (dispatchAt) await clearAutoFixDispatch(token, dispatchAt).catch(() => {});
      releaseStart("fix", reservation);
    }
  }

  async function applyCleanup(options) {
    const token = captureProject();
    if (!token) throw new Error(t("fx.toast.noProject"));
    const initial = store.get();
    const issueIds = Array.isArray(options?.issueIds) ? options.issueIds : [];
    const issueAction = options?.issueAction === "delete" ? "delete" : "archive";
    const sessionActions = options?.sessions || {};
    const sessionKeys = ["review", "fix", "verify"];
    const cleanedByKey = new Map();
    const ackIds = new Set();
    // 开始时只确定清理意图：busy 拦截与待清理会话 id。
    // 台账包含分批修复的每一批与会话历史，避免只归档最后一批。
    const groups = conversationCleanupGroups(initial.state, sessionActions);
    for (const group of groups) {
      if (group.action === "keep") continue;
      if (group.session && isSessionPossiblyRunning(group.session, initial.activity)) {
        throw new Error(t("fx.cleanup.runningBlocked"));
      }
      if (!group.conversations.length) continue;
      for (const conversationId of group.ackIds) ackIds.add(conversationId);
      cleanedByKey.set(group.kind, group.conversations.map((entry) => entry.conversationId));
    }
    const archiveSet = new Set();
    const removeSet = new Set();
    for (const [key, ids] of cleanedByKey) {
      const action = sessionActions[key];
      for (const conversationId of ids) {
        if (action === "archive") archiveSet.add(conversationId);
        else if (action === "delete") removeSet.add(conversationId);
      }
    }
    // 同一会话只处理一次：归档优先，避免重复写。
    for (const conversationId of archiveSet) removeSet.delete(conversationId);
    // 历史台账会话不在 tracking 中，sessions[key] 只能代表最后一个会话；
    // 清理前用 runtime 一次性核对全部待处理会话，避免归档 / 删除仍在运行的旧会话。
    const pendingIds = Array.from(new Set([...archiveSet, ...removeSet]));
    if (pendingIds.length) {
      const runState = await readCleanupRunState(pendingIds);
      if (!isProjectCurrent(token)) throw new Error(t("fx.error.projectSwitched"));
      if (runState.runningIds.size) throw new Error(t("fx.cleanup.runningBlocked"));
      // runtime 不可读时无法确认待处理历史会话或已停止跟踪 / 关闭卡片的当前会话
      // 是否已结束：必须由用户显式确认后再处理。
      const pendingUnverified = pendingIds.some((conversationId) => ackIds.has(conversationId));
      if (!runState.known && pendingUnverified && options?.riskAcknowledged !== true) {
        throw new Error(t("fx.cleanup.unverifiedBlocked"));
      }
    }
    if (archiveSet.size) {
      const result = await runWrite("conversations.archive", { conversationIds: Array.from(archiveSet) });
      if (!result.ok) throw new Error(t("fx.toast.cleanupFailed", { error: result.error || "conversations.archive failed" }));
      if (!isProjectCurrent(token)) throw new Error(t("fx.error.projectSwitched"));
    }
    // 删除逐个执行：单个会话不存在或失败不应阻断其他会话的清理。
    const removedIds = new Set();
    let cleanupError = "";
    for (const conversationId of removeSet) {
      const result = await runWrite("conversations.remove", { conversationId });
      if (result.ok) removedIds.add(conversationId);
      else if (!cleanupError) cleanupError = result.error || "conversations.remove failed";
      if (!isProjectCurrent(token)) throw new Error(t("fx.error.projectSwitched"));
    }

    // 归档/删除期间的 await 可能让其他审查或修复完成：必须基于最新状态合并本次清理，
    // 不能用开始时的快照整体覆盖，否则新 issue 与会话完成状态会回退。
    if (!isProjectCurrent(token)) throw new Error(t("fx.error.projectSwitched"));
    const latest = store.get();
    const cleanedIds = new Set([...archiveSet, ...removedIds]);
    // 修复会话被归档或删除后不会再回写结果：释放所有被清理修复会话锁定的 issue。
    // 不能只看当前 sessions.fix：分批批次与已被新会话覆盖的旧会话只存在于台账里。
    const cleanedFixIds = new Set(
      (cleanedByKey.get("fix") || []).filter((conversationId) => cleanedIds.has(conversationId)),
    );
    const latestFixConversationId = latest.state.sessions.fix?.conversationId || "";
    if (latestFixConversationId && cleanedIds.has(latestFixConversationId)) {
      cleanedFixIds.add(latestFixConversationId);
    }
    // 再应用用户勾选的归档/删除（用户显式选择优先）。
    const baseIssues = restoreFixingIssuesForConversations(
      latest.state.issues,
      Array.from(cleanedFixIds),
    );
    const selectedSet = new Set(issueIds);
    let issues = baseIssues;
    if (issueAction === "delete") {
      issues = issues.filter((issue) => !selectedSet.has(issue.id));
    } else {
      issues = issues.map((issue) => (selectedSet.has(issue.id) ? archiveIssueRecord(issue) : issue));
    }
    // 删除不可恢复：清空仍引用被删会话的条目来源（含未选中与已归档条目），
    // 避免卡片留下必然打开失败的「来源会话」入口；归档模式保留入口，恢复会话后仍可用。
    issues = clearIssueSourceConversations(issues, removedIds);
    const sessions = { ...latest.state.sessions };
    // 清理时删除 issue 同样要保留旧修复会话的文件占用证据。
    if (issueAction === "delete" && sessions.fix) {
      sessions.fix = recordDeletedIssueClaims(sessions.fix, latest.state.issues, issueIds);
    }
    for (const key of sessionKeys) {
      const ids = cleanedByKey.get(key) || [];
      const session = sessions[key];
      if (!session || !ids.includes(session.conversationId) || !cleanedIds.has(session.conversationId)) continue;
      const tracked = tracking.get(key);
      if (tracked && tracked.conversationId === session.conversationId) cancelToken(tracked);
      sessions[key] = null;
    }
    let activity = latest.activity;
    if (activity && cleanedIds.has(activity.conversationId)) activity = null;
    else if (activity && activity.phase === "done") activity = null;
    // 「处理结果」同样是本轮的显式处置：用户为本轮修复会话选择「保留」后，
    // 面板的「清理」不再代表其意图（它会按本轮冻结的动作删除 / 归档该会话）。
    // 只在这个组合下写幂等标记：显式 keep（archive / delete 会让 sessions.fix 置空，
    // 面板入口本就失效）、本轮确实开启自动清理、且会话已完成（此时弹窗默认 archive，
    // keep 必为用户手选）。未带 fix 键的局部调用只处理了若干 issue，不算整轮已处理。
    const runFixSession = initial.state.sessions.fix;
    const runFixConversationId = String(runFixSession?.conversationId || "");
    const runKeptByDialog =
      Boolean(runFixConversationId) &&
      runFixSession?.autoCleanup === true &&
      runFixSession.status === "done" &&
      sessionActions.fix === "keep" &&
      String(sessions.fix?.conversationId || "") === runFixConversationId;
    const nextState = {
      ...latest.state,
      issues,
      conversationLog: removeConversationsFromLog(latest.state.conversationLog, cleanedIds),
      sessions,
      // 本轮已被显式处理：写入幂等标记，面板不再显示会按冻结动作重放的「清理」入口。
      // 未命中时保持原标记不动，避免影响其它轮次。
      ...(runKeptByDialog
        ? { cleanupRun: { fixConversationId: runFixConversationId, action: "keep", at: nowMs() } }
        : {}),
    };
    store.set({
      state: nextState,
      selected: [],
      dialog: null,
      activity,
    });
    if (cleanupError) {
      setToast("error", t("fx.toast.cleanupFailed", { error: cleanupError }));
    } else {
      setToast(
        "success",
        t("fx.toast.cleanupDone", { issues: selectedSet.size, sessions: cleanedIds.size }),
      );
    }
    await saveState({ projectId: token.directoryId, state: nextState });
  }

  // 「归档全部 / 删除全部」：清理弹窗内的直达入口，不依赖逐项勾选与选择。
  // issue 目标为全部未归档条目，会话目标为弹窗列出的全部审查 / 修复 / 复审会话，
  // 两者使用同一动作；其余校验（运行中会话、历史会话风险确认）与「确认处理」完全一致。
  async function confirmCleanupAll(action) {
    const snapshot = store.get();
    const dialog = snapshot.dialog;
    if (!dialog || dialog.type !== "cleanup") return;
    const issueIds = snapshot.state.issues
      .filter((issue) => issue.status !== ISSUE_STATUS.archived)
      .map((issue) => issue.id);
    if (!issueIds.length) {
      setToast("info", t("fx.cleanup.noIssues"));
      return;
    }
    // 上一次失败的提示先清掉，避免用户确认后仍看到旧错误。
    // 基于最新快照写回：弹窗打开期间用户可能还在调整勾选与会话动作。
    const current = store.get();
    if (current.dialog && current.dialog.type === "cleanup" && current.dialog.error) {
      store.set({ dialog: { ...current.dialog, error: "" } });
    }
    const sessionAction = action === "delete" ? "delete" : "archive";
    try {
      await applyCleanup({
        issueIds,
        issueAction: sessionAction,
        // 「全部」要求会话也一并处理：不使用弹窗里逐项的保留 / 归档 / 删除选择。
        sessions: { review: sessionAction, fix: sessionAction, verify: sessionAction },
        riskAcknowledged: dialog.riskAcknowledged === true,
      });
    } catch (error) {
      // 与 confirmDialog 一致：弹窗仍打开时把失败原因留在弹窗内，便于用户调整后重试。
      const message = String(error?.message || error);
      const current = store.get().dialog;
      if (current && current.type === "cleanup") {
        store.set({ dialog: { ...current, error: message } });
      }
      setToast("error", message);
    }
  }

  async function archiveIssue(issueId) {
    const snapshot = store.get();
    const issues = snapshot.state.issues.map((issue) =>
      issue.id === issueId ? archiveIssueRecord(issue) : issue,
    );
    const nextState = { ...snapshot.state, issues };
    store.set({ state: nextState, selected: snapshot.selected.filter((id) => id !== issueId) });
    setToast("info", t("fx.toast.archived", { count: 1 }));
    await saveState({ projectId: snapshot.project?.directoryId, state: nextState });
  }

  async function restoreIssue(issueId) {
    const snapshot = store.get();
    const issues = snapshot.state.issues.map((issue) =>
      issue.id === issueId ? restoreIssueRecord(issue) : issue,
    );
    const nextState = { ...snapshot.state, issues };
    store.set({ state: nextState });
    setToast("info", t("fx.toast.restored"));
    await saveState({ projectId: snapshot.project?.directoryId, state: nextState });
  }

  // 删除主入口：单条删除与批量删除共用同一套过滤与持久化逻辑。
  async function applyDelete(issueIds) {
    const snapshot = store.get();
    const removed = removeIssues(snapshot.state.issues, issueIds);
    if (!removed.removed) {
      store.set({ dialog: null });
      return;
    }
    const target = new Set((Array.isArray(issueIds) ? issueIds : []).map(String));
    const fixSession = snapshot.state.sessions.fix;
    const nextFixSession = recordDeletedIssueClaims(
      fixSession,
      snapshot.state.issues,
      Array.from(target),
    );
    const sessions =
      nextFixSession === fixSession
        ? snapshot.state.sessions
        : { ...snapshot.state.sessions, fix: nextFixSession };
    const nextState = { ...snapshot.state, issues: removed.issues, sessions };
    store.set({
      state: nextState,
      selected: snapshot.selected.filter((id) => !target.has(id)),
      dialog: null,
    });
    setToast("info", t("fx.toast.deleted", { count: removed.removed }));
    await saveState({ projectId: snapshot.project?.directoryId, state: nextState });
  }

  // 删除单条修复记录：只移除历史条目，不改动 issue 与 issue 上的修复结论。
  async function removeFixHistoryEntry(historyId) {
    const token = captureProject();
    const snapshot = store.get();
    const projectId = snapshot.project?.directoryId;
    if (!projectId || !historyId) return false;
    const nextState = {
      ...snapshot.state,
      fixHistory: removeFixHistory(snapshot.state.fixHistory, historyId),
    };
    store.set({ state: nextState });
    await saveState({ projectId, state: nextState, lifecycle: token?.stopEpoch });
    setToast("info", t("fx.history.removed"));
    return true;
  }

  // 清空全部修复记录：同样只影响「修复记录」页面，issue 列表保持原样。
  async function clearFixHistoryEntries() {
    const token = captureProject();
    const snapshot = store.get();
    const projectId = snapshot.project?.directoryId;
    if (!projectId) return false;
    if (!(Array.isArray(snapshot.state.fixHistory) && snapshot.state.fixHistory.length)) return true;
    const nextState = { ...snapshot.state, fixHistory: [] };
    store.set({ state: nextState });
    await saveState({ projectId, state: nextState, lifecycle: token?.stopEpoch });
    setToast("info", t("fx.history.cleared"));
    return true;
  }

  async function deleteIssue(issueId) {
    await applyDelete([issueId]);
  }

  // 列表批量删除：只针对当前选中项，先弹确认框，避免误删。
  function deleteSelectedIssues() {
    const snapshot = store.get();
    const ids = snapshot.selected.filter((id) => snapshot.state.issues.some((issue) => issue.id === id));
    if (!ids.length) {
      setToast("error", t("fx.toast.noSelection"));
      return;
    }
    store.set({ dialog: { type: "delete", issueIds: ids, error: "" } });
  }

  async function openIssueLocation(issue) {
    const parsed = parseLocation(issue.location);
    if (!parsed.file) {
      setToast("error", t("fx.issues.unlocated"));
      return;
    }
    // issue 位置来自 AI 输出，只能打开当前项目内的文件；绝对路径同样走边界校验。
    const resolved = resolveIssueFilePath(store.get().project, parsed.file);
    if (!resolved) {
      setToast("error", t("fx.issues.outsideProject"));
      return;
    }
    const params = { filePath: resolved.filePath };
    if (resolved.sshWorkspacePath) {
      params.sshWorkspacePath = resolved.sshWorkspacePath;
      params.sshWorkspaceRoot = resolved.sshWorkspaceRoot;
    }
    if (resolved.sshWorkspaceId) params.sshWorkspaceId = resolved.sshWorkspaceId;
    if (parsed.line > 0) params.focusLine = parsed.line;
    const result = await runWrite("panels.openFile", params);
    if (!result.ok) {
      setToast("error", t("fx.issues.openFailed", { error: result.error || "panels.openFile failed" }));
    }
  }

  async function openConversation(conversationId) {
    const result = await runWrite("conversations.activate", { conversationId });
    if (!result.ok) setToast("error", result.error || "conversations.activate failed");
  }

  // 关闭 error / detached 修复卡片时，用户是在明确放弃这次跟踪：
  // 已确认结束的终态错误只需隐藏卡片；超时 / 未知错误与停止跟踪的会话仍占用
  // issue claim（issueIds / queue），必须同时释放，否则 hasFixConflict 会永久拒绝同一批 issue。
  function shouldReleaseFixLock(session) {
    if (!session) return false;
    if (session.status === "detached") return true;
    return session.status === "error" && isSessionPossiblyRunning(session, null);
  }

  function releaseFixSession(session) {
    const allIssueIds = Array.from(
      new Set(
        [
          ...(Array.isArray(session.allIssueIds) ? session.allIssueIds : []),
          ...(Array.isArray(session.issueIds) ? session.issueIds : []),
          ...(Array.isArray(session.queue) ? session.queue : []),
        ]
          .map(String)
          .filter(Boolean),
      ),
    );
    return {
      ...session,
      status: "dismissed",
      issueIds: [],
      queue: [],
      allIssueIds,
      activityDismissed: true,
    };
  }

  async function dismissActivity() {
    const snapshot = store.get();
    // 关闭卡片会写回会话终态并可能触发复审收尾暂存：入口冻结代次，停止后不再落盘。
    const guard = captureProject();
    if (!guard || !isProjectCurrent(guard)) return;
    const activity = snapshot.activity;
    if (!activity) return;
    // 记录被关闭的会话：跨项目监控面板按同一会话移除对应条目，避免主面板已关闭
    // 但监控面板还挂着一条已完成记录。
    store.set({
      dismissedActivity: {
        conversationId: activity.conversationId,
        kind: activity.kind,
        at: nowMs(),
      },
    });
    if (activity.phase === "done" || activity.phase === "dismissed") {
      store.set({ activity: null });
      return;
    }
    // error / detached 卡片会在重开工作台时由 buildActivityFromState 重建：
    // 必须把「已关闭」写入会话状态并持久化，否则用户点关闭看起来无效。
    if (activity.phase === "error" || activity.phase === "detached") {
      const sessionKey = sessionKeyOf(activity.kind);
      const session = snapshot.state.sessions[sessionKey];
      if (session && session.conversationId === activity.conversationId) {
        // 终态错误也可能残留 fixing（旧数据或异常中断），关闭时统一释放。
        const issues =
          sessionKey === "fix"
            ? restoreFixingIssues(snapshot.state.issues, activity.conversationId)
            : snapshot.state.issues;
        const nextSession =
          sessionKey === "fix" && shouldReleaseFixLock(session)
            ? releaseFixSession(session)
            : { ...session, activityDismissed: true };
        const state = {
          ...snapshot.state,
          issues,
          sessions: {
            ...snapshot.state.sessions,
            [sessionKey]: nextSession,
          },
        };
        // 报错 / 停止跟踪后通常已无令牌；这里兜底取消，避免残留轮询把结果写回已关闭的卡片。
        const token = tracking.get(sessionKey);
        if (token && token.conversationId === activity.conversationId) cancelToken(token);
        store.set({ state, activity: null });
        await saveState({
          projectId: snapshot.project?.directoryId,
          state,
          lifecycle: guard.stopEpoch,
        });
        return;
      }
      store.set({ activity: null });
      return;
    }
    const token = tracking.get(activity.kind);
    if (token && token.conversationId === activity.conversationId) cancelToken(token);
    const sessionKey = sessionKeyOf(activity.kind);
    const session = snapshot.state.sessions[sessionKey];
    let state = snapshot.state;
    // 复审是只读的：关闭运行中的复审卡片等于本轮自动化链到此结束，与「停止跟踪」一致，
    // 落盘后补一次收尾暂存；修复卡片不暂存——宿主会话仍可能在写工作区。
    let stageVerifySession = null;
    if (session && session.conversationId === activity.conversationId && session.status === "running") {
      // 关闭运行中的修复卡片等于放弃本次跟踪：先释放修复中状态，避免 issue 永久停在修复中。
      const issues =
        sessionKey === "fix"
          ? restoreFixingIssues(snapshot.state.issues, activity.conversationId)
          : snapshot.state.issues;
      state = {
        ...snapshot.state,
        issues,
        // 关闭运行中的修复卡片等于放弃本次跟踪：记录同步写「已停止」。
        ...(sessionKey === "fix"
          ? { fixHistory: finalizeFixHistory(snapshot.state.fixHistory, session, "stopped") }
          : {}),
        sessions: {
          ...snapshot.state.sessions,
          [sessionKey]: { ...session, status: "dismissed", lastError: "" },
        },
      };
      if (sessionKey === "verify") stageVerifySession = state.sessions.verify;
    }
    store.set({ state, activity: null });
    await saveState({
      projectId: snapshot.project?.directoryId,
      state,
      lifecycle: guard.stopEpoch,
    });
    if (!isProjectCurrent(guard)) return;
    if (stageVerifySession) await stageAfterVerify(stageVerifySession);
  }

  // 已暂存 / 工作区模式：点审查直接开跑，不再弹范围选择框。
  // 等待 Git 读取与会话创建期间用一个本地标记挡住重复点击。
  let directReviewPending = false;
  async function startReviewWithMode(mode) {
    // 已经开始时静默返回会让用户误以为没点中：给一次加载反馈。
    if (directReviewPending) {
      setToast("info", t("fx.review.loading"));
      return;
    }
    const snapshot = store.get();
    if (!snapshot.project?.path) {
      setToast("error", t("fx.toast.noProject"));
      return;
    }
    const reviewing = ["waiting", "streaming"].includes(snapshot.activity?.phase);
    if (snapshot.activity?.kind === "review" && reviewing) {
      setToast("error", t("fx.toast.reviewBusy"));
      return;
    }
    const directoryId = snapshot.project.directoryId || "";
    directReviewPending = true;
    // 立即给出反馈，覆盖 Git 读取与会话创建全程，避免界面静默。
    setToast("info", t("fx.review.loading"));
    try {
      // 直达模式没有可复核的变更列表：每次进入都重新读取 Git 状态，
      // 否则面板常开期间新暂存 / 新修改的文件不会进入本次审查范围。
      // loadGit 内部按序号丢弃过期结果，重复点击由 directReviewPending 挡住。
      await loadGit();
      const current = store.get();
      if ((current.project?.directoryId || "") !== directoryId) {
        setToast("error", t("fx.error.projectSwitched"));
        return;
      }
      const git = current.git;
      // Git 不可用时不能按「没有变更」静默取消：先给出真实原因，再回退到范围选择弹窗，
      // 用户可以刷新重试、改选其它范围，或直接审查当前代码。
      // 降级一律复用本次已读取的 Git 结果：避免二次 loadGit 浪费一次 IPC 往返，
      // 也防止其失败把弹窗刚展示的正确状态覆盖成错误视图。
      if (git.error) {
        setToast("error", t("fx.toast.reviewFailed", { error: git.error }));
        openReviewScopeDialog({ reuseGit: true });
        return;
      }
      if (git.status?.isRepo === false) {
        setToast("error", t("fx.toast.reviewFailed", { error: t("fx.review.notRepo") }));
        openReviewScopeDialog({ reuseGit: true });
        return;
      }
      if (!git.status) {
        setToast("error", t("fx.toast.reviewFailed", { error: t("fx.toast.reviewGitUnreadable") }));
        openReviewScopeDialog({ reuseGit: true });
        return;
      }
      const files = git.status.files || [];
      const prefix = mode === "staged" ? "staged" : "unstaged";
      const pick = mode === "staged" ? isStagedFile : isUnstagedFile;
      const keys = files.filter(pick).map((file) => `${prefix}:${file.path}`);
      if (!keys.length) {
        // 该模式下没有可审查的变更：不能静默把范围扩大到「当前全部代码」，
        // 否则与设置语义不符，还可能在大项目上触发一次高成本的全量审查。
        // 与 Git 不可用 / 清单截断等降级路径保持一致：先说明原因，再打开范围选择弹窗，
        // 由用户明确选择本次审查范围；复用本次已读取的 Git 结果，不重复 loadGit。
        setToast("info", t("fx.toast.reviewNoChangesInMode"));
        openReviewScopeDialog({ reuseGit: true });
        return;
      }
      // 清单被截断时范围可能不完整：不静默开跑，改为打开范围选择（弹窗内已有截断警告条）。
      if (git.status?.statusLimitHit) {
        setToast("info", t("fx.toast.reviewScopeTruncated"));
        openReviewScopeDialog({ reuseGit: true });
        return;
      }
      await startReview({
        type: "review",
        directoryId,
        staged: mode === "staged" ? keys : [],
        unstaged: mode === "unstaged" ? keys : [],
        commits: [],
        note: "",
      });
    } catch (error) {
      setToast("error", String(error?.message || error));
    } finally {
      directReviewPending = false;
    }
  }

  // 范围选择弹窗本身：默认入口与直接审查的降级路径共用，不按设置再次派发。
  // reuseGit=true 时复用调用方刚读取的 Git 结果（直接审查的降级路径），跳过二次 loadGit。
  function openReviewScopeDialog(options = {}) {
    // 与宿主 /review 面板一致：每次打开都重新读取 Git 状态，并且初始不勾选任何变更。
    // 同时允许自动补一次提交记录，打开弹窗即可直接看到提交列表。
    commitAutoTried = false;
    store.set({
      dialog: {
        type: "review",
        directoryId: store.get().project?.directoryId || "",
        staged: [],
        unstaged: [],
        commits: [],
        note: "",
        loading: !options.reuseGit,
        error: "",
      },
    });
    if (options.reuseGit) {
      // 复用路径不重跑 loadGit：沙箱档的提交列表仍需命令通道自动补一次
      //（完全权限档 commits 已有值，autoLoadCommits 会直接跳过）。
      void autoLoadCommits({ directoryId: store.get().project?.directoryId || "", epoch: projectEpoch });
    } else {
      // loadGit 完成后由 syncReviewDialog 回填勾选项与加载态。
      void loadGit();
    }
  }

  function openReviewDialog() {
    // 审查方式为已暂存 / 工作区时直接开始审查，不打开范围选择弹窗。
    const reviewMode = normalizeReviewMode(store.get().settings?.reviewMode);
    if (reviewMode !== DEFAULT_REVIEW_MODE) {
      void startReviewWithMode(reviewMode);
      return;
    }
    openReviewScopeDialog();
  }

  function openFixDialog(issueIds, options = {}) {
    const snapshot = store.get();
    const ids = Array.isArray(issueIds) && issueIds.length ? issueIds : snapshot.selected;
    if (!ids.length) {
      setToast("error", t("fx.toast.noSelection"));
      return false;
    }
    // 归档项可以勾选用于批量删除，但不能进入修复；已修复与已确认不存在的条目同理。
    // 这里与 startFix 一样过滤掉，确保弹窗展示的条目与实际修复范围一致。
    const issues = snapshot.state.issues.filter(
      (issue) => ids.includes(issue.id) && isFixSelectable(issue),
    );
    if (!issues.length) {
      setToast("error", t("fx.toast.noSelection"));
      return false;
    }
    if (hasFixConflict(issues.map((issue) => issue.id))) {
      setToast("error", t("fx.toast.fixConflict"));
      return false;
    }
    store.set({
      dialog: {
        type: "fix",
        issueIds: issues.map((issue) => issue.id),
        error: "",
        notice: String(options.notice || ""),
        // 来自自动修复的确认框：用户点开始后记住这次确认。
        autoFixOptIn: options.autoFixOptIn === true,
      },
    });
    return true;
  }

  // 自动修复被复审 / 修复互斥拒绝时保留本轮范围：toast 会消失，列表入口必须能重新打开。
  function holdPendingAutoFix(issueIds, notice) {
    const ids = Array.from(
      new Set((Array.isArray(issueIds) ? issueIds : []).map(String).filter(Boolean)),
    );
    if (!ids.length) return;
    store.set({ pendingAutoFix: { issueIds: ids, notice: String(notice || "") } });
  }

  // 审查完成时若用户正在使用其它弹窗，自动修复范围暂存在 pendingAutoFix，由列表入口重新打开确认框。
  function openPendingAutoFix() {
    const snapshot = store.get();
    const pending = snapshot.pendingAutoFix;
    if (!pending) return false;
    // 开关已关闭或轮次已过期：入口不应再可执行，直接收起。
    if (!resolveAutoFixRound(snapshot.state, snapshot).enabled) {
      store.set({ pendingAutoFix: null });
      return false;
    }
    if (snapshot.dialog) return false;
    // 复审仍在进行时先不打开无法执行的确认框，保留入口等待其结束。
    if (isSessionUnsettled(snapshot.state.sessions.verify, snapshot.activity)) {
      setToast("info", t("fx.toast.autoFixDeferred", { count: pending.issueIds.length }));
      return false;
    }
    const opened = openFixDialog(pending.issueIds, {
      notice: pending.notice,
      autoFixOptIn: true,
    });
    if (opened) {
      store.set({ pendingAutoFix: null });
      return true;
    }
    // 打开失败：目标全部失效时清空入口；修复冲突等临时原因保留，冲突解除后可重试。
    const latest = store.get();
    const stillFixable = pending.issueIds.some((id) =>
      latest.state.issues.some((issue) => issue.id === id && isFixSelectable(issue)),
    );
    if (!stillFixable) store.set({ pendingAutoFix: null });
    return false;
  }

  // 本轮自动派发是否已被用户在确认框中放弃：取消 / 关闭确认框都会写入该时刻。
  // 只阻止自动派发，不清空 autoFixIds —— 列表入口仍可重新打开确认框手动确认。
  function isAutoFixRoundDeclined(review) {
    return Number(review?.autoFixDeclinedAt) > 0;
  }

  // 写拒绝标记：0 表示撤销（用户重新确认本轮，或新一轮审查覆盖了范围）。
  // 先更新内存再落盘，保证同一渲染周期内不会再自动派发。
  async function writeAutoFixDeclinedAt(guard, at) {
    const snapshot = store.get();
    const review = snapshot.state.sessions.review;
    if (!review) return;
    const nextAt = Math.max(0, Number(at) || 0);
    if ((Number(review.autoFixDeclinedAt) || 0) === nextAt) return;
    const projectGuard = guard || captureProject();
    if (!projectGuard || !isProjectCurrent(projectGuard)) return;
    const nextState = {
      ...snapshot.state,
      sessions: {
        ...snapshot.state.sessions,
        review: { ...review, autoFixDeclinedAt: nextAt },
      },
    };
    store.set({ state: nextState });
    await saveState({
      projectId: projectGuard.directoryId,
      state: nextState,
      lifecycle: projectGuard.stopEpoch,
    });
  }

  // 本轮审查在启动时冻结的自动修复开关：true / false 为冻结值，null 表示旧数据未记录。
  function readRoundAutoFixFlag(review) {
    if (!review) return false;
    return typeof review.autoFixEnabled === "boolean" ? review.autoFixEnabled : null;
  }

  // 收尾派发：冻结值优先；旧数据没有标记时回退当前设置，保持升级前的派发口径。
  function shouldAutoFixRound(review, settings) {
    const flag = readRoundAutoFixFlag(review);
    return flag === null ? Boolean(settings?.autoFixAfterReview) : flag;
  }

  // 本轮修复在启动时冻结的自动复审开关：true / false 为冻结值，null 表示旧数据未记录。
  function readRoundVerifyFlag(fixSession) {
    return typeof fixSession?.verifyEnabled === "boolean" ? fixSession.verifyEnabled : null;
  }

  // 修复收尾与后台补做共用同一口径：冻结值优先，旧数据没有标记时回退当前设置。
  function shouldVerifyRound(fixSession, settings) {
    const flag = readRoundVerifyFlag(fixSession);
    return flag === null ? Boolean(settings?.verifyAfterFix) : flag;
  }

  // 恢复入口 / 后台补做：关闭开关立即生效；旧数据还要求当前设置可信且开启。
  function canRecoverAutoFixRound(review, snapshot) {
    if (!review || review.status !== "done") return false;
    if (readRoundAutoFixFlag(review) === false) return false;
    if (snapshot?.settingsLoadFailed === true) return false;
    return snapshot?.settings?.autoFixAfterReview === true;
  }

  // 时效基准：新数据用审查收尾时刻；旧数据回退最后更新 / 启动时间。
  function resolveAutoFixRoundAt(review) {
    return (
      Number(review?.autoFixReadyAt) ||
      Number(review?.lastUpdateAt) ||
      Number(review?.startedAt) ||
      0
    );
  }

  function isAutoFixRoundExpired(review, now = nowMs()) {
    const at = resolveAutoFixRoundAt(review);
    return !at || now - at > REVIEW_AUTOFIX_RECOVER_MS;
  }

  // 列表入口与后台补做的唯一判定：开关（冻结值优先）+ 当前开关 + 24 小时窗口。
  function resolveAutoFixRound(state, snapshot) {
    const review = state?.sessions?.review;
    if (!canRecoverAutoFixRound(review, snapshot)) return { enabled: false, targets: [] };
    if (isAutoFixRoundExpired(review)) return { enabled: false, targets: [] };
    return { enabled: true, targets: resolvePendingAutoFixTargets(state) };
  }

  // 本轮待自动修复目标：优先使用审查收尾时记录的范围；旧数据没有记录（null）时，
  // 按本轮审查来源反推从未启动过修复的 open 条目，用于升级后补做与恢复列表入口。
  function resolvePendingAutoFixTargets(state) {
    const review = state?.sessions?.review;
    if (!review || review.status !== "done") return [];
    const issues = Array.isArray(state.issues) ? state.issues : [];
    const openIds = new Set(
      issues.filter((issue) => issue.status === ISSUE_STATUS.open).map((issue) => issue.id),
    );
    const recorded = Array.isArray(review.autoFixIds) ? review.autoFixIds : null;
    if (recorded) return recorded.filter((id) => openIds.has(id));
    return issues
      .filter(
        (issue) =>
          openIds.has(issue.id) &&
          !issue.fix?.conversationId &&
          String(issue.source?.conversationId || "") === String(review.conversationId || ""),
      )
      .map((issue) => issue.id);
  }

  // 切回项目时恢复列表入口：自动修复已派发、或手动修复已消费本轮范围时会被清空，
  // 未被派发（未确认 / 互斥 / 设置读取失败）的轮次仍可从 issue 列表手动开始。
  // 恢复入口与后台补做共用 resolveAutoFixRound：关闭开关或超出 24 小时窗口都不再出现。
  // snapshot 默认读当前 store；调用方在 store.set 之前求值，settings 已是本次加载后的值。
  function restorePendingAutoFix(state, snapshot = store.get()) {
    const round = resolveAutoFixRound(state, snapshot);
    if (!round.targets.length) return null;
    return { issueIds: round.targets, notice: t("fx.toast.autoFixConfirm") };
  }

  // 自动派发在途：会话已创建但 sessions.fix 尚未落盘的窗口由共享标记覆盖。
  // 超过租约按陈旧标记处理：崩溃 / 被项目切换 fence 的引擎不会让接管方永久 busy。
  function isAutoFixDispatchInFlight(review, now = nowMs()) {
    const at = Number(review?.autoFixDispatchingAt) || 0;
    return at > 0 && Math.abs(now - at) < AUTO_FIX_DISPATCH_LEASE_MS;
  }

  // 创建修复会话前落盘派发意图：接管该项目的引擎读盘后据此按 busy 延后重试。
  // 返回时间戳；0 表示本轮不是自动派发 / 范围已不匹配；null 表示标记未能落盘。
  async function beginAutoFixDispatch(guard, reviewId, targetIds) {
    const snapshot = store.get();
    const review = snapshot.state.sessions.review;
    if (!review || review.status !== "done") return 0;
    if (String(review.conversationId || "") !== String(reviewId || "")) return 0;
    const pending = new Set(Array.isArray(review.autoFixIds) ? review.autoFixIds.map(String) : []);
    if (!pending.size || !targetIds.some((id) => pending.has(String(id)))) return 0;
    const at = nowMs();
    const nextState = {
      ...snapshot.state,
      sessions: {
        ...snapshot.state.sessions,
        review: { ...review, autoFixDispatchingAt: at },
      },
    };
    store.set({ state: nextState });
    const saved = await saveState({
      projectId: guard.directoryId,
      state: nextState,
      lifecycle: guard.stopEpoch,
    });
    if (saved?.ok === true) return at;
    // 落盘失败 / 已被接管：磁盘上没有标记，接管方无法识别，不能再创建会话。
    // 只回滚本次写入的内存标记，不覆盖等待期间可能发生的其它更新。
    const latest = store.get();
    const latestReview = latest.state.sessions.review;
    if (latestReview && Number(latestReview.autoFixDispatchingAt) === at) {
      store.set({
        state: {
          ...latest.state,
          sessions: {
            ...latest.state.sessions,
            review: { ...latestReview, autoFixDispatchingAt: 0 },
          },
        },
      });
    }
    return null;
  }

  // 清除派发中标记：只在仍是同一轮、同一时间戳时写入，避免旧引擎的收尾
  // 清掉接管方刚写入的新标记。项目已切换时不动盘：标记随租约自然过期。
  async function clearAutoFixDispatch(guard, at) {
    if (!guard || !isProjectCurrent(guard)) return;
    const snapshot = store.get();
    const review = snapshot.state.sessions.review;
    if (!review || Number(review.autoFixDispatchingAt) !== Number(at)) return;
    const nextState = {
      ...snapshot.state,
      sessions: {
        ...snapshot.state.sessions,
        review: { ...review, autoFixDispatchingAt: 0 },
      },
    };
    store.set({ state: nextState });
    await saveState({
      projectId: guard.directoryId,
      state: nextState,
      lifecycle: guard.stopEpoch,
    });
  }

  // 本轮待自动修复范围已派发或目标已失效：清空记录，重载 / 切回项目后不会重复启动。
  // expectedReviewId 用于确认仍是发起派发的那一轮审查：等待期间用户可能开始了新审查，
  // 不能把新一轮的范围当成已处理清空。
  async function clearReviewAutoFixIds(guard, expectedReviewId) {
    const snapshot = store.get();
    const review = snapshot.state.sessions.review;
    if (!review || !Array.isArray(review.autoFixIds) || !review.autoFixIds.length) return;
    if (expectedReviewId && String(review.conversationId) !== String(expectedReviewId)) return;
    const projectGuard = guard || captureProject();
    if (!projectGuard || !isProjectCurrent(projectGuard)) return;
    const nextState = {
      ...snapshot.state,
      sessions: {
        ...snapshot.state.sessions,
        review: { ...review, autoFixIds: [], autoFixReadyAt: 0, autoFixDeclinedAt: 0, autoFixDispatchingAt: 0 },
      },
    };
    store.set({ state: nextState });
    await saveState({
      projectId: projectGuard.directoryId,
      state: nextState,
      lifecycle: projectGuard.stopEpoch,
    });
  }

  // 审查完成后的自动修复补做：后台引擎接管 / 重开工作台时，审查收尾可能因项目切换、
  // 设置未就绪或互斥没有启动修复。只有用户已确认自动修复（autoFixOptIn）才继续自动执行；
  // 未确认时范围保留，由前台 setProject 恢复列表入口，等待用户明确确认。
  async function resumePendingAutoFix() {
    if (pendingAutoFixRunning) return "running";
    pendingAutoFixRunning = true;
    const seq = ++pendingAutoFixSeq;
    let guard = null;
    let review = null;
    let targets = [];
    let started = false;
    try {
      const snapshot = store.get();
      if (
        snapshot.status !== "ready" ||
        snapshot.stateUnavailable === true ||
        snapshot.settingsLoadFailed === true
      ) {
        return "deferred";
      }
      if (!hasConfirmedAutoFix(snapshot.settings)) return "empty";
      // 开关（冻结值 + 当前设置）、范围与时效由同一判定给出，口径与列表入口一致。
      // 旧数据（没有 autoFixIds 记录）同样受 24 小时窗口限制，不再把历史 open 条目当成待自动修复。
      const round = resolveAutoFixRound(snapshot.state, snapshot);
      if (!round.enabled) return "empty";
      review = snapshot.state.sessions.review;
      // 用户在确认框中取消 / 关闭过本轮自动派发：保留范围与列表入口，但不再自动启动。
      if (isAutoFixRoundDeclined(review)) return "empty";
      // 另一引擎已落盘派发意图、会话尚未创建完成：此时读到的 sessions.fix 仍是
      // 上一轮，必须按 busy 延后重试，否则会为同一批 issue 再建一条修复会话。
      if (isAutoFixDispatchInFlight(review)) {
        scheduleResumePendingAutoFix(AUTO_FIX_DISPATCH_RETRY_MS);
        return "busy";
      }
      // 修复 / 复审仍在进行时不能插入新一轮修复；启动窗口内同样等待下一次接管。
      if (isSessionUnsettled(snapshot.state.sessions.fix, snapshot.activity)) return "busy";
      if (isSessionUnsettled(snapshot.state.sessions.verify, snapshot.activity)) return "busy";
      // 复审已占位、会话尚未写入：此窗口内启动修复会与复审启动并发，
      // 复审判据可能建立在半成品代码上。
      if (starting.has("fix") || starting.has("verify") || tracking.has("fix")) return "busy";
      guard = captureProject();
      if (!guard || !isProjectCurrent(guard)) return "deferred";
      targets = round.targets;
      if (!targets.length) {
        await clearReviewAutoFixIds(guard, review.conversationId);
        return "empty";
      }
      started = await startFix(targets, { auto: true });
      if (started) {
        await clearReviewAutoFixIds(guard, review.conversationId);
        return "started";
      }
      // 启动被互斥拒绝：保留范围并恢复列表入口，冲突解除后可再试。
      if (!isProjectCurrent(guard)) return "deferred";
      holdPendingAutoFix(targets, t("fx.toast.autoFixConfirm"));
      return "deferred";
    } catch (error) {
      // resume 由 void 调用（setProject / mount）：startFix 会在目标失效、项目切换、
      // 会话创建失败时抛出，这里必须收口，否则会形成未处理的 Promise 拒绝，
      // 自动修复既不启动，面板也拿不到任何失败原因。
      if (started) return "started";
      if (!guard || !isProjectCurrent(guard)) return "deferred";
      const message = String(error?.message || error);
      const latest = store.get();
      const stillFixable = targets.filter((id) =>
        latest.state.issues.some((issue) => issue.id === id && isFixSelectable(issue)),
      );
      if (targets.length && !stillFixable.length) {
        // 目标在启动前已全部失效（归档 / 删除 / 已修复）：清掉本轮记录，避免每次接管重复失败。
        store.set({ pendingAutoFix: null });
        await clearReviewAutoFixIds(guard, review?.conversationId);
        return "empty";
      }
      if (stillFixable.length) holdPendingAutoFix(stillFixable, message);
      setToast("error", message);
      return "error";
    } finally {
      if (seq === pendingAutoFixSeq) pendingAutoFixRunning = false;
    }
  }

  // 修复 / 复审结束事件：本轮审查的自动修复范围可能因互斥没有派发，这里补一次。
  // 0ms 定时器把补做推到当前 async 任务之后（track 的 finally 会先移除 token），
  // 避免 resume 命中 tracking.has("fix") 把自己判成 busy。
  function scheduleResumePendingAutoFix(delayMs = 0) {
    if (mounted === 0 || pendingAutoFixKicker) return;
    const guard = captureProject();
    if (!guard) return;
    const seq = pendingAutoFixKickSeq;
    pendingAutoFixKicker = setTimeout(() => {
      pendingAutoFixKicker = 0;
      if (seq !== pendingAutoFixKickSeq) return;
      if (mounted === 0 || !isProjectCurrent(guard)) return;
      // startFix 可能因目标全部失效 / 创建会话失败抛错：resume 内部已收口，
      // 这里再兜一层，避免任何实现回退产生未处理的 Promise 拒绝。
      void resumePendingAutoFix().catch(() => {});
    }, Math.max(0, Number(delayMs) || 0));
  }

  // 切项目 / 卸载时作废旧项目安排的补做：新项目只处理自己的范围。
  function cancelResumePendingAutoFix() {
    if (pendingAutoFixKicker) {
      clearTimeout(pendingAutoFixKicker);
      pendingAutoFixKicker = 0;
    }
    pendingAutoFixKickSeq += 1;
  }

  function openCleanupDialog() {
    const snapshot = store.get();
    const fixedIds = snapshot.state.issues
      // 复审待确认的条目默认不选中，避免一键清理把未验证的结论归档或删除。
      // 「不存在」条目同样默认不选中：自动清理已保留它们，手动处理也必须显式勾选。
      .filter(
        (issue) => issue.status === ISSUE_STATUS.fixed && issue.verify?.status !== "uncertain",
      )
      .map((issue) => issue.id);
    const sessions = snapshot.state.sessions;
    // 运行中或跟踪超时后可能仍在运行的会话不能清理：默认保持，避免用户确认后才被引擎拒绝。
    // 没有当前 session 的历史台账会话不在跟踪中，默认归档（可恢复）。
    const defaultAction = (session) =>
      session &&
      (session.status === "dismissed" || isSessionPossiblyRunning(session, snapshot.activity))
        ? "keep"
        : "archive";
    store.set({
      dialog: {
        type: "cleanup",
        issueIds: fixedIds,
        issueAction: "archive",
        error: "",
        riskAcknowledged: false,
        sessions: {
          review: defaultAction(sessions.review),
          fix: defaultAction(sessions.fix),
          verify: defaultAction(sessions.verify),
        },
      },
    });
  }

  function openSettingsDialog() {
    const snapshot = store.get();
    const globalSettings = snapshot.settingsGlobal || snapshot.settings || DEFAULT_SETTINGS;
    const settings = snapshot.settings || DEFAULT_SETTINGS;
    const override = snapshot.settingsOverride || null;
    // 已有独立执行设置的项目直接落在「仅当前项目」；其余项目从全局默认起步。
    const scope = override ? "project" : "global";
    const globalApiProfile = normalizeApiProfile(globalSettings.apiProfile);
    const globalModel = normalizeModel(globalSettings.model);
    const globalParallelLimit = normalizeParallelLimit(globalSettings.parallelLimit);
    // null 表示该项目没有覆盖这个字段：表单先展示全局值，保存时才决定是否写入覆盖。
    const projectApiProfile = hasExecutionOverride(override, "apiProfile")
      ? normalizeApiProfile(override.apiProfile)
      : null;
    const projectModel = hasExecutionOverride(override, "model")
      ? normalizeModel(override.model)
      : null;
    const projectParallelLimit = hasExecutionOverride(override, "parallelLimit")
      ? normalizeParallelLimit(override.parallelLimit)
      : null;
    // 记录弹窗打开时的基线：设置读取失败时内存里是默认值，保存时只提交相对基线改动过的字段，
    // 否则未改动字段会带着默认值写回，静默重置本地存储里用户已保存的配置。
    // 执行字段（API 供应商 / 并行上限）的保存比较按作用域单独进行；基线里的 apiProfile
    // 记录打开时的全局档案名，供档案失效回退时同步清空弹窗与基线。
    const baseline = {
      apiProfile: globalApiProfile,
      autoFixAfterReview: globalSettings.autoFixAfterReview,
      autoCleanupAfterFix: globalSettings.autoCleanupAfterFix,
      autoCleanupAction: globalSettings.autoCleanupAction,
      autoCleanupSessionKinds: normalizeCleanupSessionKinds(globalSettings.autoCleanupSessionKinds),
      verifyAfterFix: globalSettings.verifyAfterFix,
      // 自动暂存默认关闭：旧设置没有该键时按 false 展示与比较。
      autoStageAfterFix: globalSettings.autoStageAfterFix === true,
      // 修复执行胶囊默认显示：旧设置没有该键时按显示处理。
      showMonitor: globalSettings.showMonitor !== false,
      issueSeverities: [...globalSettings.issueSeverities],
      // 审查方式可能尚未写入存储：缺失时按默认值展示与比较。
      reviewMode: normalizeReviewMode(globalSettings.reviewMode),
    };
    store.set({
      dialog: {
        type: "settings",
        error: "",
        // 读取失败标记随弹窗保存：UI 据此提示「当前显示默认值、只写入改动项」。
        loadFailed: Boolean(snapshot.settingsLoadFailed),
        baseline,
        settingsScope: scope,
        projectName: snapshot.project?.name || "",
        // 弹窗所属项目：保存流程中全局写盘是 await，期间切换项目会让项目侧写入
        // （含清除覆盖用的空对象）落到另一个项目，因此把目标目录冻结在打开时。
        directoryId: String(snapshot.project?.directoryId || ""),
        globalApiProfile,
        globalModel,
        globalParallelLimit,
        projectApiProfile,
        projectModel,
        projectParallelLimit,
        // 作用域草稿随弹窗创建清空：只保存本次打开期间用户切走作用域时未提交的表单值。
        scopeDrafts: {},
        hasProjectOverride: Boolean(override),
        // 项目执行覆盖读取失败时生效值已回退全局默认：把原因一并交给弹窗，
        // 由它同时更新生效值说明与告警，避免显示成「本项目尚未设置独立执行参数」。
        overrideUnavailable: Boolean(snapshot.settingsOverrideError),
        overrideError: String(snapshot.settingsOverrideError?.message || ""),
        overrideErrorKey: String(snapshot.settingsOverrideError?.key || ""),
        effectiveApiProfile: normalizeApiProfile(settings.apiProfile),
        effectiveModel: normalizeModel(settings.model),
        effectiveParallelLimit: normalizeParallelLimit(settings.parallelLimit),
        parallelLimit: scope === "project" ? projectParallelLimit ?? globalParallelLimit : globalParallelLimit,
        apiProfile: scope === "project" ? projectApiProfile ?? globalApiProfile : globalApiProfile,
        // 模型跟随执行作用域：项目未覆盖时展示全局值。
        model: scope === "project" ? projectModel ?? globalModel : globalModel,
        apiProfiles: [],
        apiProfilesState: "loading",
        // 模型清单按需读取：展开模型下拉时才向宿主渠道拉取，避免每次打开设置都发网络请求。
        models: [],
        modelsState: "idle",
        modelsProfile: "",
        autoFixAfterReview: baseline.autoFixAfterReview,
        autoCleanupAfterFix: baseline.autoCleanupAfterFix,
        autoCleanupAction: baseline.autoCleanupAction,
        autoCleanupSessionKinds: [...baseline.autoCleanupSessionKinds],
        verifyAfterFix: baseline.verifyAfterFix,
        autoStageAfterFix: baseline.autoStageAfterFix,
        showMonitor: baseline.showMonitor,
        issueSeverities: [...baseline.issueSeverities],
        reviewMode: baseline.reviewMode,
      },
    });
    void loadApiProfilesIntoDialog();
  }

  // 读取宿主 API 档案清单（apiProfiles 域，密钥字段已被宿主剥离）。
  // 非实时域只在打开弹窗时读取一次；读取失败不阻断设置，仅在列表处提示。
  // 保留宿主返回顺序（sort_order + 名称），与全局设置的档案列表一致。
  async function loadApiProfilesIntoDialog() {
    let profiles = [];
    let state = "error";
    try {
      const response = await api.metadata.get(["apiProfiles"]);
      // 域读取成功时 domains.apiProfiles 必为数组（空数组表示确实没有档案）；
      // 值为 null、键缺失或落在 unknown / denied 都说明这次读取不可用，按失败处理，
      // 否则会退化成「宿主没有档案」的误导提示。
      const domain = response?.domains?.apiProfiles;
      if (Array.isArray(domain)) {
        profiles = domain
          .map((item) => ({
            profileName: String(item?.profileName || "").trim(),
            displayName: typeof item?.displayName === "string" ? item.displayName.trim() : "",
            isActive: item?.isActive === true,
            // 档案的主模型：模型下拉里用它说明「跟随供应商默认」会用哪个模型。
            advancedModel: typeof item?.advancedModel === "string" ? item.advancedModel.trim() : "",
          }))
          .filter((item) => item.profileName);
        state = "ready";
      }
    } catch {
      // 读取失败时保持空清单：用户仍可保存其它设置，档案项显示读取失败提示。
    }
    const dialog = store.get().dialog;
    if (!dialog || dialog.type !== "settings") return;
    store.set({ dialog: { ...dialog, apiProfiles: profiles, apiProfilesState: state } });
  }

  // 模型清单对应的供应商：优先表单当前选择；项目作用域下空档案表示「跟随全局设置」，
  // 会话实际发往全局绑定的档案，因此先回落全局档案，全部为空时才用宿主激活档案。
  // 只按激活档案拉清单会列出另一个渠道的模型：用户选中后会话发往全局档案，模型可能不存在。
  function settingsModelProfile(dialog) {
    const selected = normalizeApiProfile(dialog?.apiProfile);
    if (selected) return selected;
    if (dialog?.settingsScope === "project") {
      const bound = normalizeApiProfile(dialog.globalApiProfile);
      if (bound) return bound;
    }
    const profiles = Array.isArray(dialog?.apiProfiles) ? dialog.apiProfiles : [];
    const active = profiles.find((item) => item.isActive);
    return active ? active.profileName : "";
  }

  // 按需读取渠道模型清单（宿主 apiModels 域会带着已保存凭据向服务商请求模型列表）。
  // 同一供应商只读一次；域读取失败或渠道不返回清单时保持提示态，界面允许直接填写模型名。
  async function ensureApiModels() {
    const dialog = store.get().dialog;
    if (!dialog || dialog.type !== "settings") return;
    // 档案清单还没回来时无法确定渠道：等它加载完成后由界面再次触发。
    if (dialog.apiProfilesState === "loading") return;
    const profile = settingsModelProfile(dialog);
    if (!profile) {
      store.set({ dialog: { ...dialog, models: [], modelsState: "noprofile", modelsProfile: "" } });
      return;
    }
    // 同一渠道已有结果或正在读取时不重复请求。
    if (dialog.modelsProfile === profile && (dialog.modelsState === "loading" || dialog.modelsState === "ready")) {
      return;
    }
    store.set({ dialog: { ...store.get().dialog, models: [], modelsState: "loading", modelsProfile: profile } });
    let models = [];
    let state = "error";
    try {
      const response = await api.metadata.get(["apiModels"], { params: { profileName: profile } });
      const domain = response?.domains?.apiModels;
      if (domain && Array.isArray(domain.models)) {
        models = domain.models.map((item) => String(item || "").trim()).filter(Boolean);
        state = "ready";
      } else if (domain && domain.models === null) {
        // models 为 null 表示本次拉取失败（网络、凭据或超时），不是「渠道没有模型」：
        // 与异常同口径提示可手动填写，并允许重试。
        state = "error";
      }
    } catch {
      // 网络或宿主能力异常：保持 error，由界面提示可手动填写。
    }
    const current = store.get().dialog;
    if (!current || current.type !== "settings") return;
    // 读取期间渠道变了：丢弃这次结果，避免把旧渠道的清单挂到新选择上。
    if (settingsModelProfile(current) !== profile) return;
    store.set({ dialog: { ...current, models, modelsState: state, modelsProfile: profile } });
  }

  // 切换 API 供应商：档案与模型属于同一条渠道（与 clearInvalidApiProfile /
  // createConversation 的回退口径一致），换渠道后旧模型一并清空，否则设置里会残留旧渠道
  // 模型，会话能建成但首个回合失败。模型清单随渠道变化，同时清空旧清单并按新渠道读取一次。
  function selectSettingsApiProfile(value) {
    const dialog = store.get().dialog;
    if (!dialog || dialog.type !== "settings") return;
    const apiProfile = normalizeApiProfile(value);
    if (apiProfile === normalizeApiProfile(dialog.apiProfile)) return;
    const scope = dialog.settingsScope === "project" ? "project" : "global";
    // 先写入 apiProfile：ensureApiModels 从 store 读取当前表单来判定渠道。
    // 走 updateDialog：选择档案属于一次新的编辑意图，需同时清除「只重试清除」标记。
    updateDialog({
      apiProfile,
      // 表单模型回到「跟随供应商默认 / 跟随全局设置」：保存时按既有 patch 口径把空模型
      // 写回（项目作用域即删除模型覆盖），不再下发旧渠道的模型名。
      model: "",
      models: [],
      modelsState: "idle",
      modelsProfile: "",
      // 该作用域的模型草稿仍是旧渠道的编辑：一并丢弃，避免切走再切回时被填回表单。
      scopeDrafts: dropScopeDraft(dialog.scopeDrafts, scope, "model"),
    });
    void ensureApiModels();
  }

  // 自定义提示词编辑弹窗：展示三类插槽的只读固定规则与可编辑附加要求。
  // 沿用设置的基线策略：读取失败时展示默认值，保存只提交真正改动过的槽位。
  function openPromptsDialog() {
    const snapshot = store.get();
    const settings = snapshot.settings || DEFAULT_SETTINGS;
    const custom = normalizeCustomPrompts(settings.customPrompts);
    const baseline = {
      review: { ...custom.review },
      fix: { ...custom.fix },
      verify: { ...custom.verify },
    };
    store.set({
      dialog: {
        type: "prompts",
        error: "",
        loadFailed: Boolean(snapshot.settingsLoadFailed),
        baseline,
        review: { ...custom.review },
        fix: { ...custom.fix },
        verify: { ...custom.verify },
      },
    });
  }

  // 槽位比较与界面共用同一口径（settings.sameCustomPromptSlot），避免保存与
  // 「未保存」判定分叉。
  async function savePromptsDialog(dialog) {
    const baseline = dialog.baseline || {};
    const patch = {};
    for (const slot of CUSTOM_PROMPT_SLOTS) {
      const next = normalizeCustomPromptSlot(dialog[slot]);
      if (!sameCustomPromptSlot(next, baseline[slot])) {
        patch[slot] = next;
      }
    }
    if (!Object.keys(patch).length) {
      store.set({ dialog: null });
      setToast("success", t("fx.settings.unchanged"));
      return;
    }
    const result = await setSettings({ customPrompts: patch });
    if (!result.ok) {
      setDialogError(
        "prompts",
        result.persisted === false && !result.error
          ? t("fx.settings.readFailed")
          : t("fx.settings.failed", {
              error: String(result.error?.cause?.message || result.error?.message || result.error),
            }),
      );
      return;
    }
    store.set({ dialog: null });
    setToast("success", t("fx.settings.saved"));
  }

  async function saveSettingsDialog(dialog) {
    // 执行字段（API 供应商 / 并行上限）按弹窗里的作用域分开提交：「仅当前项目」只写
    // 当前项目的覆盖记录，其余设置与「全局默认」作用域下的执行字段都写全局设置。
    const scope = dialog.settingsScope === "project" ? "project" : "global";
    // 「全局默认」= 本项目重新跟随全局：项目已有独立执行覆盖时，保存会一并清除它。
    // 否则用户切回全局默认后既看不到清除入口，也改不掉已写下的项目覆盖。
    const clearProjectOverride = scope === "global" && Boolean(dialog.hasProjectOverride);
    // 上一次保存已经把全局设置与项目覆盖写盘，只有清除本项目的执行覆盖失败：本次只重试清除这一步，
    // 不再重复提交全局写盘。用户继续编辑表单后，该标记由 updateDialog 统一清除。
    // 旁路只在本次确实还有待清除的项目覆盖时生效：标记残留而覆盖已不存在时若继续跳过写盘，
    // 会出现「什么都没写却提示保存成功」。
    const clearRetryOnly = Boolean(dialog.clearRetryPending) && clearProjectOverride;
    // 只提交用户相对打开弹窗时的基线真正改动过的字段：读取失败后重读成功时，
    // 未改动字段保持存储里的原值，而不是被弹窗展示的默认值覆盖。
    // 基线里只有非执行字段，执行字段按作用域单独比较。
    const baseline = dialog.baseline || store.get().settingsGlobal || DEFAULT_SETTINGS;
    // 用户显式保存设置即视为重新确认当前档案绑定：清除该档案的失效缓存。
    // 同名档案可能已被重建并重新选中（此时 dialog 与基线相同、不会生成 patch），
    // 缓存若不清理，后续会话会命中缓存跳过绑定、静默改用全局档案。
    invalidApiProfiles.delete(normalizeApiProfile(dialog.apiProfile));
    // 非执行字段始终写全局默认：这些设置对所有项目共享。
    const globalPatch = {};
    // 执行字段按作用域归档：全局默认写全局设置，项目作用域写本项目覆盖。
    const projectPatch = {};
    if (scope === "global") {
      if (normalizeParallelLimit(dialog.parallelLimit) !== normalizeParallelLimit(dialog.globalParallelLimit)) {
        globalPatch.parallelLimit = dialog.parallelLimit;
      }
      // 档案名与基线不同才提交：显式改回空串（跟随全局激活档案）同样有效。
      if (normalizeApiProfile(dialog.apiProfile) !== normalizeApiProfile(dialog.globalApiProfile)) {
        globalPatch.apiProfile = normalizeApiProfile(dialog.apiProfile);
      }
      // 模型同口径：空串表示「跟随供应商默认模型」，显式改回空串同样要提交。
      if (normalizeModel(dialog.model) !== normalizeModel(dialog.globalModel)) {
        globalPatch.model = normalizeModel(dialog.model);
      }
    } else {
      // 项目侧 null 表示该项目此前没有覆盖该字段，表单初值就是全局值：
      // 只有用户把值改成与全局不同才需要新写一条覆盖。
      const parallelRaw = dialog.parallelLimit;
      // 空输入表示「跟随全局默认」：直接归一化会得到默认上限并固化成覆盖，把全局值压掉，
      // 因此改为清除本项目的该字段（null 透传给 setProjectSettings 后被丢弃）。
      const parallelFollowsGlobal =
        parallelRaw === "" || parallelRaw === null || parallelRaw === undefined;
      const hasProjectParallel = dialog.projectParallelLimit !== null && dialog.projectParallelLimit !== undefined;
      if (parallelFollowsGlobal) {
        if (hasProjectParallel) projectPatch.parallelLimit = null;
      } else {
        const nextParallel = normalizeParallelLimit(parallelRaw);
        const projectParallel = hasProjectParallel ? normalizeParallelLimit(dialog.projectParallelLimit) : null;
        const parallelChanged = hasProjectParallel
          ? nextParallel !== projectParallel
          : nextParallel !== normalizeParallelLimit(dialog.globalParallelLimit);
        if (parallelChanged) projectPatch.parallelLimit = nextParallel;
      }
      const nextProfile = normalizeApiProfile(dialog.apiProfile);
      const hasProjectProfile = dialog.projectApiProfile !== null && dialog.projectApiProfile !== undefined;
      const projectProfile = hasProjectProfile ? normalizeApiProfile(dialog.projectApiProfile) : null;
      // 项目未覆盖时表单展示全局值：选「跟随全局设置」（空串）与现状等价，不生成 patch。
      const profileChanged = hasProjectProfile
        ? nextProfile !== projectProfile
        : Boolean(nextProfile) && nextProfile !== normalizeApiProfile(dialog.globalApiProfile);
      // 项目作用域里的「跟随全局设置」= 删除这条覆盖：写入空串会被存储层归一化为
      // 「未覆盖」，从而回到全局层选定的档案；空串在会话创建时表示跟随宿主激活档案，
      // 不能当成项目覆盖保留下来。
      if (profileChanged) projectPatch.apiProfile = nextProfile;
      // 模型与档案同口径：项目侧改成与全局不同的值才写覆盖；
      // 改回空串（跟随供应商默认）时同样按「与全局值不同」判定，null 透传后被丢弃即清除覆盖。
      const nextModel = normalizeModel(dialog.model);
      const hasProjectModel = dialog.projectModel !== null && dialog.projectModel !== undefined;
      const projectModel = hasProjectModel ? normalizeModel(dialog.projectModel) : null;
      // 模型与档案同口径：项目未覆盖时空串同样表示「保持跟随全局」，不算改动。
      const modelChanged = hasProjectModel
        ? nextModel !== projectModel
        : Boolean(nextModel) && nextModel !== normalizeModel(dialog.globalModel);
      if (modelChanged) projectPatch.model = nextModel;
    }
    if (dialog.autoCleanupAfterFix !== baseline.autoCleanupAfterFix) {
      globalPatch.autoCleanupAfterFix = dialog.autoCleanupAfterFix;
    }
    if (dialog.autoCleanupAction !== baseline.autoCleanupAction) {
      globalPatch.autoCleanupAction = dialog.autoCleanupAction;
    }
    if (!sameCleanupSessionKinds(dialog.autoCleanupSessionKinds, baseline.autoCleanupSessionKinds)) {
      globalPatch.autoCleanupSessionKinds = normalizeCleanupSessionKinds(dialog.autoCleanupSessionKinds);
    }
    if (dialog.verifyAfterFix !== baseline.verifyAfterFix) {
      globalPatch.verifyAfterFix = dialog.verifyAfterFix;
    }
    // 自动暂存开关：显式关闭同样要写回，patch=false 时归一化不保留该键，
    // 读取时按默认关闭处理。
    if (Boolean(dialog.autoStageAfterFix) !== Boolean(baseline.autoStageAfterFix)) {
      globalPatch.autoStageAfterFix = Boolean(dialog.autoStageAfterFix);
    }
    // 修复执行胶囊的显示开关：改动时才提交；关闭写 false，重新开启时该键被归一化丢弃、回到默认显示。
    if (Boolean(dialog.showMonitor) !== Boolean(baseline.showMonitor)) {
      globalPatch.showMonitor = Boolean(dialog.showMonitor);
    }
    if (!sameSeverityScope(dialog.issueSeverities, baseline.issueSeverities)) {
      globalPatch.issueSeverities = dialog.issueSeverities;
    }
    // 审查方式与默认值相同时也允许显式写回：用户可能是把已保存的方式改回默认。
    if (normalizeReviewMode(dialog.reviewMode) !== baseline.reviewMode) {
      globalPatch.reviewMode = normalizeReviewMode(dialog.reviewMode);
    }
    // 只有用户确实改动了自动修复开关才算显式确认；保存其它设置不改动 opt-in。
    if (dialog.autoFixAfterReview !== baseline.autoFixAfterReview) {
      globalPatch.autoFixAfterReview = dialog.autoFixAfterReview;
    }
    const hasGlobalPatch = Object.keys(globalPatch).length > 0;
    const hasProjectPatch = Object.keys(projectPatch).length > 0;
    if (!hasGlobalPatch && !hasProjectPatch && !clearProjectOverride) {
      // 没有任何改动：不写盘，避免拿弹窗里的值制造一次无意义的存储写入。
      store.set({ dialog: null });
      setToast("success", t("fx.settings.unchanged"));
      return;
    }
    // 项目侧写入必须绑定打开弹窗时的项目：全局写盘是 await，期间切换项目时
    // setProjectSettings 会按「当前项目」取键，把本项目的执行字段或清除覆盖的空对象
    // 写到另一个项目上，误删对方的执行覆盖。这里把保存发起时的项目 token（含代次）
    // 冻结下来并随项目侧写入透传，失配时整次保存中止，不留下半份写入。
    const dialogProjectId = String(dialog.directoryId || "");
    const saveGuard = captureProject();
    const reportProjectSwitched = () => {
      // 切换项目后弹窗已被关闭，内联错误无法展示：同时给一次 toast。
      setDialogError("settings", t("fx.error.projectSwitched"));
      setToast("error", t("fx.error.projectSwitched"));
    };
    if (
      !saveGuard ||
      !isProjectCurrent(saveGuard) ||
      String(saveGuard.directoryId || "") !== dialogProjectId
    ) {
      reportProjectSwitched();
      return;
    }
    // 项目作用域写入统一带同一个冻结 token：以后新增项目侧写入不会再退回「当前项目」。
    const projectWriteOptions = { scope: "project", guard: saveGuard };
    const showSaveFailure = (result) => {
      setDialogError(
        "settings",
        result.persisted === false && !result.error
          ? t("fx.settings.readFailed")
          : t("fx.settings.failed", {
              error: String(result.error?.cause?.message || result.error?.message || result.error),
            }),
      );
    };
    // 项目已切换时错误原因固定为 projectSwitched：此时弹窗已关闭，showSaveFailure
    // 只写一处看不见的内联错误，改用 toast 才算给用户交代。
    const showProjectAwareFailure = (result) => {
      if (!isProjectCurrent(saveGuard)) {
        reportProjectSwitched();
        return;
      }
      showSaveFailure(result);
    };
    if (hasGlobalPatch && !clearRetryOnly) {
      const result = await setSettings(globalPatch);
      if (!result.ok) {
        showSaveFailure(result);
        return;
      }
      // 全局写盘期间切换了项目：项目侧写入必须中止，否则会落到新项目。
      if (!isProjectCurrent(saveGuard)) {
        reportProjectSwitched();
        return;
      }
    }
    // 项目覆盖放在全局之后提交：全局写盘失败时不留下半份项目覆盖，弹窗也保持打开便于重试。
    if (hasProjectPatch && !clearRetryOnly) {
      const result = await setSettings(projectPatch, projectWriteOptions);
      if (!result.ok) {
        showProjectAwareFailure(result);
        return;
      }
    }
    // 全局作用域保存即让本项目重新跟随全局：写空对象清除本项目的执行覆盖，
    // 读取侧把「没有任何执行字段」视为未覆盖，生效值随即回到全局默认。
    if (clearProjectOverride) {
      const result = await setSettings({}, { ...projectWriteOptions, silentToast: true });
      if (!result.ok) {
        if (!isProjectCurrent(saveGuard)) {
          reportProjectSwitched();
          return;
        }
        // 全局写入此时可能已经落盘：不能再说成「设置保存失败」，否则用户会误判全局设置
        // 也未生效并重复保存。文案区分本次是否还写了全局设置，并标记下次保存只重试清除。
        const detail = String(result.error?.cause?.message || result.error?.message || result.error || "");
        const message = t(
          hasGlobalPatch ? "fx.settings.partialSaveClearFailed" : "fx.settings.clearOverrideFailed",
          { error: detail },
        );
        updateDialog({ clearRetryPending: true });
        setDialogError("settings", message);
        setToast("error", message);
        return;
      }
    }
    const projectName = String(dialog.projectName || "").trim();
    store.set({ dialog: null });
    // 项目作用域下只有执行字段写项目覆盖，自动化等非执行字段仍写全局默认：
    // 提示里必须分别说明，否则用户会误以为这些改动只影响当前项目。
    setToast(
      "success",
      clearProjectOverride
        ? t("fx.settings.savedGlobalCleared")
        : scope === "project" && hasGlobalPatch
          ? hasProjectPatch && projectName
            ? t("fx.settings.savedScopeMixed", { project: projectName })
            : t("fx.settings.savedGlobalOnly")
          : hasProjectPatch && projectName
            ? t("fx.settings.savedScope", { project: projectName })
            : t("fx.settings.saved"),
    );
  }

  function updateDialog(patch) {
    const dialog = store.get().dialog;
    if (!dialog) return;
    // 设置弹窗的「只重试清除」标记表示上次保存只剩清除项目覆盖失败：用户之后任何一次字段
    // 写入都代表新的保存意图，必须一并清除，否则这批改动静默丢失。
    // patch 里显式给出的值优先，保存失败时仍可把标记置位。
    const next = dialog.type === "settings" ? { clearRetryPending: false, ...patch } : patch;
    store.set({ dialog: { ...dialog, ...next } });
  }

  async function confirmDialog() {
    const snapshot = store.get();
    const dialog = snapshot.dialog;
    if (!dialog) return;
    if (dialog.error) store.set({ dialog: { ...dialog, error: "" } });
    try {
      if (dialog.type === "review") {
        await startReview(dialog);
      } else if (dialog.type === "fix") {
        if (dialog.autoFixOptIn) {
          // 用户在自动修复确认框中点了开始：记住这次确认，后续不再重复询问。
          await setSettings({ autoFixOptIn: true });
          // 撤销此前取消留下的拒绝标记：用户已明确同意本轮派发。
          await writeAutoFixDeclinedAt(null, 0);
        }
        const started = await startFix(dialog.issueIds);
        if (started) {
          // 本轮待自动修复范围已从确认框派发：清空记录，重载后不会再次自动启动。
          if (dialog.autoFixOptIn) {
            const reviewId = store.get().state.sessions.review?.conversationId || "";
            void clearReviewAutoFixIds(captureProject(), reviewId);
          }
        } else if (dialog.autoFixOptIn) {
          // 复审 / 修复互斥导致启动失败：关闭弹窗后仍可从列表恢复本轮范围。
          holdPendingAutoFix(dialog.issueIds, dialog.notice || t("fx.toast.autoFixConfirm"));
        }
      } else if (dialog.type === "verify") {
        const outcome = await retryVerify(dialog.issueIds);
        if (outcome !== "error") {
          // 启动成功或目标已全部失效时关闭确认框；被互斥拒绝时保留，便于用户重试或取消。
          const current = store.get().dialog;
          if (current && current.type === "verify") store.set({ dialog: null });
        }
      } else if (dialog.type === "cleanup") {
        await applyCleanup(dialog);
      } else if (dialog.type === "delete") {
        await applyDelete(dialog.issueIds);
      } else if (dialog.type === "settings") {
        await saveSettingsDialog(dialog);
      } else if (dialog.type === "prompts") {
        await savePromptsDialog(dialog);
      }
    } catch (error) {
      const message = String(error?.message || error);
      // 弹窗仍打开时把失败原因留在弹窗内；已被替换或关闭时不回写，避免复活旧弹窗。
      const current = store.get().dialog;
      if (current && current.type === dialog.type) {
        store.set({ dialog: { ...current, error: message } });
      }
      setToast("error", message);
    }
  }

  return {
    store,
    mount,
    unmount,
    setProjectSwitchHook,
    syncActiveProject,
    refresh,
    reload,
    clearToast,
    showToast,
    activateProject,
    loadProjects,
    setStatusFilter,
    setSeverityFilter,
    setSearchQuery,
    toggleSelected,
    selectMany,
    invertSelection,
    clearSelection,
    deleteSelectedIssues,
    openDialog,
    closeDialog,
    toggleDirectory,
    startReview,
    startFix,
    startVerify,
    retryVerify,
    applyCleanup,
    archiveIssue,
    restoreIssue,
    deleteIssue,
    applyDelete,
    openIssueLocation,
    removeFixHistoryEntry,
    clearFixHistoryEntries,
    openConversation,
    dismissActivity,
    openReviewDialog,
    openFixDialog,
    previewFixConflict,
    openVerifyDialog,
    openPendingAutoFix,
    openCleanupDialog,
    openSettingsDialog,
    openPromptsDialog,
    setSettings,
    clearProjectExecutionOverride,
    updateDialog,
    selectSettingsApiProfile,
    ensureApiModels,
    confirmCleanupAll,
    confirmDialog,
    detachTracking,
    retryParse,
    requestStructuredRetry,
    canRequestStructuredRetry,
    structuredRetryBlock,
    resumeActivityTracking,
    relinkConversation,
    resumePendingAutoFix,
    stageRunManually,
    cleanupRunManually,
    resumePendingFinish,
    loadCommitsViaCommand,
    canRunCommitCommand,
    buildReviewRequest,
    buildScopeSelection,
    getSnapshot: () => store.get(),
    currentStep: () => currentStep(store.get()),
  };
}
