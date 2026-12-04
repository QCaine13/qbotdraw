# qbotdraw Architecture

> **Related Docs:** [`docs/requirements.md`](requirements.md) · [`docs/research-drawio-ai.md`](research-drawio-ai.md) · [`AGENTS.md`](../AGENTS.md)

---

## 1. System Topology

`qbotdraw` separates **visual editing** (thin Draw.io frontend) from **AI orchestration, credentials, and MCP/ACP/`qbot` connectivity** (local Bridge daemon), connected by an isomorphic shared protocol package (`@qbotdraw/protocol`).

```mermaid
flowchart LR
  subgraph Frontend["packages/plugin (Browser)"]
    EW["Local Embed Workbench\n(embed.diagrams.net / proto=json)"]
    PL["Self-Hosted Draw.loadPlugin\n(selectionModel, overlays, embedLoaded)"]
    UI["Sidebar UI\n(Chat, Multi-Review, Proposals, Dry-Run)"]
    EW <--> UI
    PL <-- "non-string JS postMessage" --> UI
  end

  subgraph Bridge["packages/bridge (127.0.0.1 Node Daemon)"]
    WS["WebSocket JSON-RPC 2.0 Hub\nws://127.0.0.1:17734/ws"]
    STATE["Canvas State & Revision Store\n(XML + CanvasSnapshot + History)"]
    MCP["MCP Server\nStreamable HTTP /mcp + stdio"]
    LLM["Multi-LLM Router\n(OpenAI, Anthropic, GLM, DeepSeek, Kimi)"]
    QBOT["qbotd HTTP Adapter\n(/v1/conversations, /live, /approvals)"]
    ACP["ACP Client Adapter\n(stdio JSON-RPC)"]

    WS <--> STATE
    MCP <--> STATE
    LLM <--> STATE
    QBOT <--> STATE
    ACP <--> STATE
  end

  subgraph Clients["External AI Hosts & Models"]
    AGY["Antigravity / Claude Code"]
    QNODE["qbot-node ([[mcp]]) & qbotd"]
    APIS["LLM Provider APIs"]
    ACPA["Local ACP Agents"]
  end

  UI <-- "WS JSON-RPC 2.0" --> WS
  AGY <-- "MCP" --> MCP
  QNODE <-- "Streamable HTTP MCP" --> MCP
  QBOT <-- "HTTP/HTTPS Bearer" --> QNODE
  LLM <-- "HTTPS" --> APIS
  ACP <-- "stdio" --> ACPA
```

---

## 2. Package Architecture & Interfaces

### 2.1 `@qbotdraw/protocol` (`packages/protocol`)

Zero-Node-dependency, browser-and-Node isomorphic package exporting Zod schemas, TypeScript types, and pure functions:

