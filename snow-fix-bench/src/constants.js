// 修复工作台（Fix Bench）- Snow App 客户端脚本插件
// 界面：聊天输入框入口 + 居中浮层工作台；代码审查 / issue 清单 / 批量修复 / 结果清理。
// 入口契约：脚本入口 src/script/main.js 自建容器，数据经 snow.metadata / snow.write 读写。
//
// 数据流：
//   1. 审查：读取 Git 变更（staged / unstaged / 最近提交）→ 组装与内置 /review 等价的提示词
//      → 新建会话自动发送 → 只读跟踪会话消息 → 解析结构化 issue 清单。
//   2. 修复：勾选 issue → 按内置批量修复流程组装提示词 → 新建会话 → 跟踪结果 → 回写状态。
//   3. 清理：由用户在对话框内确认后归档 / 删除 issue，归档 / 删除会话。
// 所有应用数据写入都走 api.write，读取会话消息走 api.metadata；issue 本身保存在插件私有存储。

const PANEL_ID = "fix-bench";
const STORE_PREFIX = "fixbench:v2:";
const STORE_VERSION = 2;
// 脚本级偏好：与项目 issue 分开存放，切换项目后仍然生效。
const SETTINGS_KEY = `${STORE_PREFIX}settings`;
// 项目级执行覆盖：只保存 API 档案与并行上限，其余设置仍取全局值。
const PROJECT_SETTINGS_PREFIX = `${STORE_PREFIX}settings:`;
// 跨项目执行登记：悬浮监控面板据此列出正在执行 / 已完成待处理的修复流程。
// 与项目 issue 分开存放，切换项目或被跟踪项目不在前台时仍然有效。
const MONITOR_KEY = `${STORE_PREFIX}monitor`;
const MONITOR_VERSION = 1;
// 已完成条目在面板中保留的时长：足够用户回来处理，避免长期堆积。
const MONITOR_FINISHED_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const MONITOR_MAX_ENTRIES = 20;
// 「修复记录」页保存的最近修复流程条数：超出后自动丢弃最早的一条，
// 用户也可以在工作台内手动删除单条或清空全部。
const FIX_HISTORY_LIMIT = 10;
// 暂存状态超过该时长仍是 staging，说明执行已被切换项目 / 卸载 / 关闭页面中断：
// 读取侧按失败收敛，面板给出「重试暂存」，避免按钮永久停在禁用的「暂存中」。
// 阈值需明显大于分批 git add 的实际耗时（单次调用上限 60 秒，文件多时会分多片）。
const STAGE_RUN_STALE_MS = 10 * 60 * 1000;
// 自动补做收尾（暂存 / 复审）的时效窗口：超过该时长仍未落盘的轮次不再由后台自动执行，
// 改为在监控面板由用户显式「重试暂存」。否则升级 / 重新打开项目会把历史轮次的
// 无关改动按整文件一并推进索引，或为历史结论新建一次复审会话。
const STAGE_RUN_RECOVER_MS = 24 * 60 * 60 * 1000;

// 会话跟踪超时：不再使用固定总时长，而按“是否还有新进展”判定。
// 代码审查在大型项目上可能跑过 15 分钟：只要会话仍在流式输出、执行工具或排队下一轮，
// 就继续等待；只有连续一段时间毫无进展才停止跟踪，并另设绝对上限防止永久挂起。
const REVIEW_IDLE_TIMEOUT_MS = 20 * 60 * 1000;
const REVIEW_MAX_TIMEOUT_MS = 4 * 60 * 60 * 1000;
const FIX_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const FIX_MAX_TIMEOUT_MS = 8 * 60 * 60 * 1000;
// runtime 不可读时无法确认会话是否仍在执行工具：长构建 / 长测试期间正文可能长时间不变，
// 此时 idle 阈值回到旧版固定总时长的量级，避免比旧行为更早停止跟踪；绝对上限不变。
const UNKNOWN_RUNTIME_IDLE_TIMEOUT_MS = 60 * 60 * 1000;
const POLL_INTERVAL_MS = 2000;
// 流式期间 messages 域的兜底读取间隔：runtime 只用于廉价判断会话是否仍在运行。
const STREAM_MESSAGE_READ_MS = 10000;
// 空闲（非流式）期间的 messages 读取间隔：避免轮次间隙每 2 秒全量读取会话正文。
const IDLE_MESSAGE_READ_MS = 5000;
// runtime 快照轮询间隔。runtime 是 live 域：宿主流式期间约每 250ms 更新快照，
// 订阅会在 200ms 防抖后重新采集推送，频率反而高于轮询，因此保持按间隔读取。
const RUNTIME_READ_MS = 5000;
// 会话已空闲但没有任何助手正文时的终态判定：中止消息通常落库为 cancelled + 空内容。
// 连续 aborted 轮询用于快速结束；通用空响应需要更长宽限，避免新建会话尚未启动时误判。
const WATCH_ABORTED_POLLS = 2;
const WATCH_EMPTY_POLLS = 5;
const WATCH_EMPTY_GRACE_MS = 60 * 1000;
// runtime 不可读时的收尾判定：连续相同正文快照达到该轮次才允许返回。
// runtime 可读且空闲时仍按稳定快照快速收尾；未知状态用更长窗口覆盖工具调用期间正文不变。
const WATCH_UNKNOWN_STABLE_POLLS = 5;
// 追问（请 AI 重发结果）后的兜底收尾：runtime 可读且会话确认空闲，但正文仍是发问前那一份时，
// 连续多轮说明本次追问没有产出新回复（如宿主以非空正文的 error 消息作答），
// 显式按 no-new-reply 结束，不再空等 20 / 30 分钟的空闲超时。
const WATCH_NO_NEW_REPLY_POLLS = 6;
const WATCH_NO_NEW_REPLY_GRACE_MS = 30 * 1000;
// 追问后「没有观测到本轮运行」：runtime 可读且持续空闲，正文仍是发问前那一份，
// 也没有出现过流式快照。空闲期 messages 每 5 秒读一次、轮询 2 秒，实际约 6 秒一轮；
// 15 轮与 90 秒需同时满足，给宿主排队、建流与首个 token 留出余量。
const WATCH_RETRY_NOT_STARTED_POLLS = 15;
const WATCH_RETRY_NOT_STARTED_MS = 90 * 1000;
// 判定「本轮确实跑过」的最小观测次数：runtime 快照 5 秒一轮，
// 两次观测可排除上一轮遗留的流式条目（回合结束时 streamStartedAt 才清零）。
const WATCH_RETRY_STREAMING_POLLS = 2;
// runtime 不可读时无法观察本轮是否开始：用固定窗口兜底，
// 避免退化成 60 分钟的未知态空闲超时，同时给宿主排队与建流留出余量。
const WATCH_RETRY_UNCONFIRMED_MS = 10 * 60 * 1000;

// 并行上限：写入修复提示词，约束同一轮中的并行取证与并行实施数量。
const DEFAULT_PARALLEL_LIMIT = 3;
const MIN_PARALLEL_LIMIT = 1;
const MAX_PARALLEL_LIMIT = 10;
// 断线重连后消息域连续为空的轮询次数：达到阈值即判定会话已不存在。
const SESSION_MISSING_POLLS = 8;
// 已确认会话仍存在但消息域持续为空时，隔一段轮询再复核一次。
const SESSION_MISSING_RECHECK_POLLS = 30;

const MAX_DIFF_CHARS = 40000;
const MAX_TOTAL_DIFF_CHARS = 180000;
// 复审按批创建会话：单批条数决定模型需要逐条输出的结论行数，
// 字符预算兜住超长字段与文件列表，避免提示词挤占上下文或输出被截断。
const MAX_VERIFY_BATCH_ISSUES = 20;
const MAX_VERIFY_PROMPT_CHARS = 40000;
const MAX_VERIFY_FILES_PER_ISSUE = 8;
const COMMIT_LIMIT = 20;
// 沙箱档借内置终端 MCP 工具执行只读 git log 时的条数上限。
const COMMIT_COMMAND_LIMIT = 50;
// git log 输出字段分隔符（US，不会出现在提交信息里）。
const COMMIT_FIELD_SEP = "\u001f";
// 内置终端 MCP 工具名（宿主 native/src/mcp/servers/bash/mod.rs）。
// native 侧只认内部全名 `{server_id}-{tool_name}`；`mcp__bash__terminal-execute`
// 是渲染层给模型看的公开名，直接透传给 mcpTools.call 会被当成外部服务器而报
// "MCP tool is no longer available"。两个名字都试，兼容不同宿主版本。
const BASH_TOOL_NAMES = ["bash-terminal-execute", "mcp__bash__terminal-execute"];

// 文件树默认隐藏的重型目录（与宿主导航体验对齐，避免一次展开卡住面板）。
const TREE_IGNORED_DIRS = new Set([".git", "node_modules"]);
const TREE_LOAD_LIMIT = 400;

