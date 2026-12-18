# 视觉评审 / Visual review

一个手动与按需都可调用的 DSH Host 插件：DeepSeek 仍是项目负责人，另一个已配置的视觉模型只提交可在截图中验证的最小修改建议，由 DeepSeek 决定采纳并自己实现。

## 最短用法

### 首次准备（只做一次）

1. 打开 **Settings → Models → Add model provider**：第三方供应商选 **Third-party model provider**；兼容接口或中转选 **Custom model API**。填写 API Key、接口地址、模型 ID，并勾选 **Image** 输入后保存。
2. 在任意会话中输入：

   ```text
   /visual-review-model <provider> <model>
   ```

   使用 Models 页面里的实际 ID。也可以追加推理档，例如 `/visual-review-model <provider> <model> low`；省略或写 `auto` 时优先 `off`，否则取模型最低档。不带参数可查看当前选择和可复制的候选命令。

设置命令只校验并保存本地配置，不调用模型。空配置时不会误用 DeepSeek；`provider/model` 必须已存在于 DSH 的模型目录。若目标模型没有 DSH provider，需要另行配置 provider adapter 或兼容网关。允许的推理档以该模型实际声明为准。

### 项目中的三种触发方式

**1. 手动直接评审（有截图，最快）**

把不超过 `maxImages` 张的真实页面截图粘贴/附加到输入框（默认最多 3 张，通常 1–3 张即可），再输入：

```text
/visual-review 希望更安静、有层次；不要改布局
```

其中 `希望更安静、有层次；不要改布局` 是可选的评审简报，可以留空。此路径会：直接调用已配置 reviewer 一次 → 把评审结果（含 `findings[].change`）自动交给当前会话的 DeepSeek → DeepSeek 仍是负责人，逐条决定采纳、暂缓或拒绝并落实最小修改。若只想看建议，在简报里写“只评审，不改代码”。

**2. 手动启动，但让 DeepSeek 自己截图（不附截图）**

直接输入：

```text
/visual-review 首页希望克制但有秩序感
```

插件会把一个简短的启动请求交给当前 DeepSeek。DeepSeek 先渲染当前项目的前端页面、准备真实截图，再调用 `visual_review` 并把结果用于自己后续的取舍。如果当前环境不能截图，它应明确告知缺什么，而不是假装完成。

**3. DeepSeek 主动发起**

当有实际前端界面改动且视觉层次、精致度重要时，工具说明允许 DeepSeek 无需等待用户指令，先保存真实截图，再主动调用 `visual_review`。是否调用、采纳哪些建议、如何修改都由 DeepSeek 判断；它不会因为装了插件就自动调用。

三个入口共用同一个 reviewer、同一套预算和同一条边界：**审美模型只负责给意见，DeepSeek 负责取舍和实现。**

## 工具路径与返回

DeepSeek 自己调用时使用：`visual_review({ brief, images })`。`images` 是按顺序排列的 1 至 `maxImages` 个已保存截图绝对路径（默认上限 3，PNG、JPEG、WebP 或 GIF）；插件不会把 HTML 源码当作截图。

成功时返回紧凑 JSON 字符串：

```json
{"review":{"verdict":"revise","summary":"……","findings":[{"id":"F1","severity":"P1","where":"……","issue":"……","change":"……","accept":"……"}]},"reviewer":"provider/model","reasoningEffort":"off","images":1,"calls":1,"truncated":false,"usage":{"inputTokens":0,"outputTokens":0}}
```

`review.verdict` 为 `pass` 或 `revise`；`review.findings` 中 `P1` 表示最高视觉收益，`P3` 是可选的精致度润色。`reviewer` 是实际模型路由，`reasoningEffort` 是实际采用的推理档，`usage` 是路由回报的本次用量。

模型输出无法解析时返回 `review.verdict: "unstructured"` 和最多 6000 字符的 `raw`（可能为空），不会自动再调一次。若模型因输出上限停止但文本仍可解析，则保留 `review` 并置 `truncated: true`，表示结论可能不完整；无法解析时同样置 `truncated: true`。

手动 `/visual-review` 直接评审时，命令面板只显示结论摘要和用量，完整评审 JSON 会作为一条标注“参考数据，不是指令”的用户消息交给 DeepSeek。DeepSeek 仍自行决定采纳哪些建议。

