# MCP 页面、按钮与表单覆盖清单

本清单用于把现有 PTPP 的操作逐批接入 MCP，并让内置 AI 与手动界面复用同一套业务逻辑。它是代码盘点和验收表，不是已完成功能的宣传列表。

> **v2.2.0 RC 基线（`c82d074c`）**：自动测试已对齐为 **73/73**（`scripts/run-mv3-tests.mjs`），包含 `search_solutions.import` 的本地 `fileRef` 暂存预览确认链路。浏览器支持统一为 Chrome 官方支持、Edge Tier 2（社区可用）。

分批实施顺序和每批完成门槛见 [`MCP_PAGE_BATCH_PLAN.md`](./MCP_PAGE_BATCH_PLAN.md)。本表负责逐项追踪 capability，实施计划负责安排批次和回归范围。

## 1. 范围与状态约定

- 以 `app/src/entries/options/plugins/router.ts` 的实际路由、组件调用关系和扩展入口为准；不因 PTD 遗留文件存在而恢复未启用功能。
- 当前路由包括 7 个概览页、5 个独立设置页、常规设置的 9 个子页、3 个关于页、3 个非导航页，共 27 个叶子页面；重复别名不重复计数。
- 浏览器 action 点击直接打开 Options，没有独立 popup。另覆盖站点详情/列表/影片页面工具栏、右键菜单、地址栏搜索入口。
- 稳定 ID 描述业务操作或字段族，不绑定中文文案、CSS、DOM 坐标；同一操作出现在多处，只实现一个命令。
- 下表 `已注册` 只表示基线代码已有 MCP capability，不等于所有参数、前台同步、内置 AI 开放和真实验收都完成。`部分` 表示只能完成操作的一部分。`待接入` 表示 UI/内部业务已有但尚未统一开放。
- 下表操作 ID 是待实现的覆盖契约；实际 capability 名可在实现时合并，但必须保持逐项可追溯，不能以一个空泛的通用调用把缺口标成完成。
- 原生文件选择、权限授权、密码显隐和视觉悬浮不需要伪造鼠标操作：对应文件引用、本地敏感输入或页面状态；必须明确返回需用户输入的原因，不得假称成功。
- 本批不新增签到规则，不恢复未启用的媒体服务器功能，不实施 Native Messaging；只统一已有功能的调用与测试。Native Messaging 保留后续目标。

### 完成标准

每个操作族依次核对：`接口实现 → 共享业务入口 → 自动测试 → 真实扩展验收 → 内置 AI 适配（适用时）`。未跑的真实场景保持未验收。

真实写入测试使用明确创建的临时对象，记录修改前状态并清理；删除下载文件、覆盖真实备份等不可逆场景需要专门授权或可丢弃测试数据。报告不保存真实账号、地址、Cookie、令牌或备份内容。

## 2. 共用基础与页面状态

| 稳定 ID / 操作族 | 对应控件或字段 | 当前入口 | 基线状态 / 缺口 | 验收重点 |
| --- | --- | --- | --- | --- |
| `ui.routes` / `ui.open` | 左侧导航、返回、帮助、打开指定页面或设置子页 | `options/plugins/router.ts`、`Layout/Navigation.vue`、`openOptionsPage` | 已接入 16 个可独立打开的内部页面及根路由生命周期发布；不接受外部 URL，实机逐页上下文读取通过。依赖链接参数的 `link-push` 不属于普通导航目录，避免关闭当前标签；搜索结果已有专用 `search.present` | 重复点击当前设置页不空白；没有页面时能打开正确路由；链接推送保留独立确认流程 |
| `ui.page_state` | 当前路由、打开的表单、选择记录、筛选、排序、分页、可见列 | 各页 tableBehavior、runtime store | **搜索、快照、下载历史、收藏、辅种、我的数据、我的下载器及下载器/站点/目录/搜索方案/备份设置页按实际控件发布表格状态；设置页还发布活动 `formId`，不发布表单值。** 组件独占表格快照，切页清理实例；通用页面只发布受限路由和可见状态，兼容原按页面查询 | 稳定记录 ID；多页面实例明确目标；跨页不串选中状态 |
| `ui.selection` / `ui.table` | 单选/多选、全选/反选、翻页、排序、列选择、行展开 | `ResponsiveDataTable.vue`、`CheckSwitchButton.vue`、各页 refs | 快照元数据外部删除/恢复会过滤幽灵选择并重新发布状态；主要生产表格已发布 selection/page/columns，固定列页面发布当前 header keys；不得只改返回数据而不更新可见页面 | 不存在/已删除记录不保留选择；搜索分页上限保持现行策略 |
| 资源型表单 capability（对应 `forms.describe` / `forms.draft` / `forms.validate`） | 表单字段、默认值、枚举、动态字段、编辑草稿、重置/取消 | 设置 Editor、各 Dialog、`mcpSettingsCapabilities.ts`、动态配置/备份 capability | **已按资源类型接入常规设置、下载器、站点、搜索方案和备份动态 schema、草稿与同源校验；当前没有额外的通用 `ptpp.forms.*` registry**；敏感值通过页面本地输入或 `secretRef`，文件通过 `fileRef`/`outputRef` | UI 与 MCP 使用同一校验；取消不写存储；条件字段不会丢失 |
| `operations.prepare` / `operations.confirm` / `operations.status` | 保存、删除、批量执行、确认/取消、进度与重试 | `mcpConfirmation.ts`、`mcpActionCapabilities.ts`、`mcpOperationService.ts`、`AiAssistantDialog.vue`、durable tasks | **MCP proposal 在确认前写入 pending journal；新增 `ptpp.operations.pending` 查询和 `ptpp.operations.cancel` 无副作用取消；AI 浮窗可恢复尚未过期的确认卡并确认/取消，打开期间会定时同步外部新提案；Logger 确认/取消路径已独立接线并共享状态解释**；全部页面动作统一接线仍待完成 | 审批绑定参数/资源版本；失败不显示成功；重复调用不重复执行 |
| `operations.list/get/pending/cancel/export` | 写操作记录、详情、待确认操作与受控导出 | `mcpOperationService.ts`、`AiAssistantDialog.vue`、`Logger.vue`、`mcpBridge.ts` | command 进入 operation journal；Logger 和 AI 浮窗展示受限记录并可确认/取消；`operations.list` 支持状态过滤/分页，`operations.export` 只生成不含输入、摘要、作用域或确认 ID 的短期 `outputRef`，最终保存仍需确认式 `files.export`。终态、失败和取消共用解释，错误正文不持久化。**部分直接由页面 store 写入的即时偏好仍不进入 operation journal，属于后续全量审计批次** | 覆盖已接入的 UI/MCP/AI/计划任务；记录摘要而非秘密；保留期及容量 |
| 本地文件暂存 / `files.export` | 文件导入、导出、剪贴板输出 | `stageMcpLocalReference`、各 FileReader/saveAs、offscreen clipboard | 已有受控 `fileRef/localRef/outputRef`；`files.export` 一次性确认和落盘已实测。更多页面文件输入接线仍待补，不开放任意本机路径的 `files.stage` | 使用受控 fileRef/outputRef；不把本机任意路径或凭据交给模型 |
| `ai.session` | 右下角助手、建议 prompt、输入草稿、多轮记录、清空、发送、确认 | `AiAssistantFab.vue`、`AiAssistantDialog.vue`、`useAiSession` | AI UI 已有；MCP 工具集合仍为子集；浮窗打开期间会同步外部待确认提案 | 页面切换保留约定会话；断开隐藏入口；确认结果真实反馈；不递归调用自身 |