| Module | Exports | Responsibility |
| --- | --- | --- |
| `xml.ts` | `parseXml`, `serializeXml`, `cloneXmlElement`, `XmlParseError` | Zero-dep XML AST preserving element order, comments, CDATA, `<mxGeometry>` waypoints, and arbitrary attributes. |
| `style.ts` | `parseStyle`, `serializeStyle`, `mergeStyle`, `getNodePreset`, `getZonePreset`, `applyDraftStyle`, `promoteDraftStyleToConfirmed`, `getAgentReviewTheme`, `buildReviewNoteStyle`, `buildReviewConnectorStyle` | Draw.io style engine with 12 distinct-silhouette HITL kinds + 4 swimlane/autonomy boundary zones + 10 legacy kinds, 8 semantic edge kinds, and 3 themes (`product-flow` default / `blueprint` / `high-contrast`); post-`v32.5.5` edge label keys, dashed drafts, and deterministic review colors. |
| `hitl-library.ts` | `HITL_NODE_CATALOG`, `HITL_ZONE_CATALOG`, `EDGE_KIND_CATALOG`, `DIAGRAM_THEME_PRESETS`, `buildDrawioMxLibraryXml` | Semantic node, zone, and edge catalogs and themed Draw.io `<mxlibrary>` generation, including custom node presets and inline SVG icon definitions. |
| `settings.ts` | `QbotdrawSettingsSchema`, `DiagramTemplateSchema`, `DEFAULT_QBOTDRAW_SETTINGS` | Validated customization documents: themes, custom node/edge presets, Prompt presets, Review Rubrics, inspector fields, libraries, and diagram templates. |
| `ir.ts` | `CanvasSnapshotSchema`, `GraphPageSchema`, `GraphLayerSchema`, `GraphNodeSchema`, `GraphEdgeSchema`, `NodeMetadataSchema`, `SelectionContextSchema` | Semantic Graph IR modeling `<object>` metadata (`code_ref`, `status`, `spec`, `owner`, `agent`, `proposal_id`, `tags`, `actor_role`, `hitl_policy`, `trigger_type`, `fallback_action`, `sla`, `extra`), layers, and selection subgraphs. |
| `patch.ts` | `GraphPatchSchema`, `GraphPatchOpSchema` (12 ops), `PatchApplyResult` | Deterministic `GraphPatch` DSL: `add_node`, `update_node`, `delete_node`, `add_edge`, `update_edge`, `delete_edge`, `add_review_note`, `add_human_annotation`, `set_human_annotation_state`, `accept_proposal`, `reject_proposal`, `add_page`. |
| `codec.ts` | `parseMxGraphXml`, `serializeCanvasSnapshot`, `createEmptyMxFileXml`, `applyGraphPatchToXml`, `applyGraphPatch`, `CompressedDiagramError` | Bidirectional `<mxfile>`/`<mxGraphModel>` codec + non-destructive XML AST patch applier (preserves untouched coordinates, `<Array as="points">`, `<object>` attributes, review layer isolation, and draft/confirmed styling). |
| `selection.ts` | `extractSelectionContext`, `formatSnapshotForLlm` | Computes primary selected cells + 1-hop neighbors + connecting edges + compact Markdown prompt summary. |
| `rpc.ts` | `RPC_METHODS`, `WsMessageSchema`, `HelloParamsSchema`, `WelcomeResultSchema`, `CanvasSyncParamsSchema`, `ChatSendParamsSchema`, `ReviewRunMultiParamsSchema`, `DryRunStepSchema`, `CanvasApplyPatchParamsSchema`, `CanvasHighlightParamsSchema`, `CanvasExportParamsSchema`, `CanvasExportResultSchema`, `QbotApprovalRequestEventSchema`, envelope builders | Typed WebSocket JSON-RPC 2.0 contract between `packages/plugin` and `packages/bridge`. |
| `mcp.ts` | `QBOTDRAW_MCP_TOOLS`, input schemas (`McpGetCanvasSnapshotInputSchema`, `McpProposePatchInputSchema`, etc.), `EmbedPluginMessageSchema` | Canonical MCP tool registry with `readOnlyHint` annotations aligned to `qbot`'s `ReplayPolicy`, plus Draw.io `#5837` non-string JS object `postMessage` contract. |

The dedicated HITL kinds use distinct built-in Draw.io silhouettes per role: `human_actor` (capsule), `ai_agent` (rounded card), `agent_team` (double-bar process), `mcp_tool` (square module), `approval_gate` (hexagon), `human_input` (parallelogram), `handoff` (chevron step), `guardrail` (chamfered card), `feedback_loop` (dashed loop pill), `trigger` (ellipse), `memory_store` (cylinder), and `artifact_card` (folded note). The 4 swimlane/boundary zones are `human_lane`, `agent_lane`, `tool_lane`, and `autonomy_zone`. Legacy kinds are `service`, `database`, `queue`, `actor`, `decision`, `note`, `group`, `process`, `container`, and `generic`. The 8 semantic edges are `sync_call`, `async_event`, `human_command`, `ai_stream`, `approval_pass`, `approval_reject`, `fallback_escalation`, and `context_read`.

---

### 2.2 `packages/bridge` (Local Bridge Daemon)

Runs locally on `127.0.0.1:17734` (configurable via `QBOTDRAW_HOST` / `QBOTDRAW_PORT`). Key internal components for `bridge-eng`:

