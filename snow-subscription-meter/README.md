# 订阅余量（snow-subscription-meter）

Snow App 客户端脚本插件：在聊天输入栏常驻一个入口按钮，悬停展开 Snow AI Router 的订阅余量，未登录时点击登录。

- 插件类型：客户端脚本插件（`.user.js`，无 `plugin.json`）
- 插件 ID：`com.snow.subscription-meter`
- 产物：`dist/snow-subscription-meter.user.js`
- 数据来源：
  - `GET /api/subscription/self`（Bearer access token）：订阅状态、各窗口用量与重置时间
  - `GET /api/subscription/plans`（Bearer access token）：计划标题与每个窗口的额度上限
  - `GET /api/status`（公开）：`quota_per_unit`（quota 与货币的换算比例）与 `quota_display_type`（USD / CNY / TOKENS）

## 功能范围

- **入口**：聊天输入框工具栏左组，默认排在翻译助手入口右侧（其次修复工作台扳手、yolo 徽章之后）；工具栏未渲染时回退到官方插槽 `chat.input.actions`，保证入口不丢。
- **悬停查看**：鼠标移入入口约 140ms 展开浮层，移出约 260ms 收起；浮层内可停留操作。点击入口固定浮层，再次点击或点击浮层外部关闭，Esc 关闭。
- **钉住**：浮层顶部的图钉按钮把各配额窗口的剩余百分比（如「5h 68% · 周 92%」）做成小按钮，钉在宿主顶栏「检查点时间轴」左侧；按钮图标为刷新，点击即刷新订阅余量，刷新中图标旋转。取消钉住在浮层里再点一次图钉按钮；钉住状态保存在本机，重启应用后按上次选择恢复。
- **未登录**：入口显示提示点，悬停展开登录视图；点击入口直接进入登录视图。
- **登录**：
  - 「在浏览器中登录」打开 `https://<server>/profile`（宿主主窗口的 `window.open` 会转交系统浏览器），旁边提供「复制链接」兜底；打开失败时也会提示用复制链接。
  - 站点没有对第三方开放 OAuth 授权端点，浏览器登录态（cookie / localStorage）无法被脚本读取，因此需要在站点「个人设置 → 访问令牌」生成并复制一个令牌，回到浮层粘贴。
  - 粘贴后点「保存并验证」——脚本先请求 `/api/subscription/self` 验证，成功才写入本机存储，失败不落盘。
- **主视图**（与站点订阅页同口径）：计划名 + 订阅号 + 状态 + 剩余天数、到期时间；每个配额窗口一行显示「已用/上限」金额、「剩余 N%」、下一次重置时间与已用进度条；底部显示累计已用与更新时间。
- **金额换算**：`quota / quota_per_unit`，币种跟随站点 `/api/status` 的 `quota_display_type`（`USD` 显示 `$`，`CNY` 显示 `¥`，其它币种用大写代码前缀），计划 `currency` 仅在展示类型缺失时兜底；`TOKENS` 时不做除法，直接显示原始额度。只切换币种符号，不做汇率换算。整数金额不带小数，`>=1` 保留两位，`<1` 保留四位（如 `$150`、`$12.36`、`¥150`）。未取得 `quota_per_unit` 时金额显示 `—` 并给出提示，不按默认值猜测。
- **设置**：服务地址（默认 `https://kfccrazythursday.com`，会补协议并去掉尾部 `/v1`）与自动刷新间隔（60 秒到 30 分钟，最低 30 秒）。
- **自动刷新**：默认每 5 分钟拉取一次；打开浮层时可用刷新按钮手动拉取。获取失败保留上一次快照，并在浮层与入口上提示。

## 接口字段映射

三个接口都返回 `{ success, message, data }` 包装。`self` 的 `data.subscriptions` 与 `data.all_subscriptions` 会包含同一条订阅，脚本按 `id` 去重；计划与窗口靠 `plan_id` 关联。

| 界面             | 字段                                                                                  |
| ---------------- | ------------------------------------------------------------------------------------- |
| 计划名           | `plans[].plan.title`（按 `self.active.plan_id` 关联）                                  |
| 订阅号 / 状态    | `subscription.id` / `subscription.status`（`active` 显示「生效」）                     |
| 到期时间         | `subscription.end_time`（秒级时间戳）                                                  |
| 窗口名称         | `quota_limit_usage[].key`：`weekly` →「每周」，`custom:18000` →「5 小时」               |
| 窗口已用 / 上限  | `quota_limit_usage[].used` / `plans[].plan.quota_limits[].amount`                      |
| 剩余百分比       | `1 - used / limit`                                                                     |
| 下一次重置       | `quota_limit_usage[].window_end`                                                       |
| 累计已用         | `subscription.amount_used`                                                             |

窗口与计划额度的匹配规则：`weekly` / `daily` / `hourly` / `monthly` 按 `period` 对应；`custom:<秒>` 要求计划的 `period = custom` 且 `custom_seconds` 等于该秒数；其它周期（如 `yearly`）按原始字符串小写精确匹配。金额按 `/api/status` 的 `quota_per_unit` 换算（示例站点为 500000 quota = $1），所以 `6180995` 显示为 `$12.36`、`75000000` 显示为 `$150`。

`subscription.amount_total` 为 0 表示套餐没有设置总量上限（额度由窗口控制），因此脚本不再展示 `amount_total` / `amount_used` 的百分比，只把累计已用放在底部。

## 隐私

- 不读取宿主的 API 档案、会话、消息或密钥；元数据头不声明 `@snow-privacy`。
- access token 只保存在本机脚本存储（`GM_*`），只会随请求发往「设置」里配置的服务地址。
- 只发起本次功能所需的 GET 请求（`self` / `plans` / `status`），没有遥测。

## 本地开发

```powershell
cd snow-subscription-meter
npm install        # 首次
npm run build      # src → dist/snow-subscription-meter.user.js
npm run check      # node --check 产物
```

安装到本机（`userscripts` 域；首次 `key="new"`，更新时传已有 scriptId）：

```text
config-set scope=userscripts key="new" value={sourcePath: "D:/ai-workspace/snow-plugins/snow-subscription-meter/dist/snow-subscription-meter.user.js"}
```

脚本保存后立即生效；停用或重新安装后入口与浮层会一并移除。

## 已知限制

- access token 过期后接口返回 401/403，脚本提示重新登录；需要在浮层里重新粘贴 token，不实现 OAuth 自动刷新（脚本沙箱无法监听本地回调端口）。
- 计划列表请求失败时（网络问题或接口变更），窗口只显示已用量，不显示上限与剩余百分比；下一次刷新会自动重试。
- `/api/status` 请求失败或未返回 `quota_per_unit` 时，金额显示 `—` 并提示，不按默认 500000 猜测；未取得比例时不做 1 小时缓存，下一次刷新会自动重试。
- 只读：站点订阅页的「立即续费 / 立即重置」是写操作，插件不提供。
- 登录不能自动回跳：站点没有面向第三方的 OAuth client，访问令牌只能在浏览器会话里由站点生成，插件无法读取系统浏览器的 cookie 或 localStorage，所以「网页登录 → 复制令牌 → 粘贴」是当前唯一可靠流程。
