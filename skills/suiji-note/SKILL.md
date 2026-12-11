---
name: suiji-note
description: 自动发现本机随记 MCP；已有授权直接复用，无凭据时经 DSH 用户批准领取并私密缓存同一个共享 Token。写入前在当前 Agent 会话中展示具体改动并取得确认，多步任务复用 Surface。
---

# 随记 MCP

随记保存本地 Markdown 笔记，HTTP MCP 提供读写工具和任务提示。业务提问、方案审阅与写入确认在发起任务的 Agent 会话中完成，Surface 展示进度、等待状态和结果。

## 自动连接与工具发现

随记只管理一个共享 MCP Token，所有获准客户端共用同一值。它与 DSH 窗口 Cookie、DeepSeek 账号授权和 API Key 不同。连接授权不等于任何具体写入的同意。

1. **优先使用本会话已经配置且可用的随记 MCP 工具。** 已经能正常调用时，不再索要地址或 Token。
2. 没有可用连接时，使用本 Skill 附带的 `scripts/connect.py`。以下 `<SKILL_DIR>` 必须替换为当前 Skill 的实际目录，不能依赖工作目录或猜测用户名。需要 Python 3.8 或更新版本（Windows 可用 `py -3`）。
3. 使用真实客户端名称，例如 Codex；名称用于显示和缓存选择，不是不可伪造的身份认证，不得冒用其他客户端名称来读取其缓存。

```sh
python3 "<SKILL_DIR>/scripts/connect.py" connect --client "Codex"
```

连接器自动读取 `$DSH_HOME/agentic-notes/connection.json`；未设置 DSH_HOME 时使用用户目录下的 `.dsh/agentic-notes/connection.json`。这是不含 Token 的发现文件。它验证回环 IP 的 HTTP(S) 地址和当前实例，拒绝重定向，不扫描端口，不使用 `dsh-app://`，也不会读取插件配置中的 Token。

- 返回 `connected`：已有授权有效，或批准后的领取已完成。Token 只由脚本管理，不会打印给模型。脚本已执行 `initialize` 和 `notifications/initialized`。
- 返回 `pending`（退出码 3）：告诉用户在 **DSH 桌面 → 随记** 核对返回的配对码，点击「允许获取并保存」。**必须等真实用户在 DSH 确认。** 用户在外部对话说同意、申请方自报已批准，都不能替代该按钮。
- 用户确认已在 DSH 批准后，再运行同一条 connect 命令。连接器凭本次临时领取证明取得设置页现有的共享 Token，仅领取一次，并保存到该客户端的私密本机缓存供后续复用。临时领取证明不能访问 MCP，不是客户端专用 MCP Token。
- 返回 `denied`：停止连接，不自动换名字、换申请 ID 或重复弹申请来绕过拒绝。仅在用户再次明确要求后重新申请。
- 返回 `expired` 或 `consumed`：本次领取未完成；说明需要重新申请并取得批准。网络或本机缓存失败不能当作授权成功。
- DSH 重启或端口变化：再次 connect 会重新发现地址，已有有效共享 Token 不必重新授权。Token 重置后，旧缓存遇到 401 会被清除，必须重新申请。
- 不高频轮询，不自行批准卡片，不读取原配置、其他客户端缓存或 DSH 登录凭据绕过授权。不在同一主机/用户环境、缺少发现文件或连接脚本时，说明前提并请用户启动随记或点击安装/更新 Skill；不要退回每次要求用户手填地址和 Token。

连接成功后，通过连接器的 call 命令发送 MCP JSON，按 `tools/list` 的真实 Schema 使用工具。不要依赖旧清单。示例为只读发现：

```sh
printf '%s' '{"method":"tools/list"}' | python3 "<SKILL_DIR>/scripts/connect.py" call --client "Codex"
```

call 从 stdin 读取 `method` 和可选 `params`，自行附加共享 Token；不要把 Token 放进命令行、JSON 正文、模型回复或日志。 每个业务写操作应使用独立的 `requestId`，同一操作重试时保持不变；它不是授权申请 ID，同一事件复用的是 Surface ID。通信失败时先核对实际结果，不盲目重发写入。调用业务工具的格式为：