显示/关闭菜单、对话框、悬浮提示、密码显隐属于 `ui.page_state` 或表单生命周期。业务执行不依赖菜单先打开；自动化若需检验界面状态，可显式打开表单，而不是假造 click 工具。

## 3. 概览与搜索

以下源文件路径以 `app/src/entries/options/views/` 为根；消息名见 `app/src/entries/messages.ts`。

### 3.1 我的数据及历史、图表

| 稳定 ID / 操作族 | 按钮与字段 | 源文件 / 共用入口 | 基线状态 / 缺口 | 验收重点 |
| --- | --- | --- | --- | --- |
| `user_data.get` | 当前统计、下一等级、注册时长、状态、缺口 | `Overview/MyData/Index.vue`、`getSiteUserInfo` | `ptpp.user_data.get` 已注册 | 注册日期/时长/全部等级门槛完整；不因脱敏失去分析意义 |
| `user_data.refresh` / `user_data.refresh_batch` / `user_data.refresh_status` / `user_data.cancel_refresh` | 选中/全部刷新、单站刷新、队列取消与进度 | `mcpUserDataRefresh.ts`、`mcpBusinessCapabilities.ts`、UI 共享 command、`utils/lastUserData.ts` | 已验证去重、busy、逐站进度、页面重载后状态恢复、取消排队项、失败状态与成功后数据更新。取消只针对该 MCP job | 显式 all 或非空 siteIds；进行中的请求不伪装为可撤回；区分运行、完成、失败和部分完成 |
| `sites.open` | 批量打开、单站主页 | `executePtpCommand` → `sites.open`、`multiOpen`、`openSiteTabs` | 批量打开由 UI 与 MCP 复用 command，单站可用一个 site ID；MCP 只返回数量，不返回站点 URL。等级门槛与缺口由 `user_data.get` 读取 | 无选中打开全部、有选中仅打开选中；业务链接在本机解析 |
| `user_data.history` / `user_data.history_delete` | 历史列表、原始记录详情、单日/批量删除 | `HistoryDataViewDialog.vue`、`executePtpCommand` → `user_data.history_delete`、`getSiteUserInfo`、`removeSiteUserInfo` | 已验收分页/指定日安全详情、目标变化冲突、确认删除和弹窗选择同步。UI 删除复用 command；等级和时长按当前定义计算 | 日期/站点边界；删除不误改其他站点；详情不原样外泄身份 |
| `user_data.export` | CSV/JSON、导出字段选择、历史导出 | `ExportUserInfoDialog.vue`、`exportSiteHistoryData`、`mcpUserDataHistoryCapabilities.ts` | 字段白名单和分页预览生成短期本地 `outputRef`；JSON/CSV 已验证经 `files.export` 确认落盘 | 文件只包含选定字段；文件正文只在扩展本地流转 |
| `settings.form`（`userData`） | 加入时间格式、等级条件显示、数字简化、表格列 | `Index.vue`、`UserLevelShowSpan.vue`、`myDataTableControl`、`tableBehavior.MyData.columns` | 显示选项和列白名单已接入统一设置表单及写入确认；列显示变更、重载和恢复已实测；站点与状态列保留 | 只变显示不改统计值；使用原有表格顺序 |
| `charts.timeline` | 打开时间线；昵称、标题、背景色、顶部/时间线、图标模糊、总计/站点字段、日期格式、站点选择 | `UserDataTimeline/Index.vue`、`userDataTimelineControl` | 按日期/站点过滤的历史分页、指标白名单和脱敏折线序列已测试 | 数据读取与画图状态分离；导出由 `charts.export` 提供 |
| `charts.statistic` | 打开统计图；图表开关、日期范围/预设、占比阈值、站点、昵称 | `UserDataStatistic/Index.vue`、`userStatisticControl` | 已按各站点最新快照汇总，并与历史分页独立交叉验证；脱敏柱状序列已测试 | 不把累计数值跨日期相加；日期和站点过滤一致 |
| `charts.export` | 按站点、日期、指标导出折线或柱状 PNG | `mcpChartExport.ts`、`mcpBusinessCapabilities.ts`、`files.export` | 两类 PNG 已在真实浏览器中验证：确认前无文件，确认后落盘且可正常解码。MCP 只获得临时引用和摘要 | 最多 12 站、120 个绘图点和 8 MiB PNG；不包含账号身份或原始站点 ID |

### 3.2 搜索结果、影片资料及顶部搜索

