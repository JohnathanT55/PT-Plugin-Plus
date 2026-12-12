# PTPP MCP 页面与表单分批实施计划

本文件把 `docs/MCP_PAGE_COVERAGE.md` 中的页面、按钮和表单盘点转换为可执行批次。MCP 暴露的是稳定的业务 capability，不是 DOM 点击坐标；同一个按钮在多个页面出现时只实现一份 command/service。

> **v2.2.0 RC 基线（`c82d074c`）**：MV3 自动回归共 **73/73** 项；正式发布口径为 Chrome 官方支持 + Edge Tier 2（社区可用），匹配 `PT-Plugin-Plus-MCP` `v1.0.0`。

## 范围基线

- 当前生产路由按盘点为 27 个叶子页面；约 96 个 Vue 视图和约 733 个事件绑定。
- 约 146 处页面直接调用消息、metadata 或 storage，其中约 127 处可能是写入/执行路径。接入 MCP 前必须逐步收口到共享 command/service。
- 覆盖清单约 85 个操作族；其中约 41 个仍未达到“接口、测试、真实验收、页面同步”全部完成。
- 现有 registry 已有约 60 个以上 capability 名称。数量不是完成标准，完成标准是 UI、MCP、AI 和 scheduler 是否共用同一业务入口。

## 不单独工具化的控件

关闭/展开弹窗、主题切换、纯视觉菜单、密码显隐、拖动动画等不建立独立业务工具。它们归入 `ui.page_state` 或由页面本地处理。原生文件选择器使用受控 `fileRef`/`outputRef`，敏感字段使用页面本地输入或 `secretRef`，不得把本机路径、密码、Cookie、API key 或下载凭据送入 MCP。

## 批次总览

> 当前状态：B8 不是唯一剩余项。B0–B7 的基础 capability 和自动测试大多已完成，但下表中标明的页面同步、真实写入或输出文件尾项仍需先收口；B8 负责在这些尾项完成后的跨批次集中回归。