1. **HTTP & WebSocket Server (`server.ts`)**
   - `GET /healthz`: Public health check (`{ ok: true, version, connectedClients, revision }`).
   - `GET /api/config` includes the active diagram theme, custom library entries, and the HITL library URL. `GET /api/settings` returns the current customization document. `PUT /api/settings` validates and merges a JSON object (bare or wrapped in `{ settings }`) and broadcasts `settings.updated` with `{ settings }` to authenticated WebSocket clients.
   - `GET /api/context` returns the Shared Design Context (`DesignContextDocument`: document brief, per-page notes, synced entries). `PUT /api/context` updates or syncs Shared Design Context (from Workbench edits or agent payloads) and broadcasts `context.updated` with `{ context }` to authenticated WebSocket clients. `DELETE /api/context/entries/<id>` removes a single entry and `DELETE /api/context` clears the document's shared context. Persisted under `$QBOTDRAW_DATA_DIR/context` or `~/.qbotdraw/context`.
   - `GET /api/libraries/hitl.xml` serves the themed HITL shapes and custom node presets as a Draw.io `<mxlibrary>` with public CORS so the embedded editor can load it.
   - The Embed Workbench reads `/api/config` with `Authorization: Bearer <token>` before it loads the Draw.io iframe. It resolves `hitlLibraryUrl` and every enabled `customLibraries[].urlOrPath` to absolute URLs against the Bridge origin (`library-config.ts`). Only absolute http(s) URLs and Bridge-served paths (`/api/...`, `/drawio/...`) are kept. Local filesystem entries are dropped: no Bridge route serves them, and forwarding them would leak private paths to the Draw.io iframe. It passes them to `EmbedBridgeController.setCustomLibraryUrls`, so the Draw.io `configure` handshake already carries them. A relative `drawioEmbedUrl` (`/drawio/...`) is resolved against the Bridge as well. An explicit `?drawio=` overrides only the iframe URL. Saving settings, or receiving a `settings.updated` broadcast that changes the enabled libraries, rebuilds the list for the next `configure`. When the native plugin is active, the workbench also sends `qbotdraw:refresh_libraries`, and the plugin re-registers its HITL palette without duplicating it.
   - `GET /api/templates` lists built-in and user templates. `POST /api/templates` saves a validated `DiagramTemplate` (bare or wrapped in `{ template }`). `DELETE /api/templates/<encoded-id>` removes a user template. Built-in IDs are reserved. User templates are stored as JSON under `$QBOTDRAW_DATA_DIR/templates` or `<cwd>/.qbotdraw/templates`.
   - Four built-in HITL templates (`hitl-approval-flow`, `multi-agent-swarm`, `copilot-interaction-loop`, `mcp-tool-gateway`) are pure `GraphPatch` lists with separated 200x64 cards, stable edge IDs, all 8 semantic edge kinds across the set, and per-node `actor_role` / `hitl_policy` / `trigger_type` / `fallback_action` / `sla` metadata.
   - The config, settings, and template APIs check the loopback origin and enforce `QBOTDRAW_BRIDGE_TOKEN` when configured. The Workbench forwards `Authorization: Bearer <token>` to these HTTP routes and through WebSocket authentication.
   - `GET /` & static routes: Serves built Local Embed Workbench (`packages/plugin/dist`) and optional self-hosted Draw.io web bundle (`QBOTDRAW_DRAWIO_WEB_DIR`) with CSP allowing `ws://127.0.0.1:*`.
   - `WS /ws`: JSON-RPC 2.0 hub implementing `RPC_METHODS`. Validates `Origin` (loopback only) and optional `QBOTDRAW_BRIDGE_TOKEN` on handshake (`session.hello`).
   - **Live Canvas Export (`canvas.export`, Bridge → one frontend)**: the only Bridge-initiated JSON-RPC *request* (everything else the Bridge sends is a notification). For `export_canvas_image`, the Bridge picks the authenticated `embed-workbench` / `self-hosted-plugin` client that most recently sent it a message, sends `{ jsonrpc, id, method: 'canvas.export', params: { pageId, format: 'png' | 'svg' } }` (`CanvasExportParamsSchema`), and awaits that client's JSON-RPC response: `result: { pageId, format, mimeType, data }` (`CanvasExportResultSchema`; `data` is plain base64 with no `data:` prefix, `pageId` is the page the frontend confirmed it rendered) or a JSON-RPC `error`. Only the client that was asked can settle the request. The Bridge returns the image only when `pageId` and `format` match the request; on an error reply or a mismatch it tries the next most recently active frontend, and on timeout (`exportTimeoutMs`, env `QBOTDRAW_EXPORT_TIMEOUT_MS`, one shared budget for the whole attempt), disconnect, or no eligible client it reports the reason and the MCP tool falls back to the Bridge preview.
   - `POST /mcp` (and `GET/DELETE /mcp` per Streamable HTTP MCP spec): Exposes `QBOTDRAW_MCP_TOOLS` with optional `Authorization: Bearer <QBOTDRAW_MCP_BEARER_TOKEN>` (`QBOTDRAW_MCP_TOKEN` alias).
   - `dist/mcp-stdio.js` (optional thin stdio entry): Proxies stdio MCP requests to the running Bridge daemon (or runs in-process) for hosts that prefer stdio (Claude Code, Antigravity, or `qbot-node` stdio fallback).