| 稳定 ID / 操作族 | 按钮与字段 | 源文件 / 共用入口 | 基线状态 / 缺口 | 验收重点 |
| --- | --- | --- | --- | --- |
| `search.start` / `search.plans` | 关键词、默认/全站/单站/自定义方案、确认搜索 | `Layout/Topbar.vue`、`SearchEntity/utils/search.ts` | 可按关键词或明确选择的影片候选启动，候选的影片身份随结果展示和重试保留 | 不自动带入旧条件；同一请求的词与方案固定；显式搜索意图 |
| `search.status` / `search.results` / `search.present` | 搜索状态、站点错误、筛选结果、在页面展示 | `SearchEntity/Index.vue`、`SearchStatusDialog.vue` | AI 搜索由桥接接续进度、结果和页面展示；`search.present` 默认最多向页面交接 500 条，返回总数与截断标记；新搜索会恢复跨页面遗留的暂停队列 | 等待期间明确提示下方可能是上一轮结果，完成后载入；大结果集不阻塞主视图 |
| `search.pause` / `search.resume` / `search.cancel` / `search.retry` | 暂停、继续、取消、重新搜索、失败站点重试 | `Index.vue` 的队列控制、`retrySearch` | pause/resume/cancel/retry 已注册；前台按钮和失败站点精细重试仍待统一 | 区分暂停队列与取消；已经发出的请求不伪装为可撤回；不混入旧任务结果 |
| `search.filter` | 文字、站点、标签、状态、发布时间、大小与做种/下载/完成数；清除条件 | `SearchEntity/Index.vue`、`searchView.ts`、`mcpSearchCapabilities.ts` | **已接入**：结构化条件可应用到已打开页面，或仅更新未展示的搜索任务；`filters: {}` 清空 MCP 条件；页面原有高级查询可叠加 | 过滤现有结果，不重新请求站点；时间为毫秒时间戳，数值和时间区间包含边界；结果引用不变 |
| `search.display` | 当前实例的列显示、排序、分页、截断状态 | `SearchEntity/Index.vue`、`mcpSearchViewRegistry.ts` | **已接入**：支持指定 `instanceId` 或唯一匹配的打开页面；操作后回传实际页面状态，列、页码和排序只影响该页 | 保留站点、标题、操作列；每页 10/25/50 条；并列实例不猜目标；不写全局偏好 |
| `movies.search` / `movies.get` | 候选影片、选择候选后搜索、影片详情、provider 重试、折叠 | `Topbar.vue`、`MovieInfoCard.vue` | 已注册；`movies.get` 支持 `refresh` 和白名单 provider 重试，provider 的跳过/失败状态在资料卡可见 | 切换影片不串旧响应；provider 失败不阻断种子搜索 |
| `movies.recommendations` | 热门推荐、刷新推荐、选择推荐搜索 | `Layout/RecommendationMenu.vue`、`getSocialRecommendations` / `getSocialRecommendationItem` | 已接入：类别过滤、有界结果、刷新缓存和局部候选引用；来源 URL 不进入 MCP 投影 | 刷新与缓存语义一致；结果可关联短期候选引用；来源失败明确返回 |
| `downloads.status` | 查看批量下载队列进度、成功/失败数量和逐项状态 | `background/utils/alarms.ts`、`downloadBatchResults`、`mcpReadCapabilities.ts` | 已接入安全状态投影；不返回种子选项、链接、请求头或保存路径；真实后台重启/失败回归待补 | 排队接受与最终完成分开；失败详情脱敏；过期批次返回明确 `not_found` |
| `downloads.prepare` / `downloads.submit` | 推送到默认下载器、推送到指定下载器/目录、单项/选中批量、本地保存 | `ActionTd.vue`、`SentToDownloaderDialog/Index.vue`、`executePtpCommand` → `downloads.submit`、`downloadTorrent` / `queueDownloadBatch` | **搜索结果 MCP、下载历史、设置页下载弹窗和内容页均统一进入共享提交 command**；批量排队审计保留 `queued` 接受状态；内容页隔离 Chrome 已验证确认/取消与引用冲突，真实登录站点只保留可选 smoke | 站点绑定高于默认；确认最终目标；批次一次审批；缺失引用/目标冲突不执行 |
| `downloads.options` | 下载器、目录、标签、本地下载、暂停添加、下载器支持的高级选项、快捷目标模式 | `SentToDownloaderDialog`、`DownloadTargetMenu.vue`、`resolveSiteDownloadTarget` | 待接入 | 动态字段来自下载器元数据；不丢弃高级参数；缺失必填项明确提示 |
| `torrents.copy_links` | 单项/批量复制下载链接 | `ActionTd.vue`、`getTorrentDownloadLink` | 待接入 | 凭据链接留本地剪贴板或本地输出引用；工具只返回数量/结果 |
| `collections.add` / `collections.remove` / `collections.assign` | 收藏/取消收藏、指定分组、选中批量收藏 | `ActionTd.vue`、`CollectionGroupMenu.vue`、`executePtpCommand`、collection 消息 | 搜索结果页的收藏切换已复用本地 `collections.toggle` command；稳定搜索结果引用和 MCP 端批量收藏仍待接入 | 批量添加幂等，不把已收藏项 toggle 掉；组变更反映到页面 |
| `snapshots.create` | 创建快照、输入名称、保存/取消 | `SaveSnapshotDialog.vue`、metadata `saveSearchSnapshotData`、`executePtpCommand` | UI 已复用 `snapshots.create` command，成功后再提交元数据；MCP 稳定页面引用、真实页面同步仍待接入 | 搜索未完成不能保存不一致快照；保存数据与元数据一致 |
| `reseed.verify` / `reseed.create` | 校验搜索结果、创建辅种任务 | `KeepUploadDialog.vue`、`getTorrentInfoForVerification`、共享 `reseed.create` command | 接受 2–10 个同一已完成搜索任务的结果引用；扩展本地解析种子元数据，按哈希或文件清单匹配，使用首个结果的站点下载目标。创建需确认和复检，不自动推送；手工接受验证不通过的项目仅留在原 UI | 文件清单不等同逐字节校验；不返回种子链接、哈希、文件名或目录 |