| 批次 | 页面/操作范围 | 主要交付 | 状态 |
| --- | --- | --- | --- |
| B0 | `ui.*`、资源型表单、`operations.*`、文件引用 | 公共 command registry、页面状态、草稿/校验/确认、稳定 ID、文件引用 | 固定内部路由、主要生产页面状态、pending 查询/取消、状态过滤/分页和终态审计已接入；`operations.export` → `outputRef` → `files.export` 已可经确认保存。表单目前按设置/下载器/站点/搜索方案/备份资源分别提供 schema/草稿/校验，没有额外通用 `ptpp.forms.*` registry；更多页面文件输入仍待补。直接页面 store 写入的即时偏好不宣称已全部进入 operation journal；不开放原始日志或任意本机文件读取工具 |
| B1 | 我的数据、历史、图表 | 用户数据刷新/取消、站点打开、历史查询/删除/导出、图表参数 | 已验收：MCP 刷新状态列、历史目标冲突与删除后选择同步、列显示确认保存和重载。折线/柱状 PNG 与 JSON/CSV 均验证了确认后本地落盘；历史时间线和统计汇总已交叉核对 |
| B2 | 搜索、影片资料、下载提交 | 搜索控制、筛选/展示、影片候选、下载预检/批量提交、复制链接、快照创建、辅种校验 | 核心流程已完成；补充了跨页面暂停队列恢复和 `search.present` 大结果截断/总数标记。搜索结果页发布选中结果 ID、筛选词、排序和分页，并与 AI 上下文共用页面实例；搜索、影片候选、下载预检/确认/目标冲突、批次状态脱敏均有自动回归。真实 Chrome for Testing + 本地 MCP 合成站点已验证站点绑定下载器/目录优先级、Logger 确认、混合成功/失败批次终态（1 成功/1 失败）、逐项状态脱敏，以及快照创建、`list/get`、页面打开、改名后选择保持、删除后选择立即清理 |
| B3 | 快照、下载历史、收藏、辅种、我的下载器 | 过滤、详情、批量选择同步、写入动作、任务发送与结果 | 辅种专项已验收：隔离 Chrome 从搜索结果读取种子文件，确认创建、编辑、切基准、推送到模拟下载器，并同步单项及批量删除后的页面选择。下载器临时任务已完成推送、暂停、继续和删除；下载器导入不在本轮辅种范围内 |
| B4 | 下载服务器、站点设置、下载目录、搜索方案 | 动态表单描述/草稿/校验/保存、连接测试、引用清理、导入导出 | 动态 schema、草稿/校验、确认保存、连接测试、启停/默认目标、删除关联清理、搜索方案复制/默认/启停/删除及 import/export 已接入；UI 与 MCP 共用配置 command/service；敏感字段仍通过页面本地输入或受控 `localRef`。自动回归与真实 Chrome 可恢复配置读回、页面同步验收已完成 |
| B5 | 备份服务器、备份执行、恢复、清理 | 预览、确认、保留/覆盖、部分失败、清理候选与保护 | 动态备份表单、fileRef/secretRef、恢复预览/确认/字段级进度及部分失败状态已接入；真实 Chrome/MCP 已完成 config-only 恢复、断开/重连和批量删除旧远端备份，最终仅保留最新文件；自动回归覆盖部分失败进度、并发恢复冲突、清理保护和 durable journal |
| B6 | 常规设置与 AI/MCP 设置 | 非敏感设置读写、条件字段、计划任务副作用、设置确认 | 非敏感设置分组、动态数组、条件字段、确认提案、并发冲突和 MCP/AI 凭据隔离已统一到 `settings.form`/`settings.propose_patch`/`settings.apply_patch`；工具栏、右键菜单、自动上传目标回退等即时副作用已接入。自动回归与真实 Chrome 临时修改、读回、恢复及页面状态核对已完成 |
| B7 | 内容页、详情/列表工具栏、右键和浏览器入口 | 当前 tab 上下文、选中项、详情页动作、右键推送/搜索、工具栏位置 | 内容桥、安全解析、选中项、下载预检、收藏/复制/搜索和工具栏位置已接入；`browser.push_link` 已具备独立 HTTP(S) 输入、站点默认目标解析和引用冲突保护，链接仅在扩展本地消费。自动测试覆盖确认/隐私/非法协议；隔离 Chrome + 本地合成 NexusPHP 页面已验证 parse、all/seeding/not_seeding 选择、脱敏、下载确认/取消、复制、工具栏左右切换、快捷搜索、内部导航、日志读取和导航后引用失效；真实登录站点的账号/站点特例仍建议由用户在主 Chrome 做一次 smoke，不作为合成回归的替代 |
| B8 | 全量回归 | 多 profile、重启/断线、确认过期、并发冲突、真实 Chrome 页面同步 | 每批完成后局部验收，最后集中回归 |

## 完整操作族映射

### B0：公共基础

`ui.routes/ui.open`、`ui.page_state`、`ui.selection/ui.table`、资源型表单的 describe/draft/validate、`operations.prepare/confirm/status`、`operations.list/get/pending/cancel/export`、本地暂存引用/`files.export`、`ai.session`。页面本地暂存文件不等于开放任意路径读取；审计不返回内部日志原文。`downloads.import`、任意页面 store 写入的全量审计，以及通用 `ptpp.forms.*` registry 均不属于本轮 B0。

`ptpp.page_context` 可按实例读取页面快照，并兼容按页面读取。主要表格自行维护选择、筛选、排序、分页、列及适用的表单标识；通用路由只发布其自身页面的路由状态，离开时清理。**`ptpp.ui.routes` 和 `ptpp.ui.open` 只允许固定内部页面；`ptpp.operations.pending` 和 `ptpp.operations.cancel` 允许恢复或取消提案，终态保留固定脱敏错误。** 非敏感设置表单和本地写操作复用各资源的 command，不开放 DOM、任意 storage 或凭据。

验收重点：稳定的页面/行/表单引用；取消草稿不写入；确认令牌绑定参数指纹、资源 revision 和 session；重复调用不重复执行。

### B1：我的数据、历史和图表

`user_data.get`、`user_data.refresh`、`user_data.refresh_batch/refresh_status/cancel_refresh`、`user_data.timeline/statistic`、`sites.open`、`user_data.history/user_data.history_delete`、`user_data.export`、`settings.form`（`userData`）、`charts.timeline`、`charts.statistic`、`charts.export`。历史指标读取与图表配置分开；PNG 仅在本地渲染，由 `files.export` 确认保存。