const ISSUE_STATUS = {
  open: "open",
  fixing: "fixing",
  fixed: "fixed",
  // 取证后确认问题不存在或已失效：与「已修复」区分，避免把未改动代码的结论记成修复。
  notFound: "not_found",
  archived: "archived",
};

// 修复后只读复审的结论取值：确认已修复 / 仍然存在 / 无法确认。
// issue 状态归一化与修复提示词的历史字段共用同一份白名单。
const VERIFY_STATUSES = ["confirmed", "still_present", "uncertain"];

const SEVERITY = {
  critical: "严重",
  major: "一般",
  minor: "建议",
};

// 纳入修复范围的严重程度：数组顺序同时决定设置面板的展示顺序。
const ISSUE_SEVERITIES = [SEVERITY.critical, SEVERITY.major, SEVERITY.minor];
// 默认纳入「严重」与「一般」，「建议」需在设置中显式勾选。
const DEFAULT_ISSUE_SEVERITIES = [SEVERITY.critical, SEVERITY.major];

// 自动清理可处理的会话类型：与台账 kind 一致，数组顺序同时决定设置面板的展示顺序。
const CLEANUP_SESSION_KINDS = ["review", "fix", "verify"];
// 默认清理本轮的修复会话与复审会话；审查会话默认保留，便于回溯问题来源。
const DEFAULT_AUTO_CLEANUP_SESSION_KINDS = ["fix", "verify"];

// 自定义提示词插槽：与提示词构建函数的注入点一一对应，数组顺序决定编辑弹窗的展示顺序。
const CUSTOM_PROMPT_SLOTS = ["review", "fix", "verify"];
// 自定义提示词单槽字符上限：与审查备注一致，避免附加要求挤占结构化输出的上下文预算。
const MAX_CUSTOM_PROMPT_CHARS = 2000;