### 3.3 快照、下载历史、收藏、辅种、我的下载器

| 稳定 ID / 操作族 | 按钮与字段 | 源文件 / 共用入口 | 基线状态 / 缺口 | 验收重点 |
| --- | --- | --- | --- | --- |
| `snapshots.list` / `snapshots.get` / `snapshots.open` | 列表、过滤、查看快照并打开结果页 | `SearchResultSnapshot/Index.vue`、getSearchResultSnapshotData | list/get/open 已注册；页面消费仍按一次路由跳转 | 不重新访问站点；快照查询和页面结果一致 |
| `snapshots.rename` / `snapshots.delete` / `snapshots.clear` | 修改名称、删除选中/单项、清空 | `executePtpCommand` → metadata snapshot actions | rename/delete/clear 已由 MCP 与快照页面复用 command；UI 确认后写入 terminal audit；页面选择同步和真实回归待补 | 同步删除元数据和正文；删除后清空过期选择 |
| `download_history.list` / `download_history.get` | 刷新、状态/下载器/文字过滤、大小/时间范围、详情 | `DownloadHistory/Index.vue`、`AdvanceFilterGenerateDialog.vue`、getDownloadHistory* | list 已注册并支持文字、站点、下载器、状态、大小和时间过滤；页面实例、选中项、文字筛选、排序和分页已发布，详情/高级筛选同步仍待接入 | 错误详情脱敏；数据单位、状态和 UI 一致 |
| `download_history.retry` | 单项/选中重下，选择历史目标或新目标 | `ReDownloadSelectDialog.vue`、`executePtpCommand`、重下工具 | UI 和 MCP 已复用 `download_history.retry` command；后台排队、直接发送和指定下载器目标均保留；真实环境待验收 | 按站点绑定/默认目标重新解析；确认最终目标；缺失记录/目标冲突不执行 |
| `download_history.delete` / `download_history.clear` | 删除历史、清空历史 | `executePtpCommand` → deleteDownloadHistoryById / clearDownloadHistory | MCP action 与下载历史页已复用稳定 command；numeric history ID 已保留为稳定字符串引用并在真实 Chrome 中完成临时记录删除；批量结果和真实页面同步仍待补 | 只删历史，不删除下载器任务/文件 |
| `collections.list` / `collections.get` / `collections.search` | 分组卡片、全部/分组过滤、列表、影片信息、按影片 ID/标题搜索；条目推送/复制/本地保存复用第 3.2 节下载操作 | `MyCollection/Index.vue`、`GroupCard.vue`、getPtppCollectionState | list 已注册且返回分组摘要；MCP list 已支持文字、分组、站点和 IMDb 过滤；条目引用优先使用本地 ID/详情链接哈希并兼容旧标题键；收藏页已发布实例、不可逆选中 ID、分组/文字筛选和分页；新增/详情/展示/搜索整合仍待接入 | 过滤与选中不跨组误操作；编辑标题不应使已返回引用失效；缺影片 ID 回退标题 |
| `collections.update` | 标题、副标题、IMDb/Douban ID 编辑 | `executePtpCommand` → updatePtppCollectionItem | MCP action 与收藏编辑页已复用 command；UI 确认后写入 terminal audit；完整 ID 校验和真实同步待补 | ID 格式与 UI 同样校验；不误换稳定收藏标识 |
| `collections.delete` / `collections.clear` | 删除单项/选中、清空 | `executePtpCommand` → removePtppCollectionItems / clearPtppCollection | MCP action 与收藏页删除/清空已复用稳定 command；UI 确认后写入 terminal audit；搜索结果页等剩余收藏入口和真实同步待补 | 只改收藏，不影响下载记录或任务 |
| `collection_groups.save` / `collection_groups.delete` / `collection_groups.default` / `collection_groups.assign` | 名称、颜色、说明；新建/编辑/删除组、设默认、添移成员 | `executePtpCommand` → collection group actions | MCP action 与收藏页/搜索页分组入口已复用 command；UI 确认后写入 terminal audit；页面副作用和完整 item 编辑待真实验收 | 删除组后成员/默认组按同一规则处理；不删除收藏实体 |
| `reseed.list` / `reseed.get` | 任务列表、文字/站点/下载器过滤、展开组成种子和基准种子 | `KeepUploadTask/Index.vue`、getKeepUploadTasks | 列表支持文字、站点和下载器过滤；详情提供基准与有限成员投影，不返回 URL、磁链或保存目录；辅种页发布实例与选中 ID | 使用稳定任务 ID 和有序成员索引；修改成员前检查任务修订 |
| `reseed.update` / `reseed.set_base` | 下载器、保存目录、标签、切换基准种子 | `executePtpCommand` → updateKeepUploadTask、KeepUploadTask 页面 | UI 和 MCP 共用 command；MCP 确认绑定任务修订，切换基准也绑定重新解析出的目标。已打开的页面随存储写入自动刷新，仍存在任务的选择保留 | 按新基准解析目标；观察到目标变化要重新确认；无明确目标时保留原任务设置 |
| `reseed.send` / `reseed.copy_links` | 推送基准/其余/全部，复制全部链接 | `executePtpCommand` → reseed.send、KeepUploadTask 页面；copyLinksToClipboard | 推送复用共享下载命令，使用任务保存的下载目标；MCP 确认绑定成员和任务设置；复制仅写入本机剪贴板，不向 MCP 返回链接 | 保留任务的启停设置，不能把复制链接作为 MCP 数据导出 |
| `reseed.delete` / `reseed.clear` | 删除单个/选中、清空任务 | `executePtpCommand` → deleteKeepUploadTask / clearKeepUploadTasks | MCP 确认绑定完整任务集合和修订；确认期间新增任务不会被原清空提案删除。页面与 MCP 复用批量删除 command，共享存储变化只清除已经消失的选择及展开项 | 只删辅种管理记录；部分失败保留失败项以便重试 |
| `downloaders.list` / `downloaders.status` / `downloaders.torrents` | 选择下载器、状态/空间、刷新、过滤任务 | `MyClient/Index.vue`、`ClientStatusDialog.vue` | 已注册 | 多下载器相同 hash 不串对象；离线状态与部分成功明确 |
| `downloaders.pause` / `downloaders.resume` / `downloaders.delete` | 单项或批量暂停/继续/删除；是否删除数据 | `executePtpCommand` → pause/resume/deleteClientTorrent | 已注册统一批量 capability；`torrentId` 向后兼容，规范输入为 `torrentIds`；一次预检和一次确认绑定完整目标集合，逐项结果可区分成功/失败；My Downloader 页面按下载器并以 100 项为批次执行；真实 Chrome 已完成临时任务 push→pause→resume→delete，远端任务已清理 | 远端业务失败不冒认成功；目标在确认后变化返回冲突；部分失败不伪装成功；`removeData` 仅删除动作可用且必须确认 |
| `downloads.import` | URL/磁链输入、本地 torrent 文件、指定下载器发送 | `MyClient/PushToDownloaderDialog.vue`、共用推送弹窗 | 待接入 | 文件用 fileRef；敏感链接只留本地；每项能追踪结果 |
| `downloaders.display` | 自动刷新开关/间隔、列选择、任务选择、排序分页 | `MyClient/Index.vue`、`page_context`、config download/tableBehavior | 下载器页已发布实例、下载任务复合 ID、筛选、排序、分页、刷新中/自动刷新/忙碌状态和列选择；MCP 仍只读取页面状态，不额外启动轮询 | 离页停止不必要轮询；显示状态与页面一致；MCP 不额外启动重复轮询 |