验收重点：刷新队列和页面状态同步；选中站点与全部站点语义明确；等级门槛、注册时长和缺口字段不因脱敏丢失；图表导出只包含用户选择的数据。

### B2：搜索、影片资料和下载提交

`search.start/search.plans`、`search.status/search.results/search.present`、`search.pause/search.resume/search.cancel/search.retry`、`search.filter`、`search.display`、`movies.search/movies.get`、`movies.recommendations`、`downloads.prepare/downloads.submit`、`downloads.options`、`torrents.copy_links`、`collections.add/collections.remove/collections.assign`、`snapshots.create`、`reseed.verify/reseed.create`。

验收重点：搜索任务使用稳定 job ID；AI 指定条件在扩展内部应用；搜索结果表格的选择/筛选/排序/分页与 AI 上下文挂在同一页面实例；站点绑定下载目标高于默认下载器；批量下载先预检再一次确认，并可读取最终逐项状态；详情链接、磁链和凭据只在扩展内部消费。自动回归与真实隔离 Chrome/MCP 均已覆盖搜索、影片、下载终态、批次逐项脱敏和快照页面同步。

S3 已完成搜索高级筛选和显示：`search.filter` 支持状态、标签、毫秒时间范围和做种/下载/完成数上下限；`search.display` 支持指定搜索页实例的列、排序和 10/25/50 分页。隔离 Chrome + 本地合成站点已验证清除条件、页面状态回读、过期实例拒绝及全局偏好保持不变；操作复用已加载结果，不重新请求站点。

S4 AI 搜索验收（已完成）：明确选择的影片候选以 `candidateRef` 绑定至搜索，保留影片身份并避免同名误选。桥接在搜索启动后接续进度、结果和页面展示；运行中不当作空结果，空结果/失败不自动打开空页面，搜索引用不跨对话复用。按当前对话的明确指令控制搜索任务，下载预检只读取结果和下载目标，不提交下载。自动测试与隔离 Chrome + 本地合成站点端到端测试均已通过。

S5 影片资料与辅助操作（已完成）：`movies.get` 支持显式刷新和白名单 provider 重试，返回有界的资料、评分、缓存/陈旧状态和 provider 状态；资料卡显示无匹配来源而不是静默空白。`movies.recommendations` 支持类别过滤、刷新、失败来源标记和短期候选引用，来源 URL 不跨 MCP。自动测试通过；当前构建的隔离 Chrome 联调复用了 S4 合成站点 AI 搜索闭环，资料卡状态由自动契约测试覆盖。

### B3：快照、历史、收藏、辅种和下载器

`snapshots.list/get/open`、`snapshots.rename/delete/clear`、`download_history.list/get`、`download_history.retry`、`download_history.delete/clear`、`collections.list/get/search`、`collections.update`、`collections.delete/clear`、`collection_groups.save/delete/default/assign`、`reseed.list/get`、`reseed.update/set_base`、`reseed.send/copy_links`、`reseed.delete/clear`、`downloaders.list/status/torrents`、`downloaders.pause/resume/delete`、`downloads.import`、`downloaders.display`。

B3 本地写操作使用共享业务命令；MCP 写入通过页面确认、一次性令牌与审计记录执行。辅种校验接受同一已完成搜索中 2–10 个不同结果；创建绑定元数据和站点下载目标，不触发下载。辅种编辑和删除绑定任务修订，切换基准按新站点解析目标，无明确目标时保留原设置。详情只投影有限成员，链接仅复制到本机剪贴板；删除只影响辅种记录。下载器投影使用 `CTorrent` 的规范字段并在过滤后分页；临时下载器任务已在 Chrome 验证确认、状态切换和清理。

辅种回归入口：`test:reseed-cdp`。隔离 Chrome 使用合成站点和模拟下载器，验证确认后实际写入、基准切换与目录联动、批次终态，以及页面在不刷新的情况下清理已删除任务的选择。

验收重点：删除后页面选择立即清空；收藏标题编辑不改变稳定引用；辅种基准种子和保存目录一致；下载器批量操作返回逐项结果；远端任务失败不得被 HTTP 成功包装成成功。

### B4：动态配置表单

