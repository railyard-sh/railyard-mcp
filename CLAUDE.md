# `mcp/` — the Railyard MCP server

`railyard-mcp`: a Model Context Protocol server (stdio) that gives an MCP client (Claude Desktop/Code,
Cursor, …) read + write access to Railyard **over the REST API**, authenticated with a personal access
token. TypeScript on `@modelcontextprotocol/sdk`.

- **Source**: `src/index.ts` (the server + all 23 tools), `src/client.ts` (the typed REST client and
  revision contract), `src/deliverables.ts` (the deliverable kinds, `KIND_OPTIONS`: what each takes, and
  the export folder), `src/priceBook.ts` (entry-by-entry changes to the organisation price book),
  `src/auth.ts` (base URL validation — https, or http only to loopback — and the explicit browser
  helper), `src/instructions.ts` (the server's MCP `instructions`), and `src/project.ts` (the canonical
  empty project factory). The client is an accurate, compact
  description of the backend API. Build: `npm run build` (`tsc` → `dist/`); entry `dist/index.js`
  (has a shebang; `bin` = `railyard-mcp`).
- **Config (env vars, read in `src/index.ts`)**: `RAILYARD_TOKEN` (**required** — a `ry_…` PAT minted in
  the app under User settings › API tokens), `RAILYARD_BASE_URL` (optional; defaults to
  `https://railyard.sh` and is only needed for self-hosted/local backends), `RAILYARD_ORG` (optional
  default org), `RAILYARD_EXPORT_DIR` (optional; the only folder `export_deliverable` may write into,
  default `~/Downloads/railyard`, read in `src/deliverables.ts`; `saveTo` must resolve inside it).
- **Install collateral**: `README.md` (full tool table + copy-paste client configs), `INSTALL.md` (get-token
  → add-server → verify), `manifest.json` (a `.mcpb`/DXT desktop-extension manifest for one-click Claude
  Desktop install), `LICENSE` (MIT).
- **Directory listing**: `glama.json` names the GitHub users who may manage this repository's page on Glama
  (glama.ai/mcp/servers/railyard-sh/railyard-mcp). It is read by Glama from the repository root and is in
  neither the npm package (`files` in `package.json`) nor the `.mcpb` bundle (`.mcpbignore`).

## Publishing

The public package is `railyard-mcp`. Publishing a GitHub release `v<version>` runs
`.github/workflows/release.yml`: npm trusted publishing with provenance, and the `.mcpb` with
`SHA256SUMS` and a build attestation attached to the release. The bundle is packed by the mcpb
installed from `tools/mcpb/package-lock.json` (its own lockfile, so its dependencies stay out of the
server's tree and audit; Dependabot updates it). The package's lockfile is `npm-shrinkwrap.json`,
which npm publishes with the package so `npx railyard-mcp@<version>` installs exactly the tested
dependency tree; there is no `package-lock.json`. Releasing remains an explicit operator
action; never publish or create a release from an agent task without approval. Pin every action to a
full commit SHA with a version comment (a test checks this). Use the from-source path
(`node /abs/path/railyard-mcp/dist/index.js`) while validating unreleased changes.

## Notes

- Every tool's MCP annotations are pinned in `test/annotations.test.mjs`; add a row there for a new tool.
  Error text from the server is sanitised and capped in `client.ts` (`parseServerError`); never relay a
  raw response body. Requests use `redirect: "error"`.
- **Older servers are normal**: people run this against servers of any age. An unknown route, kind, option or
  project field must become one plain sentence (`olderServerError`, `explainOlderServer`), and an option an
  older server would silently ignore must be checked first (`requireRackChoice`). A new kind goes in
  `KIND_OPTIONS` with only the options the route really uses for it.
- Project, org catalogue, org role and org price book replacements are optimistic-concurrency resources.
  Preserve GET ETags and send them through `If-Match`; never add an unconditional overwrite path.
- Validate: `npm test` + `npm run test:coverage` (Node 22+) + `npm run typecheck` +
  `npm audit --audit-level=moderate`. Don't `npm publish` without the operator's go-ahead.
