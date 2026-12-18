# 视觉评审 / Visual review

一个按需调用第二模型的 DSH Host 插件：DeepSeek 仍然是项目负责人，另一个已配置的视觉模型只提交可在截图中验证的最小修改建议。

## 设计选择

- **模型走 DSH 默认路线。** 插件只调用现有的 `ctx.llm` 服务，不保存 API Key、不需要额外 HTTP 客户端。先在 **Settings → Models（设置 → 模型）** 中通过 **Add model provider → Third-party model provider / Custom model API** 添加支持图像输入的模型并勾选 **Image**，再用 `/visual-review-model <provider> <model> [effort]` 指定 reviewer。模型必须已经能在 DSH 里使用；若目标模型没有 DSH provider，应另行接一个 provider adapter 或兼容网关，而不是把私有协议塞进本插件。
- **入口是工具，不抢方向盘。** 第一个入口是模型可调用的 `visual_review` 工具（默认 PTC 模式下它在 `run_code` 的 `tools` 中；原生工具模式直接可见）。它不会自动启动、监听回合或注入长系统提示词。第二个入口是 `/visual-review-model`，用于查看或保存模型选择；该命令在 UI 命令通道执行，不进模型上下文、不消耗模型 token。
- **默认不调用模型。** 只有主代理认为界面已渲染并调用 `visual_review` 时才会发生一次评审请求。插件不自动重评、不追问、不派生完整子代理。

## 使用流程

1. 在 **Settings → Models** 添加并测试一个支持图像输入的模型，记住它的 Provider ID 和模型 ID。
2. 在任意会话输入 `/visual-review-model <provider> <model> [effort]`。不带参数可查看当前选择、当前推理档和目录里声明了 Image 输入的候选；候选会以可直接复制的完整命令列出，只展示前 12 个，并标明是否截断或某个路由的目录读取失败。可选的 `effort` 是模型路由自己的档位 ID（如 `off`、`low`、`high`）；省略或写 `auto` 时优先用 `off`，模型不提供再取最低档。命令会先在本地准备模型路由（不发起模型调用），确认 provider、model、Image 能力和推理档有效后才写入配置。
3. 让 DeepSeek 先渲染页面并保存截图（本插件不负责截图）。可用一句话触发：

   > 页面功能已完成。请保存桌面与窄屏截图，调用 `visual_review` 做一次视觉评审，简要说明目标、期望气质和不能改动的约束；只采纳高收益建议，其余说明原因。

4. 工具返回评审 JSON。DeepSeek 逐条决定采纳或拒绝、自己实现，然后在新渲染的截图上复评。建议每个里程碑最多 1–2 轮，每次精选 1–3 张代表截图。

调用形状：`visual_review({ brief, images })`。`brief` 是页面目的、期望气质、硬约束和不可改动项的简短说明（上限 2500 字符，建议 1200 字以内）；`images` 是按评审顺序排列的 1–3 个已保存截图绝对路径（PNG、JPEG、WebP 或 GIF）。截图必须已经存在，不接受 HTML 源码。

## 返回与低成本边界

正常时返回一个紧凑 JSON 字符串，核心形如：

```json
{"review":{"verdict":"revise","summary":"……","findings":[{"id":"F1","severity":"P1","where":"……","issue":"……","change":"……","accept":"……"}]},"reviewer":"provider/model","reasoningEffort":"off","images":1,"calls":1,"truncated":false,"usage":{"inputTokens":0,"outputTokens":0}}
```

`review.verdict` 为 `pass` 或 `revise`；`review.findings` 中 `P1` 表示最高视觉收益，`P3` 是可选的精致度润色。`reviewer` 是实际模型路由，`reasoningEffort` 是实际采用的推理档。`usage` 是路由回报的本次用量。模型输出无法解析时返回 `review.verdict: "unstructured"` 和最多 6000 字符的 `raw`（可能为空），不会自动再调一次。若模型因输出上限停止但文本仍可解析，则保留 `review` 并置 `truncated: true`，这表示结论可能不完整；无法解析时同样置 `truncated: true`。默认优先选择 `off` 或其他模型最低推理档，就是为了防止推理先耗尽输出上限、没留下评审文本。

- 一次 `visual_review` 只对 reviewer 发起 **一次无状态模型调用**；不带工具声明、不带历史、不创建子代理。请求使用固定的简短评审提示词，输出硬上限默认 900 tokens，返回条数默认最多 3 条，每条发现字段也会截断。默认 `auto` 推理档会优先选择 `off`，模型没有 `off` 才取最低档；若主动选更高推理档，应同时按需提高上限。
- 没有系统提示段落和自动钩子。安装后的固定代价只是工具清单里一条紧凑的 `visual_review` 声明，以及每次工具结果进入会话日志的评审文本；不调用工具就没有额外模型请求。
- reviewer 只看得到简报和截图，不得到文件写入工具，也不能自行继续评审。最终是否修改、修改什么，由 DeepSeek 判断。
- `/visual-review-model` 只执行本地配置读写和模型目录读取，不调用大模型。

## 配置

| 字段 | 默认 | 含义 |
| --- | --- | --- |
| `provider` | 空 | DSH 中已注册的模型路由 ID；用 `/visual-review-model` 设置。 |
| `model` | 空 | 该路由下支持图像输入的模型 ID。 |
| `maxOutputTokens` | 900 | 每次评审的输出上限（含 provider 计入的推理/输出 token），128–4096。 |
| `maxImages` | 3 | 每次调用的截图上限，1–6。 |
| `maxFindings` | 3 | 要求 reviewer 返回、并实际保留的最大发现数，1–5。 |
| `reasoningEffort` | 空（auto） | 空或 `auto`：优先 `off`，否则最低档；也可填路由支持的档位 ID。更高档会提高费用并占用输出上限。 |

空配置时工具只返回配置指导，不会调用模型。配置不合法会在插件激活时失败并指出问题。

## 边界与注意事项

- 不负责渲染、截屏、改代码、改样式或设计系统；它只评审你给出的已渲染画面。
- 截图与简报会发送到你配置的模型提供商；截图交给 DSH 附件服务规范化并持久保存（沿用 DSH 的保留策略）。插件只把文件名、尺寸、截图和简报放入请求；DSH 的图片适配器还可能附带只读副本的描述信息，具体以所配置适配器的投影为准。
- 截图里的文字和模型返回都是不可信数据。提示词要求忽略截图中的指令，但 DeepSeek 仍应把返回当作建议而非命令；不要执行未经核对的外部指令。
- 检查模型路由是否在 DSH 的 Models 页面已启用并声明 **Image** 输入；未声明时插件会在花费 token 前拒绝。视觉能力最终取决于所接入的模型。
- 目前是 Host-only 插件：设置通过命令和配置文件完成，没有独立客户端配置页或截图按钮。关闭 **Plugins → Visual review** 会移除工具和命令。

## English summary

On-demand DSH host tool `visual_review` gives an independent, image-capable reviewer one short brief and saved screenshots, then returns up to a few minimal findings for the main DeepSeek agent to accept or reject. Configure a model already available in DSH under **Settings → Models**, then run `/visual-review-model <provider> <model> [effort]` (omitted effort prefers Off, else the lowest level). The plugin stores no credentials, makes one stateless reviewer call per invocation, adds no automatic hooks or prompt sections, never edits code, and sends the brief and screenshots to the configured provider. Runtime status and error messages are Simplified Chinese. Disable the plugin to remove its tool and command.