```json
{"method":"tools/call","params":{"name":"list_notebooks","arguments":{}}}
```

经用户在 DSH 明确授权后，连接器可在 `$DSH_HOME/agentic-notes/clients/`（默认用户 `.dsh` 下）保存私有缓存；POSIX 文件权限为 0600、缓存目录为 0700，Windows 依赖用户目录 ACL。不要打开或打印缓存内容。这里只提供正常授权流程和私有文件保护，不承诺隔离拥有同一用户完整文件访问权限的恶意进程。不要擅自编辑外部客户端配置；已注册的 MCP 连接优先复用。

业务工具包括：

- 读取：`list_notebooks`、`list_notes`、`search_notes`、`read_note`、`read_todo`、`read_stickies`。
- 笔记写入：`create_note`、`write_note`、`rename_note`、`move_note`、`delete_note`、`update_frontmatter`。
- 笔记本：`create_notebook`、`update_notebook`、`reorder_notes`、`reorder_notebooks`；删除恢复使用 `preview_notebook_delete`、`delete_notebook`、`list_trashed_notebooks`、`restore_notebook`。
- 操作记录：`list_operations`、`get_operation`、`undo_operation`。
- 提醒：`list_reminders`、`set_reminder`、`control_reminder`。
- 待办与便笺：`todo_add` / `todo_update` / `todo_delete`、`memo_create` / `memo_update` / `memo_delete`。
- 提示：`create_surface`、`update_surface`、`get_surface`、`list_surfaces`、`close_surface`；`notify` 是普通通知的兼容入口。

## 外观与普通设置

- `get_appearance` 读取首页、日记和笔记本图片引用。笔记本封面同时是该笔记本页与其笔记页的壁纸，不是两份独立设置。
- `set_appearance` 的 `target` 为 notebook/home/diary。修改笔记本还要给 `notebook`；`dataUrl`、库内相对 `imagePath` 或 `clear:true` 三选一。先在当前会话预览图片、说明来源和目标，再取得明确确认。可以携带读取时的 `expectedPath` 防止覆盖别人刚改的图。
- 只接受 PNG/JPEG/WebP/GIF。图片保护上限6MiB，HTTP整体还受现有4MiB传输保护；不暗中裁剪、压缩或改写图片。避免让模型凭空生成大段base64，可用库内已有图片引用，或在用户允许后由本机脚本编码图片经stdin交给连接器。不得传任意本机绝对路径或让服务器抓远程URL。
- `get_settings` 返回公开设置白名单、外观信息和只读libraryRoot，不返回访问凭据。`update_settings {set:{...}}` 只提交本次用户要求的变更项，先在当前会话展示旧值与新值并获得确认，不把读取结果整包回写。
- 更换模型、引擎或开启诊断会影响后续数据流与费用；缩短回收站/日志保留可能导致后续自动清理，必须特别说明。修改通知偏好不等于获得浏览器或操作系统的通知权限。
- 根目录、Token、授权批准、账户凭据和manualRules不在允许写入范围；不能用设置工具或内部文件绕过限制。
- 独立外观/设置操作完成后，DSH提示卡可提供「撤销整批」。MCP可通过get_operation/undo_operation审查并受控撤销；不得把修改Surface状态说成已经撤销数据，新改动或图片内容冲突时应停止覆盖。

示例（notebook与图片路径须替换成实际已读到且用户已确认的目标）：

```json
{"method":"tools/call","params":{"name":"set_appearance","arguments":{"target":"notebook","notebook":"咖啡","imagePath":"咖啡/images/cover.png","expectedPath":"","requestId":"本次操作唯一标识"}}}
```

其他能力缺口不要通过猜测工具名、任意界面dispatch或修改插件内部元数据来补齐。每次以tools/list为准。

## 笔记本生命周期、记录与提醒

### 新建、删除、恢复笔记本

