# PTPP MCP 页面与表单分批实施计划

本文件把 `docs/MCP_PAGE_COVERAGE.md` 中的页面、按钮和表单盘点转换为可执行批次。MCP 暴露的是稳定的业务 capability，不是 DOM 点击坐标；同一个按钮在多个页面出现时只实现一份 command/service。

## 范围基线

- 当前生产路由按盘点为 27 个叶子页面；约 96 个 Vue 视图和约 733 个事件绑定。
- 约 146 处页面直接调用消息、metadata 或 storage，其中约 127 处可能是写入/执行路径。接入 MCP 前必须逐步收口到共享 command/service。
- 覆盖清单约 85 个操作族；其中约 41 个仍未达到“接口、测试、真实验收、页面同步”全部完成。
- 现有 registry 已有约 60 个以上 capability 名称。数量不是完成标准，完成标准是 UI、MCP、AI 和 scheduler 是否共用同一业务入口。

## 不单独工具化的控件

关闭/展开弹窗、主题切换、纯视觉菜单、密码显隐、拖动动画等不建立独立业务工具。它们归入 `ui.page_state` 或由页面本地处理。原生文件选择器使用受控 `fileRef`/`outputRef`，敏感字段使用页面本地输入或 `secretRef`，不得把本机路径、密码、Cookie、API key 或下载凭据送入 MCP。

## 批次总览

| 批次 | 页面/操作范围 | 主要交付 | 状态 |
| --- | --- | --- | --- |
| B0 | `ui.*`、`forms.*`、`operations.*`、`audit.*`、`files.*` | 公共 command registry、页面状态、草稿/校验/确认、稳定 ID、文件引用 | 页面上下文实例 ID和受限状态投影第一批已接入；本批新增本地写操作 command 入口和 UI terminal audit，完整表单/选择同步/文件引用仍待补 |
| B1 | 我的数据、历史、图表 | 用户数据刷新/取消、站点打开、历史查询/删除/导出、图表参数 | 历史分页/详情、确认删除和脱敏导出预览已接入；真实验收、文件输出、页面同步及图表仍待补 |
| B2 | 搜索、影片资料、下载提交 | 搜索控制、筛选/展示、影片候选、下载预检/批量提交、复制链接、快照创建、辅种校验 | 搜索/下载部分已有，页面状态和快照创建待补 |
| B3 | 快照、下载历史、收藏、辅种、我的下载器 | 过滤、详情、批量选择同步、写入动作、任务发送与结果 | 页面实例/选中/筛选/排序/分页状态已接入；本批已将快照、收藏、下载历史、辅种删除/清空及下载器批量控制收口到 `executePtpCommand`，UI 操作写入 terminal audit；详情、剩余编辑/发送动作、页面真实回归仍待补 |
| B4 | 下载服务器、站点设置、下载目录、搜索方案 | 动态表单描述/草稿/校验/保存、连接测试、引用清理、导入导出 | 下载服务器、站点设置和搜索方案的安全列表/表单/确认写入第一批已完成；目录细节、动态条目及敏感字段仍待补 |
| B5 | 备份服务器、备份执行、恢复、清理 | 预览、确认、保留/覆盖、部分失败、清理候选与保护 | 文件分类与清理预览已完成；删除、执行恢复和实际清理仍待补 |
| B6 | 常规设置与 AI/MCP 设置 | 非敏感设置读写、条件字段、计划任务副作用、设置确认 | 部分设置 capability 已有，待统一表单入口 |
| B7 | 内容页、详情/列表工具栏、右键和浏览器入口 | 当前 tab 上下文、选中项、详情页动作、右键推送/搜索、工具栏位置 | 待接入 |
| B8 | 全量回归 | 多 profile、重启/断线、确认过期、并发冲突、真实 Chrome 页面同步 | 每批完成后局部验收，最后集中回归 |

## 完整操作族映射

### B0：公共基础

`ui.routes/ui.open`、`ui.page_state`、`ui.selection/ui.table`、`forms.describe/forms.draft/forms.validate`、`operations.prepare/confirm/status`、`audit.list/get/export`、`files.stage/export`、`ai.session`。

当前 B0 第一小批为页面上下文基础：`setMcpPageContext` 支持稳定 `instanceId` 与受限 route/selection/filter/sort/page/form 草稿状态；`ptpp.page_context` 可按实例读取并兼容旧的页面级调用。它不开放 DOM、任意 storage 或凭据；具体表格仍需逐页发布稳定选择 ID。

验收重点：稳定的页面/行/表单引用；取消草稿不写入；确认令牌绑定参数指纹、资源 revision 和 session；重复调用不重复执行。

### B1：我的数据、历史和图表

`user_data.get`、`user_data.refresh/user_data.cancel_refresh`、`sites.open`、`user_data.history/user_data.history_delete`、`user_data.export`、`user_data.display`、`charts.timeline`、`charts.statistic`。