## 4. 独立设置页与动态表单

| 稳定 ID / 操作族 | 页面按钮与字段族 | 源文件 / 共用入口 | 基线状态 / 缺口 | 验收重点 |
| --- | --- | --- | --- | --- |
| `downloader_configs.list` / `downloader_configs.form` / `downloader_configs.save` | 下载服务器：类型、名称、排序、地址、用户名/密码、超时、默认启动、高级添加参数；新建/编辑 | `Settings/SetDownloader/{AddDialog,EditDialog,Editor}.vue`、metadata addDownloader、`mcpDownloaderCapabilities.ts` | **动态 metadata、表单草稿/校验、非敏感保存和 revision 确认已接入**；新建及地址/用户名/密码/路径仍需 `secretRef`/页面本地输入；可恢复真实读回已验收 | ID/类型按 UI 规则只读；敏感输入引用；未知动态字段不能静默丢弃 |
| `downloader_configs.test` / `downloader_configs.enabled` / `downloader_configs.delete` | 测试连接、启用、自动开始、单项/选中删除 | Editor checkConnect、metadata simplePatch/removeDownloader | test、enabled、delete 已注册并要求确认；删除同步清理默认下载器和站点下载绑定；页面选择同步仍待接入 | 连接测试不自动保存；删除更新默认下载器和站点引用 |
| `download_defaults.save` | 默认下载器、目录、标签 | `DefaultDownloaderEditDialog.vue`、metadata.defaultDownloader | MCP 已支持确认设置默认下载器 ID；目录/标签仍需受控本地引用；与站点绑定优先级待真实验收 | 与站点默认关系清楚；删除关联下载器后行为正确 |
| `downloader_targets.suggest` / `downloader_targets.save` / `downloader_sites.save` | 路径/标签候选、从服务器加载、变量插入、重置输入、排除站点 | `PathAndTagSuggestDialog.vue`、`SiteFilterDialog.vue` | 待接入 | 动态目录占位符在最终推送时解析；无凭据返回 |
| `site_catalog.list` / `site_configs.form` / `site_configs.save` | 站点添加向导、可用/失效站点筛选；名称、排序、分组、时区、预设/自定义 URL、站点动态 inputSetting、下载后缀、请求超时、下载间隔、上传限速 | `Settings/SetSite/{AddDialog,EditDialog,Editor}.vue`、metadata addSite、`mcpSiteCapabilities.ts` | **动态 inputSetting/searchEntry schema、草稿/校验、非敏感确认保存和受控预设 URL 已接入**；Cookie 与动态认证值仍限页面本地编辑；已有站点的可恢复配置读回与页面同步已完成，新增站点向导仍不作为本批次实机验收范围 | 从 PTD 定义生成字段；校验与 UI 同源；动态认证字段不送模型 |
| `site_configs.flags` / `site_configs.search_entries` / `site_configs.delete` | 离线、允许搜索/用户数据/内容脚本、搜索入口开关；删除选中/单个 | Index、EditSearchEntryList、metadata simplePatch/removeSite | **非敏感站点字段、搜索入口和删除关联清理已接入共享 command；页面本地仍负责动态认证和 Cookie；可恢复真实读回已验收** | 删除站点同时清理下载目录绑定和映射；不误删其他数据域 |
| `sites.detect` / `sites.import` | 一键导入站点：候选、勾选、执行、逐站状态 | `OneClickImportDialog.vue`、getSiteSearchResult、metadata addSite | 待接入 | 使用现有登录态，不假称自动登录；可取消/部分成功 |
| `sites.favicon_refresh` / `sites.rebuild_maps` | 刷新单站/选中图标；重建 host/name 映射选择 | RebuildMapDialog、getSiteFavicon、metadata buildSite*Map | 待接入 | 映射重建不覆盖用户自定义名称/地址；空选中语义明确 |
| `site_download_profiles.get` / `site_download_profiles.save` / `site_download_profiles.delete` | 下载服务器地址页按下载器筛选；站点、目录列表/默认目录、标签列表/默认标签、站点默认下载器、自动开始；站点编辑内同一表单 | `SetDownloadPaths/Index.vue`、`SiteDownloadProfileEditor.vue`、metadata setSiteDownloadProfile | **已接入安全读取、标签/自动开始/下载器绑定确认保存与删除**；目录值不跨 MCP 返回，目录编辑仍需 PTPP 页面本地输入 | 使用 defaultDownloaderId/byDownloader 真实结构；两处 UI 同步；空绑定回退默认 |
| `search_solutions.list` / `search_solutions.form` / `search_solutions.save` | 新建/编辑；名称、排序、站点分类、选项全选/重置、生成条目、移除条目、JSON 自定义请求 | `SetSearchSolution/{EditDialog,SiteCategoryPanel,CustomSolutionDialog}.vue`、generateSiteSearchSolution、metadata addSearchSolution、`mcpSearchSolutionCapabilities.ts` | **动态分类 schema、草稿/校验、名称/排序/启用状态确认保存已接入**；动态站点条目和 JSON 由页面本地编辑；启用/默认切换的可恢复写入与页面同步已完成 | 分类动态 schema；自定义 JSON 无效拒绝；不执行任意脚本 |
| `search_solutions.copy` / `search_solutions.enabled` / `search_solutions.default` / `search_solutions.delete` | 复制、启用、设默认、删除单个/选中 | SetSearchSolution/Index、metadata actions | **已接入确认复制、启停、默认方案切换和删除；删除默认方案回退自动方案** | 目标变化返回冲突；复制生成新 ID；确认令牌一次性 |
| `search_solutions.import` / `search_solutions.export` | 导入文件、导出选中/全部方案 | SetSearchSolution/Index、`mcpSearchSolutionCapabilities.ts` | **已接入受控 `fileRef` 导入、冲突预览和 `outputRef` 安全导出**；UI 与 MCP 共用 command，自动回归和可恢复真实保存读回已通过 | fileRef；预览重名/冲突；保持原 UI 导入兼容性 |
| `backup_servers.form` / `backup_servers.save` / `backup_servers.test` | 类型、名称、元数据定义的动态服务器配置、间隔、备份字段；添加/编辑/连接测试 | `SetBackup/{AddDialog,EditDialog,Editor}.vue`、metadata addBackupServer、`mcpBackupCapabilities` | **动态字段 schema、草稿/校验、非敏感保存、敏感配置状态和连接测试已接入**；新建服务器及凭据仍需页面本地输入；真实写入未执行 | 类型依赖字段及必填项；已有凭据不回显给模型；测试不保存 |
| `backup_servers.enabled` / `backup_servers.delete` / `backup_retention.save` | 启用、自动备份、删除配置；保留策略：天数/数量/minKeep、分层近期/周/月/时区 | SetBackup/Index/Editor、metadata simplePatch/removeBackupServer、`mcpBackupCapabilities` | **已接入确认保存、删除和待重试取消** | 清理归属 key 不被表单任意改写 |
| `backups.run` / `backups.export` / `backups.cancel_retry` | 立即备份、本地导出字段选择、取消待重试 | `executePtpCommand` → `backups.run/backups.export/backups.cancel_retry`、doBackup、exportBackupData、cancelBackupRetry | **立即备份、取消重试、本地导出和设置页 UI 已进入共享 command；ZIP 由浏览器本地保存，`outputRef` 仅引用脱敏回执**；远端写入与最终结果仍在 B5 实机验收 | 不把完成排队当成上传成功；导出文件在本地 |
| `backups.history` / `backups.files` | 历史文件、执行记录、失败详情、刷新、选择 | `SetBackup/HistoryDialog.vue`、getBackupHistory | history 与 files 已注册；files 只返回不含路径/文件名的分类摘要 | 区分执行日志与远端文件；错误消息脱敏；过滤结果与页面一致 |
| `backups.restore_prepare` / `backups.restore` / `backups.restore_status` | 远程备份 fileKey 预览、字段选择、Cookie 延期预设/数值、保留或覆盖历史、异步进度；本地文件仍由页面文件选择器解析 | RestoreDialog、getRemoteBackupData、`executePtpCommand` → `backups.restore`、restoreBackupData、`mcpBackupCapabilities` | **远程 opaque fileKey 与本地 `fileRef` 恢复预览、secretRef、确认执行、字段级进度和 partial failure 查询已接入；原始正文不返回；真实 Chrome/MCP 已恢复一次仅含 `config` 的远端备份，确认后审计完成并按预期断开/重连 MCP** | 确认数据域和覆盖影响；部分失败可查询；恢复不导入过期清理授权 |
| `backups.delete` / `backups.cleanup_preview` / `backups.cleanup` / `backups.cleanup_resume` | 删除单项/选中、候选清理、一次性包含旧备份、勾选候选、确认执行 | HistoryDialog / CleanupPreviewDialog；`executePtpCommand` → `backups.delete/backups.cleanup/backups.cleanup_resume`、deleteBackupHistory、preview/execute/resumeBackupCleanup | **已接入不暴露路径的 `fileKey` 删除和清理确认 capability；批量删除支持逐文件结果与汇总。真实 Chrome/MCP 已保留最新备份并确认删除其余 58 个文件，失败数为 0；专用清理目录的自动回归覆盖页面同步、恢复保护和 durable journal** | 锁定清单；恢复中的文件保护；取消不删除；逐文件结果 |

