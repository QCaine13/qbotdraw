# qbotdraw Development Conventions (AGENTS.md)

Read `README.md`, `docs/requirements.md`, `docs/architecture.md`, and `docs/research-drawio-ai.md` before making non-trivial changes.

## Project Overview

`qbotdraw` turns Draw.io into a **bidirectional semantic whiteboard** for communicating design requirements, system architecture, and workflow ideas with Antigravity (AGY), Claude (Claude Code & API), ChatGPT, GLM, DeepSeek, Kimi, and `qbot`.

Monorepo layout (`pnpm` workspaces):
- `packages/protocol`: Isomorphic TypeScript + Zod schemas for the Semantic Graph IR, deterministic `GraphPatch` DSL, pure-TS `mxGraph` XML codec & non-destructive patch applier, Selection-as-Context extractor, and WebSocket JSON-RPC protocol. **Must remain browser- and Node-compatible (no Node-only built-ins).**
- `packages/bridge`: Local Bridge daemon (`127.0.0.1`) exposing WebSocket for Draw.io frontends, MCP Server (for Antigravity, Claude Code, `qbot`), ACP Client adapter, `qbotd` HTTP adapter, and OpenAI/Anthropic-compatible Multi-LLM Router.
- `packages/plugin`: Thin Draw.io frontend supporting (1) a **Local Embed Workbench** (`http://127.0.0.1` host + `embed.diagrams.net/?embed=1&proto=json`) for zero-CSP browser usage, and (2) a **Self-Hosted Draw.io Web `Draw.loadPlugin`** bundle for native live selection listeners and transient overlays. *(Note: stock `jgraph/drawio-desktop` removed external plugin loading on 2026-07-27 in `92d25a1` and blocks `ws://127.0.0.1` via CSP; stock `drawio` CLI is used only optionally for headless export / `--layout libavoid` / `--normalize`.)*

## Architecture Invariants

1. **Deterministic Patch DSL only — never raw LLM-authored mxGraph XML**:
   - Models and agents emit structured `GraphPatch` operations validated by `@qbotdraw/protocol` Zod schemas.
   - `applyGraphPatchToXml` mutates only targeted XML nodes/edges, preserving existing user coordinates, `<mxGeometry>` waypoints, `<object>` custom metadata (`code_ref`, `status`, `spec`), and untouched layers/pages.
2. **Non-destructive AI collaboration**:
   - AI proposals default to **Draft** mode (dashed styling, `status="draft"`, grouped by `proposal_id`) and become solid confirmed elements only via `accept_proposal` (or removed cleanly via `reject_proposal`).
   - Multi-agent reviews write exclusively to isolated, color-coded review layers (e.g. `Review: Claude`, `Review: ChatGPT`) and never overwrite the user's base layer.
3. **Thin frontend, stateful Bridge**:
   - API keys, MCP server, ACP subprocesses, `qbot` credentials, and LLM routing live exclusively in `packages/bridge`.
   - `packages/plugin` never holds API keys or calls external LLM APIs directly; it communicates only with the local Bridge over `127.0.0.1` WebSocket (with bearer/session token).
4. **Protocol & documentation stay in sync**:
   - Any change to IR schemas, `GraphPatch` ops, WebSocket RPC methods, or MCP tools must update `packages/protocol`, tests, and `docs/architecture.md` together.

## Security Rules

- **API keys and tokens via environment variables only** (e.g., `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GLM_API_KEY`, `DEEPSEEK_API_KEY`, `KIMI_API_KEY`, `QBOT_API_TOKEN`, `QBOTDRAW_BRIDGE_TOKEN`).
- **Never commit secrets**, `.env` files, or private keys. Only `.env.example` with empty placeholder values may be committed.
- **Never log secrets** to stdout, stderr, WebSocket messages, canvas XML, `<object>` attributes, or error responses. Redact auth headers before logging.
- **Localhost binding by default**: The Bridge HTTP/WebSocket server must bind strictly to `127.0.0.1` (never `0.0.0.0` unless explicitly configured by the user) and validate WebSocket `Origin` / session token.
- **Never push to git remotes** or connect to live external services without explicit user authorization.

## Coding Conventions

- TypeScript strict mode (`tsconfig.base.json`), ES Modules (`"type": "module"`), `NodeNext` module resolution (use `.js` extensions on relative imports in TS source files).
- Validate all external boundaries (WebSocket messages, HTTP bodies, MCP tool inputs, LLM structured outputs) with Zod schemas from `@qbotdraw/protocol`.
- Keep functions small, pure where possible, and covered by deterministic unit tests in `vitest`.
- Prefer real behavioral tests (round-trip XML codec, non-destructive patch application, RPC validation, mocked HTTP/WS integration) over brittle string snapshots.

## Verification Commands

Run from the repository root:

```bash
pnpm install
pnpm -r typecheck
pnpm -r test
pnpm -r build
```
