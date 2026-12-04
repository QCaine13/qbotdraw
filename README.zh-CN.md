<div align="center">

<img src="docs/assets/banner.svg" alt="qbotdraw banner" width="100%" />

<br/>

# qbotdraw

**把 [Draw.io](https://www.drawio.com/) 变成人类与多 Agent 共享的「双向语义架构白板」。**

直接在画布上与 **Gemini**（Gemini App MCP & CLI）、**Antigravity (AGY)**、**Claude**（Claude Code & API）、**ChatGPT**、**GLM**、**DeepSeek**、**Kimi**、**ACP Agent** 以及你自己的 **qbot** 一起沟通需求、拆分流程、并行评审与推演验证。

**[English](README.md)** | **简体中文**

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-7c3aed?style=flat-square" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/TypeScript-5.8-3178c6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript 5.8" />
  <img src="https://img.shields.io/badge/Node.js-%E2%89%A520-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js >= 20" />
  <img src="https://img.shields.io/badge/MCP-2025--03--26-0f172a?style=flat-square" alt="MCP 2025-03-26" />
  <img src="https://img.shields.io/badge/Draw.io-v32.7%2B-f08705?style=flat-square" alt="Draw.io v32.7+" />
  <img src="https://img.shields.io/badge/Tests-301%20passing-16a34a?style=flat-square" alt="301 tests passing" />
</p>

</div>

---

## 为什么做 qbotdraw？

现有的 AI 画图工具大多是**单向生成**——输入一段话，大模型重新吐出一整份 Mermaid 或 XML，把你手调好的排版全部覆盖掉。

真正的系统设计讨论是**双向且空间化的**：你在图上点一个节点（比如 **Computer Use 接入**），直接和 Agent 说*“把它拆成 CLI 和 MCP 两条路径”*，让多个模型在不破坏原图的前提下把评审意见写进各自颜色的批注层，虚线预览提案、框选查看改动范围，一键采纳或驳回。

| 能力维度 | 常见单向 AI 画图工具 | **qbotdraw** |
| :--- | :--- | :--- |
| **画布同步** | 提示词 → 整图覆盖或静态图片 | **WebSocket 实时双向同步 + 本地 `.drawio` 文件监听落盘** |
| **上下文聚焦** | 每次发送整页 XML，Token 浪费且抓不住重点 | **选区上下文**：自动提取选中节点 + 一跳邻居 + `<object>` 元数据 |
| **跨端上下文打通** | 外部聊天讨论的背景和内置评审模型互不相通 | **共享设计上下文**：Gemini App 等外部 MCP 会话与内置对话/多 Agent 评审双向同步目标、约束、决策与评审汇总（`sync_design_context` / `get_design_context`） |
| **改图安全性** | 让 LLM 直接生成原生 XML，坐标和连线易写坏 | **确定性 `GraphPatch` DSL** 增量修改，保留已有坐标、拐点与未改动图层 |
| **变更评审** | 直接改写原图 | **虚线草稿提案**：显示改图目的、支持 **「在图上查看」** 聚焦框选、一键采纳 / 驳回 |
| **多 Agent 协作** | 每次只能问一个模型 | **并行评审**自动写入隔离颜色图层（`Review: Claude`、`Review: Codex` 等），互不干扰 |
| **生态打通** | 绑定单一聊天窗口或只读输出 | 一套本地 Bridge 同时支持 **MCP（HTTP + stdio）+ 多模型路由 + ACP + `qbotd`** |

---

## 核心特性

- **双向共享设计上下文（Gemini ⇄ QbotDraw）**
  - 外部 MCP 会话（如 **Gemini App**、编程 Agent）与 QbotDraw 内置聊天/多 Agent 评审共享同一份持久化 **`ContextStore`**（`GET/PUT/DELETE /api/context`、`context.updated` WebSocket 实时推送），沉淀整份文档共享背景、按页补充说明以及带来源与时间戳的背景/约束/决策/评审汇总条目。
  - 外部 Agent 可通过 **`sync_design_context`**（或在 `propose_patch` / `apply_patch` 传可选 `contextNote`，画图时顺手同步、零额外审批）写入背景与已定决策，并通过 **`get_design_context`** 反向读取 QbotDraw 近期讨论与多 Agent 评审批注。
  - 内置对话、多 Agent 评审（同时携带近期内置讨论摘要）与方案对比都会自动注入共享上下文；多 Agent 评审完成后还会自动把评审汇总回写进共享上下文供 Gemini 读取。
  - 工作台顶部新增 **「📋 上下文」** 弹窗（支持查看来源与更新时间、条目增删、编辑文档/页面说明及一键复制给 Gemini 的同步口令），并在多 Agent 评审面板实时展示上下文载入状态。
- **选区即上下文，且让用户明确知道 Agent 看到了什么**
  - 自动提取主选区、一跳相邻节点、关联连线，以及 Draw.io `<object>` 中的 `code_ref`、`status`、`spec`、`owner` 属性。
  - 侧栏顶部实时展示 **`已同步给 Agent：<节点列表>`**，并在嵌入模式下明确提示选区同步方式，彻底消除“图上亮着蓝框但 Agent 没读到”的误会。
- **不毁排版的 `GraphPatch` DSL 与草稿提案工作流**
  - Agent 只输出 **12 种结构化 `GraphPatch` 操作**（`add_node`、`update_node`、`delete_node`、`add_edge`、`update_edge`、`delete_edge`、`add_review_note`、`add_human_annotation`、`set_human_annotation_state`、`accept_proposal`、`reject_proposal`、`add_page`），由本地协议层确定性应用到 XML AST。
  - 提案以紫色虚线渲染（`status="draft"`，持久化 `proposal_summary`），在侧栏卡片展示：
    - **改图目的标题** + 涉及的节点/连线清单
    - **「在图上查看」**：一键同步选中提案节点/连线并在嵌入画布上投射临时琥珀色聚焦框（绝不污染持久化 XML）
    - **采纳 / 驳回** + **50 步撤销 / 重做**
- **HITL 设计系统与 Draw.io 原生图元库**
  - **12 种专用 HITL 节点**（具备区分度造型轮廓：`human_actor`、`ai_agent`、`agent_team`、`mcp_tool`、`approval_gate`、`human_input`、`handoff`、`guardrail`、`feedback_loop`、`trigger`、`memory_store`、`artifact_card`）、**4 种分区泳道与自治边界**（`human_lane`、`agent_lane`、`tool_lane`、`autonomy_zone`），以及 **10 种传统节点**（`service`、`database`、`queue`、`actor`、`decision`、`note`、`group`、`process`、`container`、`generic`）。
  - **8 种语义连线**（`sync_call`、`async_event`、`human_command`、`ai_stream`、`approval_pass`、`approval_reject`、`fallback_escalation`、`context_read`）与 **3 套主题**（默认 `product-flow`、`blueprint`、`high-contrast`）。
  - 自托管插件注册 **3 组原生 Draw.io 侧栏面板**（`qbotdraw-hitl`、`qbotdraw-hitl-edges`、`qbotdraw-hitl-zones`）；Embed 模式加载带主题的 **`/api/libraries/hitl.xml`** 自定义 `<mxlibrary>`。升级版 HITL 悬浮工具栏支持点击或拖拽插入；4 套内置模板提供无重叠布局、稳定连线 ID，以及 `actor_role` / `hitl_policy` / `trigger_type` / `fallback_action` / `sla` 元数据。
- **定制中心与语义检查器**
  - 工作区 `.qbotdraw.json`（无文件时回退到用户目录）由 **`GET/PUT /api/settings`** 读取和更新；**`/api/templates`** 管理内置及用户模板。设置与模板弹窗可维护主题、自定义节点/连线、Prompt 预设、评审 Rubric、自定义检查器字段及 Draw.io 图元库。
  - 语义检查器完整往返 HITL 节点元数据、语义 `edgeKind` 与连线 `waypoints`，不丢弃其他 XML。
- **修改与传输安全加固**
  - `reject_proposal` 保留正式元素及关联的正式连线；`draft` 模式禁止删除正式节点/连线；过期 `baseRevision` 补丁在任何修改前即被拒绝。
  - HTTP 与 WebSocket 客户端透传 Bearer 鉴权；工作台和插件的 `postMessage` 处理器均执行明确的 Origin 白名单。
- **多 Agent 隔离批注图层（Parallel Review）**
  - 并行发给 **Claude**、**Antigravity**、**Kimi**、**Grok**、**Codex**、**OpenCode**、**阿里云百炼**、**ChatGPT**、**DeepSeek**、**GLM**、**qbot** 或 **ACP**；切页标签自动跟随同步到对应页面、自动过滤本机未就绪 CLI、优先对齐**共享设计上下文与近期内置讨论**，每位专家完成即增量落盘到独立的 `layer-review-<agent>` 彩色批注层并实时反馈进度与摘要，结束后自动回写评审汇总。
- **多页方案对比 & 流程推演（Roundtable & Dry-Run）**
  - 克隆页面对比 `方案 A` 与 `方案 B`；或在画布上按步骤高亮推演故障路径与正常流程。
- **多标签页安全同步**
  - 新开工作台标签页时先从 Bridge 水合当前权威画布（`welcome.activeCanvas`），服务端同时拦截旧基线的空白覆盖请求，确保多人多标签协同不丢图。

---

## 系统架构

```mermaid
flowchart LR
  subgraph Frontend["packages/plugin（浏览器 / Draw.io 前端）"]
    EW["本地 Embed 工作台\n(embed.diagrams.net / proto=json / lang=zh)"]
    PL["自托管 Draw.loadPlugin\n(selectionModel、视图高亮、embedLoaded)"]
    UI["AI 协同侧边栏\n(选区、共享上下文、草稿提案、评审图层、推演)"]
    EW <--> UI
    PL <-- "非字符串 postMessage" --> UI
  end

  subgraph Bridge["packages/bridge（127.0.0.1:17734 本地服务）"]
    WS["WebSocket JSON-RPC 2.0 Hub\nws://127.0.0.1:17734/ws"]
    STATE["CanvasStore\nXML + 快照 + 撤销栈 + .drawio 监听"]
    CTX["ContextStore\n共享设计上下文与评审汇总"]
    MCP["MCP Server\nStreamable HTTP /mcp + stdio"]
    LLM["多模型路由\nChatGPT · Claude · GLM · DeepSeek · Kimi"]
    QBOT["qbotd HTTP 适配器\n/v1/conversations · /live · /approvals"]
    ACP["ACP 客户端适配器\nstdio JSON-RPC"]
    WS <--> STATE
    WS <--> CTX
    MCP <--> STATE
    MCP <--> CTX
    LLM <--> STATE
    LLM <--> CTX
    QBOT <--> STATE
    ACP <--> STATE
  end

  subgraph Agents["外部 Agent 与模型服务"]
    AGY["Gemini App / Antigravity / Claude Code / Codex"]
    QNODE["qbot-node ([[mcp]]) & qbotd"]
    APIS["各家 LLM Provider API"]
    ACPA["本地 ACP 子进程"]
  end

  UI <-- "JSON-RPC 2.0" --> WS
  AGY <-- "MCP" --> MCP
  QNODE <-- "Streamable HTTP MCP" --> MCP
  QBOT <-- "HTTPS / 回环 Bearer" --> QNODE
  LLM <-- "HTTPS" --> APIS
  ACP <-- "stdio" --> ACPA
```

### Draw.io 宿主策略说明

| 模式 | 部署方式 | 实时画布与同步 | 适用场景 |
| :--- | :--- | :--- | :--- |
| **本地 Embed 工作台**（默认） | 由 `qbotdraw-bridge` 直接托管在 `http://127.0.0.1:17734/` | 零 CSP 限制 iframe（`embed.diagrams.net/?embed=1&proto=json&lang=zh`）+ 离线 SVG 兜底画布 + 侧栏节点勾选器 | 开箱即用的日常架构设计白板与 MCP 协作 |
| **自托管 Draw.io + `Draw.loadPlugin`** | 通过 `QBOTDRAW_DRAWIO_WEB_DIR` 挂载本地 Draw.io Web 静态包并加载 `/plugin/qbotdraw-plugin.js` | 原生 `selectionModel` 监听自动同步选区、`embedLoaded` 钩子、视图级临时高亮 | 需要“点画布直接同步选区”或内网离线环境 |
| **官方 `drawio-desktop` 说明** | 可选 `QBOTDRAW_DRAWIO_CLI` | 上游 `jgraph/drawio-desktop` 已于 `92d25a1` 移除外部插件支持，且响应头 CSP 拦截 `ws://127.0.0.1` | 仅作可选离线无头导出（`--layout libavoid`、`--normalize`、PNG/SVG/PDF） |

---

## 快速开始

### 环境要求

- **Node.js** `>= 20.0.0`
- **pnpm** `>= 10`

### 1. 克隆、安装与构建

```bash
git clone https://github.com/QCaine13/qbotdraw.git
cd qbotdraw
pnpm install
pnpm -r build
```

### 2. 启动 Bridge 与中文工作台

```bash
# 启动本地 Bridge 并同步到指定 .drawio 文件
node packages/bridge/dist/cli.js --file ./my-architecture.drawio
```

浏览器打开 **`http://127.0.0.1:17734/`** 即可开始使用。

> 常用启动参数：`--host 127.0.0.1` · `--port 17734` · `--file <path.drawio>` · `--help`

### 3. （可选）接入大模型 / `qbot` / ACP

复制 `.env.example` 为 `.env`（切勿提交 `.env`），按需配置要用的模型或 `qbot` 凭证后启动即可：

```bash
cp .env.example .env
set -a && source .env && set +a
node packages/bridge/dist/cli.js --file ./my-architecture.drawio
```

---

## 挂载到外部 Agent（MCP）

即使不配置任何模型 API Key，也可以直接通过 **MCP** 让你的编程/个人 Agent 读写画布与提交草稿提案：

<details>
<summary><strong>Antigravity / Claude Code / Cursor / Codex — Streamable HTTP MCP</strong></summary>

在 Agent 的 MCP 配置中加入（也可以直接点击工作台顶部的 **MCP 配置** 按钮一键复制）：

```json
{
  "mcpServers": {
    "qbotdraw": {
      "url": "http://127.0.0.1:17734/mcp"
    }
  }
}
```

</details>

<details>
<summary><strong>Gemini App 及仅支持 stdio 的 MCP 宿主</strong></summary>

```json
{
  "mcpServers": {
    "qbotdraw": {
      "command": "node",
      "args": ["/path/to/qbotdraw/packages/bridge/dist/mcp-stdio.js"]
    }
  }
}
```

在 **Gemini App**（*Connectors → Custom → Local MCP*）中，将 Command 填为 `node /path/to/qbotdraw/packages/bridge/dist/mcp-stdio.js`（或使用 Streamable HTTP `http://127.0.0.1:17734/mcp`）。支持通过 `QBOTDRAW_BRIDGE_URL`（默认 `http://127.0.0.1:17734/mcp`）转发到运行中的 Bridge，也支持 `--file <path.drawio>` 独立模式。让 Gemini 在讨论或改图时调用 `sync_design_context`（或 `propose_patch` 传 `contextNote`），即可把背景与决策同步到 QbotDraw 供多 Agent 评审使用。

</details>

<details>
<summary><strong>qbot（`qbot-node` node.toml）</strong></summary>

```toml
[[mcp]]
id = "qbotdraw"
url = "http://127.0.0.1:17734/mcp"
# bearer_env = "QBOTDRAW_MCP_BEARER_TOKEN"
enabled = true
timeout_secs = 60
```

在需要操作画布的 bot 上显式开启 `mcp.qbotdraw.*`。所有只读工具均声明 `annotations.readOnlyHint = true`（对应 `qbot` 的 `replay = safe`）；写入工具均声明 `readOnlyHint = false`（对应 `replay = never`），需按 `qbot` 策略审批。

</details>

---

## MCP 工具清单（共 15 个）

画布上的人类意见卡片状态：`draft → sending → feedback | proposed | resolved`（`proposed` 在草稿被接受后变为 `resolved`，被驳回后回到 `feedback`）；`propose_patch` / `apply_patch` 不允许创建或改写人类意见卡片。

| 工具名 | `readOnlyHint` | 说明 |
| :--- | :---: | :--- |
| `get_canvas_snapshot` | `true` | 获取单页（或 `allPages` 全部页）的 IR 快照、纯文本 Markdown 摘要、页面索引及可选未压缩 XML |
| `get_selection_context` | `true` | 获取当前选中节点/连线 + 一跳邻居 + `<object>` 元数据 |
| `list_pages` | `true` | 列出所有 `<diagram>` 页面及其节点/连线/图层统计 |
| `get_review_notes` | `true` | 读取已有评审批注（可按页面或 Agent 过滤） |
| `list_human_annotations` | `true` | 列出页面上人类钉在画布上的意见卡片（默认只列待处理的 `draft` + `feedback`，也可 `all` 或指定单一状态），并给出整页计数 |
| `get_design_context` | `true` | 读取共享设计上下文（整份文档背景、页面补充、同步条目与 Markdown）及 QbotDraw 近期对话要点和评审批注 |
| `export_canvas_image` | `true` | 返回已连接 Draw.io 前端的真实渲染图（PNG 或 SVG，`renderer: drawio`）；无前端应答时回退为 Bridge 渲染的简化 SVG 预览（`renderer: bridge-preview`） |
| `propose_patch` | `false` | 强制以虚线草稿模式（`draft`）应用 `GraphPatch`（支持 `patch.summary` 说明目的及可选 `contextNote` 自动同步共享上下文） |
| `apply_patch` | `false` | 以确认态应用 `GraphPatch`（`mode` 默认 `direct`；支持可选 `contextNote` 自动同步共享上下文） |
| `add_review_note` | `false` | 向独立批注图层 `layer-review-<agent>` 写入带严重级别的评审意见 |
| `accept_proposal` | `false` | 将指定 `proposalId` 或单元 ID 的草稿提案转正为 `status="confirmed"` |
| `reject_proposal` | `false` | 安全删除草稿提案元素，绝不影响已确认的正式元素 |
| `reply_human_annotation` | `false` | 回复一张人类意见卡片并设置状态：`feedback`（默认）、`resolved`，或 `proposed` + `proposalId`（草稿被接受后自动 resolved，被驳回后回到 feedback） |
| `sync_design_context` | `false` | 将外部对话（如 Gemini App）中的业务背景、需求目标、约束与已定决策写入或追加到共享设计上下文 |
| `highlight_cells` | `false` | 在已连接的前端画布上高亮已存在的节点和连线（报告缺失 id；空调用清除高亮） |

---

## 环境变量配置

| 分类 | 变量名 | 默认值 / 说明 |
| :--- | :--- | :--- |
| **Bridge 服务** | `QBOTDRAW_HOST`, `QBOTDRAW_PORT` | `127.0.0.1`, `17734` |
| **Bridge 鉴权** | `QBOTDRAW_BRIDGE_TOKEN`, `QBOTDRAW_MCP_BEARER_TOKEN` | 可选 Bearer 校验（兼容 `QBOTDRAW_MCP_TOKEN`）；`QBOTDRAW_BRIDGE_URL` 设置 stdio 代理目标 |
| **数据与定制** | `QBOTDRAW_DATA_DIR`, `QBOTDRAW_FILE`, `QBOTDRAW_PLUGIN_DIST_DIR` | 模板/会话/`context/` 存储目录、可选 `.drawio` 同步路径、前端构建目录覆盖；设置使用工作区 `.qbotdraw.json` 或 `~/.qbotdraw/settings.json` |
| **画布与插件** | `QBOTDRAW_DRAWIO_WEB_DIR`, `QBOTDRAW_DRAWIO_CLI`, `QBOTDRAW_DRAWIO_TARGET` | 自托管 Draw.io 静态目录、可选桌面 CLI、安装脚本目标目录 |
| **实时导出** | `QBOTDRAW_EXPORT_TIMEOUT_MS` | `5000` — `export_canvas_image` 等待 Draw.io 前端应答的时长，超时后回退为 Bridge 预览 |
| **本地编程 CLI** | `QBOTDRAW_<CLI>_BIN` | 覆盖 `CLAUDE`、`AGY`、`BAILIAN`、`CODEX`、`KIMI`、`GEMINI`、`OPENCODE`、`GROK`、`PI` 的可执行文件；`QBOTDRAW_AGY_MODELS` / `QBOTDRAW_BAILIAN_MODELS` 配置可选模型白名单 |
| **ChatGPT / OpenAI** | `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_MODEL` | `https://api.openai.com/v1`, `gpt-4.1` |
| **Claude / Anthropic** | `ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL`, `ANTHROPIC_MODEL` | `https://api.anthropic.com`, `claude-sonnet-4-5` |
| **DeepSeek** | `DEEPSEEK_API_KEY`, `DEEPSEEK_BASE_URL`, `DEEPSEEK_MODEL` | `https://api.deepseek.com/v1`, `deepseek-chat` |
| **Kimi (月之暗面)** | `KIMI_API_KEY`, `KIMI_BASE_URL`, `KIMI_MODEL`, `MOONSHOT_API_KEY` | `https://api.moonshot.cn/v1`, `kimi-k2-0905-preview`；Moonshot 别名供 Pi 使用 |
| **GLM (智谱)** | `GLM_API_KEY`, `GLM_BASE_URL`, `GLM_MODEL`, `ZHIPU_API_KEY` | `https://open.bigmodel.cn/api/paas/v4`, `glm-4.5`；智谱别名供 Pi 使用 |
| **qbot (`qbotd`)** | `QBOT_URL` (`QBOT_BASE_URL`), `QBOT_TOKEN` (`QBOT_API_TOKEN`), `QBOT_DEVICE_ID` | 强制 `https://` 或回环 `http://`；可选 `CF_ACCESS_CLIENT_ID`/`SECRET`、`QBOT_CF_ACCESS_CLIENT_ID`/`SECRET`、`QBOT_AGENT_BOTS` |
| **ACP Agent** | `QBOTDRAW_ACP_CMD`, `QBOTDRAW_ACP_ARGS` | 启动本地 stdio JSON-RPC ACP Agent 的命令与可选参数 |
| **Pi Agent（直连模型）** | `QBOTDRAW_PI_MODELS`, `QBOTDRAW_PI_BIN` | 本机 `pi` CLI 可用的 `provider/model` 列表（逗号分隔），如 `deepseek/deepseek-chat,zhipuai/glm-4.6`；至少配置一个 Pi 才可用。Pi 以只读方式运行（`read,grep,find,ls`）。Bridge 会从本机 CLI 环境中剔除的厂商 Key（`OPENAI_API_KEY`、`ANTHROPIC_API_KEY`、`DEEPSEEK_API_KEY`、`KIMI_API_KEY`、`MOONSHOT_API_KEY`、`ZHIPU_API_KEY`）里，Pi 只拿回所选 provider 的那一个；Bridge 环境中的其他变量（如 `DASHSCOPE_API_KEY`、`XIAOMI_API_KEY`）会原样传给所有本机 CLI。已在 Rust 版 `pi` 0.7.x 上验证 |

---

## 安全与隐私边界

- **默认仅回环监听**：Bridge 严格绑定 `127.0.0.1`，并对 WebSocket 握手与 MCP HTTP 请求校验回环 `Origin`，防止 DNS Rebinding 攻击。工作台与插件的 `postMessage` 处理器还执行明确的 Draw.io/Bridge Origin 白名单。
- **凭证绝不落盘进图**：API Key 与 `qbot` Token 只存在于 Bridge 进程内存中——绝不下发给浏览器、绝不写入 `.drawio` XML、绝不透传进 ACP 子进程环境，并在异常报错时自动脱敏。
- **拒绝非本地明文协议**：出站连接 `qbotd` 时，任何非回环地址一律禁止 `http://`。

---

## 仓库结构与开发命令

| 包名 | 路径 | 职责 |
| :--- | :--- | :--- |
| **`@qbotdraw/protocol`** | [`packages/protocol`](packages/protocol) | 同构语义图 IR、Zod 校验模型、确定性 `GraphPatch` DSL、纯 TS `mxGraph` XML 编解码器、选区提取器、MCP 与 WS RPC 协议 |
| **`@qbotdraw/bridge`** | [`packages/bridge`](packages/bridge) | 本地 HTTP/WS 服务、`CanvasStore` + `ContextStore`（含 50 步撤销栈与 `.drawio` 文件同步）、Streamable HTTP/stdio MCP Server、多模型路由、`qbotd` 与 ACP 适配器 |
| **`@qbotdraw/plugin`** | [`packages/plugin`](packages/plugin) | 中文/英文自适应 Embed 工作台（深浅主题 + 离线 SVG 兜底）与自托管 Draw.io `Draw.loadPlugin` 插件包 |

```bash
pnpm -r build       # 按依赖拓扑构建 protocol -> bridge / plugin
pnpm -r typecheck   # 全仓严格 TypeScript 类型检查
pnpm -r test        # 301 个测试：protocol 108 + bridge 117 + plugin 76（vitest）
```

### 更多文档

- [`docs/requirements.md`](docs/requirements.md) — 需求规格说明
- [`docs/architecture.md`](docs/architecture.md) — 系统拓扑、数据流与安全架构
- [`docs/research-drawio-ai.md`](docs/research-drawio-ai.md) — Draw.io AI 生态调研（`jgraph/drawio`、`drawio-desktop`、`drawio-mcp`）与 `qbot` 双向接入细节
- [`AGENTS.md`](AGENTS.md) — 开发约定与安全规范

---

## 开源协议

基于 [MIT License](LICENSE) 开源。