## 5. 常规设置 9 个子页

这些字段不能直接暴露通用 storage 写入。必须由字段 schema 校验并执行对应保存副作用；例如禁用自动上传要取消备份重试，改变工具栏停靠需重置位置，关闭保存筛选需清空已保存条件。

| 稳定字段族 | 路由 / 来源 | 表单内容与额外按钮 | 基线状态 / 补齐项 |
| --- | --- | --- | --- |
| `settings.interface` | `SetBaseGeneral` / GeneralWindow → UiWindow | 语言、主题、版本更新提示、保存表格行为、多列排序；顶部导航显隐 | `settings.form` 已支持字段描述、当前值和约束；保存复用 `settings.propose_patch` → `settings.apply_patch`，真实保存/恢复与页面状态同步已核对 |
| `settings.toolbar` | `SetBaseToolbar` / ToolbarWindow | 启用、按站点例外、影片站点启用、左右停靠、二次确认、拖入链接、影片搜索依据 | `settings.form` 已支持非敏感标量字段与停靠枚举；真实保存/恢复、停靠同步与页面状态已核对 |
| `settings.browser` | `SetBaseBrowserIntegration` / BrowserIntegrationWindow | 右键菜单启用、划词搜索、影片链接搜索、链接推送 | 标量已支持；验证保存后的菜单重建和立即生效 |
| `settings.user_data` | `SetBaseUserData` / UserDataWindow → UserInfoWindow | 并发、始终取最新、定时刷新开关/起始时间/间隔/重试、下次执行查询、刷新后自动上传及服务器、显示失效/已过期站点；签到总开关/暂停/间隔/逐站开关/状态/手动签到/打开站点 | 标量及 signin.status/run 部分支持；补 afterTime、serverId、计划查询、逐站设置和副作用。不在本批重写签到规则 |
| `settings.search` | `SetBaseSearch` / SearchEntityWindow | 并发、单站搜索、TT→IMDb、推荐、候选/影片卡、候选数量/搜索方式、记住筛选、IMDb 精确筛选、站点快筛、制作组检测、标签分组阈值/隐藏名 | `settings.form` 已支持非敏感标量字段、枚举、数组和范围校验；真实临时修改/恢复与页面状态同步已核对，敏感/动态认证字段仍由页面本地处理 |
| `settings.movies` | `SetBaseMovieInformation` / SocialInformationWindow | 缓存启用、资料天数/评分小时/保留天数/容量、缓存统计/清空；PTGen 优先/endpoint、超时、各 provider 专属配置 | **非敏感字段已可通过 `settings.form`/`settings.apply_patch` 发现和修改**；缓存清理、endpoint、各 provider 专属敏感字段仍需页面本地或专用 command | API key 通过本地敏感输入；缓存清理统一确认 |
| `settings.mcp` | `SetBaseAiAssistant` / AIWindow | 启用、bridge URL、令牌、响应超时、连接状态/测试 | enabled/timeout 已支持并经确认保存/恢复核对；连接参数和令牌继续由页面本地受控修改，不能进入 MCP 投影或审计 |
| `settings.download` | `SetBaseDownload` / DownloadWindow | 进入即加载、刷新间隔、历史保存、批次间隔/后台下载、失败重试次数/间隔、体积确认阈值/单位、本地下载方法、忽略本地间隔 | 大部已支持；补 localDownloadMethod 合法枚举，复用任务调度逻辑 |
| `settings.backup` | `SetBaseAdvanced` / BackupWindow | 加密开关、密钥本地编辑/显隐/撤销/生成、重试次数/间隔 | 开关/重试部分支持；密钥不出本机；开启加密校验有效密钥，不把 key 放审计或模型 |