`downloader_configs.list/form/save`、`downloader_configs.test/enabled/delete`、`download_defaults.save`、`downloader_targets.suggest/save`、`downloader_sites.save`、`site_catalog.list`、`site_configs.form/save`、`site_configs.flags/site_configs.search_entries/site_configs.delete`、`sites.detect/sites.import`、`sites.favicon_refresh/sites.rebuild_maps`、`site_download_profiles.get/save/delete`、`search_solutions.list/form/save`、`search_solutions.copy/enabled/default/delete`、`search_solutions.import/export`。

当前批次已覆盖下载器、站点和搜索方案的动态字段描述、草稿、校验、确认保存、复制/启停/默认切换、删除关联清理、受控 fileRef 导入及 outputRef 导出；UI 与 MCP 共用同一配置 command/service，动态路径、凭据和 Cookie 仍由页面本地处理。自动回归与真实 Chrome 的表单读取、确认提案/取消、业务读回、前台确认后的写入/恢复和远程连接检查已完成。

验收重点：动态字段 schema 与 UI 一致；条件字段不会丢失；地址、账号、密码、Cookie、本地路径通过页面本地输入或受控引用处理；删除配置会清理默认项和站点绑定；连接测试不隐式保存；真实 Chrome 已完成非破坏性提案/取消、前台确认写入/恢复、读回和连接检查；不可逆远端删除不在本批次执行。

### B5：备份与恢复

`backup_servers.form/save/test`、`backup_servers.enabled/delete`、`backup_retention.save`、`backups.run/export/cancel_retry`、`backups.history/files`、`backups.restore_prepare/restore`、`backups.delete`、`backups.cleanup_preview/cleanup/cleanup_resume`。

验收重点：先列出文件和差异，再确认写入；恢复支持保留现有记录/覆盖；清理先生成候选清单；不可逆删除需要强确认、保护当前配置和逐项结果；失败不自动重放。远程 fileKey 与本地 fileRef 恢复预览、secretRef、字段级进度和部分失败状态已完成；真实 Chrome/MCP 已完成一次 config-only 恢复和保留最新备份的批量删除验收。

### B6：常规设置

`settings.interface`、`settings.toolbar`、`settings.browser`、`settings.user_data`、`settings.search`、`settings.movies`、`settings.mcp`、`settings.download`、`settings.backup`。

验收重点：保存设置与页面立即生效；计划任务副作用明确；敏感值不进入 MCP 返回或审计；关闭 MCP 后普通设置和 PTPP 启动不受影响。共享 helper、条件校验、外部 Pinia 同步和失败写入恢复已通过自动回归；真实 Chrome 已完成设置表单/副作用读取、临时提案取消、前台确认后的实际写入/恢复、pending 清零、审计状态核对与页面状态同步。

### B7：浏览器和内容页

`browser.open_options`、`browser.search_selection/browser.search_movie`、`browser.push_link`、`content.context/content.parse`、`content.detail_actions`、`content.list_actions`、`content.batch_selection`、`content.movie_actions`、`content.toolbar_position`、`logs.list/logs.get`、`about.info/help.open`、`ui.theme/ui.navigation`。

验收重点：多 tab 必须显式指定目标；内容页只返回解析后的安全投影；列表选中使用稳定条目 ID；右键入口复用搜索/下载 command；不提供任意 DOM、任意 storage 或任意脚本执行。隔离 Chrome 的可丢弃 fixture 已验证 `browser.tabs`、`content.context`、`content.parse`、选择模式、确认/取消、复制、工具栏位置、快捷搜索和导航后的引用失效；`browser.push_link` 的 schema、默认目标和引用冲突由自动测试覆盖。真实登录站点只需补充站点解析/登录态 smoke，不把 Cookie 或真实下载器写入自动回归。

## 每批完成定义

每个操作族必须同时满足：

1. capability 有稳定 ID、输入/输出 schema、敏感等级和确认等级；
2. UI 与 MCP 调用同一个 command/service；
3. 有参数校验、冲突检测、幂等处理和失败状态；
4. 有自动测试，覆盖成功、取消、过期、重复、并发变化和部分失败；
5. 有真实扩展页面或可丢弃测试数据的 Chrome 验收；
6. 页面选择、筛选、进度和最终结果与 MCP 返回一致；
7. 脱敏、审计和输出文件不包含账号、地址、Cookie、令牌、密码、真实路径或备份正文。

每完成一至多个相邻批次再创建本地 commit；本计划和覆盖清单随实现同步更新，所有 commit 在用户审核前不 push。
