# Draw.io AI Ecosystem & `qbot` Integration Research

> **Date:** 2026-11-28  
> **Scope:** Recent (~6 months, May–Nov 2026) updates across `jgraph/drawio`, `jgraph/drawio-desktop`, and `jgraph/drawio-mcp`, architectural gaps targeted by `qbotdraw`, and bidirectional integration with `qbot`.

---

## 1. Upstream Draw.io Ecosystem (May–Nov 2026)

### 1.1 `jgraph/drawio` (latest: `v32.7.7`, 2026-11-25)

1. **Built-in AI Generation (`generate/v3`)**
   - Served on own-origin endpoints for `app.diagrams.net`, `ac.draw.io`, and `aj.draw.io` (`v32.6.4`, Oct 2026).
   - `v32.7.5` (Nov 2026): upgraded template generator worker to **Claude Opus 5.5**, anonymous tier to **`gpt-6-luna`**, Workers AI triage to **Llama 4 Scout**, and keyless fallback to **Mistral Small 3.1**; fixed prompt-to-diagram links (`smart-template`, `#create=`).
   - Remains a **hosted, one-shot prompt-to-diagram** generator tied to Draw.io's cloud worker — not an extensible local multi-agent canvas protocol.

2. **Mermaid, PlantUML, CSV & Deterministic Layout/Routing**
   - **Mermaid**: `drawio-mermaid` updated to Mermaid **12.3.0** port (`v32.7.1`, Nov 2026) with accessibility title/description preservation and `id@{...}` edge metadata.
   - **PlantUML**: vendored `drawio-plantuml` updated (Nov 2026) with live preview in *From Text*.
   - **CSV**: `v32.7.4` added Table insertion in *Insert > From Text*; `v32.6.2` improved CSV directives & data-source refresh preserving connections from existing shapes under ELK layouts.
   - **Layout & Edge Routing**:
     - `drawio-elk` bundle updated (`0.1.0+d2d0c30`, `v32.6.11`) with bounded ELK options/margins.
     - **libavoid WASM** orthogonal edge router shipped in editor & desktop (`v32.5+`).
     - Post-`v32.5.5` style keys improve automated label/connector quality: `labelPerimeter=1` (edges stop at external shape labels), `labelBackgroundColor=default;defaultLabelBackgroundColor=page` (transparent line gap behind edge labels), and `labelPlacement=auto`.

3. **Embed `postMessage` Protocol (`embed=1&proto=json`)**
   - Standard JSON actions (Host → Editor): `configure`, `load`, `merge`, `patch`, `resetDiff`, `export`, `status`, `fit`, `viewbox`, `invokeAction`.
   - Standard JSON events (Editor → Host): `init`, `load`, `autosave`, `save`, `exit`, `export`, `merge`, `patch`, `resetDiff`.
   - **New in `v32.7.4` / `v32.7.7` (`jgraph/drawio#5837`)**:
     - **`embedLoaded` plugin event** on `EditorUi` fired immediately after `load`, `merge`, `patch`, or `resetDiff` finishes (after model update & autosave baseline), carrying `{ action, message }` — allowing custom host fields to pass cleanly into a loaded plugin.
     - **`readOnly: true | false`** option in the `load` message (and `ui.setReadOnly()` since `v32.6.11`): keeps full UI/pan/zoom/tooltips while disabling edits, selection, undo, and autosave.
   - **Official host↔plugin channel & transient overlay patterns** (documented by Draw.io maintainers in `#5837`):
     - *Non-colliding plugin messages*: with `proto=json`, Draw.io only parses `typeof evt.data === 'string'` JSON payloads and silently ignores non-string objects. Host and plugin can exchange plain JS objects (`postMessage({ type: 'qbotdraw:...', ... })`) over the same iframe boundary without colliding with Draw.io's protocol.
     - *View-only overlays without polluting XML*: override `graph.getCellStyle(cell, resolve)` (guarding `resolve !== false` so Copy Style / editors read stored style) and `graph.getLabel(cell)`, plus `graph.addCellOverlay(cell, new mxCellOverlay(...))` (`mxCellCodec` excludes `overlays` on export/save). Note: there is no view-only equivalent for synthetic edges — proposal edges must live on an isolated layer or be tagged cells.

