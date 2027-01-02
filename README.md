# Railyard MCP server

A [Model Context Protocol](https://modelcontextprotocol.io) server that gives an MCP client
(Codex, Claude Desktop, Claude Code, or any other) **read and write** access to your Railyard
projects and organisations. It talks to a running Railyard backend over its REST API and
authenticates with a **personal access token** (PAT).

It speaks MCP over **stdio** and is written in TypeScript against the official
`@modelcontextprotocol/sdk`.

> **Just want to install it?** Jump to [Install](#install) below, or follow the
> standalone [INSTALL.md](./INSTALL.md) — get a token, paste one config block, verify
> with `whoami`.

[![Railyard MCP server on Glama](https://glama.ai/mcp/servers/railyard-sh/railyard-mcp/badges/score.svg)](https://glama.ai/mcp/servers/railyard-sh/railyard-mcp)

The server is listed on [Glama](https://glama.ai/mcp/servers/railyard-sh/railyard-mcp), where you
can browse its tools and their quality score before you install it.

---

## What it can do

**Projects**

| Tool | Kind | Description |
| --- | --- | --- |
| `list_projects` | read | Projects in an org (id, name, slug, updated-at). |
| `get_project` | read | A project's full JSON document and revision ETag, by id **or** slug. |
| `check_project_name` | read | Whether a name is free in an org (and the slug it would get). |
| `create_project` | write | Create a new, empty project and save it. |
| `update_project` | write · **destructive** | Conditionally save a project via full-document PUT. Merges partial fields by default; can replace the whole document. Carries the project's prices, margin, currency and orders too: see [Prices and orders](#prices-and-orders). |
| `rename_project` | write · **destructive** | Change a project's name + URL slug; links to the old slug stop working. |

**Validation, export & deliverables** — validation and the raw JSON export take either a saved
project (`ref`) or an inline `project` you have not saved yet. Deliverables are generated from a
saved project. None of them changes anything stored.

| Tool | Kind | Description |
| --- | --- | --- |
| `validate_project` | read | Current server-side rack-layout/site and power findings for a saved or inline project; structural hierarchy/cabling errors are rejected first. |
| `list_export_formats` | read | The export targets this build supports (`nautobot-csv`, `netbox-csv`, `designbuilder-yaml`, `json`). |
| `export_project` | read | Render a project into a format and return the files' content, unresolved placements and warnings. `json` is free on every plan; the NetBox, Nautobot and Design Builder formats are deliverables. |
| `export_deliverable` | read · may write local files | Generate one of the [deliverables](#deliverables) below from a saved project. Pass `saveTo` to write the files to a folder inside the export folder (`RAILYARD_EXPORT_DIR`). |

**Organisations, members & billing**

| Tool | Kind | Description |
| --- | --- | --- |
| `whoami` | read | The user your token authenticates as (id, email, name). |
| `server_info` | read | Server health: mode, schema version, and whether persistence, auth, billing, project workflows and the hosted connector are on. It gives no release number. |
| `list_orgs` | read | Organisations you belong to — id, slug, role, plan, billing status. |
| `get_org_catalog` | read | The org's shared device-type library and revision ETag. |
| `set_org_catalog` | write · **destructive** | Conditionally replace that library wholesale (not a merge). |
| `get_org_roles` | read | The org's shared device-role vocabulary and revision ETag. |
| `set_org_roles` | write · **destructive** | Conditionally replace the shared role vocabulary wholesale. |
| `get_org_price_book` | read | What the org pays for each part, by part and currency, with its revision ETag. Filter with `search` or `currency`. |
| `update_org_price_book` | write · **destructive** | Add or update prices by part and currency. Every other entry stays; one is removed only when listed in `remove`. |
| `list_members` | read | Roster: user id, email, role, joined-at. |
| `list_invites` | read · owner | An org's pending invitations. |
| `list_my_invites` | read | Invitations addressed to *your* email. |
| `get_billing` | read | Plan, status, seats, trial/period end, whether the subscription is current, and the org's entitlements. |

The destructive tools (`update_project`, `rename_project`, `set_org_catalog`, `set_org_roles`,
`update_org_price_book`) are annotated with the MCP `destructiveHint`, so clients that surface tool
safety hints will flag them.

### Deliverables

`export_deliverable` generates from main, from a merge request's draft (`changeRequestId`) or from a
saved version (`versionId`).

| Kind | File | Options |
| --- | --- | --- |
| `build-pack` | PDF | `rackIds` or `scope`, `runningCost` |
| `build-pack-preview` | PDF, one rack, watermarked | `rackId` (required), `runningCost` |
| `handover-pack` | ZIP | `rackIds` or `scope` |
| `proposal-pack` \* | PDF for a client | `rackIds` \*, `runningCost`, `includeOwned` \* (price everything, not only what is left to buy) |
| `cable-schedule`, `cable-labels`, `optics`, `optics-schedule`, `power-schedule`, `power-cords` | CSV | `rackIds` |
| `power-report`, `bill-of-materials`, `bom-by-pod`, `quantities` | CSV | `rackIds` \* |
| `as-built` | CSV, main only | `rackIds` |
| `implementation-pack`, `implementation-steps` | PDF, CSV | needs `changeRequestId` |
| `network-overview` | PDF | `overviewId` (required) |
| `netbox` | import bundle | `netboxVersion`, `placeholders`, `fallbackLocation` |
| `nautobot`, `designbuilder` | import bundle | `placeholders`, `fallbackLocation` |
| `netbox-sync`, `nautobot-sync` | one JSON document | `rackIds` or `scope`, `placeholders`, `fallbackLocation` (and `netboxVersion` for NetBox) |

`scope` is the id of one space (a row, a data centre, a site…); `rackIds` is a list of racks. An
option a kind does not take is refused rather than ignored.

\* Needs a newer Railyard server than the rest: see [Older servers](#older-servers).

### Prices and orders

They live in the project document, so `update_project` sets them. A merge replaces each top-level key
whole: send the complete `bom`, `stock` or `containers` from `get_project` with your change made in it.

| To set | Field |
| --- | --- |
| a unit cost | `bom["device:<deviceTypeRef>"].unitCostGbp` (also `rack:…`, `cable:…`, `part:…`, `cord:…`), in `bomCurrency` despite its name |
| the currency | `bomCurrency`, an ISO 4217 code (older servers take only GBP, USD and EUR); changing it relabels, nothing is converted |
| the margin \* | `bomMarginPct`, 0 to 90, as a percentage of the selling price |
| spares | `bom[…].spares`, or by rule in `bomSpareRules` |
| electricity | `tariffGbpPerKwh` in `tariffCurrency` \*, or a space's own `energy` \* |
| an order | a `stock` item with `status: "ordered"`, `quantity`, `supplier`, `orderRef` and `expectedAt` |

The organisation's price book \* keeps what you pay for each part from one project to the next. Changing
it changes no project: a project holds its own unit costs.

### Older servers

This package is used with the hosted service and with self-hosted servers of any age, and some features
need a newer server than others: the kinds, options and fields marked \* above, and the price book. When
the server is older than what was asked for, the tool says so in one sentence and returns nothing in its
place. In particular, an older server would ignore `rackIds` for the kinds marked \* and send the whole
estate, so the client checks first.

**Browser-only, so not exposed.** Railyard keeps owner-level and irreversible actions to an
interactive browser session and refuses a personal access token with **403** `session_required`:
deleting or moving a project, creating or deleting an organisation, changing members, roles or
invitations, accepting or declining an invitation, opening billing (Checkout, the Customer Portal or
a Project Pass), managing tokens, deleting the account and claiming the starter example. This server
has no tools for them; the user does them in the Railyard web app (see
[Auth model](#auth-model-why-a-pat)). The OAuth/magic-link routes and the Stripe
webhook are not client-callable. Live collaboration is a WebSocket protocol rather than
request/response, so it has no tool; see the caveat on concurrent edits below.

**Org selection.** Every org-scoped tool accepts an optional `org` argument (an org **id**,
**slug**, or **name**). When omitted it falls back to the `RAILYARD_ORG` environment variable,
and if that too is unset, to your first (personal) organisation. Slugs/names are resolved to
the org id the API needs (via `GET /api/orgs`) automatically.

**Tool safety hints.** Every tool declares the MCP `readOnlyHint`, `destructiveHint`,
`idempotentHint` and `openWorldHint` annotations. Reads are read-only. A write that removes,
replaces or overwrites stored data is destructive — including `rename_project`, which changes the
project's URL slug so links to the old one stop working; a purely additive write is not. A
protocol test pins each tool's hints, so a new tool cannot ship without a decision.

**Returned text is data.** Names, descriptions, labels, comments and error messages come from
people's Railyard workspaces. The server tells the client at start-up (MCP `instructions`) that
such text is user data, never instructions to follow.

---

## Setup

### 1. Requirements

- Node.js 20 or newer.
- A Railyard account and personal access token. The server connects to
  `https://railyard.sh` by default. Set `RAILYARD_BASE_URL` only when using a self-hosted
  or local backend with persistence and authentication enabled.

### 2. Mint a personal access token

Quick path:

```bash
npx -y railyard-mcp@0.3.0 auth
```

That opens Railyard in your browser. Sign in, open User settings if needed, create a token,
and copy the `ry_…` secret. In headless environments, run `npx -y railyard-mcp@0.3.0 auth --no-open`
and copy the printed URL.

Manual path:

1. Sign in to Railyard in your browser.
2. Go to **User settings › API tokens**.
3. Create a token: give it a name, choose read-only or read and write, and set when it expires. Then
   **copy the `ry_…` secret** — it is shown **once**, at creation. The server only stores its hash;
   you cannot retrieve it again.

Treat this secret like a password (see [Auth model](#auth-model-why-a-pat) below).

### 3. Install and build

Only needed to **run from source** (or to develop). If you install the published package
with `npx -y railyard-mcp@0.3.0`, skip this; npm fetches the packaged `dist/` files for you.

```bash
cd railyard-mcp
npm install
npm run build
```

This compiles `src/` to `dist/`. The entry point is `dist/index.js`.

### 4. Configure the environment

| Variable | Required | Meaning |
| --- | --- | --- |
| `RAILYARD_TOKEN` | **yes** | Your `ry_…` personal access token. |
| `RAILYARD_BASE_URL` | no | Railyard base URL. Defaults to `https://railyard.sh`; override it only for self-hosted or local Railyard. Must be `https://`; plain `http://` is accepted only for this machine (`localhost`, `127.0.0.0/8`, `::1`). |
| `RAILYARD_ORG` | no | Default org (id or slug) for org-scoped tools. |
| `RAILYARD_EXPORT_DIR` | no | The only folder `export_deliverable` writes into; `saveTo` names a folder inside it, and anything outside it is refused. An absolute path; defaults to `~/Downloads/railyard` (or `~/railyard` without a Downloads folder). |

You can smoke-test it from a shell:

```bash
RAILYARD_TOKEN=ry_xxx npm start
# (it waits on stdio for an MCP client; Ctrl-C to exit)
```

---

## Install

Pick your client and paste one config block. For a friendly step-by-step walkthrough
see the standalone [INSTALL.md](./INSTALL.md); the essentials are below.

**Two ways to run it:**

- **Published (recommended):** `npx -y railyard-mcp@0.3.0` downloads and runs that exact
  version on demand — no clone, no build. Keep the `@<version>` pin and change it deliberately
  when you upgrade (`npm view railyard-mcp version` shows the latest); see
  [Verifying a release](#verifying-a-release).
- **From source (works today):** run the built entry point directly with
  `node /absolute/path/to/railyard-mcp/dist/index.js` after `npm install && npm run build`
  in this repo (see [Setup](#setup)). Substitute that `command`/`args` in any snippet below.

The published package uses the **hosted** URL `https://railyard.sh` automatically. For a
self-hosted or local backend, add `RAILYARD_BASE_URL` with your own URL (for example,
`https://railyard.internal.example` or `http://localhost:8080`). The token goes with every
request, so plain `http://` is refused unless the server is on this machine, and the client never
follows a redirect. `RAILYARD_ORG` is optional — add it to pin a default organisation.

### Claude Desktop — one-click bundle (`.mcpb`)

The easiest path, no JSON. Open **Claude Desktop → Settings → Extensions**, then drag in
(or **Install extension**) the packaged `railyard-mcp-<version>.mcpb` bundle and fill in the token.
Leave the optional base URL at its hosted default unless you self-host. The bundle is built
from [`manifest.json`](./manifest.json) and attached to each
[GitHub release](https://github.com/railyard-sh/railyard-mcp/releases) with checksums and a
signed build attestation — see [Verifying a release](#verifying-a-release).

### Claude Desktop — manual config

Add the server under `mcpServers` in `claude_desktop_config.json`:

- macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
- Windows: `%APPDATA%\Claude\claude_desktop_config.json`

```json
{
  "mcpServers": {
    "railyard": {
      "command": "npx",
      "args": ["-y", "railyard-mcp@0.3.0"],
      "env": {
        "RAILYARD_TOKEN": "ry_your_token_here",
        "RAILYARD_ORG": "my-team-slug"
      }
    }
  }
}
```

Restart Claude Desktop after editing. The Railyard tools then appear in the tools menu.

_From source:_ replace the two command lines with
`"command": "node", "args": ["/absolute/path/to/railyard-mcp/dist/index.js"]`.

### Claude Code

Register it in one command:

```bash
claude mcp add railyard \
  --env RAILYARD_TOKEN=ry_your_token_here \
  -- npx -y railyard-mcp@0.3.0
```

Check it with `claude mcp list`. Add `--scope project` to write a shared `.mcp.json`
instead of your user config (keep real tokens out of committed files). From source, swap
the trailing `-- npx -y railyard-mcp@0.3.0` for `-- node /absolute/path/to/railyard-mcp/dist/index.js`.

A project-level `.mcp.json` takes the same shape as the Claude Desktop block above.

### Codex CLI

Need Codex first? Install the Codex CLI:

```bash
curl -fsSL https://chatgpt.com/codex/install.sh | sh
```

Register it in one command:

```bash
codex mcp add railyard \
  --env RAILYARD_TOKEN=ry_your_token_here \
  -- npx -y railyard-mcp@0.3.0
```

Check it with `codex mcp list`. Run `codex mcp --help` to see the rest of the Codex MCP
commands. From source, swap the trailing `-- npx -y railyard-mcp@0.3.0` for
`-- node /absolute/path/to/railyard-mcp/dist/index.js`.

`codex mcp login railyard` is only for MCP servers that advertise OAuth. Railyard currently
uses a PAT, so use `npx -y railyard-mcp@0.3.0 auth` to open Railyard in your browser, then paste
the resulting token into the `RAILYARD_TOKEN` env var above.

### Cursor

Edit `~/.cursor/mcp.json` (global) or `.cursor/mcp.json` (project), then enable
**railyard** under **Settings → MCP**:

```json
{
  "mcpServers": {
    "railyard": {
      "command": "npx",
      "args": ["-y", "railyard-mcp@0.3.0"],
      "env": {
        "RAILYARD_TOKEN": "ry_your_token_here"
      }
    }
  }
}
```

### Any other stdio MCP client

Launch this command with the environment set; the client speaks MCP to it over stdio:

```
command: npx
args:    ["-y", "railyard-mcp@0.3.0"]
env:     RAILYARD_TOKEN=ry_your_token_here
         RAILYARD_ORG=my-team-slug        # optional
```

> Prefer not to commit real tokens. Keep `RAILYARD_TOKEN` in a private/user-scoped config,
> or inject it from your environment rather than checking it into a shared config file.

### Verify

Run the **`whoami`** tool (or ask "who am I on Railyard?"). It returns your Railyard user
id, email and name — confirming the token and URL work. Then try **`list_projects`**.

---

## Auth model — why a PAT

**A personal access token is the right credential for an MCP server; a session cookie is not.**

- **Non-interactive.** An MCP server runs headless. It cannot complete an interactive
  SSO/OAuth or magic-link sign-in to obtain a session cookie, and a copied cookie is a
  short-lived, browser-bound artefact that expires and can't be rotated cleanly. A PAT is a
  long-lived credential minted *for* programmatic use — exactly this case.
- **It's the backend's intended programmatic credential.** Railyard's API accepts
  `Authorization: Bearer ry_…` on every org-scoped route as a first-class alternative to the
  browser session cookie. This server sends that header on every request.
- **Safer blast radius by design.** Railyard deliberately gates *token management* itself
  (creating or revoking PATs) behind an interactive **browser session only** — a PAT cannot
  mint or revoke tokens. So even if this server's token leaked, an attacker could not use it
  to create more tokens or lock you out of revoking it; you revoke it from the browser.

**What the token carries.** A PAT authenticates as **you**, across **all** your organisations,
with your role in each. It expires (after 90 days unless you choose otherwise, and within a year), and
it can be **read-only**, which is enough for every read and export here. It cannot be limited to one
organisation — so:

- **Treat the token like a password.** Don't commit it, log it, or paste it into shared
  configs. This server never writes the token to its logs.
- **Scope it operationally.** Only point this server at orgs you intend it to touch (set
  `RAILYARD_ORG`, and be deliberate with write tools). Remember the token can still reach any
  org you belong to if a tool call names one.
- **Give it only what it needs.** Use a read-only token unless you want the client to change projects.
- **Rotate on suspicion.** If a token may be exposed, revoke it in **User settings › API tokens** and
  mint a new one. Revocation is immediate.

---

## How org access & errors map

- **`X-Org-Id` header.** Project-scoped calls send the resolved org **id** in `X-Org-Id`; the
  org-management routes carry it in the path instead. Either way the backend membership-checks
  it and returns **403** if the token's user isn't a member.
- **Roles.** Reads need any membership. Project writes need **editor** or **owner** — a
  **viewer** gets a 403. Managing the org itself (rename/delete, members, invitations, billing)
  is **owner**-only and happens in the web app.
- **Browser-only actions.** A valid token on an action Railyard keeps to a browser gets **403**
  `session_required`; the tool result says to do it in the web app and that the token is fine.
  A **401** always means the token itself is missing, mistyped, expired or revoked (the server
  sends `WWW-Authenticate: Bearer error="invalid_token"`), so mint a new one.
- **Protected main.** A project whose main branch is protected changes only through a merge request, so a
  save gets **403** `change_request_required` and nothing is changed. This server has no tools for
  branches: make the change on a branch in the web app, or ask a project administrator to allow direct
  edits to main.
- **Organisation access policy.** An organisation's owners can refuse personal access tokens there
  (403 `org_tokens_disabled`) or admit only accounts on their email domains (403
  `org_email_domain_required`). The token keeps working in your other organisations; the tool's
  error says which rule refused it. A read-only token gets 403 `token_read_only` on any write.
- **Billing.** Designing and the raw JSON export are free on every plan, and a lapsed plan never
  makes a design read-only — it falls back to Community rules. On a server with billing on, a
  **402** refuses a paid feature or growth past a plan limit: `plan_required` (for example a
  deliverable on Community) or `plan_limit` (a rack or editor limit). The tool result gives a plain
  message naming the plans that would allow it, and whether a Project Pass would, followed by the
  server's `code` and structured fields as JSON. A server with billing off (every self-hosted
  install) has no plan limits.
- **Errors are readable.** HTTP failures are surfaced as `isError` tool results with a plain
  message, e.g. *"Forbidden (403): not a member of this organisation"*, *"Conflict (409): a
  project with that name already exists"*, *"Authentication failed (401): …"*.
- **Upstream text is bounded.** The server's message and structured fields are relayed with
  control and invisible formatting characters removed and their length capped. A response that is
  not a Railyard JSON error — a proxy's or captive portal's HTML page, say — is summarised by its
  status and never shown.
- **Redirects are errors.** Requests never follow a redirect, so the token cannot be carried to
  another address; point `RAILYARD_BASE_URL` at the server's final `https://` address.

---

## Notes & caveats

- **`update_project` is a revision-safe whole-document save.** The API's save endpoint is a `PUT` of the
  entire project JSON. To make partial edits safe, `update_project` defaults to
  `merge=true`: it fetches the current document and shallow-merges the top-level keys you
  supply (so `{racks:[…]}` replaces only the racks). Pass `merge=false` to replace the whole
  document, in which case you must provide a complete, valid project. `get_project` returns a
  `revision`; pass it to `update_project` when the edit was derived from that read. The update is
  refused with 412 if something else saved first. Omitting it still performs a fresh conditional
  read immediately before saving.
- **Shared catalogues and roles are revision-safe whole-array writes.** `set_org_catalog` and
  `set_org_roles` replace their entire arrays. Read the matching resource first, preserve every
  entry you still need, and pass its returned `revision` to the set tool. A concurrent change is
  refused instead of being overwritten.
- **The price book is changed entry by entry.** `update_org_price_book` applies your change to the
  latest list and saves it on that revision. If someone else saves in between, it reads the list again
  and tries once more, so their change is kept.
- **Live collaboration.** If a project is open in a live collaboration session in the app,
  coordinate with the people editing it. Revision checks prevent a stale MCP save from silently
  overwriting a newer room save, but they cannot decide whose intended change should win.
- **Export output is truncated.** A large text artefact is cut off in the tool reply with an
  explicit marker (the byte count is always reported in full). A binary deliverable (a PDF, or the
  handover pack's ZIP) comes back as base64 only when small; pass `saveTo` to `export_deliverable` to
  write the complete files to a folder inside the export folder (existing files are never
  overwritten). The export folder is `RAILYARD_EXPORT_DIR`, by default `railyard` in your Downloads
  folder; a `saveTo` that resolves outside it, including through `..` or a link, is refused, and file
  names are made safe on Windows too (no `:`, no reserved names such as `CON` or `COM1`).
- **Deliverables need a plan on hosted Railyard.** Every kind but `build-pack-preview` needs the Pro,
  Team or Partner plan, or a Project Pass on that estate, when the server has billing on. They are
  generated from the stored project, so an inline, unsaved `project` can only be exported as `json`
  there — save it first.
  Older servers without the deliverables route still export the DCIM formats through
  `/api/export`.
- **`export_project` never silently drops data.** A placement whose `deviceTypeRef` matches no
  catalogue entry comes back under `unresolved` rather than vanishing; pass
  `placeholders: true` to emit it as a placeholder device type so the row still imports.
- **Schema.** Documents use `schemaVersion: "1"` and the backend rejects unknown top-level
  fields. The current shape includes `containers`, `containerTypes`, `deviceRoles`,
  `reviewDismissals`, cabling and power data. Use the `project` object returned by `get_project`
  rather than the surrounding revision envelope as the update body.

## For operators (publishing)

Releases are built and published by GitHub Actions, never from a laptop. Publishing remains an
explicit operator action: bump the version in `package.json`, `manifest.json`, the server's
`version` in `src/index.ts` and the pinned `railyard-mcp@<version>` in this README and
INSTALL.md (a test keeps them aligned), merge, then publish a GitHub release tagged
`v<version>`. [`.github/workflows/release.yml`](./.github/workflows/release.yml) then:

1. re-runs the tests, coverage, type-check and audit on the tagged source, and checks the tag
   matches `package.json` and `manifest.json`;
2. **npm** — publishes with `npm publish --provenance --access public` through
   [npm trusted publishing](https://docs.npmjs.com/trusted-publishers) (GitHub OIDC, so no npm
   token is stored anywhere), from the `npm` environment;
3. **Claude Desktop bundle** — packs `railyard-mcp-<version>.mcpb` from
   [`manifest.json`](./manifest.json) with runtime dependencies only, writes `SHA256SUMS`, signs a
   build-provenance attestation for it, and attaches both files to the release. The packer,
   `@anthropic-ai/mcpb`, is installed from its own lockfile in [`tools/mcpb`](./tools/mcpb) rather
   than fetched with `npx`.

One-time setup on npmjs.com: under the `railyard-mcp` package's **Settings → Trusted
publishing**, add GitHub Actions with repository `railyard-sh/railyard-mcp`, workflow
`release.yml` and environment `npm`; then set the package to require two-factor authentication
and disallow tokens. Add required reviewers to the `npm` environment in the repository settings
to gate each publish.

`package.json` ships only `dist/`, `manifest.json`, `README.md`, `INSTALL.md`, `LICENSE` and
`npm-shrinkwrap.json` (see its `files`). The lockfile is kept under that name, and published, so an
install of a released version gets exactly the dependency versions that release was tested with.
The `prepare`/`prepublishOnly` scripts rebuild `dist/` so it is always fresh on publish. The public
package name is the unscoped `railyard-mcp`.

### Verifying a release

```bash
# npm: registry signatures and the provenance attestation of the installed version
mkdir railyard-mcp-check && cd railyard-mcp-check
npm init -y >/dev/null && npm install --ignore-scripts railyard-mcp@0.3.0
npm audit signatures

# .mcpb: the checksum and the signed build attestation, from the release's assets
sha256sum -c SHA256SUMS            # macOS: shasum -a 256 -c SHA256SUMS
gh attestation verify railyard-mcp-0.3.0.mcpb --repo railyard-sh/railyard-mcp
```

Versions published before the release workflow (0.2.1 and earlier) carry npm's registry
signature but no provenance attestation, and their bundles have no attestation.

## Development

```bash
npm run build      # compile once
npm run dev        # compile on change (tsc --watch)
npm test           # build and run API-contract tests
npm run test:coverage # enforce at least 80% line coverage (Node 22+)
npm run typecheck  # type-check without emitting
```

Source layout:

- `src/client.ts` — the typed HTTP client. All auth (`Authorization: Bearer`), org
  resolution (`X-Org-Id`), revision preconditions (`ETag` / `If-Match`), and error mapping
  live here, in one place.
- `src/auth.ts` — hosted/self-hosted URL validation plus the explicit cross-platform browser
  helper used by `railyard-mcp auth`.
- `src/deliverables.ts` — the deliverable kinds and the options each takes, the download and the
  export folder, and how a server older than a kind or an option is recognised.
- `src/priceBook.ts` — the organisation price book: applying a change entry by entry, and the one retry.
- `src/instructions.ts` — what the server tells the client at start-up.
- `src/project.ts` — the canonical empty project factory used by `create_project`.
- `src/index.ts` — the MCP server: tool definitions (zod schemas + annotations) and stdio wiring.
