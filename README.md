# dsh-composer-improve

DSH 输入框工具栏的「一键提示词优化」按钮：按本地 `improve` skill 的思路，把当前草稿改写成目标、范围、约束、输出形式与验收标准明确的提示词，整稿回填，并可一键撤销回原文。

> 适配 DSH `0.4.1-alpha.1`（`engines.dsh: ^0.4.1-alpha.1`）。本插件只跟随最新 DSH，不保证与旧版本兼容。

![优化前 / 优化后对比：输入草稿后点击星形按钮，整稿回填为可执行提示词，并可一键撤销](docs/screenshots/composer-improve.png)

## 行为

- 在会话输入框右侧工具栏（`conversation.input.right`，提交按钮前）增加一个星形按钮与错误时的撤销按钮。
- 点击星形按钮：读取当前草稿（以及会话工作目录作为轻量背景，不读取对话历史）→ Host 以当前会话模型（或默认模型）做一次独立改写 → 用结果替换草稿。
- 改写完成后、草稿未被手动修改前，显示撤销按钮（`↩`）；点击恢复用户原草稿。再次点击星形按钮时仍保留最初的原文作为撤销目标。
- 以下情况按钮置灰并说明原因：草稿为空、正在提交/发送（`phase !== 'plain'`）、草稿含 `@` 文件引用 / `/` 命令 / skill 芯片（`occurrences.length > 0`）。
- 请求失败/超时/模型空回复时保留原草稿，不改写输入框，按钮 tooltip 显示失败原因。
- 请求返回前若用户改了草稿或切换会话，丢弃旧结果，不覆盖当前输入。

## 改写契约

采用 `improve` skill 的核心输出要素（目标 / 背景 / 范围 / 约束 / 输出形式 / 验收标准），并显式列出「假设与待确认」。不做 skill 的交互式追问、联网检索或仓库探索；输入框只回填最终可执行提示词，不回填领域速览、术语翻译、方案对比等解释性章节。

## 隐私与边界

- 只有点击按钮时才发送草稿与会话工作目录给当前模型 provider；不发送对话历史、不写会话日志、不落盘草稿或改写结果。
- 撤销是插件级状态（原稿 / 改写稿），不依赖编辑器原生 `Ctrl+Z`；刷新页面或切换会话后撤销状态丢失。
- 改写是单次 LLM 调用，耗时和效果取决于所选模型；默认 60 秒超时。调用使用 `reasoningEffort: 'low'`，避免推理模型把额度耗在隐藏推理上而不返回正文。
- `maxTokens` 不再写死：调用前经 `ctx.llm.resolveModelInfo(provider, model)` 读取当前路由元数据，取 `defaultMaxTokens`（缺省回退 8192）与 `contextWindow - 本次输入估算 - 256/512 安全余量` 的较小值作为上限；输入过长、剩余额度不足时直接提示上下文窗口不足而不发请求。若仍因 `finish=max-tokens` 无正文，错误提示会明确说明。

## 结构

- `index.js`：Host 半区。`POST /api/dsh-composer-improve/enhance`，校验同源、限制请求体/草稿长度、只把会话工作目录作为背景、调用 `ctx.llm.stream`、清理代码围栏；按 `finish.reason.kind` 区分 `max-tokens` 等结束原因。
- `client.js`：Client 半区（模块加载器格式），注册 `conversation.input.right` 按钮、请求、忙碌/错误/撤销状态。
- `cordis.patch.yml`：插入 `dsh-composer-improve` 插件行。
- `locale/en.json`、`locale/zh.json`：Plugin Manager 中显示的标题与描述。
- `test/prompt.test.mjs`：提示词组装、上下文收集、代码围栏剥离、输出预算、finish 原因与清单自测（`node --test`）。

## 安装（当前 profile）

在 DSH Plugins 页面选择本地目录 `dsh-composer-improve`，或用 `plugin_manager` 的 `install_bundle` 指定该目录绝对路径。要求 DSH `^0.4.1-alpha.1`。

## 开发与测试

```sh
node --test test/prompt.test.mjs
```

## 适配记录

- 适配 DSH `0.4.1-alpha.1`：`engines.dsh` 由 `^0.3.0-rc.3` 更新为 `^0.4.1-alpha.1`，只面向最新版。
- `StreamChunk` 的 `finish.reason` 现为对象（如 `{ kind: 'max-tokens' }`），空结果错误提示改用 `reason.kind`。
- 主题错误色由已移除的 `--dsw-alias-label-error` 改为 `--dsw-alias-state-error-primary`。
- `dsh.client.inject` 改为实际提供插槽与标准 props 的客户端包（UI Conversation / UI Slots）；并补充 `locale` 展示元数据。
