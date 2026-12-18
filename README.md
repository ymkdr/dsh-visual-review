# 视觉评审与 UI 委派 / Visual review & UI handoff

一个 DSH Host 插件：让另一个已配置的视觉模型**真正接手前端 UI 实现**，而不是只提意见。DeepSeek 仍是项目负责人：它定义工作包、接口约束和验收标准，审查结果并决定合并；UI 专员在独立 Git worktree 中完成界面代码、自检并提交最终报告。

## 最短用法

### 首次准备（只做一次）

1. 打开 **Settings → Models → Add model provider**。接入中转站或兼容接口选 **Custom model API**，接入内置支持的第三方供应商选 **Third-party model provider**。填写接口和模型。要获得完整的截图评审与视觉自检，需要在模型中勾选 **Image** 输入；要全面接手 UI，所选模型还需要可靠支持 **tools / function calling**。若中转站暂时没有声明 Image，`ui_delegate` 仍可发起纯代码 UI 接手（会明确警告无法读取截图），但 `visual_review` 的截图评审会被拒绝。
2. 在任意会话输入：

   ```text
   /visual-review-model <provider> <model>
   ```

   使用 Models 页面里的实际 ID。可追加推理档，例如 `low`；不带参数可查看候选。该命令只校验并保存本地配置，不调用模型。它配置的是**评审与 UI 专员共用的模型**。

### 让 UI 专员接手实现

在项目会话中直接输入：

```text
/ui 把控制台首页做成安静、克制、有层次的工作台；保留现有功能和接口
```

命令中的要求可以省略。插件会把请求交给当前 DeepSeek；DeepSeek 负责整理工作包、确定授权路径和验收标准，然后调用 `ui_delegate`。DeepSeek 也可以在前端工作需要时主动调用 `ui_delegate`，不必等用户发命令。

之后：

1. 插件从项目 `HEAD` 创建一个隔离 Git worktree 和新分支（如 `ui/1a2b3c4d`），把工作包交给另一个模型作为独立 UI 子代理。
2. UI 专员在 worktree 中读取项目、修改授权 UI 文件、运行项目或检查；模型声明 Image 时用浏览器/截图工具查看真实渲染并迭代，最后提交改动和自写报告。
3. **插件会在 UI 专员结束（包括异常结束）后自动发回一条完成报告**，其中包含子代理最终答复（自写报告）、从会话日志读取的真实过程摘要和 Git 审计；该消息会自动唤醒 DeepSeek，不需要用户复制、转述或同步进度。
4. DeepSeek 可以调用 `ui_delegate_status` 查看真实过程摘要（从子代理会话日志读取的步骤数、助手消息数、工具调用/失败次数与 token 用量；运行中即可查询）以及隔离 worktree 的 Git 审计（实际改动、范围外文件、ignored 条目、主工作区变化提示；刚结束时状态可能是 `auditing`）。随后审查 diff、运行验收，决定合并、返工或自己修正。只有 DeepSeek 负责整合回主工作区。

运行期间 DeepSeek 可以处理不与授权 UI 路径冲突的工作；DSH 界面可查看子代理会话，`ui_delegate_status` 可按需给出过程摘要。插件不要求用户中转任何状态。

### 前置条件

- 当前会话的项目目录必须是一个 **Git 仓库**，至少有一个提交，并且工作区干净（没有未提交或未跟踪的非忽略文件）。
- 隔离 worktree 从 `HEAD` 创建，**不会带上未提交的改动或已忽略的依赖目录**。工作区不干净时 `ui_delegate` 会返回具体文件清单；DeepSeek 应先提交/清理，必要时在 worktree 中安装依赖。
- 当前仅支持本地工作区，不支持远程 execution host。
- 完成后的 worktree 和分支默认保留，方便 DeepSeek 检查；确认结果后再由它或用户清理。

## 权限与“DeepSeek 把控”如何落实

