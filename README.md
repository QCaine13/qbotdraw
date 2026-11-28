# qbotdraw

**qbotdraw** turns [Draw.io](https://www.drawio.com/) into a **bidirectional semantic whiteboard** for communicating design requirements, system architecture, and workflow ideas with **Antigravity (AGY)**, **Claude** (Claude Code & API), **ChatGPT**, **GLM**, **DeepSeek**, **Kimi**, and **qbot**.

## Why qbotdraw?

Existing Draw.io AI integrations are primarily one-way diagram generators ("prompt -> overwrite XML"). Real design discussions are iterative, visual, and multi-party: you sketch a partial flow, select three boxes, ask two models to critique the failure modes without messing up your layout, compare Option A vs Option B across pages, and walk through the happy path step by step.

### Core Capabilities

- **Selection-as-Context**: Select any subgraph on the canvas; qbotdraw automatically extracts the selected nodes, edges, 1-hop neighbors, and `<object>` metadata (`code_ref`, `status`, `spec`) into a compact semantic context for AI agents.
- **Deterministic Patch DSL (Non-Destructive)**: Agents emit structured `GraphPatch` operations (`add_node`, `update_node`, `add_edge`, `add_review_note`, `accept_proposal`, `reject_proposal`, `add_page`) instead of raw mxGraph XML — preserving your coordinates, waypoints, and untouched layers.
- **Draft / Accept Workflow**: AI-proposed additions render with dashed proposal styling (`status="draft"`) so you can inspect, accept into solid confirmed elements, or reject in one click.
- **Multi-Agent Review Layers**: Run parallel critiques from multiple models/agents (e.g., Claude, ChatGPT, DeepSeek, qbot); each reviewer writes to its own color-coded, toggleable overlay layer.
- **Multi-Page Variant Comparison**: Clone and compare architectural options across Draw.io `<diagram>` pages.
- **Dry-Run Walkthrough**: Step through a workflow on the live canvas with synchronized node/edge highlighting and explanations.
- **Semantic Metadata (`<object>`)**: Bind diagram elements to `code_ref`, `status`, `spec`, and `owner` directly inside standard Draw.io `<object>` wrappers.

## Architecture

```text
+--------------------------------------+     WebSocket (127.0.0.1)     +----------------------------------------+
|  Draw.io Frontend (packages/plugin)  | <---------------------------> |   Local Bridge Daemon (packages/bridge)|
|  - Local Embed Workbench (zero-CSP)  |   JSON-RPC 2.0 + GraphPatch   |   - Canvas State & Revision Manager    |
|  - Self-Hosted Draw.loadPlugin bundle|                               |   - MCP Server (AGY / Claude / qbot)   |
+--------------------------------------+                               |   - ACP Client Adapter                 |
                                                                       |   - qbotd HTTP Adapter                 |
                                                                       |   - Multi-LLM Router (OpenAI/Anthropic)|
                                                                       +----------------------------------------+
                                                                                        |
                                                    Shared IR, XML Codec & Patch Engine (@qbotdraw/protocol)
```

> **Draw.io Desktop Note**: Upstream `jgraph/drawio-desktop` removed external plugin support on 2026-07-27 (`92d25a1`) and enforces CSP `connect-src 'self'`. `qbotdraw` therefore targets (1) a zero-setup **Local Embed Workbench** (`embed.diagrams.net/?embed=1&proto=json`), (2) **Self-Hosted Draw.io Web + `Draw.loadPlugin`** for native selection & transient overlays, and (3) optional stock `drawio` CLI for offline export / `--layout libavoid` / `--normalize`. See [`docs/research-drawio-ai.md`](docs/research-drawio-ai.md).

## Monorepo Structure

| Package | Description |
| --- | --- |
| [`packages/protocol`](packages/protocol) | Isomorphic TypeScript + Zod schemas, Semantic Graph IR, deterministic `GraphPatch` DSL, pure-TS `mxGraph` XML codec & non-destructive patch applier, Selection-as-Context extractor, MCP tool specs, and WebSocket RPC protocol. |
| [`packages/bridge`](packages/bridge) | Local Bridge daemon (`127.0.0.1`): WebSocket hub, Streamable HTTP + stdio MCP Server, ACP Client adapter, `qbotd` HTTP adapter, and Multi-LLM Router (ChatGPT, Claude, GLM, DeepSeek, Kimi). |
| [`packages/plugin`](packages/plugin) | Local Draw.io Embed Workbench (zero-CSP web app) and Self-Hosted Draw.io `Draw.loadPlugin` bundle with AI chat drawer, multi-agent review layer toggles, proposal Accept/Reject bar, and Dry-Run highlighter. |

## Documentation

- [Requirements (`docs/requirements.md`)](docs/requirements.md)
- [Architecture (`docs/architecture.md`)](docs/architecture.md)
- [Draw.io AI & qbot Integration Research (`docs/research-drawio-ai.md`)](docs/research-drawio-ai.md)
- [Development Conventions (`AGENTS.md`)](AGENTS.md)

## Quick Start

```bash
pnpm install
pnpm -r typecheck
pnpm -r test
pnpm -r build
```