// 语言包缺失时的内置兜底文案（简体中文）。
const FALLBACK = {
  "fx.name": "修复工作台",
  "fx.subtitle": "当前项目",
  "fx.refresh": "刷新",
  "fx.refreshTitle": "重新读取项目与 Git 状态",
  "fx.tabs.bench": "工作台",
  "fx.tabs.history": "修复记录",
  "fx.history.subtitle": "最近 {{count}} 条修复流程",
  "fx.history.empty": "暂无修复流程记录",
  "fx.history.emptyHint": "发起修复后，这里会保留该轮流程与对应的 issue，最多保留 {{count}} 条。",
  "fx.history.listTitle": "修复流程",
  "fx.history.detailTitle": "本轮 issue",
  "fx.history.clearAll": "清空全部",
  "fx.history.clearAllConfirm": "确认清空",
  "fx.history.remove": "删除这条记录",
  "fx.history.removed": "已删除该条修复记录",
  "fx.history.cleared": "已清空修复记录",
  "fx.history.running": "进行中",
  "fx.history.done": "已完成",
  "fx.history.error": "已中断",
  "fx.history.stopped": "已停止",
  "fx.history.startedAt": "开始于 {{time}}",
  "fx.history.finishedAt": "结束于 {{time}}",
  "fx.history.batches": "{{count}} 批",
  "fx.history.issueCount": "{{count}} 条 issue",
  "fx.history.selectHint": "选择左侧的修复流程查看对应 issue。",
  "fx.history.noIssues": "该流程没有留下 issue 记录。",
  "fx.history.noResult": "尚未回写结论",
  "fx.history.issueResult": "结论",
  "fx.history.issueFiles": "改动文件",
  "fx.history.issueVerify": "验证",
  "fx.history.unlocated": "未标注位置",
  "fx.history.liveHint": "该轮仍在执行，issue 结论会随修复回写更新。",
  "fx.noProject": "请先在侧边栏打开一个项目。",
  "fx.unsupported": "当前宿主版本缺少插件面板所需的 write / metadata 能力。",
  "fx.loading": "正在读取项目…",
  "fx.loadFailed": "加载失败：{{error}}",
  "fx.retry": "重试",
  "fx.close": "关闭",
  "fx.launcher": "修复工作台",

  "fx.projects.title": "项目",
  "fx.projects.empty": "暂无项目",
  "fx.projects.ungrouped": "未分组",
  "fx.projects.current": "当前",
  "fx.tree.title": "项目文件",
  "fx.tree.hint": "已隐藏 {{names}}",
  "fx.tree.empty": "空目录",
  "fx.tree.loading": "读取中…",
  "fx.tree.error": "读取失败：{{error}}",
  "fx.tree.noProject": "未打开项目",
  "fx.tree.ssh": "SSH 项目暂不显示文件树，审查与修复仍可使用。",
  "fx.tree.openHint": "点击文件在内置阅读器中打开",

  "fx.step.review": "审查",
  "fx.step.extract": "提取",
  "fx.step.fix": "修复",
  "fx.step.cleanup": "清理",
  "fx.step.verifying": "复审中",

  "fx.empty.title": "当前项目还没有 issue",
  "fx.empty.desc": "先执行一次代码审查，系统会按设置中的修复范围把问题写入工作台，并自动产生修复清单。",
  "fx.empty.start": "开始代码审查",
  "fx.empty.hint": "审查使用与内置 /review 相同的范围选择与提示词规则。",
  "fx.empty.cleanupHint": "issue 已清空，但仍有历史会话记录；可在「处理结果」中归档或删除。",
  "fx.empty.step1": "选择审查范围",
  "fx.empty.step1Hint": "已暂存变更、工作区变更、提交记录，或直接审查当前代码。",
  "fx.empty.step2": "AI 只读审查",
  "fx.empty.step2Hint": "按设置中的严重度范围，把结论写入 issue 清单。",
  "fx.empty.step3": "勾选后批量修复",
  "fx.empty.step3Hint": "同文件合并提交，分批执行，结果自动回写并复审。",

  "fx.issues.title": "项目 issue",
  "fx.issues.count": "共 {{count}} 条",
  "fx.issues.selected": "已选 {{count}} 条",
  "fx.issues.selectAll": "全选当前结果",
  "fx.issues.invertSelection": "反选",
  "fx.issues.clearSelection": "取消选择",
  "fx.issues.filterStatus": "状态",
  "fx.issues.filterSeverity": "严重度",
  "fx.issues.filterAll": "全部",
  "fx.issues.filterCritical": "严重",
  "fx.issues.filterMajor": "一般",
  "fx.issues.filterMinor": "建议",
  "fx.issues.searchPlaceholder": "搜索标题、位置或影响",
  "fx.issues.filteredCount": "当前 {{visible}} / {{total}} 条",
  "fx.issues.empty": "没有符合条件的 issue。",
  "fx.issues.startFix": "修复选中项（{{count}}）",
  "fx.issues.startAutoFix": "开始自动修复（{{count}}）",
  "fx.issues.reverifyCount": "重新复审（{{count}}）",
  "fx.issues.recheckCount": "定向审查（{{count}}）",
  "fx.issues.verifyCount": "复审（{{count}}）",
  "fx.issues.deleteSelected": "删除选中项（{{count}}）",
  "fx.issues.archive": "归档",
  "fx.issues.delete": "删除",
  "fx.issues.restore": "恢复",
  "fx.issues.openLocation": "打开位置",
  "fx.issues.impact": "影响",
  "fx.issues.suggestion": "建议",
  "fx.issues.fixNote": "修复记录",
  "fx.issues.fixFiles": "改动文件",
  "fx.issues.fixVerifySummary": "验证",
  "fx.issues.fixVerifyHistory": "历史验证",
  "fx.issues.verify": "复审",
  "fx.issues.verifyConfirmed": "复审已确认",
  "fx.issues.verifyFailed": "复审未通过",
  "fx.issues.verifyUncertain": "复审待确认",
  "fx.issues.verifyNotFoundConfirmed": "已确认不存在",
  "fx.issues.source": "来源会话",
  "fx.issues.unlocated": "未标注位置",
  "fx.issues.more": "展开详情",
  "fx.issues.less": "收起详情",
  "fx.issues.outsideProject": "该位置不在当前项目内，已拒绝打开。",
  "fx.issues.openFailed": "打开文件失败：{{error}}",
  "fx.issues.regressed": "已回归",
  "fx.issues.overturned": "结论被推翻",
  "fx.issues.view": "视图",
  "fx.issues.viewFile": "按文件",
  "fx.issues.viewList": "列表",
  "fx.issues.groupCount": "{{count}} 条",
  "fx.issues.groupUnlocated": "未定位文件",
  "fx.issues.fixGroup": "修复本组（{{count}}）",
  "fx.issues.fixGroupHint": "同文件问题一起提交，减少文件冲突",
  "fx.issues.fixGroupBlocked": "组内条目正在修复，或该文件仍被未结束的修复会话占用，请等待当前修复结束",

  "fx.sev.critical": "严重",
  "fx.sev.major": "一般",
  "fx.sev.minor": "建议",
  "fx.status.open": "待修复",
  "fx.status.fixing": "修复中",
  "fx.status.fixed": "已修复",
  "fx.status.not_found": "不存在",
  "fx.status.archived": "已归档",

  "fx.activity.review": "代码审查进行中",
  "fx.activity.fix": "缺陷修复进行中",
  "fx.activity.verify": "只读复核进行中",
  "fx.activity.waiting": "等待会话输出…",
  "fx.activity.streaming": "正在接收会话输出…",
  "fx.activity.done": "已完成",
  "fx.activity.detached": "已停止跟踪",
  "fx.activity.errorState": "跟踪中断",
  "fx.activity.open": "打开会话",
  "fx.activity.detach": "停止跟踪",
  "fx.activity.close": "关闭",
  "fx.activity.timeout": "长时间没有新进展，已停止等待。可打开会话查看结果，或重新解析最后回复。",
  "fx.activity.failed": "跟踪失败：{{error}}",
  "fx.activity.parseRetry": "重新解析",
  "fx.activity.resume": "继续跟踪",

  // 手动关联会话：宿主读不到工作台新建的会话时，粘贴会话 ID 换绑并继续跟踪。
  "fx.relink.open": "关联会话",
  "fx.relink.title": "手动关联会话",
  "fx.relink.hint": "从宿主复制会话 ID 粘贴到这里，工作台会先确认该会话可读且属于当前项目，再重新关联并继续跟踪。",
  "fx.relink.placeholder": "会话 ID",
  "fx.relink.confirm": "关联",
  "fx.relink.confirming": "关联中…",
  "fx.relink.cancel": "取消",
  "fx.relink.linked": "已关联会话 {{id}}，正在继续跟踪。",
  "fx.relink.invalidId": "会话 ID 格式不正确，请粘贴完整的会话 ID。",
  "fx.relink.notFound": "没有找到该会话，请确认 ID 来自当前宿主。",
  "fx.relink.foreign": "该会话不属于当前项目，无法关联；请从当前项目的会话列表复制 ID。",
  "fx.relink.unreadable": "无法读取该会话，请稍后重试。",
  "fx.relink.unconfirmed":
    "暂时无法确认该会话是否属于当前项目：宿主的会话列表里没有返回它。确认它属于本项目后，再次点击「确认关联」即可继续。",
  "fx.relink.unconfirmedPreview":
    "暂时无法确认该会话是否属于当前项目：宿主的会话列表里没有返回它。请核对首条用户消息：「{{preview}}」（共 {{count}} 条消息）。确认它属于本项目后，再次点击「确认关联」即可继续。",
  "fx.relink.unconfirmedNoDetail":
    "该会话没有可核对的内容（没有消息正文），无法确认归属，已拒绝关联。请在宿主中打开该会话确认属于本项目后重试，或从当前项目的会话列表复制 ID。",
  "fx.relink.confirmUnconfirmed": "确认关联",
  "fx.relink.noActivity": "当前没有可关联的执行卡片。",
  "fx.relink.noSession": "当前没有可关联的会话记录，请重新发起一次执行。",
  "fx.relink.busy": "当前会话仍在运行，请先停止跟踪后再关联。",
  "fx.relink.conflict": "该会话已被另一项执行关联，无法重复关联。",
  "fx.relink.same": "该会话已经关联到当前执行。",
  "fx.relink.failed": "关联失败，请重试。",
  "fx.relink.unavailable": "关联会话不可用：无法读取该项目的状态。",
  "fx.activity.retryStructured": "请 AI 重发结果",
  "fx.activity.retryStructuredHint": "向该会话追加一条追问，只要求它重发结构化结果块；会消耗一次模型调用。",
  "fx.activity.retryStructuredNoActivity":
    "找不到这一轮的活动卡片：它可能已关闭，或已被新一轮执行替换。请打开会话查看结果，或在对应项目的工作台里重新解析。",
  "fx.activity.retryStructuredSettled": "当前卡片不在失败或停止跟踪状态，无需让 AI 重发；会话可能仍在等待输出。",
  "fx.activity.retryStructuredNotParse":
    "这次失败不是结构化结果解析问题（如超时、会话中断或续批失败），重发拿不到可恢复的结论；请改用「重新解析」或「继续跟踪」。",
  "fx.activity.retryStructuredInFlight": "重发请求正在投递，请等待本次结果。",
  "fx.activity.session": "会话 {{id}}",
  "fx.activity.hint": "面板只读取会话进度，不会中止 AI 运行。",
  "fx.activity.elapsed": "已运行 {{time}}",
  "fx.activity.totalElapsed": "总耗时 {{time}}",
  "fx.activity.totalFinished": "总用时 {{time}}",
  "fx.activity.nodeElapsed": "本节点耗时 {{time}}",
  "fx.activity.phase": "阶段：{{phase}}",
  "fx.activity.receivedChars": "已接收 {{count}} 字符",
  "fx.activity.lastUpdate": "最后更新 {{time}}",
  "fx.activity.agoJustNow": "刚刚",
  "fx.activity.agoSeconds": "{{count}} 秒前",
  "fx.activity.agoMinutes": "{{count}} 分钟前",
  "fx.activity.agoHours": "{{count}} 小时前",
  "fx.activity.batch": "第 {{batch}}/{{total}} 批",
  "fx.activity.sessionError": "会话未产生有效输出，可能已失败。",
  "fx.activity.sessionInterrupted": "会话已中止，且没有产生任何回复；已停止跟踪并释放修复中状态。",
  "fx.activity.sessionEmptyResponse": "会话已结束，但没有产生有效回复；已停止跟踪并释放修复中状态。",
  "fx.activity.noNewReply":
    "已向该会话追问，但会话已回到空闲且没有产生新回复；已停止跟踪并释放修复中状态，可打开会话查看，或稍后重新解析。",
  "fx.activity.replyNotStarted":
    "已向该会话追问，但没有观测到新一轮运行开始；已停止跟踪。该会话仍可能继续运行，在确认结束前不会对同一批 issue 再发起修复，可继续跟踪或打开会话查看。",
  "fx.activity.replyUnconfirmed":
    "已向该会话追问，但运行状态无法读取，无法确认是否已开始新一轮；已停止跟踪。该会话仍可能继续运行，在确认结束前不会对同一批 issue 再发起修复，可继续跟踪或打开会话查看。",
  "fx.activity.sessionMissing": "会话已不存在或无法读取，已停止跟踪并释放修复中状态。",
  "fx.activity.fixUnsettled": "修复会话可能仍在运行，请先继续跟踪或等待其结束后再重新解析。",
  "fx.activity.sessionUnsettled": "会话可能仍在运行，请先继续跟踪或等待其结束后再重新解析。",
  "fx.activity.verifyBatchFailed": "下一批复审会话创建失败，剩余批次已保留；可重新解析继续。",
  "fx.activity.fixQueueInterrupted": "本批修复已完成，但续批期间跟踪被停止，剩余批次没有派发；可在列表中重新勾选剩余 issue 继续修复。",

  "fx.monitor.title": "修复执行",
  "fx.monitor.subtitle": "跨项目执行监控",
  "fx.monitor.aria": "修复执行监控",
  "fx.monitor.running": "{{count}} 个执行中",
  "fx.monitor.pending": "{{count}} 个待处理",
  "fx.monitor.summary": "{{running}} 个执行中 · {{finished}} 个待处理",
  "fx.monitor.collapse": "收起",
  "fx.monitor.expand": "展开",
  "fx.monitor.expandOverWorkbench": "展开监控（会先收起工作台）",
  "fx.monitor.pin": "钉住",
  "fx.monitor.pinned": "已钉住",
  "fx.monitor.current": "当前",
  "fx.monitor.kind.review": "代码审查",
  "fx.monitor.kind.fix": "批量修复",
  "fx.monitor.kind.verify": "只读复核",
  "fx.monitor.status.running": "执行中",
  "fx.monitor.status.done": "已完成",
  "fx.monitor.status.error": "跟踪中断",
  "fx.monitor.status.detached": "已停止跟踪",
  "fx.monitor.elapsed": "已运行 {{time}}",
  "fx.monitor.totalElapsed": "总耗时 {{time}}",
  "fx.monitor.finished": "用时 {{time}}",
  "fx.monitor.totalFinished": "总用时 {{time}}",
  "fx.monitor.nodeElapsed": "本节点耗时 {{time}}",
  "fx.monitor.batch": "第 {{batch}}/{{total}} 批",
  "fx.monitor.issues": "{{count}} 条 issue",
  "fx.monitor.received": "已接收 {{count}} 字符",
  "fx.monitor.updated": "{{time}}更新",
  "fx.monitor.openWorkbench": "打开工作台",
  "fx.monitor.openSession": "打开会话",
  "fx.monitor.cleanup": "处理结果",
  "fx.monitor.stage": "暂存改动",
  "fx.monitor.staging": "暂存中",
  "fx.monitor.stageRetry": "重试暂存",
  "fx.monitor.stageUnsupported": "SSH 项目不支持自动暂存，请在远端仓库手动执行 git add。",
  "fx.monitor.cleanupRun": "清理",
  "fx.monitor.cleanupConfirm": "确认清理",
  "fx.monitor.cleanupCancel": "取消",
  "fx.monitor.cleanupRunning": "清理中",
  "fx.monitor.cleanupConfirmDelete": "确认删除",
  "fx.monitor.cleanupConfirmArchive": "确认归档",
  "fx.monitor.cleanupPlanDelete": "将删除 {{issues}} 条 issue、至多 {{sessions}} 个会话",
  "fx.monitor.cleanupPlanArchive": "将归档 {{issues}} 条 issue、至多 {{sessions}} 个会话",
  "fx.monitor.cleanupIrreversible": "删除不可恢复：issue 与本轮相关会话都会永久丢失。",
  "fx.monitor.cleanupBaseline": "{{count}} 个审查会话缺少启动时间基准，会保留，可在「处理结果」中手动处理。",
  "fx.monitor.stop": "停止跟踪",
  "fx.monitor.detachNoEngine": "该项目的后台引擎不可用，已停止面板跟踪；会话可能仍在宿主中运行，可用「打开会话」查看。",
  "fx.monitor.detachNotReady": "该项目的后台跟踪尚未就绪，已停止面板跟踪；装载完成后不会自动恢复。会话可能仍在运行，可用「打开会话」查看。",
  "fx.monitor.actionNotReady": "该项目的后台跟踪尚未就绪，请稍后重试。",
  "fx.monitor.registryUnavailable": "监控登记读取失败或数据已损坏，已暂停写盘以保护其它项目的记录；本次只显示当前会话的进度。",
  "fx.monitor.stateUnreadable": "项目状态读取失败，暂时无法确认执行进度；条目已保留，可用「打开会话」查看。",
  "fx.monitor.resume": "继续跟踪",
  "fx.monitor.retry": "重新解析",
  "fx.monitor.dismiss": "关闭",
  "fx.monitor.carryover": "上一轮「{{kind}}」的会话记录已被后续执行接管，其中自动收尾没有全部完成。",
  "fx.monitor.carryoverStage": "自动暂存未完成：如改动尚未暂存，请打开上一轮会话确认改动文件后手动 git add。",
  "fx.monitor.carryoverCleanup": "自动清理未完成：可在「处理结果」中确认后手动清理。",
  "fx.monitor.carryoverSession": "打开上一轮会话",
  "fx.monitor.carryoverDismiss": "知道了",
  "fx.monitor.hint": "面板跨项目跟踪修复会话，不会中止 AI；已完成且本轮开启自动暂存的条目可直接点「暂存改动」，开启自动清理的条目点「清理」后会在确认态显示动作、issue 条数与会话数，删除不可恢复。点击面板外部自动收起，钉住后保持展开。",

  "fx.toast.reviewStarted": "已新建审查会话，正在跟踪结果。",
  "fx.toast.reviewStartedScope": "已新建审查会话（{{scope}}），正在跟踪结果。",
  "fx.toast.reviewScopeTruncated": "Git 变更清单被截断，已打开范围选择，请确认本次审查范围。",
  "fx.toast.reviewDone": "审查完成：新增 {{added}} 条，更新 {{updated}} 条，重新打开 {{reopened}} 条。",
  "fx.toast.reviewEmpty": "审查完成：未发现纳入修复范围的问题。",
  "fx.toast.reviewNoChangesInMode": "当前审查方式下没有可审查的变更，已打开范围选择弹窗。",
  "fx.toast.reviewFiltered": "审查完成：发现 {{count}} 条结论，但均不在本次审查使用的修复范围内；如需纳入，请调整范围后重新发起审查。",
  "fx.toast.reviewParseFailed": "未能从审查结果中解析出 issue，请打开会话检查。",
  "fx.toast.reviewFailed": "审查启动失败：{{error}}",
  "fx.toast.apiProfileFallback": "已保存的 API 档案「{{name}}」不可用，本次已改为跟随全局设置，后续会话不会再重试该档案。",
  "fx.toast.apiProfileFallbackManual": "已保存的 API 档案「{{name}}」不可用，本次已改为跟随全局设置；设置未能保存，请在设置中改回「跟随全局设置」并保存。",
  "fx.toast.reviewGitUnreadable": "无法读取 Git 状态，请刷新后重试。",
  "fx.toast.reviewBusy": "已有审查任务正在运行，请等待完成或先停止跟踪。",
  "fx.toast.fixStarted": "已新建修复会话，正在跟踪结果。",
  "fx.toast.fixDone": "修复完成：{{fixed}} 条已修复，{{notFound}} 条不存在，{{blocked}} 条待处理。",
  "fx.toast.fixParseFailed": "未找到结构化修复结果，issue 状态保持不变。",
  "fx.toast.fixParseIgnored": "未找到结构化修复结果：解析出的修复结果（{{count}} 条）都不属于本批 issue，issue 状态保持不变。",
  "fx.toast.fixFailed": "修复启动失败：{{error}}",
  "fx.toast.fixBusy": "已有修复任务正在运行，请等待完成或先停止跟踪。",
  "fx.toast.verifyStarted": "修复完成，已自动开始复审 {{count}} 条已修复 issue。",
  "fx.toast.verifyDone": "复审完成：{{confirmed}} 条已确认修复，{{still}} 条仍存在，{{uncertain}} 条待确认。",
  "fx.toast.verifyParseFailed": "未能从复审结果中解析出结论；修复状态保持不变，可重新解析或手动清理。",
  "fx.toast.verifyParseIgnored": "未能从复审结果中解析出结论：解析出的复核结论（{{count}} 条）都不属于本批 issue，修复状态保持不变。",
  "fx.toast.verifyExpired": "复审结果已过期：目标 issue 已被新一轮修复或审查改写，未写入任何结论。可重新解析或等待本轮结束后重新复审。",
  "fx.toast.verifyFailed": "复审启动失败：{{error}}",
  "fx.toast.verifyBusy": "已有复审任务正在运行，本次复审未启动；本轮修复结果未自动清理，请等待当前复审结束后手动处理。",
  "fx.toast.verifyWaitFix": "修复会话仍在运行或可能仍在运行，本次复审未启动；请等待修复结束（必要时先继续跟踪旧会话）后重试，本轮修复结果未自动清理。",
  "fx.toast.fixWaitVerify": "复审会话仍在运行或可能仍在运行，本次修复未启动；请等待复审结束，避免复审基于半成品代码下结论。",
  "fx.parse.reason.fenceMissing": "结果块（```{{fence}}）不存在。",
  "fx.parse.reason.jsonInvalid": "结果块（```{{fence}}）里的 JSON 不合法。{{detail}}",
  "fx.parse.reason.detailEmpty": "该结果块为空（没有内容），请让 AI 重发结构化结果。",
  "fx.parse.reason.detailAt": "第 {{line}} 行第 {{column}} 列附近无法解析。",
  "fx.parse.reason.detailAtRepaired":
    "第 {{line}} 行第 {{column}} 列附近无法解析（位置按修复后的文本换算，与原回复的行列可能略有差异）。",
  "fx.parse.reason.detailUnknown": "解析器没有给出可用的位置信息，请检查该结果块是否为完整、合法的 JSON。",
  "fx.parse.reason.shapeMismatch": "结果块（```{{fence}}）的 JSON 结构不符合要求（应为对象数组）。",
  "fx.parse.reason.rowsUnusable":
    "结果块（```{{fence}}）有 {{detail}} 个元素，但没有可用条目（字段不符合该结果块的约定）。",
  "fx.parse.reason.emptyArray":
    "结果块（```{{fence}}）为空（0 个元素），本次没有任何结论；请确认 AI 是否漏写了结果，或让它重发结构化结果。",
  "fx.parse.reason.truncated":
    "结果块（```{{fence}}）不完整：输出在生成过程中被截断，尾部条目已丢失，本次未写入任何结论。请点「请 AI 重发结果」。",
  "fx.toast.structuredRetrySent": "已请 AI 重发结构化结果，正在等待新回复。",
  "fx.toast.structuredRetryFailed": "请求 AI 重发结果失败：{{error}}",
  "fx.toast.structuredRetryFailedNoReason": "请求 AI 重发结果失败，本次未取得失败原因；请打开会话检查，或稍后重试。",
  "fx.toast.verifyBatchStarted": "第 {{batch}}/{{total}} 批复审已启动（{{count}} 条）。",
  "fx.toast.verifyBatchCreateFailed": "下一批复审会话创建失败：{{error}}；剩余批次已保留，可重新解析后继续。",
  "fx.toast.verifyBatchEmpty": "下一批复审目标已被改写，剩余批次已保留；请重新解析或重新复审。",
  "fx.toast.verifyNoTarget": "没有可复核的条目；仅「已修复」或「不存在」且尚未确认的 issue 可复核。",
  "fx.toast.verifyRestarted": "已重新发起复审 {{count}} 条已修复 issue。",
  "fx.toast.recheckStarted": "已发起定向审查 {{count}} 条「不存在」issue。",
  "fx.toast.recheckBatchStarted": "第 {{batch}}/{{total}} 批定向审查已启动（{{count}} 条）。",
  "fx.toast.recheckDone":
    "定向审查完成：{{confirmed}} 条确认仍不存在，{{still}} 条旧结论被推翻并退回待修复，{{uncertain}} 条待确认。",
  "fx.toast.mixedDone":
    "复核完成：{{confirmed}} 条维持原结论，{{still}} 条原结论被推翻并退回待修复，{{uncertain}} 条待确认。",
  "fx.toast.fixConflict": "选中的 issue 正在修复中，或与可能仍在运行的修复会话重叠；请取消勾选这些 issue，或先继续跟踪、等待当前修复结束。",
  "fx.toast.autoFixStarted": "审查完成，已自动开始修复 {{count}} 条待修复 issue。",
  "fx.toast.autoFixConfirm": "自动修复等待确认：请先核对本次修复范围，确认后再开始修复。",
  "fx.toast.autoFixPending": "审查完成：检测到 {{count}} 条待修复 issue，但当前有未关闭的弹窗；已保留本次范围，可从 issue 列表点「开始自动修复」。",
  "fx.toast.autoFixDeferred": "审查完成：本次 {{count}} 条待修复 issue 暂不能自动修复（复审或修复仍在进行）；已保留本次范围，可从 issue 列表点「开始自动修复」。",
  "fx.toast.autoFixDeferredHeadless": "审查完成：检测到 {{count}} 条待修复 issue。该项目不在当前窗口，自动修复尚未确认，已保留本次范围；回到该项目后可从 issue 列表点「开始自动修复」。",
  "fx.toast.fixBatchStarted": "第 {{batch}}/{{total}} 批修复已启动（{{count}} 条）。",
  "fx.toast.fixAllDone": "全部 {{batches}} 批修复完成。",
  "fx.toast.stagedFiles": "已自动暂存 {{count}} 个文件：{{files}}。{{skipped}}",
  "fx.toast.stagedPartialFiles": "已暂存 {{staged}} 个文件：{{files}}；{{failed}} 个候选文件未暂存（可在终端手动处理）。{{filtered}}",
  "fx.toast.stageUnconfirmed":
    "自动暂存已跳过：没有可确认的本轮改动文件（候选可能未改动、已被忽略或路径基准不一致）。候选文件：{{files}}。{{filtered}}",
  "fx.toast.stagePathRejected":
    "自动暂存已跳过：{{count}} 个候选路径包含无法安全传给 git 的字符，未执行 git add。候选：{{files}}。",
  "fx.toast.stageStatusUnavailable": "自动暂存已跳过：无法读取当前 Git 改动状态（{{error}}）。",
  "fx.toast.stageFailed": "自动暂存失败：{{error}}",
  "fx.toast.stageManualDone": "已补做自动暂存：本轮修复的改动已进入暂存区。",
  "fx.toast.stageManualEmpty": "未执行暂存：本轮没有可确认的改动文件。",
  "fx.toast.stageManualFailed": "暂存失败：请在终端查看 Git 输出，或手动执行 git add。",
  "fx.toast.stageManualDeferred": "暂存未执行：该项目当前不可用，请稍后重试。",
  "fx.toast.stageManualUnavailable": "暂存不可用：无法读取该项目的状态。",
  "fx.toast.cleanupManualDone": "已清理：{{issues}} 条 issue，{{sessions}} 个会话。",
  "fx.toast.cleanupManualEmpty": "没有可清理的内容。",
  "fx.toast.cleanupManualDeferred": "清理未执行：该项目当前不可用，请稍后重试。",
  "fx.toast.cleanupManualFailed": "清理未完全成功：{{error}}",
  "fx.toast.cleanupManualUnavailable": "清理不可用：无法读取该项目的状态。",
  "fx.toast.resumeTrackingUnavailable": "继续跟踪不可用：无法读取该项目的状态。",
  "fx.toast.retryParseUnavailable": "重新解析不可用：无法读取该项目的状态。",
  "fx.toast.stageNotFoundSkipped":
    "自动暂存已跳过：本轮候选文件都只被「不存在」条目声明（这些记录通常表示代码未改动）。候选：{{files}}。",
  "fx.stage.description": "自动暂存本轮修复改动（git add）",
  "fx.stage.statusDescription": "读取 Git 改动状态（只读 git status）",
  "fx.stage.fileListMore": "{{names}}，另有 {{count}} 个",
  "fx.stage.pathFiltered": "另有 {{count}} 个候选路径包含无法安全传给 git 的字符，未自动暂存。",
  "fx.stage.repoPathFiltered": "仓库内另有 {{count}} 个改动文件因文件名无法安全传给 git 而未参与自动暂存（与本轮修复无关）。",
  "fx.stage.blockedNotice": "另有 {{count}} 个只来自「待处理」条目的候选文件本轮未暂存（可能未改动或路径基准不一致）：{{files}}。如确有改动，请在终端手动暂存。",
  "fx.stage.blockedStaged": "其中 {{files}} 只来自「待处理」条目，已连同这些文件里修复前已有的改动一并暂存（路径以仓库根为基准）；如不需要，可用 git restore --staged 回退。",
  "fx.stage.notFoundSkipped":
    "另有 {{count}} 个文件只被「不存在」条目声明，本轮未暂存（这些记录通常表示代码未改动）；如确有改动，请在终端手动暂存。",
  "fx.stage.wholeFileNotice": "这些文件按整文件暂存，可能包含修复前已有的改动。",
  "fx.stage.sshUnsupported": "SSH 项目不支持自动暂存，请在远端仓库手动执行 git add。",
  "fx.toast.autoCleanupDone": "自动清理完成：已归档 {{count}} 条已修复 issue，处理 {{sessions}} 个会话。",
  "fx.toast.autoCleanupDeleted": "自动清理完成：已删除 {{count}} 条已修复 issue，处理 {{sessions}} 个会话。",
  "fx.toast.autoCleanupFailed": "自动清理未完全成功：{{error}}",
  "fx.toast.autoCleanupDoneSkipped":
    "自动清理完成：已归档 {{count}} 条已修复 issue，处理 {{sessions}} 个会话；{{skipped}} 个会话仍在运行或无法确认运行状态，已保留，可在「处理结果」中手动清理。",
  "fx.toast.autoCleanupDeletedSkipped":
    "自动清理完成：已删除 {{count}} 条已修复 issue，处理 {{sessions}} 个会话；{{skipped}} 个会话仍在运行或无法确认运行状态，已保留，可在「处理结果」中手动清理。",
  "fx.toast.autoCleanupDowngraded":
    "自动清理已改为归档：无法读取会话运行状态，{{skipped}} 个会话已全部保留；{{count}} 条已修复 issue 已归档（原动作为删除，为避免不可恢复已改为归档），确认会话已结束后可在「处理结果」中删除。",
  "fx.toast.autoCleanupBaselineArchived":
    "自动清理完成：已归档 {{count}} 条已修复 issue，处理 {{sessions}} 个会话；本轮缺少启动时间基准（旧版本启动的修复轮次），{{baseline}} 个审查会话未自动清理，可在「处理结果」中手动确认后处理。",
  "fx.toast.autoCleanupBaselineArchivedSkipped":
    "自动清理完成：已归档 {{count}} 条已修复 issue，处理 {{sessions}} 个会话；本轮缺少启动时间基准（旧版本启动的修复轮次），{{baseline}} 个审查会话未自动清理，另有 {{skipped}} 个会话仍在运行或无法确认运行状态，已保留；均可在「处理结果」中手动处理。",
  "fx.toast.autoCleanupBaselineDeleted":
    "自动清理完成：已删除 {{count}} 条已修复 issue，处理 {{sessions}} 个会话；本轮缺少启动时间基准（旧版本启动的修复轮次），{{baseline}} 个审查会话未自动清理，可在「处理结果」中手动确认后处理。",
  "fx.toast.autoCleanupBaselineDeletedSkipped":
    "自动清理完成：已删除 {{count}} 条已修复 issue，处理 {{sessions}} 个会话；本轮缺少启动时间基准（旧版本启动的修复轮次），{{baseline}} 个审查会话未自动清理，另有 {{skipped}} 个会话仍在运行或无法确认运行状态，已保留；均可在「处理结果」中手动处理。",
  "fx.toast.archived": "已归档 {{count}} 条 issue。",
  "fx.toast.deleted": "已删除 {{count}} 条 issue。",
  "fx.toast.cleanupDone": "处理完成：{{issues}} 条 issue，{{sessions}} 个会话。",
  "fx.toast.cleanupFailed": "处理失败：{{error}}",
  "fx.toast.noSelection": "请先勾选 issue。",
  "fx.toast.noProject": "请先打开一个项目。",
  "fx.toast.gitUnavailable": "未检测到 Git 仓库，将改为审查当前项目代码。",
  "fx.toast.restored": "已恢复该 issue。",

  "fx.review.title": "代码审查",
  "fx.review.description": "选择要审查的 Git 变更范围，AI 只做分析、不修改文件。",
  "fx.review.scope": "审查范围",
  "fx.review.staged": "已暂存变更",
  "fx.review.unstaged": "工作区变更",
  "fx.review.commits": "提交记录",
  "fx.review.noStaged": "暂无已暂存的变更",
  "fx.review.noUnstaged": "暂无工作区变更",
  "fx.review.noCommits": "暂无提交记录",
  "fx.review.noCommitsPanel": "提交记录尚未读取，可点击刷新重试",
  "fx.review.loadingCommits": "正在读取…",
  "fx.review.commitsLoaded": "已读取 {{count}} 条提交",
  "fx.review.commitsFailed": "读取提交记录失败：{{error}}",
  "fx.review.commitsDenied": "脚本未声明 mcpSecrets 隐私域，请在元数据头补充后重新安装脚本",
  "fx.review.commitsNoRepo": "当前目录不是 Git 仓库，无法读取提交记录",
  "fx.review.commitsToolUnavailable": "内置终端工具不可用：请在 MCP 面板为当前项目启用 Terminal（bash）后重试",
  "fx.review.selectAll": "全选",
  "fx.review.clearAll": "取消全选",
  "fx.review.note": "补充审查重点（可选）",
  "fx.review.notePlaceholder": "例如：重点关注性能、并发安全、错误处理...",
  "fx.review.start": "开始审查",
  "fx.review.cancel": "取消",
  "fx.review.loading": "正在加载 Git 信息...",
  "fx.review.error": "读取 Git 变更失败：{{error}}",
  "fx.review.noChanges": "没有勾选任何变更。将让 AI 直接审查当前项目代码。",
  "fx.review.selected": "已选 {{count}} 项",
  "fx.review.currentCode": "直接审查当前项目代码（不附带 diff）",
  "fx.review.repo": "仓库 {{path}}",
  "fx.review.branch": "分支 {{branch}}",
  "fx.review.promptBranch": "当前分支",
  "fx.review.refresh": "刷新",
  "fx.review.empty": "没有可审查的内容",
  "fx.review.notRepo": "当前工作目录不是 Git 仓库",
  "fx.review.notRepoHint": "请先在一个 Git 仓库中打开项目，再使用代码审查。",
  "fx.review.busy": "正在创建审查会话…",
  "fx.review.scopeCurrent": "当前代码",
  "fx.review.scopeChanges": "{{count}} 项变更",
  "fx.review.statusLimitHit":
    "变更过多，Git 仅返回了部分变更。下方列表与本次审查范围可能不完整；可在 Git 设置中调大变更数量上限，或分批审查。",
  "fx.review.commitsDescription": "读取 Git 提交记录（只读 git log）",
  "fx.title.review": "代码审查 · {{project}} · {{time}}",
  "fx.title.fix": "缺陷修复 · {{project}} · {{count}} 项 · {{time}}",
  "fx.title.verify": "修复复审 · {{project}} · {{count}} 条已修复 · {{time}}",
  "fx.title.verifyBatch": "修复复审 · {{project}} · {{count}} 条 · 第 {{batch}}/{{total}} 批 · {{time}}",
  "fx.title.recheck": "定向审查 · {{project}} · {{count}} 条 · {{time}}",
  "fx.title.recheckBatch": "定向审查 · {{project}} · {{count}} 条 · 第 {{batch}}/{{total}} 批 · {{time}}",
  "fx.title.verifyMixed": "只读复核 · {{project}} · {{count}} 条 · {{time}}",
  "fx.title.fixBatch": "缺陷修复 · {{project}} · {{count}} 项 · 第 {{batch}}/{{total}} 批 · {{time}}",
  "fx.fix.scopeIssues": "{{count}} 条 issue",
  "fx.verify.scope": "复审 {{count}} 条已修复 issue",
  "fx.verify.scopeBatch": "复审 {{count}} 条已修复 issue（第 {{batch}}/{{total}} 批）",
  "fx.verify.recheckScope": "定向审查 {{count}} 条「不存在」issue",
  "fx.verify.recheckScopeBatch": "定向审查 {{count}} 条「不存在」issue（第 {{batch}}/{{total}} 批）",
  "fx.verify.mixedScope": "复核 {{count}} 条 issue（已修复 {{fixed}} 条、不存在 {{notFound}} 条）",
  "fx.verify.mixedScopeBatch": "复核 {{count}} 条 issue（第 {{batch}}/{{total}} 批）",
  "fx.verify.title": "复审确认",
  "fx.verify.recheckTitle": "定向审查确认",
  "fx.verify.confirm": "将新建只读会话并自动发送提示词，复核选中的 {{count}} 条已修复 issue（共 {{batches}} 批）。复审会消耗模型调用，但不会修改代码。",
  "fx.verify.confirmRecheck":
    "将新建只读会话并自动发送提示词，定向复核选中的 {{count}} 条「不存在」issue（共 {{batches}} 批）：确认仍不存在，或推翻旧结论并退回待修复。复核会消耗模型调用，但不会修改代码。",
  "fx.verify.confirmMixed":
    "将新建只读会话并自动发送提示词，复核选中的 {{count}} 条 issue（其中已修复 {{fixed}} 条、不存在 {{notFound}} 条，共 {{batches}} 批）。复核会消耗模型调用，但不会修改代码。",
  "fx.verify.start": "开始复审",
  "fx.verify.recheckStart": "开始定向审查",
  "fx.verify.busy": "正在创建复审会话…",

  "fx.fix.title": "批量修复",
  "fx.fix.confirm": "将新建会话，按修复流程处理选中的 {{count}} 条 issue。修复会话不会执行 Git 写操作。",
  "fx.fix.stageNotice":
    "已开启「全部修复完成后自动暂存改动」：整条自动化链收尾时（开启复审则等复审结束，否则全部批次修复完成）对本轮修复结果里声明的文件执行 git add；这些文件按整文件暂存，文件里修复前已有的改动也会一并进入暂存区，提示中会说明。「不存在」条目声明的文件不参与自动暂存；只被「待处理」条目声明、仍有改动的文件会继续作为候选，并在提示中单独计数。不使用 git add -A，也不会提交。",
  "fx.fix.start": "开始修复",
  "fx.fix.cancel": "取消",
  "fx.fix.note": "修复流程",
  "fx.fix.step1": "逐条取证，确认问题真实存在",
  "fx.fix.step2": "并行只读取证，输出涉及文件清单",
  "fx.fix.step3": "冲突分析：文件重叠串行，其余并行",
  "fx.fix.step4": "最小范围实施，统一验证",
  "fx.fix.step5": "输出结构化结果，自动回写状态",
  "fx.fix.tooMany": "本轮 {{count}} 条，建议单次不超过 {{limit}} 条以保证质量。",
  "fx.fix.parallel": "并行上限：{{count}}（可在设置中调整）",
  "fx.fix.batchHint": "共 {{count}} 条，将分 {{batches}} 批执行，每批最多 {{limit}} 条；每批完成后自动新建会话继续下一批。",
  "fx.fix.scopeBatch": "{{count}} 条 issue（第 {{batch}}/{{total}} 批）",
  "fx.fix.busy": "正在创建修复会话…",

  "fx.cleanup.title": "处理本轮结果",
  "fx.cleanup.issues": "项目 issue",
  "fx.cleanup.archivedSelected": "归档选中",
  "fx.cleanup.deleteSelected": "删除选中",
  "fx.cleanup.archiveAll": "归档全部",
  "fx.cleanup.deleteAll": "删除全部",
  "fx.cleanup.confirmArchiveAll": "确认归档全部 {{count}} 条 issue、{{sessions}} 个会话？issue 与会话（审查 / 修复 / 复审）都按归档处理；归档后可在「已归档」筛选与归档列表中恢复。",
  "fx.cleanup.confirmDeleteAll": "确认删除全部 {{count}} 条 issue、{{sessions}} 个会话？删除不可恢复，被删会话的来源入口会一并清空。",
  "fx.cleanup.archiveAllOk": "确认归档",
  "fx.cleanup.deleteAllOk": "确认删除",
  "fx.cleanup.allRunningHint": "仍有会话在运行或可能仍在运行：「全部」会连会话一起处理，请先等待其结束后重试。",
  "fx.cleanup.allRiskHint": "历史会话的运行状态无法确认：请先在下方勾选风险确认，再执行全部处理。",
  "fx.cleanup.sessions": "会话处理",
  "fx.cleanup.reviewSession": "审查会话",
  "fx.cleanup.fixSession": "修复会话",
  "fx.cleanup.verifySession": "复核会话",
  "fx.cleanup.keep": "保留",
  "fx.cleanup.archive": "归档",
  "fx.cleanup.delete": "删除",
  "fx.cleanup.confirm": "确认处理",
  "fx.cleanup.cancel": "取消",
  "fx.cleanup.noSessions": "暂无可处理的会话",
  "fx.cleanup.noIssues": "没有需要处理的 issue。",
  "fx.cleanup.sessionGroup": "{{label}} · {{count}} 个会话",
  "fx.cleanup.fixedHint": "已修复的 issue 默认勾选；「不存在」、修复中或待修复项需手动勾选后才会一并处理。「归档全部 / 删除全部」会把全部未归档 issue 与会话按同一动作一起处理。",
  "fx.cleanup.deleteWarn": "删除 issue 与删除会话都不可恢复。",
  "fx.cleanup.runningTag": "运行中",
  "fx.cleanup.runningBlocked": "会话仍在运行，已取消清理。请等待其完成，或先停止跟踪。",
  "fx.cleanup.runningHint": "会话仍在运行，暂不可归档或删除。",
  "fx.cleanup.detachedHint": "跟踪已停止，但会话可能仍在运行；删除会丢失后续消息。",
  "fx.cleanup.historicalHint": "历史会话不在当前跟踪中，工作台无法确认其是否仍在运行；归档可恢复，删除不可恢复。",
  "fx.cleanup.riskAck": "我已确认这些会话均已结束，仍要继续",
  "fx.cleanup.unverifiedBlocked": "有会话无法确认运行状态，已取消清理。请确认其结束后重试。",
  "fx.cleanup.open": "处理结果",

  "fx.error.projectSwitched": "项目已切换，操作已取消。",
  "fx.error.saveFailed": "保存失败：{{error}}",
  "fx.error.loadCorrupt": "本地数据损坏，原始内容已备份到 {{key}}；本次以空列表启动。",
  "fx.error.storageRead": "读取本地数据失败：{{error}}",
  "fx.error.storageBackup": "本地数据损坏且备份失败：{{error}}；已暂停写入以避免覆盖原始数据。",
  "fx.error.storageBlocked": "本地数据读取失败，已暂停写入以避免覆盖原始数据。",

  "fx.delete.title": "删除 issue",
  "fx.delete.confirm": "确定删除选中的 {{count}} 条 issue 吗？此操作不可恢复。",
  "fx.delete.fixingHint": "其中 {{count}} 条处于修复中，删除后不会再回写修复结果。",
  "fx.delete.ok": "删除",
  "fx.delete.cancel": "取消",

  "fx.settings.title": "设置",
  "fx.settings.open": "设置",
  "fx.settings.descGlobal": "全局设置，对所有项目生效",
  "fx.settings.descProject": "执行参数仅对「{{project}}」生效",
  "fx.settings.groupScope": "作用范围",
  "fx.settings.groupExecution": "执行",
  "fx.settings.groupReview": "审查与修复",
  "fx.settings.groupAutomation": "自动化",
  "fx.settings.groupInterface": "界面",
  "fx.settings.showMonitor": "显示修复执行胶囊",
  "fx.settings.showMonitorHint": "关闭后窗口顶部的修复执行浮层不再显示。",
  "fx.settings.showMonitorHintDetail": "只隐藏显示，后台仍照常跟踪执行进度；重新开启后胶囊会回到上次的位置。",
  "fx.settings.more": "详情",
  "fx.settings.less": "收起",
  "fx.settings.unsaved": "有未保存的改动",
  "fx.settings.saving": "保存中…",
  "fx.settings.discardConfirm": "有尚未保存的改动，关闭后会丢失。",
  "fx.settings.discard": "放弃改动",
  "fx.settings.keepEditing": "继续编辑",
  "fx.settings.scope": "作用范围",
  "fx.settings.scopeGlobal": "全局默认",
  "fx.settings.scopeProject": "仅当前项目",
  "fx.settings.scopeHint": "「仅当前项目」只覆盖 API 供应商、模型与并行上限；其它设置始终对所有项目生效。",
  "fx.settings.scopeHintDetail": "每个项目需要单独设置一次，未设置的项目沿用全局默认。",
  "fx.settings.scopeProjectNone": "本项目尚未设置独立执行参数，当前沿用全局默认。",
  "fx.settings.scopeEffective": "当前生效：{{profile}} · {{model}} · 并行上限 {{count}}",
  "fx.settings.scopeEffectiveUnavailable":
    "当前生效：全局默认（{{profile}} · {{model}} · 并行上限 {{count}}）—— 本项目独立设置读取失败",
  "fx.settings.overrideUnavailable":
    "本项目独立执行设置读取失败（{{error}}），当前按全局默认生效；请检查本地存储键 {{key}} 后重试。",
  "fx.settings.scopeGlobalActive": "本项目已有独立执行设置：在「全局默认」下保存会清除它，让本项目重新跟随全局。",
  "fx.settings.scopeGlobalSaveHint": "点「保存」将清除本项目的独立执行设置，恢复跟随全局默认。",
  "fx.settings.unsavedWithClear": "有未保存的改动；保存会清除本项目的独立执行设置。",
  "fx.settings.clearProjectConfirm": "保存会同时清除本项目的独立执行设置，本项目之后重新跟随全局默认。",
  "fx.settings.clearProjectConfirmOk": "保存并清除",
  "fx.settings.projectOverrideClear": "清除本项目独立设置",
  "fx.settings.projectOverrideCleared": "已清除本项目的独立执行设置，恢复跟随全局默认。",
  "fx.settings.projectOverrideClearFailed": "清除失败：{{error}}",
  "fx.settings.clearOverrideFailed": "清除本项目的独立执行设置失败：{{error}}。请重试。",
  "fx.settings.partialSaveClearFailed": "全局设置已保存，但清除本项目的独立执行设置失败：{{error}}。请重试。",
  "fx.settings.savedScope": "已保存，仅对「{{project}}」生效。",
  "fx.settings.groupGlobalNote": "此分组始终写入全局默认，对所有项目生效。",
  "fx.settings.savedGlobalOnly": "已保存：本次改动写入全局默认，对所有项目生效。",
  "fx.settings.savedGlobalCleared": "已保存：已清除本项目的独立执行设置，恢复跟随全局默认。",
  "fx.settings.savedScopeMixed": "已保存：执行参数仅对「{{project}}」生效，自动化与修复范围等设置写入全局默认。",
  "fx.settings.reviewMode": "审查方式",
  "fx.settings.reviewModeHint": "「默认」在点击审查时先选范围；两个具体范围会直接开始审查。",
  "fx.settings.reviewModeHintDetail": "所选范围没有可审查的变更时，改为打开范围选择。",
  "fx.settings.reviewMode.default": "默认",
  "fx.settings.reviewMode.staged": "已暂存变更",
  "fx.settings.reviewMode.unstaged": "工作区变更",
  "fx.settings.parallel": "并行上限",
  "fx.settings.parallelHint": "限制单轮并行取证与实施的条目数；超出上限的修改排队执行。",
  "fx.settings.parallelHintDetail": "该值写入修复提示词，不改变宿主实际并发能力。",
  "fx.settings.parallelRange": "范围 {{min}} - {{max}}，默认 {{default}}。",
  "fx.settings.parallelInvalid": "请输入 {{min}} - {{max}} 之间的整数。",
  "fx.settings.parallelFollowGlobal": "留空表示沿用全局默认（{{count}}）。",
  "fx.settings.parallelBlankDefault": "留空将使用默认值 {{count}}。",
  "fx.settings.apiProfile": "API 供应商",
  "fx.settings.apiProfileHint": "选择审查 / 修复 / 复审会话使用的 API 档案；「跟随全局设置」沿用宿主当前激活的档案。",
  "fx.settings.apiProfileHintDetail": "切换只影响之后新建的会话。",
  "fx.settings.apiProfileFollow": "跟随全局设置",
  "fx.settings.apiProfileFollowBadge": "默认",
  "fx.settings.apiProfileActiveBadge": "当前启用",
  "fx.settings.apiProfileSearch": "搜索 API 档案",
  "fx.settings.apiProfilesLoading": "正在读取 API 档案…",
  "fx.settings.apiProfileNoHit": "没有匹配的 API 档案。",
  "fx.settings.apiProfilesEmpty": "宿主中还没有 API 档案，可先在全局设置中创建。",
  "fx.settings.apiProfilesFailed": "API 档案清单读取失败，可保存其它设置后重试。",
  "fx.settings.apiProfileMissing": "已保存的档案「{{name}}」不在当前清单中（可能已被删除或改名）。请改为「跟随全局设置」并保存，否则每轮新建会话都会先重试一次。",
  "fx.settings.apiProfileClear": "改为跟随全局",
  "fx.settings.model": "模型",
  "fx.settings.modelHint": "会话首个回合使用的模型；「跟随供应商默认」沿用所绑档案的主模型。",
  "fx.settings.modelHintProject": "仅覆盖本项目的模型；「跟随全局设置」会删除本项目覆盖。",
  "fx.settings.modelHintDetail": "只影响之后新建的会话，不修改档案里的模型配置。",
  "fx.settings.modelFollow": "跟随供应商默认",
  "fx.settings.modelFollowBadge": "默认 · {{model}}",
  "fx.settings.modelFollowDefaultBadge": "档案默认",
  "fx.settings.modelFollowGlobal": "跟随全局设置",
  "fx.settings.modelFollowGlobalBadge": "全局 · {{model}}",
  "fx.settings.modelFollowGlobalDefaultBadge": "全局默认",
  "fx.settings.modelSearch": "搜索或输入模型名",
  "fx.settings.modelNoHit": "没有匹配的模型。",
  "fx.settings.modelMissing": "已保存的模型「{{name}}」不在当前供应商返回的清单中（可能属于其它渠道）。请改为跟随默认或重新选择。",
  "fx.settings.modelClear": "改为跟随默认",
  "fx.settings.modelUseCustom": "使用「{{model}}」",
  "fx.settings.modelCustomBadge": "自定义",
  "fx.settings.modelEmpty": "该供应商返回的模型清单为空，可直接输入模型名。",
  "fx.settings.modelEnterHint": "方向键选择，Enter 确认；输入完整模型名可直接使用。",
  "fx.settings.modelsLoading": "正在读取模型清单…",
  "fx.settings.modelsNoProfile": "当前没有可用的 API 供应商；请先选择供应商，或直接输入模型名。",
  "fx.settings.modelsFailed": "模型清单读取失败（网络、凭据或超时）。可直接输入模型名，或重试。",
  "fx.settings.modelsUnavailable": "该供应商未返回模型清单，可在搜索框中直接填写模型名。",
  "fx.settings.severityScope": "纳入修复范围",
  "fx.settings.severityScopeHint": "勾选的严重程度才会写入 issue 清单并纳入修复。",
  "fx.settings.severityScopeHintDetail": "全部取消时恢复默认范围（严重 + 一般）。",
  "fx.settings.severityLastKeep": "至少保留一项严重程度。",
  "fx.settings.autoFix": "审查完成后自动开始修复",
  "fx.settings.autoFixHint": "审查完成后自动修复本次新增或重开的 issue；首次使用需确认一次。",
  "fx.settings.autoFixHintDetail":
    "设置读取失败、修复或复审仍在进行、或有未关闭的弹窗时，先保留范围等待确认，不会静默开始修复。",
  "fx.settings.stageAfterFix": "全部修复完成后自动暂存改动",
  "fx.settings.stageAfterFixHint": "自动化链结束后，对本轮修复声明的文件执行 git add（不提交）。",
  "fx.settings.stageAfterFixHintDetail":
    "按整文件暂存，修复前已有的改动也会进入暂存区；「不存在」结果声明的文件不参与。",
  "fx.settings.verify": "修复后自动复审（验证闭环）",
  "fx.settings.verifyHint": "全部修复完成后，用只读会话逐条复核已修复的 issue。",
  "fx.settings.verifyHintDetail": "复核未通过会退回待修复；待确认项不参与自动清理。",
  "fx.settings.autoCleanup": "全部修复完成后自动清理",
  "fx.settings.autoCleanupHint": "全部修复完成后，处理本轮已修复的 issue 与下方勾选的会话类型。",
  "fx.settings.autoCleanupHintDetail": "「不存在」的条目不会自动清理，请在「处理结果」中确认后处理。",
  "fx.settings.autoCleanupAction": "自动清理动作",
  "fx.settings.cleanupArchive": "归档（可恢复）",
  "fx.settings.cleanupDelete": "删除（不可恢复）",
  "fx.settings.autoCleanupSessions": "自动清理会话范围",
  "fx.settings.autoCleanupSessionsHint": "只处理本轮被自动清理动作覆盖的会话；未勾选的类型保留。",
  "fx.settings.autoCleanupSessionsHintDetail":
    "只处理本轮由「自动清理动作」覆盖的会话；未勾选的类型会保留，可在「处理结果」中手动清理。默认勾选修复会话与复审会话，审查会话默认保留；勾选审查会话时，只有其来源条目已全部修复的审查会话会被清理，仍被不存在、待修复、修复中或被复审退回条目引用的来源会话会保留，避免来源链接失效与证据丢失；全部取消时只处理 issue。",
  "fx.settings.save": "保存",
  "fx.settings.cancel": "取消",
  "fx.settings.saved": "设置已保存。",
  "fx.settings.failed": "设置保存失败：{{error}}",
  "fx.settings.overrideReadFailed": "读取本项目的独立执行设置失败，本次保存已取消，以免覆盖磁盘上原有的其它字段；请检查本地存储后重试。读取失败原因：{{error}}",
  "fx.settings.readFailed": "设置读取失败，本次改动仅在当前会话内生效，未写入本地存储；请检查本地存储后重试。",
  "fx.settings.loadFailedNotice":
    "设置读取失败，当前显示的是默认值。保存只会写入你实际改动的项，未改动项保留本地存储中的原值。",
  "fx.settings.unchanged": "设置未修改，无需保存。",

  "fx.confirm.title": "确认操作",
  "fx.confirm.cancel": "取消",
  "fx.confirm.ok": "确认",

  "fx.prompts.title": "自定义提示词",
  "fx.prompts.open": "自定义提示词",
  "fx.prompts.description":
    "三类提示词的固定规则保持只读；下面的附加要求在启用后会注入对应提示词，留空或关闭时行为与默认一致。",
  "fx.prompts.slot.review": "审查附加指令",
  "fx.prompts.slot.fix": "修复附加约束",
  "fx.prompts.slot.verify": "复审附加要求",
  "fx.prompts.slotHint.review": "启用后追加到审查提示词的固定规则之后，每次审查生效。",
  "fx.prompts.slotHint.fix": "启用后追加到修复提示词的硬性约束之后，每批修复生效。",
  "fx.prompts.slotHint.verify": "启用后追加到复审提示词的复核方法之后，每批复审生效。",
  "fx.prompts.placeholder.review": "例如：重点关注空指针与异常处理；忽略样式类问题。",
  "fx.prompts.placeholder.fix": "例如：修改后运行 pnpm test；不要改动 src/legacy 目录。",
  "fx.prompts.placeholder.verify": "例如：优先核对类型定义与文档是否同步更新。",
  "fx.prompts.chars": "{{count}} / {{max}} 字符",
  "fx.prompts.conflictNote":
    "附加要求仅作为补充关注点与工作方式偏好；与只读约束、安全规则或结构化输出要求冲突时，以插件固定规则为准。",
  "fx.prompts.defaultRules": "默认固定规则（只读）",
};