4. **Custom Plugin Loading (`Draw.loadPlugin`) — Web CSP vs. Desktop Hard Constraint**
   - **CRITICAL FINDING — `jgraph/drawio-desktop` removed external plugins on 2026-07-27** (commit `92d25a1`, *"Removes external plugin support, built-in plugins only"*, still enforced in `v32.7.4`):
     - Dropped `--enable-plugins`, `installPlugin`/`getPluginFile`/`uninstallPlugin` IPC handlers, and the `appData/plugins` `file://` allowlist.
     - `src/main/electron.js` hardcodes `case 'isPluginsEnabled': ret = false;`.
     - `src/main/electron.js` enforces a strict HTTP response-header CSP overriding any meta tag:
       ```
       default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' ...;
       ```
       This **blocks `ws://127.0.0.1`** and external scripts inside stock `drawio-desktop`, alongside Electron security fuses (`RunAsNode`, `NODE_OPTIONS`, asar-only).
   - **Draw.io Desktop CLI strengths (`v31.x`–`v32.7.4`)**:
     - Added `--normalize` (2026-09-18) to repair common XML structure issues, `--embed-svg-metadata` (2026-10-03), `--all-pages -f svg` (2026-10-26), `--layout <preset|libavoid|JSON>`, and PNG/PDF inflate limits (`v32.7.4`).
   - **Architectural implication for `qbotdraw`**:
     | Surface | `Draw.loadPlugin`? | `ws://127.0.0.1`? | Recommended Role in `qbotdraw` |
     |---|---|---|---|
     | **Local Embed Workbench** (`http://127.0.0.1` host + `embed.diagrams.net/?embed=1&proto=json`) | No (cross-origin iframe) | **Yes** (parent page owns WS, zero CSP issue) | **Default zero-setup browser mode**: full diagram sync (`load`/`merge`/`autosave`), external sidebar UI for multi-agent chat, proposals, review layers, multi-page diff. |
     | **Self-hosted Draw.io Web + `Draw.loadPlugin`** (served by Bridge or local static mirror with `connect-src 'self' ws://127.0.0.1:*`) | **Yes** | **Yes** (direct WS or host object `postMessage`) | **Full native plugin mode**: live cell selection-as-context (`selectionModel`), in-canvas transient overlays, Dry-Run step highlights, `embedLoaded` hook. |
     | **Stock `drawio-desktop` (≥2026-08)** | **No (removed)** | **Blocked by CSP** | **Headless CLI companion** (`drawio -x` export PNG/SVG/PDF, `--layout`, `--normalize`) & optional filesystem-watched `.drawio` editor. Do **not** promise external `Draw.loadPlugin` on stock Desktop. |

---

### 1.2 `jgraph/drawio-mcp` Architecture (latest: App Server `v1.11.0` / Tool Server `v1.13.1`, Nov 2026)

`jgraph/drawio-mcp` is a single monorepo powering four delivery mechanisms from a shared core (`shared/`):