2. **Canvas State & Revision Store (`canvas-store.ts`)**
   - Holds the authoritative latest `xml`, parsed `CanvasSnapshot`, `activePageId`, `selectedIds`, `revision`, and an in-memory undo ring buffer of recent revisions.
   - When an MCP tool or LLM agent invokes `applyGraphPatch`, the store:
     1. Rejects a supplied `baseRevision` older than the current revision before changing XML or undo history. WebSocket requests receive error `-32009` with `{ serverRevision, baseRevision }` from the point of rejection.
     2. Applies the patch non-destructively via `applyGraphPatch(currentXml, patch)` from `@qbotdraw/protocol`.
     3. Increments `revision`, updates stored `xml` + `snapshot`.
     4. Broadcasts `canvas.apply_patch` (carrying both `patch` and pre-computed `resultingXml`) to connected Draw.io frontend(s).
   - If no live frontend is connected yet, initializes with `createEmptyMxFileXml()` or an optionally loaded `.drawio` file path (`--file <path>`), allowing headless MCP usage + later browser attach!

3. **MCP Server (`mcp.ts`)**
   - Implements all 13 tools in `QBOTDRAW_MCP_TOOLS` (`@qbotdraw/protocol`):
     - **Read-only (`annotations: { readOnlyHint: true }` → `qbot` `replay: safe`)**:
       - `get_canvas_snapshot` (one page by default — `pageId` or the active page; `allPages`, `format: full|ir|markdown`; always returns a `pages` index; markdown labels are plain text)
       - `get_selection_context`
       - `list_pages`
       - `get_review_notes`
       - `list_human_annotations` (the human's opinion cards on one page: `state: open` (default, = `draft` + `feedback`) | `all` | one state, `includeEmpty`; returns `HumanAnnotationInfo[]` plus whole-page `counts: { total, open }`)
       - `get_design_context` (reads Shared Design Context: `documentBrief`, `pageNotes`, synced `entries`, formatted `markdown`, plus recent in-app chat highlights and review notes on the active or specified page)
       - `export_canvas_image` (returns the connected Draw.io frontend's real render via the `canvas.export` RPC — PNG by default, SVG with `format: 'svg'` — reported as `renderer: 'drawio'`; falls back to a simplified SVG preview rendered by the Bridge, reported as `renderer: 'bridge-preview'` plus `fallbackReason`, when no frontend is connected, it does not answer within `QBOTDRAW_EXPORT_TIMEOUT_MS` (default 5000), the frontend cannot confirm it rendered the requested page, or the live image exceeds the size cap; enforces `<= 2` images and `<= 1.4M` base64 chars for `qbot-node`; see *Live Canvas Export* below)
     - **Mutating (`annotations: { readOnlyHint: false }` → `qbot` `replay: never`)**:
       - `propose_patch` (always forces `patch.mode = 'draft'`; drafts grouped by `patchId`, accepted/rejected with `proposalId = patchId`; optional top-level `contextNote` automatically appends a decision entry into Shared Design Context)
       - `apply_patch` (`mode` defaults to `direct` here; explicit `mode: 'draft'` is honoured; optional top-level `contextNote` automatically appends a decision entry into Shared Design Context)
       - Both patch tools publish the generated `GRAPH_PATCH_JSON_SCHEMA` and reject unknown patch keys (`findUnknownGraphPatchKeys`) before applying anything; all MCP tool inputs reject unknown top-level arguments.
       - Both patch tools reject any patch containing `add_human_annotation` or `set_human_annotation_state` (`MCP_AGENT_FORBIDDEN_PATCH_OPS`; nothing is applied) and leave those ops out of the published schema, so an agent cannot forge a human opinion card. `update_node` / `delete_node` / `update_edge` / `delete_edge` on a human card or its connector are applied but add one warning per id.
       - `add_review_note`
       - `accept_proposal`
       - `reject_proposal` (both decision tools report `settledAnnotations: [{ id, state }]` when they moved `proposed` human cards to `resolved` / `feedback`)
       - `reply_human_annotation` (`id`, `agent`, `reply`, `state: feedback | resolved | proposed` (default `feedback`), `proposalId` required with `proposed` and must name a pending draft on that page; applies one direct `set_human_annotation_state` op; warns when the card was `sending`)
       - `sync_design_context` (writes or appends business background, requirements, constraints, and agreed decisions from an external agent such as Gemini App into Shared Design Context so in-app chat, page comparison, and Multi-Agent Review automatically see them)
       - `highlight_cells` (skips ids missing on the page and reports `missingIds`/`warnings`; an empty call clears the highlight)
   - **Human annotation state machine** (cards on `layer-human-notes`, wrapper attr `human_state`):
     ```
     draft ──(in-app chat send)──> sending ──> feedback | proposed | resolved
     feedback ──(human follows up)──> sending ...
     proposed ──accept_proposal──> resolved
     proposed ──reject_proposal──> feedback  (reply suffixed "草稿已被驳回")
     ```
     - `draft` / `feedback` are *open* (waiting for an agent); `sending`, `proposed` and `resolved` are context only.
     - In-app chat (`chat.send` with `annotationId` and/or `annotationIds`): turn failed → `feedback` (`处理失败：…`); no patch or nothing applied (or only review notes) → `feedback` with the reply; the patch left draft elements on the canvas → `proposed` with `pending_proposal = patchId`; a direct change → `resolved`. Cards are located on any page (page hint, then active page, then the rest) and updated with one `set_human_annotation_state` patch per page; `chat.complete` / `chat.error` echo `annotationId` and, when the request used it, `annotationIds`.
     - MCP agents answer cards with `reply_human_annotation` (same states); they never create or restyle cards through the patch tools.
     - Recovery: when the Bridge loads its store (startup) and after a `file_reload`, any card still `sending` that has no `chat.send` in flight in this process is reset to `draft` (one direct patch per page; no patch and no revision bump when there is nothing to reset). Ordinary client syncs never trigger this.
   - **Result shaping for `qbot-node`**: Keep the primary text content block concise (`< 400` chars) whenever returning `structuredContent` so `qbot-node` preserves nested JSON fields rather than flattening them.

4. **Multi-LLM Router (`llm-router.ts`)**
   - Unified streaming/structured interface over:
     - **Anthropic Messages API**: `claude` (`ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL`)
     - **OpenAI-Compatible Chat Completions API**: `openai` (`OPENAI_API_KEY`), `glm` (`GLM_API_KEY`), `deepseek` (`DEEPSEEK_API_KEY`), `kimi` (`KIMI_API_KEY`)
   - Prompt builder injects `SelectionContext.summary` (or `formatSnapshotForLlm`) + the `GraphPatch` JSON schema instructions.
   - Chat and parallel reviews use the current user diagram conventions. Proposal and review prompts include the HITL catalog and encode custom preset metadata as reference data. Structured proposals inherit the selected theme when the patch omits one.
   - Structured output parser extracts and validates `GraphPatch` JSON (or `DryRunStep[]`) via Zod before applying anything to the canvas; malformed model outputs never touch XML.
   - Supports parallel fan-out for `review.run_multi`, streaming `review.progress` notifications per agent and applying each agent's notes onto its own `layer-review-<agent>`.

5. **`qbotd` HTTP Adapter (`qbot-adapter.ts`)**
   - Strictly validates `QBOT_BASE_URL` (`https://` for remote hosts; `http://` allowed ONLY for `127.0.0.1`, `localhost`, `[::1]`; rejects embedded credentials/query/fragment).
   - Attaches `Authorization: Bearer ${QBOT_TOKEN}`, `Accept-Encoding: br, gzip`, optional `CF-Access-Client-Id`/`CF-Access-Client-Secret`, `X-Qbot-Device: ${QBOT_DEVICE_ID}` (routes local `mcp.qbotdraw.*` tools back to this machine), and optional `X-Qbot-Agent-Bots: 1`.
   - Implements discovery (`GET /v1/system`, `GET /v1/bots`), conversation lifecycle (`POST /v1/conversations`, `POST /v1/conversations/{id}/messages` with `request_id` UUID + strict field allowlist so `qbotd` never returns `422`), live streaming (`GET /v1/generations/{id}/live` with **Unicode scalar offsets** via `[...str].length`, `wait_secs=25`, 45s HTTP timeout), event sync (`GET /v1/conversations/{id}/events?after_seq=`), and approval proxying (`GET /v1/approvals`, `POST /v1/tool-calls/{id}/approve|deny` bridged to `qbot.approval_requested` / `qbot.approval_decide`).
   - Enforces concurrency guard: at most 1 active `/live` or `/events` poll + 1 `/updates` poll per Bridge instance (staying inside `qbotd`'s 16-concurrent-request budget).

6. **ACP Client Adapter (`acp-adapter.ts`)**
   - Spawns configured local ACP agent subprocesses over stdio JSON-RPC (`initialize`, `session/new`, `session/prompt`, streaming `session/update` notifications) using a clean minimal environment (never leaking unrelated LLM/qbot keys into ACP child processes).

7. **Local CLI Adapter (`adapters/local-cli.ts`)**
   - Detects coding CLIs installed on this machine and runs one non-interactive turn per chat request (`provider: 'cli'`, `cliId`): `claude`, `agy`, `bailian` (`bl`), `codex`, `kimi`, `gemini`, `opencode`, `grok`, `pi`. Each is listed by `providers.list` as `cli:<id>` with its binary path, models and an `available` / `reason` pair. Binaries are spawned directly (`shell: false`); `QBOTDRAW_<ID>_BIN` overrides detection.
   - **Subprocess environment**: the Bridge's environment minus `STRIPPED_SUBPROCESS_SECRET_ENVS` — the Bridge/MCP tokens, every qbot token name the qbot adapter reads (`QBOT_TOKEN`, `QBOT_API_TOKEN`, `QBOT_CF_ACCESS_CLIENT_ID/SECRET`, `CF_ACCESS_CLIENT_ID/SECRET`) and the LLM router's vendor keys (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `DEEPSEEK_API_KEY`, `KIMI_API_KEY`, `MOONSHOT_API_KEY`, `GLM_API_KEY`, `ZHIPU_API_KEY`).
   - **Pi (`cli:pi`) — the agent for directly configured models**: unlike the other CLIs, Pi talks to a vendor API with a key the user configured, so one adapter covers every provider Pi knows (Zhipu GLM, Alibaba Qwen, DeepSeek, Xiaomi MiMo, …) plus custom OpenAI-compatible providers declared in Pi's own `~/.pi/agent/models.json`.
     - Models are an explicit allowlist: `QBOTDRAW_PI_MODELS=provider/model,…` (the selector form Pi's `get_available_models` reports). Pi's own inventory is never listed, because it also contains every provider Pi finds a login for on the machine. With no entry, `cli:pi` is reported `available: false`.
     - A turn always names its model: the requested one must be in the allowlist, a turn without one uses the first entry, and anything else is refused before a process is spawned — Pi never runs on its own default model.
     - Invocation: `pi -p --mode text --no-session --no-extensions --no-skills --no-prompt-templates --no-context-files --approval-mode always-ask --tools read,grep,find,ls --provider <p> --model <m>`, with the prompt on stdin (prefixed with a fixed line when it would start with `@`, which Pi otherwise reads as a file reference). Pi can read files under the Bridge's working directory and its own agent directory, nothing else; with no approval surface in print mode, anything that needs approval is denied.
     - Keys: of the vendor keys in the stripped list, Pi gets back only the variable(s) of the selected provider (`buildPiSubprocessEnv`), under the names Pi reads (`DEEPSEEK_API_KEY`, `ZHIPU_API_KEY`, `MOONSHOT_API_KEY` / `KIMI_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`). The strip list is a denylist: any other variable in the Bridge environment (e.g. `DASHSCOPE_API_KEY`, `XIAOMI_API_KEY`) reaches Pi and every other local CLI unchanged, whichever provider is selected. Keys are never passed on the command line.
     - Verified against the Rust port `pi` 0.7.1 only. Observed there: a model id Pi cannot resolve fails with `Model <p>/<m> not found` and no request is sent; the `xdev` dispatcher and `submit_plan` are still offered to the model next to the four read tools, but `bash` / `edit` / `write` are not reachable through them; a tool call that needs approval is denied and the process exits non-zero, which fails the turn. The TypeScript Pi has not been run with these flags.

---

### 2.3 `packages/plugin` (Thin Draw.io Frontend)

Two complementary build outputs sharing the same WebSocket RPC client (`ws-client.ts`) and `@qbotdraw/protocol` codec:

1. **Local Embed Workbench (`src/workbench/`)** — *Default zero-CSP mode*
   - Split-pane web app:
     - **Left/Main Pane**: Draw.io `<iframe>` pointing to `https://embed.diagrams.net/?embed=1&proto=json&spin=1&libraries=1&configure=1` (or user-configured self-hosted Draw.io URL).
     - Uses Draw.io's standard JSON `postMessage` protocol (`init` → `configure` + `load` with `compressed: false`; receives `autosave`/`save`/`export`; pushes updates via `load`/`merge`).
     - Answers the Bridge's `canvas.export` request with Draw.io's embed `export` action (`pageId`, no `xml`, no spinner; white background unless the page declares one). It replies only when Draw.io's own reply proves which page was rendered: the returned file XML must contain the page id, and for SVG — which Draw.io always renders from the active page — the returned `currentPage` index must be the requested page. PNG is rendered for any page. It refuses (JSON-RPC error → Bridge preview) in offline fallback mode, while a proposal spotlight preview is on screen, and when a render of the active page would come from a live view zoomed out below 5% (`MIN_FAITHFUL_VIEW_SCALE`; Draw.io's edge routing collapses at 1–2% zoom).
     - **Right Pane (qbotdraw AI Drawer)**:
       - **Context Bar**: Shows active page, Selection Focus Picker (auto-synced in self-hosted plugin mode; interactive multi-select chip list in cross-origin Embed mode), and token-saving mode selector (`selection` / `page` / `full`).
       - **Chat & Propose Tab**: Target selector (LLM vendor/model, `qbot` bot, ACP agent), mode (`ask` / `propose` / `review` / `dry_run`), streaming responses, and inline `qbot` approval cards when a `qbot` bot requests write access.
       - **Proposals Bar**: Lists pending `proposal_id` batches (dashed cells on canvas) with one-click **Accept** / **Reject**.
       - **Review Layers Panel**: Lists detected `Review: <agent>` layers with agent color badges and visibility eye-toggles.
       - **Compare Pages & Dry-Run Controls**: Clone/compare two pages; play/pause/step through `DryRunStep[]` with canvas focus and step explanations.
       - **Customization Center**: Settings & Templates modals edit the workspace `.qbotdraw.json` document through `/api/settings` and `/api/templates`, including themes, custom node/edge presets, Prompt presets, Review Rubrics, custom inspector fields, and libraries. The Semantic Inspector edits HITL metadata, `edgeKind`, and `waypoints` through round-trip `update_node` / `update_edge` patches.
       - **HITL Floating Dock**: Exposes quick nodes, the full 12-kind palette, and custom presets for click/drag insertion. The iframe `configure` handshake loads `/api/libraries/hitl.xml` plus enabled custom libraries.

2. **Self-Hosted Draw.io `Draw.loadPlugin` Bundle (`src/drawio-plugin/`)** — *Full native integration mode*
   - Single browser JS bundle loaded by self-hosted Draw.io (`v32.7.4+`) via `?p=qbotdraw` or `Draw.loadPlugin(function(ui) { ... })`.
   - Subscribes to `ui.editor.graph.getSelectionModel().addListener(mxEvent.CHANGE, ...)` and emits `qbotdraw:selection_changed` via non-string JS object `window.parent.postMessage(...)` (or directly over `ws://127.0.0.1` when standalone), following the official `jgraph/drawio#5837` pattern that never collides with `proto=json` string frames.
   - Listens for `embedLoaded` on `EditorUi` to re-bind selection and transient overlays after `load`/`merge`/`patch`.
   - Registers three native sidebar palettes (`qbotdraw-hitl` for the 12 HITL node shapes, `qbotdraw-hitl-edges` for the 8 semantic relationship edges, and `qbotdraw-hitl-zones` for the 4 swimlanes and autonomy boundaries), re-registering after settings changes or sidebar refreshes without duplication.
   - Implements view-only Dry-Run highlighting via `graph.addCellOverlay(...)` and `graph.getCellStyle(cell, resolve)` (strictly guarding `resolve !== false` so XML export/save stays clean).
   - When connected directly to the Bridge (standalone, not embedded in the Workbench), answers `canvas.export` from `ui.editor.exportToCanvas` (PNG) / `graph.getSvg` (SVG) for the active page only; any other page (or a view zoomed out below 5%) is refused so the Bridge preview renders it instead.

---

## 3. Data Flows

### 3.1 Selection-as-Context → Draft Proposal → Accept
1. User selects nodes `n-gw`, `n-auth` (via self-hosted plugin listener or Workbench Focus Picker).
2. Plugin sends `canvas.sync` / `canvas.selection_changed` to Bridge.
3. User sends `chat.send` (`mode: 'propose'`, `contextMode: 'selection'`).
4. Bridge calls `extractSelectionContext(snapshot)` from `@qbotdraw/protocol` (producing selected nodes + 1-hop neighbors + `code_ref`/`spec` metadata) and invokes the selected LLM / `qbot` / ACP target.
5. Agent emits a `GraphPatch` (`mode: 'draft'`, e.g. `add_node` + `add_edge`). Bridge validates with `GraphPatchSchema`, applies via `applyGraphPatch` (producing dashed violet draft XML while leaving existing coordinates/waypoints untouched), and sends `canvas.apply_patch` to Plugin.
6. Plugin reloads/merges the updated XML into Draw.io; user visually inspects the dashed proposal and clicks **Accept** (`proposal.accept`), triggering `accept_proposal` to promote the draft cells to solid `status="confirmed"` elements.

### 3.2 Multi-Agent Parallel Review
1. User clicks **Multi-Agent Review** with `[Claude, DeepSeek, qbot]`.
2. Plugin sends `review.run_multi`.
3. Bridge runs all targets in parallel with the same `SelectionContext`, emitting `review.progress` (`running` → `done`) as each finishes.
4. Each reviewer's notes are applied sequentially onto the canvas store via `add_review_note` (isolated layers `layer-review-claude`, `layer-review-deepseek`, `layer-review-qbot`) and pushed to Plugin. Base layer `1` is never mutated.

### 3.3 External Coding Agent via MCP (Antigravity / Claude Code / `qbot`)
1. User configures `http://127.0.0.1:17734/mcp` in Antigravity, Claude Code, or `qbot-node` (`[[mcp]]` in `node.toml`, enabling `mcp.qbotdraw.*` on desired bots).
2. Agent calls `get_selection_context` (`readOnlyHint: true` → `qbot` `replay: safe`, no approval friction).
3. Agent calls `propose_patch` (`readOnlyHint: false` → `qbot` `replay: never`, prompts approval if required).
4. Bridge applies the validated `GraphPatch` and pushes `canvas.apply_patch` live to the user's open Draw.io workbench.

---

## 4. Security Architecture

- **Credential Isolation**: API keys and `qbot` tokens exist only in Bridge process memory (loaded from env vars). They never cross the WebSocket boundary to the browser, never enter Draw.io XML or `<object>` attributes, never enter logs, and never leak into ACP subprocess environments.
- **Transport Boundaries**:
  - Bridge HTTP/WS binds strictly to `127.0.0.1`.
  - WebSocket checks `Origin` against loopback origins and optionally enforces `QBOTDRAW_BRIDGE_TOKEN`; HTTP API clients pass the same Bearer token through to `/api/settings`, `/api/context`, `/api/templates`, and `/api/config`.
  - Workbench iframe messages accept only the page origin, stock Draw.io origins, and the Bridge origin; native-plugin host messages use their own explicit origin allowlist.
  - MCP Streamable HTTP checks `Origin` (DNS-rebinding mitigation) and optional `QBOTDRAW_MCP_BEARER_TOKEN` (`QBOTDRAW_MCP_TOKEN` alias).
  - Outbound `qbotd` calls require `https://` for any non-loopback host.
- **Safe Mutation Boundaries**:
  - Raw LLM XML is rejected by design; only Zod-validated `GraphPatch` ops reach the XML codec.
  - `reject_proposal` refuses to delete confirmed cells and confirmed incident edges; `draft` mode refuses confirmed node/edge deletion. `update_edge.waypoints` round-trips through the XML codec without affecting unrelated routes.
  - Patches carrying a stale `baseRevision` fail before XML, history, or disk mutation; WebSocket callers receive conflict error `-32009` with both revisions.
  - MCP tools explicitly declare `readOnlyHint` so `qbot`'s authorization & `ReplayPolicy` engine enforces write approvals accurately.

---

## 5. Verified Test Coverage

`pnpm -r test` currently verifies **291 tests**: **107** in `packages/protocol`, **112** in `packages/bridge`, and **72** in `packages/plugin`. The live end-to-end HITL suite starts `BridgeServer` on port `0` with `QBOTDRAW_BRIDGE_TOKEN`, checks authenticated settings/template APIs and public library XML, verifies immediate theme/custom-preset updates, applies and renders all 4 built-in templates, and round-trips inspector edits plus confirmed-incident-edge preservation during `reject_proposal`.