验收重点：刷新队列和页面状态同步；选中站点与全部站点语义明确；等级门槛、注册时长和缺口字段不因脱敏丢失；图表导出只包含用户选择的数据。

### B2：搜索、影片资料和下载提交

`search.start/search.plans`、`search.status/search.results/search.present`、`search.pause/search.resume/search.cancel/search.retry`、`search.filter`、`search.display`、`movies.search/movies.get`、`movies.recommendations`、`downloads.prepare/downloads.submit`、`downloads.options`、`torrents.copy_links`、`collections.add/collections.remove/collections.assign`、`snapshots.create`、`reseed.verify/reseed.create`。

验收重点：搜索任务使用稳定 job ID；AI 指定条件在扩展内部应用；站点绑定下载目标高于默认下载器；批量下载先预检再一次确认；详情链接、磁链和凭据只在扩展内部消费。

### B3：快照、历史、收藏、辅种和下载器

`snapshots.list/get/open`、`snapshots.rename/delete/clear`、`download_history.list/get`、`download_history.retry`、`download_history.delete/clear`、`collections.list/get/search`、`collections.update`、`collections.delete/clear`、`collection_groups.save/delete/default/assign`、`reseed.list/get`、`reseed.update/set_base`、`reseed.send/copy_links`、`reseed.delete/clear`、`downloaders.list/status/torrents`、`downloaders.pause/resume/delete`、`downloads.import`、`downloaders.display`。

当前 B3 已完成两层基础：页面发布与 MCP 兼容的实例、选中项、筛选、排序和分页状态；以及一组共享写操作 command。`executePtpCommand` 只承载业务 command，不模拟 DOM；UI 在自身确认后记录 terminal audit，MCP 继续由 proposal/one-time token 负责确认。收藏选择使用与读写 capability 相同的不可逆条目 ID，下载任务使用下载器与任务复合 ID，页面卸载会清理实例状态。剩余编辑/发送操作、完整页面同步和真实页面验收仍未标记完成。

验收重点：删除后页面选择立即清空；收藏标题编辑不改变稳定引用；辅种基准种子和保存目录一致；下载器批量操作返回逐项结果；远端任务失败不得被 HTTP 成功包装成成功。

### B4：动态配置表单

`downloader_configs.list/form/save`、`downloader_configs.test/enabled/delete`、`download_defaults.save`、`downloader_targets.suggest/save`、`downloader_sites.save`、`site_catalog.list`、`site_configs.form/save`、`site_configs.flags/site_configs.search_entries/site_configs.delete`、`sites.detect/sites.import`、`sites.favicon_refresh/sites.rebuild_maps`、`site_download_profiles.get/save/delete`、`search_solutions.list/form/save`、`search_solutions.copy/enabled/default/delete`、`search_solutions.import/export`。

当前批次已覆盖搜索方案的安全列表、表单、名称/排序/启用状态保存、复制、默认方案切换和删除；站点分类、请求条目、自定义 JSON 仍留在页面本地编辑，import/export 与敏感本地输入待后续 fileRef 批次。

验收重点：动态字段 schema 与 UI 一致；条件字段不会丢失；地址、账号、密码、Cookie、本地路径通过页面本地输入或受控引用处理；删除配置会清理默认项和站点绑定；连接测试不隐式保存。

### B5：备份与恢复

`backup_servers.form/save/test`、`backup_servers.enabled/delete`、`backup_retention.save`、`backups.run/export/cancel_retry`、`backups.history/files`、`backups.restore_prepare/restore`、`backups.delete`、`backups.cleanup_preview/cleanup/cleanup_resume`。

验收重点：先列出文件和差异，再确认写入；恢复支持保留现有记录/覆盖；清理先生成候选清单；不可逆删除需要强确认、保护当前配置和逐项结果；失败不自动重放。

### B6：常规设置

`settings.interface`、`settings.toolbar`、`settings.browser`、`settings.user_data`、`settings.search`、`settings.movies`、`settings.mcp`、`settings.download`、`settings.backup`。

验收重点：保存设置与页面立即生效；计划任务副作用明确；敏感值不进入 MCP 返回或审计；关闭 MCP 后普通设置和 PTPP 启动不受影响。

### B7：浏览器和内容页

`browser.open_options`、`browser.search_selection/browser.search_movie`、`browser.push_link`、`content.context/content.parse`、`content.detail_actions`、`content.list_actions`、`content.batch_selection`、`content.movie_actions`、`content.toolbar_position`、`logs.list/logs.get`、`about.info/help.open`、`ui.theme/ui.navigation`。

验收重点：多 tab 必须显式指定目标；内容页只返回解析后的安全投影；列表选中使用稳定条目 ID；右键入口复用搜索/下载 command；不提供任意 DOM、任意 storage 或任意脚本执行。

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
