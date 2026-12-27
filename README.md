 # UI 分工与视觉评审 · 0.5.6

> 0.5.6 增加对 DSH `0.4.0-rc.1` 的兼容声明并通过回归测试；功能不变。

## 通过个人插件索引安装和更新（推荐）

1. 在 DSH 的 **Plugins** 中启用 **Custom plugin indexes**。
2. 打开 **Discover → Add index source**，填入 `https://ymkdr.github.io/dsh-plugin-index/index.json`。
3. 在 Discover 中安装本插件。以后发布新版本时，Discover 会出现 **Update available / Update**；点击并确认即可。DSH 不会在后台静默升级。

之前直接按 GitHub 地址安装的副本不会被识别为可更新，请先在 **Plugins → Installed** 里 Remove，再从 Discover 安装一次。下面的 GitHub 直接安装方式仍然可用，但以后仍要手动卸载重装。

## 下载与安装

- GitHub 仓库：https://github.com/ymkdr/dsh-visual-review
- 发布下载：https://github.com/ymkdr/dsh-visual-review/releases/latest

支持 DSH 0.3.x 和 0.4.x；本版本在 `0.4.0-rc.1` 上实测，0.3.x 继续保留原有范围。在 DSH 的「插件 → 添加插件」中填入 `github:ymkdr/dsh-visual-review`，或在终端运行：

```
dsh plugin --profile desktop add github:ymkdr/dsh-visual-review
```

把 desktop 换成你实际使用的 profile 名。也可以从 Releases 下载源码压缩包，解压后在插件管理中添加该目录。安装并启用后，先选择模型：

```
/visual-review-model s-api gpt-6.3-astra
/ui status
```

首次使用建议保持 `/ui ask`；需要独立视觉评审时再设置 `/ui review 提供商 模型` 和 `/ui flow split`。

在 DSH 设置 → 模型中接入官方或自定义 API，使用实际的 Provider ID 和 Model ID。插件复用 DSH 的凭据，不推测中转站背后的真实模型或价格。主模型由当前会话决定，想让 DeepSeek 负责就先选 DeepSeek。

分工原则：UI 主体实现属于 UI 专员；DeepSeek 负责定工作包、验收与整合，不应在失败后自行重写 UI。委派若以 aborted/error、预算耗尽、越界或 changedFiles 为空结束，不算完成：主代理先向用户报告并等用户决定提高预算重试或拆分任务。只有用户明确要求接手，主代理才可直接编写 UI。

输入 `/ui settings` 查看分工和配置方法，用 `/visual-review-model` 查看候选。`/visual-review-model 提供商 模型` 选择实现模型。`/ui review 提供商 模型` 单设支持图像的评审模型，`/ui review inherit` 恢复跟随。`/ui status` 显示主模型、两个目标、模式和预算。设置对当前 profile 全部会话生效。

- `/ui ask` 默认。主模型遇到新界面、改版或审美要求时应先提出方案。工具先返回理由、模型和范围；10 分钟内 `/ui yes` 同意一次，`/ui no` 跳过。改变工作包需重新确认。
- `/ui auto` 允许主模型按任务调用指定路由。没有额外分类模型，不自动选价格或切到其他供应商。仅修文案、后端或小修建议主模型自己完成。
- `/ui manual` 仅手动。显式 `/ui 你的要求` 授权主代理组织一次实现；`/visual-review` 发起一次只读评审，可带图。相同提供商与模型组合不重复派发。

UI 子代理需要实际可用的工具调用；Image 未声明时仅做代码级自检。评审只发截图与简报，默认最多 3 图、3 条建议、900 输出 tokens。UI 专员能读取项目内容，工具结果和代码可能发送给选定提供商。

| 每次委派 | 步骤 | 回报 tokens | 分钟 |
|---|---:|---:|---:|
| `/ui light` |5|20000|8|
| `/ui standard` 默认 |12|60000|20|
| `/ui deep` |25|150000|40|

达到任一阈值请求停止；用量回报可能延迟、缺失或超出，非金额硬限。Token 上限可以单独调整：`/ui tokens 100000` 为之后的委派设置累计上限，`/ui tokens default` 恢复当前档位默认；切换 `/ui light`、`/ui standard`、`/ui deep` 会恢复对应档位默认。进度按首次响应、修改、看图等工具事件送至主代理下一步，结束后汇总答复、用量和 Git 审计。`ui_delegate_status` 默认只列当前会话活动任务，按名称查详情。记录在 DSH_HOME/state/dsh-visual-review 每会话保留最近 32 条；恢复时尝试补发或提示检查中断，不自动重新计费。

干净 Git 用独立 worktree，未提交、空仓库或非 Git 目录用临时 Git 快照（本机仍需 Git）。快照跳过隐藏项、链接、部分密钥和依赖文件，最多 5000 文件或 100 MiB，过滤并不完整，只在可信项目目录使用。结果目录保留供验收。快照需按差异整合，不能直接合并快照历史。allowedPaths 用于约束和事后检查，非系统沙箱。主代理检查越界、忽略项、并行修改与测试后决定整合。

未声明 Image 的 UI 专员首次执行前提示一次，/ui yes 保留代码工作并跳过图片阶段，/ui no 取消。ask 模式合并本次费用确认，后续工作仍按原策略授权。当前会话结束、DSH 重启或检测到 UI 路由恢复图像能力后重置；单独配置的看图评审模型仍可按需使用。

## 调整 Token 上限

- **用户**：`/ui tokens <整数>` 设置之后的委派；`/ui tokens default` 恢复档位默认。步数和时间不变。
- **DeepSeek**：委派运行中可调用 `ui_adjust_token_limit`，传入 `name`（仅一个活动任务时可省略）和一个新的 `tokenLimit`。立即生效，可提高或降低；低于已回报用量会请求停止。子代理被禁止调用此工具。
- **查看**：`ui_delegate_status` 返回 `delegation.limits`，以及进程摘要中的已用 tokens。达到约 80% 时会向主代理发一次提示；达到上限后仍按原流程停止子代理并自动回传部分成果。

## 分工策略

`/ui flow smart` 默认按能力优先自检，缺图时选择已指定的独立评审；实现与主路由相同时交给主代理。`/ui flow lead` 主代理实现后送评；`/ui flow self` 专员实现并自检；`/ui flow split` 强制分开，缺少独立看图路由时停止。与 ask/auto/manual 分别配置。`/ui vision 提供商 模型` 只查 DSH 声明。
复核由主代理根据完成报告渲染截图后调用，不能渲染就说明未完成。


## 子命令补全

输入 `/ui ` 后开始输入子命令（例如 `/ui s`、`/ui flow `），输入框上方会显示可用选项。用 ↑↓ 选择，按 Tab 或直接点击可补全并立即执行完整命令，Esc 关闭。**回车始终提交当前文字**，不会再被建议框拦截。没有选完直接回车时，插件会提示可用的子命令，不会把它误当成 UI 需求发送。