export {
  PANEL_ID,
  STORE_PREFIX,
  STORE_VERSION,
  SETTINGS_KEY,
  PROJECT_SETTINGS_PREFIX,
  MONITOR_KEY,
  MONITOR_VERSION,
  MONITOR_FINISHED_KEEP_MS,
  MONITOR_MAX_ENTRIES,
  FIX_HISTORY_LIMIT,
  STAGE_RUN_STALE_MS,
  STAGE_RUN_RECOVER_MS,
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
  DEFAULT_PARALLEL_LIMIT,
  MIN_PARALLEL_LIMIT,
  MAX_PARALLEL_LIMIT,
  SESSION_MISSING_POLLS,
  SESSION_MISSING_RECHECK_POLLS,
  MAX_DIFF_CHARS,
  MAX_TOTAL_DIFF_CHARS,
  MAX_VERIFY_BATCH_ISSUES,
  MAX_VERIFY_PROMPT_CHARS,
  MAX_VERIFY_FILES_PER_ISSUE,
  COMMIT_LIMIT,
  COMMIT_COMMAND_LIMIT,
  COMMIT_FIELD_SEP,
  BASH_TOOL_NAMES,
  TREE_IGNORED_DIRS,
  TREE_LOAD_LIMIT,
  ISSUE_STATUS,
  VERIFY_STATUSES,
  SEVERITY,
  ISSUE_SEVERITIES,
  DEFAULT_ISSUE_SEVERITIES,
  CLEANUP_SESSION_KINDS,
  DEFAULT_AUTO_CLEANUP_SESSION_KINDS,
  CUSTOM_PROMPT_SLOTS,
  MAX_CUSTOM_PROMPT_CHARS,
  FALLBACK,
};