1. **MCP App Server (`mcp-app-server`, `v1.11.0`, hosted at `https://mcp.draw.io/mcp`, Cloudflare Worker + Node/Docker)**
   - Implements Streamable HTTP MCP + **MCP Apps (`io.modelcontextprotocol/ui`)** to render interactive read-only diagrams inline inside Claude.ai, ChatGPT, VS Code, and Cursor.
   - **Tools (4)**:
     - `create_diagram`: accepts `{ xml | mermaid | plantuml | csv, postLayout?: "elk", direction?, routing?: "libavoid" }`.
       - *Server-side conversion (`shared/convert/`)* (added `v1.11.0`, Nov 2026): converts Mermaid flowcharts/ER/sequence, PlantUML sequence/activity, and draw.io CSV (tree/flow/none layouts, preserving row columns as data) into native editable draw.io XML with line-level syntax errors.
       - *XML post-processing pipeline*: mechanical XML repair (`shared/repair-xml.js`) → shorthand expansion (`rows="..."`, `role=step|decision|...`) → `icon=<provider> <service>` resolver (`shared/icon-table.js`, ~1,750 AWS/Azure/GCP/K8s icons with contrast adjustment) → model normalization (`shared/normalize-model.js`) → fixed-point waypoint snapping (`shared/edge-waypoints.js`) → `labelPerimeter=1` & `fitEdgeLabels` (`shared/label-perimeter.js`).
       - *Render feedback*: inline viewer runs a text layout check (label overflow, overlaps, connector crossings) and passes normalized XML + optional PNG back via `ui/update-model-context` (plus a "Fix N issues" chip via `ui/message`).
       - *Self-hosted security (`v1.11.0`, PR #128)*: optional `AUTH_TOKEN` / `AUTH_TOKEN_FILE` bearer auth and `Origin` DNS-rebinding check (`ALLOWED_ORIGINS`).
     - `create_semantic_diagram` (on-request fast mode, Nov 2026): takes coordinate-free JSON (`{ type: "flowchart" | "swimlane", title?, nodes, edges, groups? }` with optional `row`/`col` hints) and compiles it deterministically via `shared/semantic/` grid layout. Returns a stateless `layout` token that the model must pass back on edits. Capped at 24 nodes for plain flowcharts (18 for opt-in architecture/network).
     - `search_shapes`: searches ~10,000+ indexed draw.io shapes (AND + Soundex) plus live fallback to `icons.diagrams.net`.
     - `get_drawio_reference`: serves `shared/xml-reference.md` or `shared/mermaid-reference.md` on demand (kept out of tool descriptions to stay under the 2,048-char description cap).

2. **MCP Tool Server (`mcp-tool-server` / `@drawio/mcp` `v1.13.1`, stdio)**
   - **Tools (8)**: `open_drawio_xml`, `open_drawio_csv`, `open_drawio_mermaid` (generate `#R`/`#create=` browser URLs and open them), `get_drawio_reference`, `search_shapes`, plus local `.drawio`/`.xml` file helpers `list_pages`, `get_page`, `set_page` (with deflate decompression and 64 MiB inflate cap). Bundles `libavoid.wasm` and caches `drawio-elk`.

3. **Assistant Plugins & Skills (`plugins/`)**
   - Official plugin/skill packages for **Claude Code** (`.claude-plugin/marketplace.json`, bundles `https://mcp.draw.io/mcp` + `skills/drawio/SKILL.md` + `find-shapes.js` + `mermaid-to-drawio.js`), **Antigravity** (`plugins/antigravity/plugin.json`), **Codex**, **GitHub Copilot CLI**, **Cursor** (bundles hosted MCP App Server), **Gemini CLI** (`gemini-extension.json`), and OpenCode.
   - Workflow is file/CLI-centric: author `.mmd` or `.drawio` XML → convert via `drawio -x` (or headless Chrome) → optionally `--layout` / `--normalize` → export `.drawio.png/.svg/.pdf` or open URL.

4. **Canonical Schema & Style Specs (`shared/`)**
   - **`shared/mxfile.xsd`** (v1.0): Formal XSD for `<mxfile>` → `<diagram>` → `<mxGraphModel>` → `<root>` → (`<mxCell>` | `<UserObject>` | `<object>`) → `<mxGeometry>` (`<mxPoint>`, `<Array>`, `<mxRectangle>`). Confirms `<object>` / `<UserObject>` wrap an `<mxCell>` and accept arbitrary custom attributes (ideal for `qbotdraw`'s `code_ref`, `status`, `spec`, `proposal_state`, `author_agent`). Always use `compressed="false"` for AI/patch workflows.
   - **`shared/style-reference.md`**: 15-section reference covering style syntax, core/extended/UML/stencil shapes, fill/stroke/dashed styles, connection points, containers/swimlanes, edge routing, perimeters, HTML labels, layers (`parent="0"`), `UserObject` metadata, and validation checklist.

---

## 2. Exact Gaps `qbotdraw` Fills

| Capability | `jgraph/drawio-mcp` (`mcp.draw.io` & `@drawio/mcp`) | `qbotdraw` Target Architecture |
|---|---|---|
| **Live Bidirectional Canvas** | One-way: inline read-only chat viewer (`mcp.draw.io`) or browser URL launch / static file overwrite (`@drawio/mcp`). | Persistent `ws://127.0.0.1` Bridge ↔ live Draw.io canvas (Embed Workbench + self-hosted `Draw.loadPlugin`) with real-time change events and hot patching. |
| **Selection-as-Context** | None. Agents only see full XML or full pages (`get_page`), wasting tokens and losing user focus. | Captures active user selection (`selectedCellIds`) + 1-hop connected neighbors, parent containers, and `<object>` metadata (`code_ref`, `status`, `spec`) as a compact `SelectionContext`. |
| **Multi-Agent Review Layers** | Single flat model; no agent attribution or review overlay concept. | Dedicated, color-coded Draw.io layers per agent (e.g., `review:claude`, `review:qbot`, `review:agy`) plus optional view-only overlays — toggleable and non-destructive to the main architecture layer. |
| **Non-Destructive Incremental Patches** | Full-diagram XML regeneration or full-page replacement (`set_page`); `create_semantic_diagram` requires re-sending the entire spec + stateless `layout` string. | Deterministic typed **`GraphPatch` DSL** (`add_node`, `update_node`, `add_edge`, `add_review_note`, `accept_proposal`, `reject_proposal`, `add_page`) applied in pure TS, preserving existing coordinates, hand-routed waypoints, and `<object>` metadata, with dashed Draft/Accept staging. |
| **Multi-LLM Router, ACP & `qbot` Integration** | Passive MCP server called by one host assistant at a time; no outbound model routing or workspace orchestration. | Active local Bridge acting simultaneously as: (1) MCP Server (for Antigravity, Claude Code, `qbot`), (2) ACP Client, (3) `qbotd` HTTP client, and (4) OpenAI/Anthropic-compatible Multi-LLM Router (ChatGPT, Claude, GLM, DeepSeek, Kimi) triggered directly from the canvas. |

*Tip for `packages/protocol` & `packages/bridge`*: Reuse proven conventions from `drawio-mcp` — uncompressed `<mxfile compressed="false">`, `<object>` for custom metadata, Draw.io layer cells (`parent="0"`), post-32.5.5 edge label keys (`labelPerimeter=1`, `labelBackgroundColor=default;defaultLabelBackgroundColor=page`, `labelPlacement=auto`), and optional `drawio` CLI `--layout libavoid` / `--normalize` as an opt-in layout helper.

---

## 3. Bidirectional Integration with `qbot`

Based on `qbot`'s `docs/protocol.md`, `crates/qbot-client/src/api.rs`, `config/node.example.toml`, and `crates/qbot-node/src/tools/mcp.rs`.

### 3.1 Direction A: Mounting `qbotdraw` as an MCP Server in `qbot`

`qbot-node` hosts MCP servers configured under `[[mcp]]` in `node.toml` (or via the `qbot` desktop app's Devices page) and announces their tools to `qbotd` via `POST /v1/nodes`.

1. **Supported Transports (pick exactly one per `[[mcp]]` entry)**
   - **Streamable HTTP (recommended for a running `qbotdraw` Bridge daemon)**:
     ```toml
     [[mcp]]
     id = "qbotdraw"
     url = "http://127.0.0.1:17734/mcp"   # https://, or http:// on loopback only
     bearer_env = "QBOTDRAW_MCP_TOKEN"   # optional; node env var sent as Authorization: Bearer
     enabled = true
     timeout_secs = 60                   # 1..=600
     # tools = ["get_selection_context", "propose_patch", ...] # optional allowlist
     ```
   - **stdio (alternative if `qbot-node` spawns a thin MCP proxy)**:
     ```toml
     [[mcp]]
     id = "qbotdraw"
     command = "/absolute/path/to/node"  # GUI-launched macOS desktop app needs absolute path
     args = ["/absolute/path/to/qbotdraw/packages/bridge/dist/mcp-stdio.js"]
     env = { QBOTDRAW_BRIDGE_URL = "QBOTDRAW_BRIDGE_URL" } # child_var = "NODE_ENV_VAR"
     enabled = true
     timeout_secs = 60
     ```
     *Note*: `qbot-node` runs `env_clear()` and passes only `PATH`, `HOME`, `LANG`, `USER`, `TMPDIR` plus explicit `env` mappings — node secrets never leak. It watches binary/script mtimes every 5s and restarts cleanly when no call is in flight.

2. **Tool Naming, Opt-In & `replay` Safety Rules**
   - **Canonical name**: `mcp.qbotdraw.<sanitized_tool_name>` (non-`[A-Za-z0-9_-]` chars become `_`, max 60 chars, up to 100 tools per server).
   - **Explicit opt-in required**: Per `qbot`'s `families.rs` rule, wildcard `*` **never** enables MCP tools. Target bots must explicitly add `"mcp.qbotdraw.*"` (or specific tool names) to `bot.tools.enabled`.
   - **`readOnlyHint` → `ReplayPolicy` mapping** (`crates/qbot-node/src/tools/mcp.rs:350-376`):
     - `annotations.readOnlyHint === true` → **`replay: safe`** (no write approval under `ask_writes`, retryable if lease expires).
     - Anything else (`false` or omitted) → **`replay: never`** (at-most-once execution, triggers approval under `ask_writes`/`ask_all`, never retried if transport closes mid-call).
     - **Design mandate for `qbotdraw` MCP tools**: Always mark read tools (`get_canvas_snapshot`, `get_selection_context`, `list_pages`, `get_review_notes`, `export_canvas_image`) with `annotations: { readOnlyHint: true }`, and mark mutating tools (`propose_patch`, `apply_patch`, `add_review_note`, `accept_proposal`, `reject_proposal`) with `annotations: { readOnlyHint: false }`.
   - **Display `title`**: `qbotd` stores optional MCP `tool.title` (truncated to 40 chars) alongside canonical names in UI, never on approval cards.
   - **Result shaping & screenshots** (`mcp.rs:429-497`):
     - `qbot-node` forwards up to **2 images** (`image/*`) totaling **≤ 1,400,000 base64 chars** per call (`qbotd` stores them at `/v1/media/{sha256}`), making canvas/selection PNG snapshots first-class.
     - If text output is `< 400` chars, `qbot-node` keeps full `structuredContent`; if `≥ 400` chars, it strips nested fields and keeps only flat primitives (`string ≤ 200 chars`, numbers, bools). Keep MCP text summaries concise when returning structured JSON!
   - **Discoverability via `qbot` Guide**: Optionally register a `qbot` guide (`POST /v1/skills` with `kind: "guide"`, `targets: ["mcp:qbotdraw"]`) so `qbotd` automatically injects usage hints when a bot invokes `mcp.qbotdraw.*`.

---

### 3.2 Direction B: Calling `qbotd` HTTP API from `qbotdraw` Bridge

`qbotdraw`'s `qbot` adapter acts as a standard `qbot` owner HTTP client (mirroring `crates/qbot-client/src/api.rs`).

1. **Base URL & Security Rules**
   - Enforce `https://` for remote cores; allow plain `http://` **only** for loopback (`127.0.0.1`, `localhost`, `[::1]`, e.g., `http://127.0.0.1:7734`). Reject URLs containing credentials, query strings, or fragments.
   - Never persist or log tokens/headers; read solely from environment variables (e.g., `QBOT_BASE_URL`, `QBOT_TOKEN`, optional `QBOT_EXTRA_HEADERS` / `CF_ACCESS_CLIENT_ID` & `CF_ACCESS_CLIENT_SECRET`).

2. **Headers**
   | Header | Required | Purpose |
   |---|---|---|
   | `Authorization: Bearer <TOKEN>` | Yes (`/v1/*`) | Owner static token / local shared token or 96-hex Google device session token. (`GET /healthz` is public.) |
   | Gateway headers (e.g. `CF-Access-Client-Id`, `CF-Access-Client-Secret`) | If behind Access | Passed on every request (`Endpoint.headers` in `api.rs`), marked sensitive. |
   | `Accept-Encoding: br, gzip` | Recommended | `qbotd` compresses JSON 2–6× when declared. |
   | `X-Qbot-Device: <node_id>` | Recommended | `[A-Za-z0-9_-]{1,64}` on message/steer/retry calls; tells `qbotd` which computer the user is on so node tools (including `mcp.qbotdraw.*`) prefer executing locally. |
   | `X-Qbot-Agent-Bots: 1` | Optional | Include on `GET /v1/bots`, `GET /v1/conversations`, `GET /v1/updates`, `POST /v1/search` to expose local CLI agent bots (`cli-claude`, `cli-agy`). |

3. **Core Endpoints & Turn Lifecycle**
   - **Strict request validation**: `qbotd` returns `422 { code: "invalid_request", message: "<path>: unknown field ..." }` for any unknown JSON field. Always check `GET /v1/system` (`features` array) before sending optional fields.
   - **Step 1 — Discovery**:
     - `GET /v1/system` → core version, online nodes, `features` (`conversation_workdir`, `agent_bots`, `agent_host`, `agent_auto`, `user_ask`).
     - `GET /v1/bots` (with optional `X-Qbot-Agent-Bots: 1`) → list available bots (`id`, `name`, `role`, `model`, `tools`).
   - **Step 2 — Create / Reuse Conversation**:
     - `POST /v1/conversations` → body `{ "bot_id": "<id>", "title": "<canvas title>", "workdir"?: { "node_id", "root", "path" } }` → returns `Conversation` (`id`).
     - *(Note: CLI agent bots `cli-*` require `workdir` with `path: "."` and every message must include `agent: { name: "claude"|"agy", ... }` + matching `X-Qbot-Device`.)*
   - **Step 3 — Send Turn (with Diagram Context)**:
     - `POST /v1/conversations/{id}/messages` → body:
       ```json
       {
         "request_id": "<uuid-v4>",
         "content": "<prompt + SelectionContext summary>",
         "attachments": [
           { "name": "selection.json", "media_type": "application/json", "text": "..." },
           { "name": "canvas.png", "media_type": "image/png", "data": "<base64 <= 240000 bytes>" }
         ]
       }
       ```
     - Limits: up to 8 attachments, text ≤ 200,000 Unicode scalars each, image base64 ≤ 240,000 bytes, total JSON body ≤ 12 MiB. Idempotent by `request_id`. Returns `GenerationRecord` (`id`, `status`).
     - Mid-turn interruption: `POST /v1/generations/{id}/steer` (same `MessageInput`, queues if generation already finished).
     - Cancel / Retry: `POST /v1/generations/{id}/cancel`, `POST /v1/generations/{id}/retry` (`{ "request_id": "<uuid>" }`).
   - **Step 4 — Stream Output & Sync Events**:
     - **Live incremental streaming** (long-poll up to 25s; use ~45s client HTTP timeout):
       `GET /v1/generations/{id}/live?version=<v>&content_from=<scalar_offset>&reasoning_from=<scalar_offset>&step=<n>&wait_secs=25`
       *(Offsets are Unicode scalar counts, not UTF-16/byte offsets.)*
     - **Authoritative event stream** (long-poll up to 25s, 200 events/page, monotonic `seq`):
       `GET /v1/conversations/{id}/events?after_seq=<seq>&wait_secs=25`
       Key event types: `user_message`, `assistant_message`, `tool_call`, `tool_result`, `approval_requested`, `approval_resolved`, `generation_failed`, `generation_cancelled`.
     - **Global change feed** (multi-conversation & approval badge sync):
       `GET /v1/updates?after=<cursor>&wait_secs=25` (check `finished: true` and `approvals_revision`).
   - **Step 5 — Tool Approvals & `user.ask` (when a bot calls mutating `mcp.qbotdraw.*` or asks questions)**:
     - `GET /v1/approvals` → pending tool calls.
     - `POST /v1/tool-calls/{id}/approve` (`{ "remember"?: bool }`) / `POST /v1/tool-calls/{id}/deny` (`{ "reason"?: string }`).
     - `POST /v1/tool-calls/{id}/answer` (`{ "skipped"?: bool, "answers"?: [{ "selected"?: string[], "other"?: string }] }`) for `user.ask`.

4. **Rate Limits & Operational Guardrails**
   - Standard body cap: **256 KiB** (messages/steer: **12 MiB**).
   - Per-credential rate limit: **600 req/min**, **16 concurrent requests** (long-polls occupy concurrency slots — keep at most 1 `/updates` + 1 active `/live` or `/events` poll per Bridge instance).
   - Rolling 24h generation limit (`max_generations_per_24h`, default 1000; returns `429 resource_limit`).
   - Status errors use `{ "code": "...", "message": "..." }`; `401` = bad/expired bearer, `409` = state conflict / duplicate mismatched `request_id`, `422` = unknown request field.

---

## 4. Key Takeaways for `qbotdraw` Architecture & Next Steps

1. **Dual Canvas Host Strategy**: Build the **Local Embed Workbench** (`embed.diagrams.net/?embed=1&proto=json`) first for zero-CSP browser compatibility, and pair it with a **self-hosted Draw.io + `Draw.loadPlugin`** bundle (leveraging `v32.7.7` `embedLoaded`, non-string object `postMessage`, and `getCellStyle`/`addCellOverlay` view-only overlays) for deep selection-as-context. Do **not** rely on `Draw.loadPlugin` in stock `drawio-desktop` (removed in `92d25a1`); use `drawio` CLI only for optional offline export/layout/normalize.
2. **Protocol Alignment**: Emit uncompressed `<mxfile compressed="false">`, store `code_ref`/`status`/`spec` on `<object>` wrappers (valid per `mxfile.xsd`), isolate agent critiques on dedicated Draw.io layers (`parent="0"`), and apply post-`v32.5.5` connector/label attributes (`labelPerimeter=1`, `labelPlacement=auto`, transparent label gap).
3. **`qbot` First-Class Interop**: Expose Bridge's MCP over Streamable HTTP on `127.0.0.1` with strict `readOnlyHint` annotations (matching `qbot`'s `replay: safe|never` boundary) and build the outbound `qbot` adapter against `/v1/conversations`, `/v1/conversations/{id}/messages` (with `X-Qbot-Device`), `/v1/generations/{id}/live`, `/v1/conversations/{id}/events`, and `/v1/approvals`.
