# qbotdraw Product Requirements

> **Status:** Active MVP Specification  
> **Related Docs:** [`docs/architecture.md`](architecture.md) · [`docs/research-drawio-ai.md`](research-drawio-ai.md) · [`AGENTS.md`](../AGENTS.md)

---

## 1. Vision & Problem Statement

Engineers and architects sketch diagrams in Draw.io to reason through system requirements, API boundaries, failure modes, and workflow alternatives. Today's Draw.io AI tools — including Draw.io's hosted `generate/v3` worker and `jgraph/drawio-mcp` (`mcp.draw.io` / `@drawio/mcp`) — are **one-way generators**: a prompt overwrites an entire diagram or renders a static read-only preview.

**qbotdraw** turns Draw.io into a **bidirectional semantic whiteboard** where a human and multiple AI collaborators (**Antigravity (AGY)**, **Claude**, **ChatGPT**, **GLM**, **DeepSeek**, **Kimi**, and **`qbot`**) co-design iteratively on the same live canvas without destroying human layout work.

---

## 2. Target Users & Primary Workflows

1. **Interactive Architecture Design (Human ↔ Coding Agent via MCP)**
   - User sketches an initial flow in Draw.io, attaches `code_ref` / `spec` metadata to key nodes, selects a subsystem, and asks **Antigravity**, **Claude Code**, or a **`qbot` bot** to inspect the selection (`get_selection_context`) and propose missing error-handling or caching nodes (`propose_patch`).
2. **Multi-Agent Design Review (Whiteboard → Multi-LLM / `qbot` / ACP)**
   - Directly from the Draw.io workbench sidebar, the user selects a subgraph and clicks **Multi-Agent Review** (e.g., Claude + DeepSeek + qbot). Each reviewer appends critiques on its own color-coded, toggleable Draw.io overlay layer (`Review: Claude`, `Review: DeepSeek`, `Review: qbot`) without altering the user's base diagram.
3. **Draft / Accept Iterative Refinement**
   - AI-proposed additions arrive as **dashed violet draft cells** (`status="draft"`, grouped by `proposal_id`). The user inspects the diff visually on the canvas, edits positions/labels if desired, and clicks **Accept** (promotes to solid confirmed cells) or **Reject** (removes draft nodes and attached draft edges cleanly).
4. **Multi-Page Option Comparison (方案对比)**
   - User clones `Architecture V1` to a new page `Option B (Event-Driven)` via `add_page(cloneFromPageId)`, iterates on Option B with an agent, and runs a structured side-by-side comparison (`pages.compare`) highlighting trade-offs in latency, failure isolation, and complexity.
5. **Dry-Run Walkthrough**
   - User picks an entry node and scenario (e.g., *"Payment webhook arrives twice with network timeout"*). The agent produces an ordered sequence of `DryRunStep`s; the workbench steps through the live canvas highlighting active nodes and edges with step-by-step explanations.

---

## 3. Core Functional Requirements

### FR-1: Dual Draw.io Frontend Surfaces (Grounded in Upstream Constraints)
Because upstream `jgraph/drawio-desktop` removed external plugin support on 2026-07-27 (`92d25a1`) and enforces CSP `connect-src 'self'` (see [`docs/research-drawio-ai.md`](research-drawio-ai.md)), `qbotdraw` MUST deliver:
- **FR-1.1 Local Embed Workbench (Default, Zero-CSP)**: A local web app served by `packages/bridge` (or dev server on `http://127.0.0.1`) embedding `https://embed.diagrams.net/?embed=1&proto=json&spin=1&libraries=1` (or a local self-hosted Draw.io mirror) alongside the `qbotdraw` AI sidebar. Communicates with Bridge over `ws://127.0.0.1`.
- **FR-1.2 Self-Hosted Draw.io Web + `Draw.loadPlugin` Bundle**: A `Draw.loadPlugin` script bundle compatible with self-hosted Draw.io web (`v32.7.4+`) that hooks `selectionModel`, `embedLoaded` (`jgraph/drawio#5837`), non-string JS object `postMessage({ type: 'qbotdraw:...' })`, and view-only cell overlays (`getCellStyle` with `resolve !== false` / `addCellOverlay`) for live Selection-as-Context and transient Dry-Run highlights.
- **FR-1.3 Optional `drawio` CLI Companion**: When the user has `drawio` Desktop installed locally, Bridge may optionally invoke its headless CLI (`drawio -x`, `--layout libavoid`, `--normalize`) for high-fidelity PNG/SVG export or XML normalization — never requiring external plugins inside Desktop.
- **FR-1.4 HITL Palette & Floating Dock**: Self-hosted Draw.io MUST register the native `qbotdraw-hitl` palette without duplicates. Embed mode MUST load `/api/libraries/hitl.xml` as a custom `<mxlibrary>`. The Workbench floating dock MUST expose all 12 dedicated HITL kinds and custom presets for click/drag insertion.