- 新建空本直接使用 `create_notebook {name,description?,keywords?,agentRules?,private?}`，不再先建占位笔记。不能输入 manualRules；该字段只由用户在界面维护。创建不会覆盖已有同名本或目录。
- 删除整本前，先调用 `preview_notebook_delete {notebook}`，阅读规则并向用户展示完整影响，包括笔记、附件和元数据。在当前会话得到针对本次目标的明确同意后，再调用 `delete_notebook {notebook,expectedRevision,confirmed:true}`，expectedRevision 使用预览返回值。
- confirmed=true 只是防误调用的操作意图标记，模型自己填写它不等于用户同意。版本变化要重新预览，不能自动换成新版本沿用旧确认。
- `list_trashed_notebooks` 给出 trashId、revision 和是否仍可恢复。用户在当前会话确认后使用 `restore_notebook {trashId,expectedRevision,confirmed:true}`，恢复原身份、规则、封面、顺序和目录。不要传任意路径或调用方拼造元数据；同名目标冲突、条目过期或文件变化时停止，不覆盖或合并。
- 旧版没有完整元数据快照的目录不能声称已恢复原人工规则。标为 metadataRepair 的中断项可经用户确认后核对内容并补齐原索引，不重复移动文件。

### 操作记录与受控撤销

- 用 `list_operations` 查询摘要，用 `get_operation {id}` 阅读状态、canUndo、undoReason、undoImpact 和 revision。不能把记录当原始配置/备份读取入口。
- 撤销前向用户说明真正影响：是否恢复整份 Markdown 快照、设置、目录与元数据。在当前会话得到明确同意后使用 `undo_operation {id,expectedRevision,confirmed:true}`，并采用独立稳定 requestId 防止重放。
- 执行时会重查数据、规则、附件与目录。canUndo 是读取时信息，不是权限证明；冲突时不要强制覆盖，undone 不再撤第二次，undoing/损坏/不完整状态先说明并检查，不能猜成成功或反复重放。
- 普通数据撤销保留后来沉淀的 Agent 规则；明确改规则的记录和人工规则变化会受到保护。不要用旧快照、删除重建或恢复接口架空 manualRules。
- 普通笔记工具只操作 Markdown 数据，不访问插件内部元数据/备份，不通过绝对路径、大小写或符号链接别名绕过。

### 提醒管理

- `todo_add` 新建待办；从 read_todo 取得 ID，再用 `list_reminders` 取得 revision、timeZone、完整计划及状态。不要从旧记录直接拼写 reminder.active/noticePending 等运行字段。
- `set_reminder {id,schedule,expectedRevision}` 为已有未完成待办设置计划。一次性示例为 `{kind:"once",at:"2030-01-01T09:00:00+08:00"}`；间隔为 `{kind:"interval",everySeconds:90}`；日/周计划需 hour、minute、明确 timeZone，weekly 再给 weekday（1周一至7周日）。示例不是创建授权，必须使用用户确认的真实时间。
- 一次性时间必须是合法未来时间并有明确偏移/Z。日/周按宿主时区运行，使用 list_reminders 的 timeZone 核对；用户意图的当地时间或时区不明确时先询问，不能静默换算到别处。
- `control_reminder {id,action,expectedRevision}`：stop暂停不完成待办；resume恢复且不隐式重开已完成待办，过期一次性计划需先改新时间；dismiss只关当前通知不停止周期；complete才明确完成待办并停提醒；remove只移除提醒保留待办。
- 移除后同文案的旧客户端保存不会自动复活提醒；要重新设置请明确 set_reminder。版本变化先重读，不能抹掉后台刚触发的通知。调度沿用既有后台轮询，不能承诺毫秒级准时。

## 同一事件持续携带 Surface ID（进度通知）

**Surface 只关联提示，不授予写入权限，也不代表用户已同意。**

多步任务开始时调用：

```json
{
  "name": "create_surface",
  "arguments": {
    "title": "整理咖啡笔记",
    "body": "正在读取相关笔记……",
    "state": "running",
    "requestId": "本次任务唯一且重试不变的标识"
  }
}
```

保存返回的 `surfaceId`、`eventId`、`attempt`。它们可能位于工具结果的 `structuredContent`，以及正文 JSON 中。