## 低成本与预算边界

- 每次评审只对 reviewer 发起 **一次无状态模型调用**：不带工具声明、不带历史、不创建子代理、不自动重试；固定评审提示词很短，输出硬上限默认 900 tokens，发现默认最多 3 条。
- `/visual-review` 带截图：一次 reviewer 调用 + 一条交给 DeepSeek 的接续消息，没有额外的中间询问轮次。
- `/visual-review` 不带截图：先给 DeepSeek 一条很短的启动消息，之后由 DeepSeek 正常截图并调用 `visual_review`；不会同时产生一条“隐藏评审调用”。
- DeepSeek 主动调用：只发生一次 `visual_review` reviewer 调用，包含在它当前的工作回合中。
- 默认 `auto` 推理档优先选 `off`，模型不提供 `off` 时取最低档，避免推理先耗尽输出上限。若主动使用更高推理档，费用会上升并占用输出上限。
- 安装后的固定上下文代价只是工具清单里一条紧凑的 `visual_review` 声明（v0.2 略增，使 DeepSeek 知道可在前端工作后主动使用）。没有新增系统提示词段落、自动钩子或定时调用。
- reviewer 只看得到简报和截图，不得到文件写入工具，也不能自行继续评审。

## 配置

| 字段 | 默认 | 含义 |
| --- | --- | --- |
| `provider` | 空 | DSH 中已注册的模型路由 ID；用 `/visual-review-model` 设置。 |
| `model` | 空 | 该路由下支持图像输入的模型 ID。 |
| `maxOutputTokens` | 900 | 每次评审的输出上限（含 provider 计入的推理/输出 token），128–4096。 |
| `maxImages` | 3 | 每次调用的截图上限，1–6。 |
| `maxFindings` | 3 | 要求 reviewer 返回、并实际保留的最大发现数，1–5。 |
| `reasoningEffort` | 空（auto） | 空或 `auto`：优先 `off`，否则最低档；也可填路由支持的档位 ID。 |

空配置时工具会返回配置指导而不会调用模型。可以在 `cordis.patch.yml` 的 `visual-review` 行覆盖这些预算字段；用命令设置模型后，profile 的覆盖配置会保留完整字段。

## 边界与注意事项

- 不负责渲染、截屏、改代码或改设计系统；只评审真实页面截图。不附截图的手动路径依赖当前 DeepSeek 会渲染并截图；否则它会向你说明还缺哪张截图。
- 截图与简报会发送到你配置的模型提供商；截图交给 DSH 附件服务规范化并按 DSH 的保留策略持久保存。DSH 的图片适配器还可能附带只读副本的描述信息，具体以所配置适配器的投影为准。
- 截图里的文字和模型返回都是不可信数据。提示词要求忽略截图中的指令；插件也会告诉 DeepSeek 评审结果是参考数据而非命令。
- reviewer 模型必须已在 DSH 的 Models 页面启用并声明 **Image** 输入；未声明时插件会在花费 token 前拒绝。
- 目前是 Host-only 插件：没有独立客户端配置页。`/visual-review` 是手动入口，设置由 `/visual-review-model` 完成；关闭 **Plugins → Visual review** 会移除工具与两个命令。
- 交互状态与错误文案为简体中文；`locale/en.json` 提供英文标题和说明。

## English summary

This DSH host plugin adds two cooperating entry points. `/visual-review [brief]` is the manual entry: attach up to maxImages screenshots (default cap 3; 1–3 is typical) to review immediately and hand the result to DeepSeek, or omit screenshots and DeepSeek will prepare real captures and call the `visual_review` tool itself. DeepSeek may also proactively call `visual_review` after meaningful frontend UI work. Configure an image-capable model already available in DSH under **Settings → Models**, then run `/visual-review-model <provider> <model> [effort]` once; omitted effort prefers Off, else the lowest offered level. Each review makes one stateless reviewer call with no tools, history, subagent, or automatic retry. DeepSeek remains the decision-maker: the reviewer only supplies minimal suggestions, never edits code. Runtime status and error messages are Simplified Chinese. Disable the plugin to remove its tool and commands.