- **默认工作目录隔离，不是强制沙箱**：插件把独立 Git worktree 设为子代理的当前目录并创建独立分支，不自动合并回主分支。但子代理继承 DSH 当前的工具权限（例如 `danger-full-access`）；理论上仍可能用绝对路径或 `git -C` 触碰主仓库或其它位置。插件不会剥夺这些工具权限，也不是操作系统级围栏。
- **允许路径由指令 + 事后审计约束**：DeepSeek 必须提供 `allowedPaths`（仓库相对的具体 UI 文件或目录，不接受 `..`、绝对路径、通配符或 `.`）。任务结束后插件在隔离 worktree 内执行 Git 审计：`changedFiles` 包含相对基线的已跟踪改动（包括重命名的新旧两侧路径）以及未忽略的新文件；`outOfScopeFiles` 列出其中不在 `allowedPaths` 内的路径。**ignored 文件只列入 `ignoredEntries` 供参考，不计入 `outOfScopeFiles`。** DeepSeek 合并前必须审查范围与 diff。
- **主仓库事后提示**：插件还会读取主仓库的 HEAD 与未提交状态。若委派期间主工作区发生变化，会主动警告；该变化可能来自 DeepSeek 自己的并行操作，也可能来自子代理越界，插件无法归因，也不覆盖被忽略的文件。
- **报告与验收归 DeepSeek**：最终是否合并、拆出部分改动、返工或放弃由 DeepSeek 决定；它不会自动获得主分支的写回权。

## 工具与入口

| 入口 | 用途 |
| --- | --- |
| `/ui [要求]` | 手动发起 UI 接手：让 DeepSeek 制定工作包并调用 `ui_delegate`。 |
| `ui_delegate({ task, allowedPaths })` | DeepSeek 调用：创建隔离 worktree，启动指定模型作为 UI 子代理；结束时插件自动发回一条包含最终答复、实际过程摘要和 Git 审计的完成报告。 |
| `ui_delegate_status({ name? })` | 查询本次插件生命周期内 UI 委派状态、分支/提交、真实过程摘要（步骤、工具、错误、token 用量）、实际改动文件、范围外文件、ignored 条目与主仓库变化提示。运行中也可查询。 |
| `/visual-review [简报]` 与 `visual_review({ brief, images })` | 可选的轻量只读视觉评审：评审模型只看截图提最小建议，不写代码。适合快速挑毛病或最终二次意见，不替代 UI 实作。 |
| `/visual-review-model <provider> <model> [effort]` | 查验并保存评审/UI 专员共用的模型。显式 effort 会用于两条路径；不填时评审优先 `off`，UI 专员通常使用模型默认档。 |

### 给 DeepSeek 的工作包要求

`task` 必须自包含（子代理看不到父会话历史）：要做什么、期望气质、必须保留的产品/接口/业务约束、验收标准、希望如何自检。`allowedPaths` 只应列 UI 文件或目录，例如 `src/pages/home`、`src/styles`、`src/components/ui`。不要授权后端、API、数据模型、依赖清单或无关注册配置。

## 过程回传与低成本边界

- UI 专员是完整的 agent 循环，会多轮调用模型与工具，并在 worktree 中渲染/截图自检。**这不是一次评审调用，token 消耗明显高于 `visual_review`**；只在真正需要审美模型接手较大 UI 工作时使用。
- UI 专员结束时，子代理以 caller delivery 把结果交回插件；插件读取子代理会话日志、核对 worktree 与主工作区，然后通过当前会话自动发送 _一条_ 完成报告并唤醒 DeepSeek，不依赖用户同步。若结果 Promise 被 reject，插件仍会尝试审计并发送 error 报告。
- 完成报告包含三层信息：① `finalReport`（子代理自己写的最终答复，未逐句验证；DSH 不提供完整 transcript、工具输出或推理给父会话）；② `process`（插件读取会话日志得到的真实步骤数、助手消息数、根/嵌套工具调用数与失败数、工具名称计数、累计 token 用量）；③ Git 审计（changedFiles、outOfScopeFiles、ignoredEntries、mainWorkspace）。`ui_delegate_status` 也可在运行中按需返回同一类过程摘要。
- 插件会为每次已启动的 UI 委派在结束时执行本地 Git 审计与日志摘要；`ui_delegate_status` 本身不调用模型。范围外/ignored/主工作区变化写进同一份完成报告，不另发重复通知。
- `ui_delegate` 返回后不阻塞 DeepSeek；如果插件进程中途退出或被重载，内存记录与自动完成报告可能丢失；届时以子代理会话与 `git worktree list` 为准。
- 轻量 `/visual-review` 与 `visual_review` 保留：只发起一次无状态评审调用，不写代码、不带历史、不重试。