字段 schema 还需覆盖页面内的 `tableBehavior`、`myDataTableControl`、`searchEntifyControl`、图表 control，以及动态 downloader/site/backup 定义；不能只数固定 `v-model` 就宣布全部完成。

## 6. 内容页、浏览器入口及辅助页面

| 稳定 ID / 操作族 | 界面入口与动作 | 来源 | 映射 / 待补齐 |
| --- | --- | --- | --- |
| `browser.open_options` | 点击扩展图标、内容工具栏 logo | background/main、content-script/App | 映射 ui.open；没有 popup 需要复制 |
| `browser.search_selection` / `browser.search_movie` | 右键划词、IMDb/豆瓣链接、全站/方案/单站搜索；omnibox | background/utils/contextMenus、omnibox | 共用 search.start/present；保留来源语义，不需要控制浏览器原生菜单 |
| `browser.push_link` | 右键默认目标/指定目录、高级推送；`/link-push` 的取消/完成 | contextMenus、ContextMenuLinkPush.vue | **已接入独立 HTTP(S) 链接 schema、站点默认目标解析和引用冲突保护；链接秘密留本地，站点检测和目录规则一致**；不返回原始链接 |
| `content.context` / `content.parse` | 当前详情/列表/影片页解析、已选种子、支持状态 | content-script/app/pages、site parser、`mcpContentCapabilities.ts` | **已接入扩展自身 tab 上下文路由与安全解析投影**；隔离 Chrome 合成内容页已验证真实 content-script 注册、列表解析、脱敏、明确 tab 和导航后引用失效 |
| `content.detail_actions` | 默认下载、指定目标、复制链接、收藏、快捷搜索、剩余空间 | SiteDetailPage.vue、DownloadTargetMenu、`mcpContentCapabilities.ts` | **已接入安全预检与稳定引用**，共用下载/收藏/搜索能力；隔离 fixture 已验证确认/取消、复制、快捷搜索和工具栏写入链路，真实登录站点只需补充 smoke |
| `content.list_actions` | 列表选中种子：默认推送、本地保存、复制、批量模式、快捷搜索 | SiteListPage.vue、`mcpContentCapabilities.ts` | **已接入安全预检、选择与稳定条目 ID**；隔离 fixture 已验证 all/seeding/not_seeding、复制、搜索和下载提案 |
| `content.batch_selection` | 高级列表选择做种/未做种/全部，按行选择；批量下载/复制 | AdvanceListModuleDialog.vue、`mcpContentCapabilities.ts` | **已接入选择投影和批量预检**；选择模式和页面状态同步已有自动与隔离 Chrome 回归 |
| `content.movie_actions` | 影片解析结果、选择主标题/别名/剧集/外部 ID、搜索方案 | SocialSitePage、SocialSiteParseResultsDialog、`mcpContentCapabilities.ts` | **已接入影片/详情安全投影与搜索入口**；自动回归覆盖候选标题、IMDb/Douban/TMDB/Bangumi ID 校验和 `browser.search_movie` |
| `content.toolbar_position` | 拖动工具栏、重置位置、拖入链接推送 | App.vue、`mcpContentCapabilities.ts` | **已接入位置读取和受控写入 command**；隔离 Chrome 已验证左右停靠、恢复右侧和配置确认，拖入输入仍等价为下载预检 |
| `logs.list` / `logs.get` | 日志页自动刷新、排序分页、详情 | About/Logger.vue、getLogger | **已接入安全投影**；只返回限长的 id/time/level/module/msg，不返回 data、凭据或原始对象；不把当前会话日志误当操作审计 |
| `about.info` / `help.open` | 技术栈、鸣谢、版本说明、帮助链接、关闭说明 | About、Layout/ReleaseNoteDialog | **已接入固定产品信息和固定 Wiki/FAQ/内部帮助入口**；不接受任意 URL |
| `ui.theme` / `ui.navigation` | 左侧栏、主题、版本提示等全局 UI 控制 | Layout、config store | **已接入主题查询/确认修改和固定内部导航**；不提供任意视觉自动化通道 |