- **同一事件的每次业务工具请求携带 `surfaceId` 与返回的 `attempt`**；收到返回值后使用实际返回的 ID。
- 有效 ID 复用原提示。旧提示已在终态后关闭或过期，新业务请求会返回新 ID；后续换用新 ID。
- 用 `update_surface` 更新进度、等待状态或结果，并携带返回的 `attempt`。需要用户决定时在当前会话提出问题，卡片可设为 `state: "waiting_user"` 展示等待状态。用户在会话确认后继续同一事件。
- 标题用简短任务名，不加「Agent 正在执行」等固定前缀。只在实际进展变化时更新，不发相同内容的心跳。
- 单独一次业务调用可以不提供 ID，随记会返回对应 Surface ID。
- 多步任务最后必须明确更新为 `state: "succeeded"` 或 `state: "failed"`，并如实说明结果。工具调用结束不等于整个任务结束。
- 如果更新报告旧执行已结束或提示已移除，不要用迟到的进度重新创建提示。

例如写入时：

```json
{
  "name": "create_note",
  "arguments": {
    "surfaceId": "此前返回的 ID",
    "attempt": 1,
    "notebook": "咖啡",
    "title": "手冲参数",
    "body": "已在当前会话展示并得到用户确认的正文"
  }
}
```

任务结束时：

```json
{
  "name": "update_surface",
  "arguments": {
    "surfaceId": "当前 ID",
    "attempt": 1,
    "state": "succeeded",
    "title": "整理咖啡笔记",
    "body": "已更新三篇笔记，并调整了顺序。"
  }
}
```

示例中的 `attempt` 仅示意，必须使用工具实际返回的值。

## 输入输出完整性

- 随记端读取笔记和搜索命中文本时返回完整内容，不设置隐藏的 token 或字符配额。
- 随记内部 Agent 的公开字符设置默认是 0（不限）；显式设置非零时，返回资料会注明设置名称及截断情况。看到截断说明时，不得把片段当全文。
- 实际模型上下文与输出容量，以及外部 MCP 客户端自己的限制，仍由各自配置决定。发生超限时说明原因，由用户选择调整范围或设置；不得暗中删掉原文、历史或规则，再声称已完整处理。
- 模型服务以 `max-tokens` 结束生成时，不使用未完成的结果执行写入。Surface ID 不改变审查和确认要求。

## 用户选择与确认

在发起任务的 Agent 会话中展示问题、选项或完整写入方案，等待用户针对本次方案明确回答。得到确认后，先检查任务是否已取消，再更新同一 Surface 为 `running` 并调用业务工具。

Surface 用于进度、等待状态和结果；`get_surface` 用于读取任务状态、取消情况和执行尝试，具体决定以当前会话的用户答复为准。等待期间保持同一 Surface，收到用户回复后继续原任务；方案变化后重新展示并确认。

`close_surface` 在执行中暂时隐藏提示；等待会话确认时关闭表示放弃任务，后续停止写入。终态提示关闭后退出队列。首次取得共享 Token 的连接授权仍按「自动连接与工具发现」流程办理。

## 写入前：阅读规则、展示改动、取得确认

MCP 写工具直接修改文件，不会替调用方自动完成审查和确认。

1. 先读取目标笔记当前内容、相关标题和受影响的待办或便笺。
2. 从 `list_notebooks` 读取目标笔记本的 `manualRules` 与 `agentRules` 并遵守。冲突时 **manualRules 优先**。
3. **禁止修改 manualRules**，也禁止通过改写其他内容绕过它；`agentRules` 可以按规则维护。
4. 在当前会话展示操作、目标、正文预览及影响范围，删除、移动、重命名或覆盖正文要单独说明。
5. 等待用户在当前会话针对本次方案明确同意。沉默、只说「先看看」、或对其他方案的历史确认，都不算本次授权。方案改变后重新确认。
6. 确认后才执行写工具，最后报告实际结果。失败时说明原因，不能声称成功。

业务确认以当前 Agent 会话中的明确用户答复为准；显示通知、读取数据、持有 Surface ID 都不等于确认。

## 安全

- 不将 Token 发给其他域名，不写入仓库、日志、笔记或提示正文。只有用户已明确允许时，才由连接器写入指定私有本机缓存；不得把秘密打印给模型。
- 不尝试传绝对路径或 `..`。
- 不调用不存在、未授权或用户专用的工具。
- 已安装 Skill 的更新由用户点击「安装更新」触发，直接替换现有文件，不自动安装、不备份。
