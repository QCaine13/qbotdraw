<div align="center">

<img src="docs/assets/banner.svg" alt="qbotdraw banner" width="100%" />

<br/>

# qbotdraw

**Turn [Draw.io](https://www.drawio.com/) into a bidirectional semantic whiteboard for multi-agent software design.**

Co-design architectures and workflows with **Gemini** (Gemini App MCP & CLI), **Antigravity (AGY)**, **Claude** (Claude Code & API), **ChatGPT**, **GLM**, **DeepSeek**, **Kimi**, **ACP Agents**, and **qbot** — directly on your live canvas.

**English** | **[简体中文](README.zh-CN.md)**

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

## Why qbotdraw?

Most AI diagram tools work **one way**: you write a prompt, the model regenerates the whole Mermaid block or Draw.io XML, and any manual layout work you did disappears.

Real system design is **conversational and spatial**. You want to point at a node — *"Split **Computer Use Ingress** into CLI and MCP paths"* — have multiple agents critique edge cases on separate layers without touching your wiring, preview proposed additions as dashed drafts, and hand the agreed graph back to coding agents.

| Capability | Typical One-Way AI Diagramming | **qbotdraw** |
| :--- | :--- | :--- |
| **Canvas Sync** | Prompt → regenerate full diagram or static image | **Live bidirectional WebSocket + `.drawio` file sync** |
| **Context Scoping** | Sends entire XML/file every turn | **Selection-as-Context**: selected cells + 1-hop neighbors + `<object>` metadata |
| **Cross-Channel Context** | External AI chats and diagram reviewers are isolated | **Shared Design Context**: external MCP chats (e.g. Gemini App) & in-app chat/review share goals, constraints, decisions, and review summaries (`sync_design_context` / `get_design_context`) |
| **Edit Safety** | LLM writes raw XML, often breaking coordinates/routing | **Deterministic `GraphPatch` DSL** preserves untouched coords, waypoints, and layers |
| **Reviewing Changes** | Overwrites shapes immediately | **Dashed Draft Proposals** with purpose summary, **"Inspect on Canvas"** spotlight, Accept/Reject, and Undo |
| **Multi-Agent Critique** | One model at a time | **Parallel Review** onto isolated color-coded Draw.io layers (`Review: Claude`, `Review: Codex`, …) |
| **Agent Connectivity** | Single vendor UI or passive MCP export | **MCP (HTTP + stdio) + Multi-LLM Router + ACP + `qbotd`** in one local bridge |

---

## Core Features

- **Bidirectional Shared Design Context (Gemini ⇄ QbotDraw)**
  - External MCP chats (such as **Gemini App** or coding agents) and QbotDraw's built-in chat/review share one persistent **`ContextStore`** (`GET/PUT/DELETE /api/context`, `context.updated` WebSocket broadcast) storing a document-wide brief, per-page notes, and timestamped background/constraint/decision/review-summary entries.
  - External agents write via **`sync_design_context`** (or inline **`contextNote`** on `propose_patch` / `apply_patch` with zero extra approval friction) and read back in-app discussions & review findings via **`get_design_context`**.
  - Built-in chat, Multi-Agent Review (along with recent in-app discussion highlights), and page comparison automatically inject Shared Design Context; completed Multi-Agent Reviews automatically write a concise `review_summary` back into `ContextStore`.
  - The Workbench header adds a **📋 Context (`上下文`)** modal (showing source & timestamp, live entry list, document/page notes, and a one-click Gemini sync prompt copy button) alongside a live context badge in the Multi-Agent Review panel.
- **Selection-as-Context & Agent Sync Clarity**
  - Extracts primary selected nodes/edges, 1-hop neighbors, connecting edges, and Draw.io `<object>` attributes (`code_ref`, `status`, `spec`, `owner`).
  - The sidebar explicitly displays **`已同步给 Agent：<nodes>`** (synced to Agent) so there is never guesswork between Draw.io iframe selection and what MCP agents actually see.
- **Non-Destructive `GraphPatch` DSL & Draft Proposals**
  - Agents never author raw `mxGraph` XML. They emit **12 typed `GraphPatch` ops** (`add_node`, `update_node`, `delete_node`, `add_edge`, `update_edge`, `delete_edge`, `add_review_note`, `add_human_annotation`, `set_human_annotation_state`, `accept_proposal`, `reject_proposal`, `add_page`).
  - Drafts render with dashed violet styling (`status="draft"`, `proposal_summary`) and appear in the **Draft Proposals** inbox with:
    - **Change purpose headline** + affected nodes/edges summary
    - **Inspect on Canvas (`在图上查看`)**: selects the proposal items and projects a non-destructive amber spotlight frame without dirtying saved XML
    - **One-click Accept / Reject** & **50-step Undo/Redo**
- **HITL Design System & Native Draw.io Palettes**
  - **12 dedicated HITL node kinds** with distinct role silhouettes (`human_actor`, `ai_agent`, `agent_team`, `mcp_tool`, `approval_gate`, `human_input`, `handoff`, `guardrail`, `feedback_loop`, `trigger`, `memory_store`, `artifact_card`), **4 swimlane / autonomy boundary zone kinds** (`human_lane`, `agent_lane`, `tool_lane`, `autonomy_zone`), plus **10 legacy kinds** (`service`, `database`, `queue`, `actor`, `decision`, `note`, `group`, `process`, `container`, `generic`).
  - **8 semantic edge kinds** (`sync_call`, `async_event`, `human_command`, `ai_stream`, `approval_pass`, `approval_reject`, `fallback_escalation`, `context_read`) and **3 diagram themes** (`product-flow` default, `blueprint`, `high-contrast`).
  - The self-hosted plugin registers **3 native Draw.io sidebar palettes** (`qbotdraw-hitl`, `qbotdraw-hitl-edges`, `qbotdraw-hitl-zones`); Embed mode loads the themed **`/api/libraries/hitl.xml`** custom `<mxlibrary>`. The upgraded floating HITL dock inserts or drags semantic nodes, while four built-in templates provide non-overlapping layouts, stable edge IDs, and `actor_role` / `hitl_policy` / `trigger_type` / `fallback_action` / `sla` metadata.
- **Customization Center & Semantic Inspector**
  - Workspace `.qbotdraw.json` settings (with home-directory fallback) drive **`GET/PUT /api/settings`**; **`/api/templates`** lists and persists built-in/user templates. Settings & Templates modals manage themes, custom node/edge presets, Prompt presets, Review Rubrics, custom inspector fields, and Draw.io libraries.
  - The Semantic Inspector round-trips HITL node metadata, semantic `edgeKind`, and edge `waypoints` without discarding unrelated XML.
- **Mutation & Transport Hardening**
  - `reject_proposal` preserves confirmed cells and confirmed incident edges; `draft` mode refuses confirmed-node/edge deletion; stale `baseRevision` patches fail before mutation.
  - Bearer authentication passes through HTTP and WebSocket clients, and Workbench/plugin `postMessage` handlers enforce explicit origin allowlists.
- **Parallel Multi-Agent Review Layers**
  - Fan out a design review concurrently across **Claude**, **Antigravity**, **Kimi**, **Grok**, **Codex**, **OpenCode**, **Bailian**, **ChatGPT**, **DeepSeek**, **GLM**, **qbot**, and **ACP**; automatically tracks the active Draw.io tab across page switches, filters out unavailable local CLIs, aligns critiques against **Shared Design Context + recent in-app discussion**, applies each reviewer's callout notes incrementally onto its toggleable `layer-review-<agent>` overlay with per-agent progress/summary cards, and writes a review summary back for external MCP agents.
- **Multi-Page Variant Comparison & Dry-Run Walkthrough**
  - Clone pages to compare `Option A` vs `Option B` side-by-side (`Roundtable`), or walk through failure/happy-path scenarios step-by-step with canvas node/edge highlighting (`Dry-Run`).
- **Safe Multi-Tab Hydration**
  - Opening a second browser tab immediately hydrates the authoritative canvas and selection state from the Bridge (`welcome.activeCanvas`) and rejects stale empty overwrites.

---

## Architecture

```mermaid
flowchart LR
  subgraph Frontend["packages/plugin (Browser / Draw.io)"]
    EW["Local Embed Workbench\n(embed.diagrams.net / proto=json)"]
    PL["Self-Hosted Draw.loadPlugin\n(selectionModel, overlays, embedLoaded)"]
    UI["AI Collaboration Sidebar\n(Selection, Context, Proposals, Review Layers, Dry-Run)"]
    EW <--> UI
    PL <-- "non-string postMessage" --> UI
  end

  subgraph Bridge["packages/bridge (127.0.0.1:17734)"]
    WS["WebSocket JSON-RPC 2.0 Hub\nws://127.0.0.1:17734/ws"]
    STATE["CanvasStore\nXML + Snapshot + Undo Ring + .drawio Watch"]
    CTX["ContextStore\nShared Design Context & Review Summaries"]
    MCP["MCP Server\nStreamable HTTP /mcp + stdio"]
    LLM["Multi-LLM Router\nChatGPT · Claude · GLM · DeepSeek · Kimi"]
    QBOT["qbotd HTTP Adapter\n/v1/conversations · /live · /approvals"]
    ACP["ACP Client Adapter\nstdio JSON-RPC"]
    WS <--> STATE
    WS <--> CTX
    MCP <--> STATE
    MCP <--> CTX
    LLM <--> STATE
    LLM <--> CTX
    QBOT <--> STATE
    ACP <--> STATE
  end

  subgraph Agents["External Agents & APIs"]
    AGY["Gemini App / Antigravity / Claude Code / Codex"]
    QNODE["qbot-node ([[mcp]]) & qbotd"]
    APIS["LLM Provider APIs"]
    ACPA["Local ACP Subprocess"]
  end

  UI <-- "JSON-RPC 2.0" --> WS
  AGY <-- "MCP" --> MCP
  QNODE <-- "Streamable HTTP MCP" --> MCP
  QBOT <-- "HTTPS / Loopback Bearer" --> QNODE
  LLM <-- "HTTPS" --> APIS
  ACP <-- "stdio" --> ACPA
```

### Draw.io Host Strategy

| Mode | Setup | Live Canvas & Sync | Best For |
| :--- | :--- | :--- | :--- |
| **Local Embed Workbench** *(default)* | Built into `qbotdraw-bridge` at `http://127.0.0.1:17734/` | Zero-CSP iframe (`embed.diagrams.net/?embed=1&proto=json&lang=zh`) + offline SVG fallback + sidebar node/edge picker | Out-of-the-box daily whiteboard & MCP co-design |
| **Self-Hosted Draw.io + `Draw.loadPlugin`** | Point `QBOTDRAW_DRAWIO_WEB_DIR` to local Draw.io web assets & load `/plugin/qbotdraw-plugin.js` | Native `selectionModel` auto-sync, `embedLoaded` hook, and view-only cell overlays | Full click-on-canvas selection sync & air-gapped setups |
| **Stock `drawio-desktop` Note** | Optional `QBOTDRAW_DRAWIO_CLI` | Upstream `jgraph/drawio-desktop` removed external plugins (`92d25a1`) and blocks `ws://127.0.0.1` via CSP | Optional headless CLI export (`--layout libavoid`, `--normalize`, PNG/SVG/PDF) |

---

## Quick Start

### Prerequisites

- **Node.js** `>= 20.0.0` (tested on Node 20–26)
- **pnpm** `>= 10` (`corepack enable` or `npm i -g pnpm`)

### 1. Clone, Install, and Build

```bash
git clone https://github.com/QCaine13/qbotdraw.git
cd qbotdraw
pnpm install
pnpm -r build
```

### 2. Launch the Bridge + Workbench

```bash
# Start local bridge & workbench synced to a local .drawio file
node packages/bridge/dist/cli.js --file ./my-architecture.drawio
```

Then open **`http://127.0.0.1:17734/`** in your browser.

> Optional CLI flags: `--host 127.0.0.1` · `--port 17734` · `--file <path.drawio>` · `--help`

### 3. (Optional) Enable Live LLM / `qbot` / ACP Providers

Copy `.env.example` to `.env` (never commit `.env`), export only the providers you use, and start the bridge:

```bash
cp .env.example .env
# Export the keys you want (example: DeepSeek & Anthropic)
set -a && source .env && set +a
node packages/bridge/dist/cli.js --file ./my-architecture.drawio
```

---

## Connect Your AI Agents (MCP)

Even without configuring any LLM API keys in `.env`, your coding agents can immediately read selections and propose draft patches via **MCP**:

<details>
<summary><strong>Antigravity / Claude Code / Cursor / Codex — Streamable HTTP MCP</strong></summary>

Add to your MCP client config (or click **MCP 配置** in the Workbench header to copy):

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
<summary><strong>Gemini App & CLI Hosts Preferring stdio MCP</strong></summary>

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

In **Gemini App** (*Connectors → Custom → Local MCP*), set Command to `node /path/to/qbotdraw/packages/bridge/dist/mcp-stdio.js` (or connect via Streamable HTTP `http://127.0.0.1:17734/mcp` where supported). Supports proxying to a running Bridge (`QBOTDRAW_BRIDGE_URL`, default `http://127.0.0.1:17734/mcp`) or standalone `--file <path.drawio>` mode. Have Gemini call `sync_design_context` (or pass `contextNote` on `propose_patch`) so QbotDraw's built-in chat and Multi-Agent Review see your full discussion context.

</details>

<details>
<summary><strong>qbot (`qbot-node` node.toml)</strong></summary>

```toml
[[mcp]]
id = "qbotdraw"
url = "http://127.0.0.1:17734/mcp"
# bearer_env = "QBOTDRAW_MCP_BEARER_TOKEN"
enabled = true
timeout_secs = 60
```

Enable `mcp.qbotdraw.*` on the desired bots in `qbot`. Read-only tools carry `annotations.readOnlyHint = true` so `qbot` maps them to `replay = safe`; mutating tools carry `readOnlyHint = false` (`replay = never`) and require explicit approval.

</details>

---

## MCP Tools Reference

15 tools. Human opinion cards pinned on the canvas move `draft → sending → feedback | proposed | resolved` (`proposed → resolved` on accept, `→ feedback` on reject); `propose_patch` / `apply_patch` refuse to create or restyle them.

| Tool | `readOnlyHint` | Purpose |
| :--- | :---: | :--- |
| `get_canvas_snapshot` | `true` | Return the parsed IR and plain-text Markdown summary of one page (or `allPages`), a page index, and optional uncompressed XML |
| `get_selection_context` | `true` | Return currently selected nodes/edges + 1-hop neighbors + `<object>` metadata |
| `list_pages` | `true` | List all `<diagram>` pages with node/edge/layer counts |
| `get_review_notes` | `true` | Read existing review notes, optionally filtered by page or agent |
| `list_human_annotations` | `true` | List the human's opinion cards on a page (default: open = `draft` + `feedback`; or `all` / one state) with whole-page counts |
| `get_design_context` | `true` | Read Shared Design Context (`documentBrief`, `pageNotes`, synced entries, formatted Markdown) plus recent QbotDraw chat highlights & review notes |
| `export_canvas_image` | `true` | Return the connected Draw.io frontend's real render of a page (PNG or SVG, `renderer: drawio`); falls back to a simplified Bridge-rendered SVG preview (`renderer: bridge-preview`) when no frontend answers |
| `propose_patch` | `false` | Apply a non-destructive `GraphPatch` forced into `draft` mode (with `patch.summary` purpose and optional `contextNote` auto-synced to Shared Design Context) |
| `apply_patch` | `false` | Apply a `GraphPatch` as confirmed elements (`mode` defaults to `direct`; supports optional `contextNote` auto-synced to Shared Design Context) |
| `add_review_note` | `false` | Attach a severity-tagged review note & connector on `layer-review-<agent>` |
| `accept_proposal` | `false` | Promote draft nodes/edges (by `proposalId` or `ids`) to `status="confirmed"` |
| `reject_proposal` | `false` | Remove draft proposal cells safely without touching confirmed elements |
| `reply_human_annotation` | `false` | Answer a human opinion card and set its state: `feedback` (default), `resolved`, or `proposed` + `proposalId` (resolves on accept, back to feedback on reject) |
| `sync_design_context` | `false` | Write or append business background, requirements, constraints, and agreed decisions from external conversations (e.g. Gemini App) into Shared Design Context |
| `highlight_cells` | `false` | Highlight existing nodes/edges on live connected canvas frontends (missing ids reported; empty call clears) |

---

## Configuration (Environment Variables)

| Category | Variable | Default / Notes |
| :--- | :--- | :--- |
| **Bridge Server** | `QBOTDRAW_HOST`, `QBOTDRAW_PORT` | `127.0.0.1`, `17734` |
| **Bridge Auth** | `QBOTDRAW_BRIDGE_TOKEN`, `QBOTDRAW_MCP_BEARER_TOKEN` | Optional bearer tokens (`QBOTDRAW_MCP_TOKEN` alias supported); `QBOTDRAW_BRIDGE_URL` sets the stdio proxy target |
| **Data & Customization** | `QBOTDRAW_DATA_DIR`, `QBOTDRAW_FILE`, `QBOTDRAW_PLUGIN_DIST_DIR` | Template/thread/`context/` storage, optional `.drawio` sync path, optional built frontend override; settings use workspace `.qbotdraw.json` or `~/.qbotdraw/settings.json` |
| **Canvas Host** | `QBOTDRAW_DRAWIO_WEB_DIR`, `QBOTDRAW_DRAWIO_CLI`, `QBOTDRAW_DRAWIO_TARGET` | Self-hosted Draw.io dir, optional desktop CLI, and setup-script destination |
| **Live Export** | `QBOTDRAW_EXPORT_TIMEOUT_MS` | `5000` — how long `export_canvas_image` waits for a Draw.io frontend before falling back to the Bridge preview |
| **Local Coding CLIs** | `QBOTDRAW_<CLI>_BIN` | Explicit binary overrides for `CLAUDE`, `AGY`, `BAILIAN`, `CODEX`, `KIMI`, `GEMINI`, `OPENCODE`, `GROK`, and `PI`; `QBOTDRAW_AGY_MODELS` / `QBOTDRAW_BAILIAN_MODELS` set optional model allowlists |
| **ChatGPT / OpenAI** | `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_MODEL` | `https://api.openai.com/v1`, `gpt-4.1` |
| **Claude / Anthropic** | `ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL`, `ANTHROPIC_MODEL` | `https://api.anthropic.com`, `claude-sonnet-4-5` |
| **DeepSeek** | `DEEPSEEK_API_KEY`, `DEEPSEEK_BASE_URL`, `DEEPSEEK_MODEL` | `https://api.deepseek.com/v1`, `deepseek-chat` |
| **Kimi (Moonshot)** | `KIMI_API_KEY`, `KIMI_BASE_URL`, `KIMI_MODEL`, `MOONSHOT_API_KEY` | `https://api.moonshot.cn/v1`, `kimi-k2-0905-preview`; Moonshot key aliases support Pi |
| **GLM (Zhipu AI)** | `GLM_API_KEY`, `GLM_BASE_URL`, `GLM_MODEL`, `ZHIPU_API_KEY` | `https://open.bigmodel.cn/api/paas/v4`, `glm-4.5`; Zhipu key aliases support Pi |
| **qbot (`qbotd`)** | `QBOT_URL` (`QBOT_BASE_URL`), `QBOT_TOKEN` (`QBOT_API_TOKEN`), `QBOT_DEVICE_ID` | Enforces `https://` or loopback `http://`; optional `CF_ACCESS_CLIENT_ID`/`SECRET`, `QBOT_CF_ACCESS_CLIENT_ID`/`SECRET`, `QBOT_AGENT_BOTS` |
| **ACP Agent** | `QBOTDRAW_ACP_CMD`, `QBOTDRAW_ACP_ARGS` | Command and optional arguments for a local stdio JSON-RPC ACP agent |
| **Pi agent (direct models)** | `QBOTDRAW_PI_MODELS`, `QBOTDRAW_PI_BIN` | Comma-separated `provider/model` list for the local `pi` CLI, e.g. `deepseek/deepseek-chat,zhipuai/glm-4.6`; Pi stays unavailable until at least one is set. Runs read-only (`read,grep,find,ls`). Of the vendor keys the Bridge strips from local CLIs (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `DEEPSEEK_API_KEY`, `KIMI_API_KEY`, `MOONSHOT_API_KEY`, `ZHIPU_API_KEY`), Pi gets back only the selected provider's. Any other variable in the Bridge environment (e.g. `DASHSCOPE_API_KEY`, `XIAOMI_API_KEY`) reaches every local CLI unchanged. Verified with the Rust `pi` 0.7.x |

---

## Security & Privacy Model

- **Loopback-Only by Default**: Bridge binds strictly to `127.0.0.1` and enforces loopback `Origin` checks on WebSocket upgrades and Streamable HTTP MCP requests to mitigate DNS-rebinding attacks. Workbench/plugin `postMessage` handlers also enforce explicit Draw.io/Bridge origin allowlists.
- **Secret Isolation**: API keys, bearer tokens, and Cloudflare Access credentials live strictly in Bridge memory — never sent to the browser, never stored in `.drawio` XML, never forwarded to ACP child processes, and automatically redacted from error responses.
- **No Unintended `http://` Egress**: Outbound `qbotd` connections reject plain `http://` for any non-loopback host.

---

## Monorepo & Development

| Package | Path | Responsibility |
| :--- | :--- | :--- |
| **`@qbotdraw/protocol`** | [`packages/protocol`](packages/protocol) | Isomorphic Semantic Graph IR, Zod schemas, deterministic `GraphPatch` DSL, pure-TS `mxGraph` XML codec, Selection-as-Context extractor, MCP specs & WS RPC |
| **`@qbotdraw/bridge`** | [`packages/bridge`](packages/bridge) | Local HTTP/WS hub, `CanvasStore` + `ContextStore` + 50-step Undo/Redo + `.drawio` file sync, Streamable HTTP & stdio MCP Server, Multi-LLM Router, `qbotd` & ACP adapters |
| **`@qbotdraw/plugin`** | [`packages/plugin`](packages/plugin) | Local Embed Workbench UI (`zh-CN` / dark & light themes / offline SVG fallback) + Self-Hosted Draw.io `Draw.loadPlugin` bundle |

```bash
pnpm -r build       # Build protocol -> bridge & plugin
pnpm -r typecheck   # Strict TypeScript check across all packages
pnpm -r test        # 301 tests: 108 protocol + 117 bridge + 76 plugin (vitest)
```

### Documentation

- [`docs/requirements.md`](docs/requirements.md) — Functional & non-functional requirements
- [`docs/architecture.md`](docs/architecture.md) — System topology, data flows, and security boundaries
- [`docs/research-drawio-ai.md`](docs/research-drawio-ai.md) — Draw.io AI ecosystem analysis (`jgraph/drawio`, `drawio-desktop`, `drawio-mcp`) & `qbot` integration spec
- [`AGENTS.md`](AGENTS.md) — Repository engineering & security conventions

---

## License

Released under the [MIT License](LICENSE).