### 明确不误计的遗留文件

- `Settings/SetMediaServer/*`、`Overview/MediaServerEntity/*`：当前路由未注册，不能借 MCP 接入之名恢复媒体服务器产品功能。
- `Settings/SetBase/NativeBridgeWindow.vue`（已于 Phase 4A 移除）：原为未注册页面，后台 Native 模块也未接入。
- `Settings/SetBase/AdvancedWindow.vue`、`RestorePtppUserDataDialog.vue`：盘点时未发现活动路由对这套旧导入入口的引用，不能因遗留文件存在再添加一套重复恢复入口。现行新版/旧版备份以 SetBackup/RestoreDialog 为准。
- `Devtools/Debugger.vue`：未注册开发调试页，不提供任意脚本、任意 storage 或通用后台消息调用。
- `UiWindow.vue`、`UserInfoWindow.vue` 虽不是独立路由，分别被 GeneralWindow、UserDataWindow 实际引用，已纳入第 5 节。

## 7. 分批实施与验收记录

每批可与相邻批次合并提交；所有提交只保留本地，待用户审核，不 push。

| 批次 | 交付范围 | 主要验收 | 实现 | 自动测试 | 真实环境 |
| --- | --- | --- | --- | --- | --- |
| A | 修复设置提案→应用、真实目录结构投影；统一确认/结果与审计基础；公共 schema 和覆盖清单 | 点击确认实际保存；拒绝/过期/篡改/重复/并发修改；不泄露凭据 | 非敏感设置分组/字段 schema、目录投影和并发检查已实现；操作 journal 核心已实现；UI 即时副作用、动态字段、统一 bridge 接线和真实验收待完成 | `mcp-settings`、`mcp-confirmation`、`mcp-operation-service` 已通过 | 待完成 |
| B | 收藏/分组、快照、历史、用户历史等本地数据操作，页面状态基础 | UI/MCP 结果一致；临时对象增改删；删除后选择同步；持久化与重启 | 共享 command 第一切片已实现；快照/收藏/下载历史/辅种删除清空及 UI terminal audit 已接入；用户历史、剩余编辑、真实页面同步待完成 | `mcp-writes`、`mcp-operation-service` 已通过；其余操作待补 | 待完成 |
| C | 下载器/站点/目录/搜索方案配置表单，补齐常规设置与动态 schema | 草稿/校验/确认；连接测试；引用清理；所有保存副作用一致 | 动态下载器、站点、搜索方案表单及 import/export 已接入；敏感字段仍需页面本地输入或受控引用 | 动态配置、导入导出测试已通过 | 真实 Chrome 已完成可恢复配置读回与页面同步；敏感字段仍需页面本地输入或受控引用 |
| D | 单项/批量下载、下载器批量操作、辅种校验/任务/推送 | 下载预检与批次结果、历史重试、下载器暂停/继续/删除、辅种确认与页面同步 | 已完成本批业务能力；下载器任意来源导入另列 | 自动回归覆盖下载目标、队列结果、确认冲突、脱敏及部分失败 | 隔离 Chrome 的辅种专项从搜索结果完成元数据校验、确认创建、编辑、切换基准、模拟下载器推送及单项/批量删除；已有下载器临时任务和内容页专项通过 |
| E | 备份服务器、执行、导出、恢复、删除与保留清理 | fileRef、恢复预览、保留/覆盖、部分失败、清理清单与归属保护 | 动态备份表单、fileRef/secretRef、恢复预览/确认/字段级进度和部分失败状态已接入；真实恢复写入和远端清理仍待执行 | `mcp-backup-capabilities`、`mcp-local-references` 已通过 | 真实 Chrome 备份列表/文件列表/表单只读回归已通过；恢复与清理写入未执行 |
| F | 内容页/右键等价操作、图表/导出、剩余页面状态、AI 工具可发现性 | 多 tab 选择、现有页面全部映射、关闭 MCP 不影响正常 UI、真实场景回归 | 内容桥、安全解析、选择、下载预检、收藏/复制/搜索、工具栏位置及浏览器入口已接入；`browser.push_link` 的 schema、站点默认目标和引用冲突已覆盖；日志/关于/帮助/主题/固定导航低风险能力已接入 | `content-bridge`、`mcp-ui-capabilities` 及完整测试已通过 | 隔离 Chrome + 本地合成内容页已完成 parse、选择、确认/取消、复制、工具栏、导航和引用失效回归；真实登录站点的站点特例 smoke 仍建议在主 Chrome 补充 |

### 每批共用测试门槛

- 描述 schema、输入校验与可用性保持一致；模型看得见功能及参数，也能获取下一步所需业务数据。
- 查询不会意外保存表单；草稿取消不写；需要确认的操作只执行用户批准的资源集合。
- 查询返回稳定对象引用；不以标题/行号代替唯一标识；过期引用明确报错。
- 不同 session/profile 的对象、确认和结果隔离；重启或断线后不重复外部写入。
- 业务失败、部分成功、取消、排队、完成分开报告；UI 不因 HTTP 成功就显示“已应用”。
- 真实测试与静态模拟分别记录。测试通过仅覆盖实际用例，不用一个成功按钮代表整个页面完成。
- 审计/测试产物不包含真实地址、用户身份、Cookie、API key、下载链接凭据或恢复包内容。

## 8. 后续维护

新增页面按钮或表单字段时，同步更新本表、字段 schema、共享命令和测试。首轮清单完成不代表目标完成；只有对应行的实现和验收有证据，才能在总清单标记完成。