### FR-2: Selection-as-Context & Semantic Metadata (`<object>`)
- **FR-2.1**: Store semantic attributes on standard Draw.io `<object>` wrappers (`mxfile.xsd`-compliant, editable via Draw.io's native *Edit Data* dialog):
  - `code_ref` (file path / symbol / line range)
  - `status` (`confirmed` | `draft` | `review` | `deprecated`)
  - `spec` (concise requirement / invariant / SLA text)
  - `owner`, `agent`, `proposal_id`, `tags`, HITL `actor_role`, `hitl_policy`, `trigger_type`, `fallback_action`, `sla`, plus arbitrary `extra` attributes preserved verbatim across round-trips.
- **FR-2.2**: Extract a `SelectionContext` containing selected nodes/edges, 1-hop connected neighbors, connecting edges, layer summaries, and a compact token-efficient Markdown summary for LLM/MCP injection.
- **FR-2.3**: In Embed Workbench mode (where cross-origin `embed.diagrams.net` does not expose `selectionModel` directly), provide a fast **Node/Subgraph Focus Picker** in the sidebar populated from the live `CanvasSnapshot` so users still get full Selection-as-Context even without self-hosted Draw.io; in Self-Hosted `Draw.loadPlugin` mode, sync canvas selection automatically in real time.

### FR-3: Deterministic, Non-Destructive `GraphPatch` DSL
- **FR-3.1**: Models and MCP clients MUST emit typed `GraphPatch` operations validated by `@qbotdraw/protocol` Zod schemas — never raw hand-written mxGraph XML:
  `add_node`, `update_node`, `delete_node`, `add_edge`, `update_edge`, `delete_edge`, `add_review_note`, `add_human_annotation`, `set_human_annotation_state`, `accept_proposal`, `reject_proposal`, `add_page` (**12 ops**).
- **FR-3.2**: Patch application MUST be non-destructive:
  - Preserve existing user coordinates (`x`, `y`, `width`, `height`), edge waypoints (`<Array as="points">`, `<mxPoint>`), untouched `<object>` attributes, and unaffected layers/pages.
  - Auto-place new nodes cleanly relative to `nearNodeId` (`right`/`down`/`left`/`up`) with collision avoidance when `position` is omitted.
  - Always serialize uncompressed `<mxfile compressed="false">` and adopt Draw.io post-`v32.5.5` edge label quality keys (`labelPerimeter=1`, `labelBackgroundColor=default;defaultLabelBackgroundColor=page`, `labelPlacement=auto`).
- **FR-3.3 HITL Design System**: Provide 12 dedicated HITL node kinds (`human_actor`, `ai_agent`, `agent_team`, `mcp_tool`, `approval_gate`, `human_input`, `handoff`, `guardrail`, `feedback_loop`, `trigger`, `memory_store`, `artifact_card`) alongside 10 legacy kinds (`service`, `database`, `queue`, `actor`, `decision`, `note`, `group`, `process`, `container`, `generic`). Support 8 semantic edge kinds (`sync_call`, `async_event`, `human_command`, `ai_stream`, `approval_pass`, `approval_reject`, `fallback_escalation`, `context_read`) and 3 themes (`product-flow` default, `blueprint`, `high-contrast`). Four built-in templates MUST use separated coordinates and rich HITL metadata.
- **FR-3.4 Conflict & Deletion Guards**: Reject stale `baseRevision` patches before changing XML/history; refuse confirmed-cell deletion in `draft` mode; preserve confirmed edges incident to rejected draft nodes; round-trip explicit `update_edge.waypoints`.

### FR-4: Multi-Agent Review Layers & Draft / Accept Staging
- **FR-4.1**: `add_review_note` creates or reuses a dedicated Draw.io layer (`parent="0"`, id `layer-review-<agent>`) with deterministic per-agent colors (`Claude`, `ChatGPT`, `Antigravity`, `qbot`, `GLM`, `DeepSeek`, `Kimi`), placing both the sticky note and its optional dashed callout connector on that isolated layer.
- **FR-4.2**: The workbench sidebar provides one-click visibility toggles per review layer and per-proposal **Accept** / **Reject** actions.
- **FR-4.3**: `reject_proposal` MUST refuse to delete confirmed cells, including confirmed edges incident to rejected draft nodes (emitting a warning instead). `draft` mode MUST also protect confirmed nodes and edges from ordinary delete ops.

### FR-5: Multi-Ecosystem AI & Agent Connectivity (Local Bridge)
- **FR-5.1 MCP Server (Inbound)**: Expose exactly **13 MCP tools** over Streamable HTTP (`http://127.0.0.1:<port>/mcp`) and an optional stdio proxy for **Antigravity (AGY)**, **Claude Code**, and **`qbot`**. Every read-only tool MUST declare `annotations: { readOnlyHint: true }` (mapping to `qbot`'s `replay: safe`); every mutating tool MUST declare `readOnlyHint: false` (mapping to `qbot`'s `replay: never`). Keep text outputs `< 400` chars when returning `structuredContent` so `qbot-node` retains full nested JSON.
- **FR-5.2 `qbotd` HTTP Adapter (Outbound)**: Connect to `qbotd` (`https://` or loopback `http://` only) using env-var credentials (`QBOT_TOKEN`, optional `CF-Access-Client-Id`/`Secret`), passing `X-Qbot-Device` for local tool routing and optional `X-Qbot-Agent-Bots: 1`. Support bot discovery (`GET /v1/system`, `GET /v1/bots`), conversation turns (`POST /v1/conversations`, `POST /v1/conversations/{id}/messages`), long-poll live streaming (`GET /v1/generations/{id}/live` with Unicode scalar offsets), event syncing (`GET /v1/conversations/{id}/events`), and inline tool approval resolution (`GET /v1/approvals`, `POST /v1/tool-calls/{id}/approve|deny`).
- **FR-5.3 Multi-LLM Router**: Support OpenAI-compatible (ChatGPT, GLM, DeepSeek, Kimi) and Anthropic Messages API (Claude) backends with structured JSON `GraphPatch` / review extraction, streaming chat deltas, and parallel fan-out for Multi-Agent Review.
- **FR-5.4 ACP Client Adapter**: Support spawning/connecting to Agent Client Protocol (ACP) agents over stdio/JSON-RPC for local coding/architecture agents.

### FR-6: Customization Center
- **FR-6.1 Settings**: Resolve workspace `.qbotdraw.json` beside the active canvas (or the existing workspace file), with `~/.qbotdraw/settings.json` as fallback. Validate and merge `GET/PUT /api/settings` updates, broadcast changes to authenticated clients, and immediately regenerate `/api/libraries/hitl.xml`.
- **FR-6.2 Templates**: Provide 4 built-in HITL templates and user-template list/save/delete APIs under `/api/templates`, with built-in ID protection and deterministic `GraphPatch` application.
- **FR-6.3 Workbench Controls**: Settings & Templates modals MUST manage themes, custom node/edge presets, Prompt presets, Review Rubrics, inspector fields, and custom libraries. The Semantic Inspector MUST round-trip HITL metadata, `edgeKind`, and `waypoints` through `update_node` / `update_edge`.

---

## 4. Non-Functional & Security Requirements

- **NFR-1 Secrets Hygiene**: All API keys and tokens come exclusively from environment variables. Never log, serialize into Draw.io XML, expose to browser JS, or commit secrets.
- **NFR-2 Loopback-Only Default**: Bridge binds strictly to `127.0.0.1`, validates WebSocket `Origin` / bearer session token, and enforces `https://` for any non-loopback `qbotd` URL.
- **NFR-3 Zero-Dependency Isomorphic Protocol**: `packages/protocol` MUST have no Node-only imports so both `packages/bridge` (Node 20+/26) and `packages/plugin` (Browser) share identical IR, XML codec, and Patch DSL logic.
- **NFR-4 Graceful Degradation**: If no LLM keys or `qbot` token are configured, Bridge still starts cleanly in MCP-only / offline-canvas mode and reports provider availability accurately via `providers.list`.
- **NFR-5 Concurrency & Rate-Limit Respect**: When polling `qbotd`, Bridge keeps at most 1 active `/live` or `/events` poll and 1 `/updates` poll per instance to stay well within `qbotd`'s 16-concurrent-request limit.
- **NFR-6 Authenticated & Origin-Checked Channels**: HTTP and WebSocket clients MUST pass Bearer credentials through without exposing them to canvas XML. Workbench and native-plugin `postMessage` handlers MUST enforce explicit origin allowlists.

---

## 5. Phased Delivery Plan

| Phase | Scope | Owner |
| --- | --- | --- |
| **Phase 0 (Done)** | Monorepo bootstrap, research (`docs/research-drawio-ai.md`), requirements, architecture, and `@qbotdraw/protocol` (IR, Patch DSL, XML codec, Selection extractor, RPC & MCP contracts + unit tests). | `architect` / `researcher` |
| **Phase 1** | `packages/bridge`: WebSocket RPC hub, live canvas state/revision store, Streamable HTTP + stdio MCP Server, Multi-LLM Router (OpenAI/Anthropic/GLM/DeepSeek/Kimi), `qbotd` HTTP adapter, ACP Client adapter, and unit/integration tests. | `bridge-eng` |
| **Phase 2** | `packages/plugin`: Local Embed Workbench (`embed.diagrams.net/?embed=1&proto=json`), Self-Hosted Draw.io `Draw.loadPlugin` bundle (`embedLoaded`, selection sync, view-only overlays), AI chat drawer, Selection Focus Picker, Multi-Agent Review layer controls, Draft Accept/Reject bar, Multi-Page compare, and Dry-Run walkthrough UI. | `plugin-eng` |
| **Phase 3** | End-to-end integration tests (Bridge + Workbench + MCP + mocked `qbotd`/LLM), optional `drawio` CLI `--layout libavoid`/`--normalize` helper, and `qbot` guide skill registration. | Swarm / Integration |

---

## 6. Verified Test Coverage

The repository currently passes **288 tests**: **106** in `packages/protocol`, **111** in `packages/bridge`, and **71** in `packages/plugin`, including a live ephemeral-Bridge HITL customization suite. The protocol exposes exactly **12 `GraphPatch` ops** and the MCP registry exactly **13 tools**.