## 配置与模型接入

模型通过 DSH 的 Models 页面配置并由 `ctx.llm` 统一路由/鉴权；插件不保存 API Key。Custom API 中转站和其他 DSH 路由走同一条默认路径：UI 子代理启动时由 DSH 子代理服务直接用配置的 `provider/model` 覆盖子代理模型。中转站必须实际转发工具调用；如需看图自检或截图评审，还必须实际转发图像输入。若模型未声明 **Image**，`/visual-review-model` 仍可保存并用于纯代码 `ui_delegate`，但会提示视觉自检受限；`visual_review` 会在调用前拒绝。`/visual-review-model` 不带参数时会同时列出“已声明 Image”和“尚未声明 Image”的已配置模型。

| 字段 | 默认 | 含义 |
| --- | --- | --- |
| `provider` / `model` | 空 | 共用模型路由；用 `/visual-review-model` 设置。 |
| `reasoningEffort` | 空（auto） | 评审 `auto` 选 `off` 或最低档；UI 委派在 auto 时通常沿用模型默认档。**若委派路由与父代理相同，未指定 effort 时可能继承父代理当前档位，而非模型默认。** 显式 ID 会传给两者；模型不支持的档位会报错。 |
| `maxOutputTokens` | 900 | 单次只读评审的输出上限；UI 子代理不继承此上限，使用模型/父会话默认输出容量。 |
| `maxImages` | 3 | 单次只读评审的截图上限。 |
| `maxFindings` | 3 | 单次只读评审返回的发现上限。 |

空 `provider/model` 时 `ui_delegate` 与 `visual_review` 都不会调用模型，并给出配置指导。如使用更高文本输出上限，可在 profile 的 `cordis.patch.yml` 中覆盖 `visual-review` 行的 `maxOutputTokens`（只影响评审）。

## 限制与注意事项

- UI 专员的工作质量取决于你接入的模型、工具调用可靠性、项目可运行/可截图程度以及工作包质量。插件保证分工与流程，不保证任何模型必然产出“高级感”。
- 截图与工作包会发送到你配置的模型提供商；只读评审的截图由 DSH 附件服务持久保存。
- 子代理是 fresh spawn，不会看到 DeepSeek 的对话；因此 DeepSeek 必须把完整约束写进 `task`，否则它只能从仓库自行推断。
- 当前没有独立客户端配置页或“一键合并”按钮。合并/清理由 DeepSeek 用 Git 操作完成；未提交的 worktree 改动需要 DeepSeek 按 `ui_delegate_status` 和文件内容人工处理。
- 交互状态与错误文案为简体中文；`locale/en.json` 提供英文标题和说明。

## English summary

This plugin lets a second model take ownership of frontend UI work while DeepSeek remains the lead. Configure a shared route in **Settings → Models** (tool calls are required; tick **Image** for screenshot critique and visual self-check) and run `/visual-review-model <provider> <model> [effort]`. A relay model without declared Image can still be saved for code-only `ui_delegate`, with an explicit warning; read-only `visual_review` requires Image. Use `/ui [request]` or let DeepSeek call `ui_delegate({ task, allowedPaths })`. The plugin creates a Git worktree from a clean HEAD and starts the model as a fresh DSH subagent whose cwd is that worktree. On completion or failure the plugin audits the worktree and main checkout, reads actual process metrics from the child session log, and automatically sends ONE consolidated report to DeepSeek via a non-human context message, waking it without any user relay. The report includes the specialist’s self-authored final reply, actual step/assistant/tool-call/failure counts and token usage, changed/out-of-scope files, ignored entries, and advisory main-workspace changes. `ui_delegate_status` exposes the same details on demand while running. Cleanup/reporting is best-effort if the plugin process is reloaded mid-run. This is instruction-guided isolation plus after-the-fact auditing, not a hard sandbox: the child inherits DSH tool permissions and could touch other paths; ignored files and main-checkout changes are not attributed. DeepSeek must review the diff and tests before merging. The read-only `/visual-review` / `visual_review` critique remains optional. Runtime messages are Simplified Chinese. Disable the plugin to remove its tools and commands..