#!/usr/bin/env node
// Railyard MCP server (stdio).
//
// Exposes Railyard's project + organisation API to an MCP client (Claude Desktop, etc.)
// as tools: projects (list/read/create/update/rename), validation and export, organisations with
// their shared libraries and price book, the member and invitation lists, and billing state.
// Authentication is a Railyard personal access token — see README.md.
//
// Not exposed, deliberately: Railyard keeps owner-level and irreversible actions to an interactive
// browser session, and answers a token with 403 session_required, so no tool offers them: deleting
// or moving a project, creating or deleting an organisation, changing members or invitations,
// accepting an invitation, opening billing, managing tokens and deleting the account. The
// OAuth/magic-link routes and the Stripe webhook are not client-callable, and live collaboration is
// a WebSocket protocol, not a request/response tool.
//
// Transport is stdio: stdout is the JSON-RPC channel, so ALL diagnostics go to stderr.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { helpText, resolveBaseUrl, runAuthHelper } from "./auth.js";
import { RailyardApiError, RailyardClient, type ExportFile, type Project } from "./client.js";
import {
  DELIVERABLE_KINDS,
  FORMAT_KINDS,
  explainOlderServer,
  exportDeliverable,
  isUnknownRoute,
  kindsTaking,
  type DeliverableRequest,
} from "./deliverables.js";
import { readPriceBook, updatePriceBook } from "./priceBook.js";
import { minimalProject } from "./project.js";
import { SERVER_INSTRUCTIONS } from "./instructions.js";

// ---- configuration (from the environment) -----------------------------------

let baseUrl: string;
try {
  baseUrl = resolveBaseUrl(process.env.RAILYARD_BASE_URL);
} catch (error) {
  console.error(`railyard-mcp: ${(error as Error).message}.`);
  process.exit(1);
}
const token = process.env.RAILYARD_TOKEN?.trim() || "";
const defaultOrg = process.env.RAILYARD_ORG?.trim() || undefined;

const [mode, ...modeArgs] = process.argv.slice(2);
if (mode === "auth" || mode === "login") {
  try {
    await runAuthHelper(modeArgs, { baseUrl, defaultOrg });
  } catch (error) {
    console.error(`railyard-mcp: ${(error as Error).message}.`);
    process.exit(1);
  }
  process.exit(0);
}
if (mode === "--help" || mode === "-h" || mode === "help") {
  console.log(helpText());
  process.exit(0);
}

if (!token) {
  console.error(
    "railyard-mcp: RAILYARD_TOKEN is not set. Mint a personal access token in Railyard " +
      "(User settings › API tokens) and set RAILYARD_TOKEN to the ry_… secret. " +
      "Run `npx -y railyard-mcp auth` to open Railyard in your browser.",
  );
  process.exit(1);
}
if (!token.startsWith("ry_")) {
  // Not fatal — but the server only accepts ry_-prefixed tokens, so warn early.
  console.error('railyard-mcp: warning — RAILYARD_TOKEN does not start with "ry_"; Railyard will reject it.');
}
const client = new RailyardClient({ baseUrl, token, defaultOrg });

// ---- tool result helpers ----------------------------------------------------

type ToolResult = {
  content: { type: "text"; text: string }[];
  isError?: boolean;
};

function ok(data: unknown): ToolResult {
  const text = typeof data === "string" ? data : JSON.stringify(data, null, 2);
  return { content: [{ type: "text", text }] };
}

function fail(message: string): ToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

/**
 * Run a tool body, converting any thrown error into a readable isError result. When the server
 * gave a machine-readable code, it and the error's structured fields follow the message as JSON,
 * so the model can act on them (a 402's requiredPlans and projectPass, a limit and its count).
 */
async function guard(fn: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof RailyardApiError) {
      if (!e.code) return fail(e.message);
      return fail(`${e.message}\n${JSON.stringify({ status: e.status, code: e.code, ...(e.details ?? {}) })}`);
    }
    return fail(`Unexpected error: ${(e as Error).message}`);
  }
}

// ---- shared schema fragments ------------------------------------------------

const orgArg = z
  .string()
  .optional()
  .describe(
    "Organisation to target: an org id (org_…), slug, or name. " +
      "Defaults to RAILYARD_ORG, or to your first (personal) org if that is unset. " +
      "Use list_orgs to see the options.",
  );

const revisionArg = z
  .string()
  .regex(/^"\d+"$/)
  .describe('The quoted numeric ETag returned by the matching read tool, for example "7".');

/**
 * Resolve the document a validate/export call should operate on: either a stored project named
 * by `ref` (fetched), or an inline `project` document passed straight through — which lets a
 * caller check a draft it has not saved.
 */
async function documentFor(
  ref: string | undefined,
  inline: Record<string, unknown> | undefined,
  org?: string,
): Promise<Project> {
  if (inline) return inline as Project;
  if (!ref) {
    throw new RailyardApiError(400, "Pass either `ref` (a saved project's id or slug) or `project` (an inline document).");
  }
  return client.getProject(ref, org);
}

/**
 * Render an exported file for the model. Every current target emits text (CSV, YAML, JSON), so the
 * base64 payload is decoded; a large artefact is truncated with an explicit marker rather than
 * flooding the conversation — `download` the format from the app for the untruncated file.
 */
const MAX_FILE_CHARS = 60_000;

function renderExportFile(f: ExportFile): { name: string; mime: string; bytes: number; content: string; truncated?: true } {
  const raw = Buffer.from(f.contentBase64, "base64");
  const text = raw.toString("utf8");
  if (text.length <= MAX_FILE_CHARS) {
    return { name: f.name, mime: f.mime, bytes: raw.byteLength, content: text };
  }
  return {
    name: f.name,
    mime: f.mime,
    bytes: raw.byteLength,
    content: `${text.slice(0, MAX_FILE_CHARS)}\n… truncated (${raw.byteLength} bytes total) …`,
    truncated: true,
  };
}

// ---- server -----------------------------------------------------------------

const server = new McpServer(
  { name: "railyard-mcp", version: "0.3.0" },
  { capabilities: { tools: {} }, instructions: SERVER_INSTRUCTIONS },
);

// ---- read tools -------------------------------------------------------------

server.registerTool(
  "whoami",
  {
    title: "Who am I",
    description:
      "Return the Railyard user the configured personal access token authenticates as " +
      "(id, email, name). Use this to confirm the token works and which account it belongs to.",
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  },
  () => guard(async () => ok(await client.me())),
);

server.registerTool(
  "list_orgs",
  {
    title: "List organisations",
    description:
      "List the organisations the token's user belongs to, with each org's id, slug, role " +
      "(viewer/editor/owner), plan and billing status. The id or slug is what you pass as the " +
      "`org` argument to other tools.",
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  },
  () => guard(async () => ok(await client.listOrgs())),
);

server.registerTool(
  "list_projects",
  {
    title: "List projects",
    description:
      "List projects in an organisation (id, name, slug, last-updated time). " +
      "Omit `org` to use the default organisation.",
    inputSchema: { org: orgArg },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  },
  ({ org }) => guard(async () => ok(await client.listProjects(org))),
);

server.registerTool(
  "get_project",
  {
    title: "Get project",
    description:
      "Fetch a project's full JSON document and revision ETag, addressed by id or URL slug. " +
      "The project contains the complete estate model, including the flexible container hierarchy, " +
      "racks and placements, device roles, review dismissals, cabling and power. Pass `revision` to " +
      "update_project when applying work derived from this response so concurrent changes are not overwritten.",
    inputSchema: {
      ref: z.string().min(1).describe("The project's id (prj_…) or its URL slug."),
      org: orgArg,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  },
  ({ ref, org }) =>
    guard(async () => {
      const current = await client.getProjectWithRevision(ref, org);
      return ok({ project: current.value, revision: current.etag });
    }),
);

server.registerTool(
  "check_project_name",
  {
    title: "Check project name availability",
    description:
      "Check whether a project name is free in an organisation (and see the URL slug it would " +
      "get). Optionally `exclude` a project id so a rename that keeps its own name reads as available.",
    inputSchema: {
      name: z.string().min(1).describe("The candidate project name."),
      exclude: z.string().optional().describe("A project id to ignore in the collision check (for renames)."),
      org: orgArg,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  },
  ({ name, exclude, org }) => guard(async () => ok(await client.checkName(name, org, exclude))),
);

server.registerTool(
  "server_info",
  {
    title: "Server info",
    description:
      "Report the Railyard server's health and capabilities: its mode (hosted or local), the project " +
      "schemaVersion it understands, whether persistence (a database) and authentication are enabled, " +
      "and whether Stripe billing, project workflows (branches and merge requests) and the hosted MCP " +
      "connector are on, with its status page and the operator's notice when it has them. It does not " +
      "give the server's release. Useful to confirm the server is reachable and which features exist.",
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  },
  () => guard(async () => ok(await client.health())),
);

// ---- validation & export ----------------------------------------------------
// Both operate on a document: `ref` fetches a saved project, or `project` passes an unsaved
// draft straight through. Neither changes anything stored.

server.registerTool(
  "list_export_formats",
  {
    title: "List export formats",
    description:
      "List the export targets this Railyard build supports — each format's id (what export_project " +
      "takes), a one-line description, and the file extension it produces. json (the raw Project " +
      "JSON) is free on every plan; netbox-csv, nautobot-csv and designbuilder-yaml are deliverables " +
      "on a server with billing on (see export_deliverable).",
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  },
  () => guard(async () => ok(await client.formats())),
);

server.registerTool(
  "validate_project",
  {
    title: "Validate project",
    description:
      "Run the current Railyard server-side soft validation over a project: rack placement/site " +
      "findings and power-model problems. Structurally invalid documents, including malformed " +
      "hierarchy or cabling references, are rejected before this report. Each raw problem carries a " +
      "severity, stable code, message and relevant rack or placement ids. Nothing is saved; the " +
      "interactive app may group or dismiss eligible review findings separately.",
    inputSchema: {
      ref: z.string().optional().describe("A saved project's id (prj_…) or slug to validate."),
      project: z
        .record(z.string(), z.unknown())
        .optional()
        .describe("An inline project document to validate instead of a saved one (e.g. a draft before saving)."),
      org: orgArg,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  },
  ({ ref, project, org }) =>
    guard(async () => {
      const doc = await documentFor(ref, project, org);
      const res = await client.validate(doc);
      const problems = res.problems ?? [];
      const errors = problems.filter((p) => p.severity === "error").length;
      return ok({
        project: doc.name ?? doc.id,
        summary: problems.length
          ? `${problems.length} problem(s): ${errors} error(s), ${problems.length - errors} warning(s).`
          : "No problems found.",
        problems,
      });
    }),
);

server.registerTool(
  "export_project",
  {
    title: "Export project",
    description:
      "Export a project into a downstream format (see list_export_formats for the ids — e.g. " +
      "nautobot-csv, netbox-csv, designbuilder-yaml, json) and return the generated files' " +
      "content, plus any unresolved placements and warnings where the server reports them. json is " +
      "the raw Project JSON: free on every plan, for a saved project or an inline document. The " +
      "NetBox, Nautobot and Design Builder formats are deliverables: for a saved project (`ref`) " +
      "they are generated from the stored document and need a plan or Project Pass that includes " +
      "deliverables when the server has billing on (402 plan_required otherwise, naming the plans " +
      "that would). An inline `project` (not saved) can only be exported as json when the server " +
      "has billing on; save it and pass `ref` instead. A placement whose deviceTypeRef matches no " +
      "catalogue entry is REPORTED, never silently dropped: set placeholders=true to emit it as a " +
      "placeholder device type so the row still imports. Large files are truncated in the reply — " +
      "the app's download gives the complete artefact.",
    inputSchema: {
      format: z.string().min(1).describe("Export format id, e.g. \"nautobot-csv\". Use list_export_formats to see them."),
      ref: z.string().optional().describe("A saved project's id (prj_…) or slug to export."),
      project: z
        .record(z.string(), z.unknown())
        .optional()
        .describe("An inline project document to export instead of a saved one."),
      placeholders: z
        .boolean()
        .optional()
        .describe("Emit placements with no matching device type as placeholders (default false: they are skipped, but still reported)."),
      fallbackLocation: z
        .string()
        .optional()
        .describe("Location name given to racks with no resolvable site (default \"Railyard-Unassigned\")."),
      org: orgArg,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  },
  ({ format, ref, project, placeholders, fallbackLocation, org }) =>
    guard(async () => {
      const kind = FORMAT_KINDS[format];
      if (kind && ref && !project) {
        const req: DeliverableRequest = { ref, kind, org, options: { placeholders, fallbackLocation } };
        try {
          return ok({ format, ...(await exportDeliverable(client, req)) });
        } catch (e) {
          // A server that predates the deliverables route still exports through /api/export.
          if (!isUnknownRoute(e)) throw explainOlderServer(e, req);
        }
      }
      const doc = await documentFor(ref, project, org);
      const res = await client.exportProject(doc, format, { placeholders, fallbackLocation });
      return ok({
        format: res.format,
        summary: res.summary,
        warnings: res.warnings,
        unresolved: res.unresolved,
        files: res.files.map(renderExportFile),
      });
    }),
);

server.registerTool(
  "export_deliverable",
  {
    title: "Export a deliverable",
    description:
      "Generate a deliverable from a saved project's stored document: main, a merge request's draft " +
      "(changeRequestId) or a saved version (versionId). Kinds:\n" +
      "- For site: build-pack (PDF), build-pack-preview (one rack, watermarked; needs rackId), " +
      "cable-schedule, cable-labels, optics, optics-schedule, power-schedule, power-cords, " +
      "handover-pack (a ZIP of the build pack, schedules, labels, power report, bill of materials and " +
      "project JSON for one scope), " +
      "as-built (what the build crews recorded; main only).\n" +
      "- For buying and quoting: bill-of-materials, bom-by-pod (a pricing sheet, one row per part per " +
      "pod), quantities (per pod and row, for labour pricing), proposal-pack (the client's PDF: it " +
      "shows selling prices, never a cost or the margin), power-report.\n" +
      "- For a merge request (needs changeRequestId): implementation-pack (PDF), implementation-steps.\n" +
      "- network-overview (PDF; needs overviewId).\n" +
      "- For a DCIM: netbox, nautobot, designbuilder (import bundles), netbox-sync, nautobot-sync (the " +
      "same objects as one JSON document, for the NetBox plugin and railyard-sync).\n" +
      "An option a kind does not take is refused. On a server with billing on, deliverables need the " +
      "Pro, Team or Partner plan, or a Project Pass on that estate, and the estate must be within its " +
      "plan's rack limit; otherwise Railyard answers 402 (plan_required or plan_limit) naming the plans " +
      "that would allow it — nothing is changed and the design stays editable. build-pack-preview is " +
      "available on every plan. A server older than a kind or an option is reported as such, and " +
      "nothing is returned in its place. Text files are returned inline (truncated when large); a " +
      "binary file (a PDF or the handover pack) is returned as base64 when small, or pass saveTo to write " +
      "every file to a folder inside the user's export folder (RAILYARD_EXPORT_DIR; by default a railyard " +
      "folder in their Downloads) and get the paths back. A saveTo outside the export folder is refused. " +
      "The raw Project JSON is not a deliverable: use export_project with format json.",
    inputSchema: {
      kind: z.enum(DELIVERABLE_KINDS).describe("Which deliverable to generate."),
      ref: z.string().min(1).describe("A saved project's id (prj_…), slug or name."),
      changeRequestId: z
        .string()
        .optional()
        .describe("Generate from this merge request's draft instead of main. Required by implementation-pack and implementation-steps."),
      versionId: z
        .string()
        .optional()
        .describe("Generate from this saved version (a commit, such as one named \"Approved for build\") instead of main. Not with changeRequestId."),
      rackIds: z
        .array(z.string().min(1))
        .min(1)
        .optional()
        .describe(
          `Cover only these racks, by id. Taken by ${kindsTaking("rackIds").join(", ")}. bill-of-materials, ` +
            "bom-by-pod, quantities, power-report and proposal-pack then cover that part of the estate: its racks, " +
            "and the cables and power connections with an end in them; the bill then deducts no stock. Omit it for the whole estate.",
        ),
      scope: z
        .string()
        .min(1)
        .optional()
        .describe(
          `Cover one space and every rack inside it: the id of a row, data centre, site or other container. Taken by ${kindsTaking("scope").join(", ")}. ` +
            "For another kind, pass rackIds with the racks of that space. Not with rackIds.",
        ),
      rackId: z.string().optional().describe("build-pack-preview: the rack to preview."),
      overviewId: z.string().optional().describe("network-overview: the id of the overview to print, from the project's `overviews`."),
      runningCost: z
        .boolean()
        .optional()
        .describe(
          `${kindsTaking("runningCost").join(", ")}: add the running cost estimate, each rack's yearly energy and electricity cost ` +
            "at the project's tariff and PUE, or its space's own.",
        ),
      includeOwned: z
        .boolean()
        .optional()
        .describe(
          "proposal-pack: price everything the design needs. By default a whole-estate proposal prices only what is " +
            "left to buy, with what is owned or on order taken off; with rackIds nothing is taken off either way.",
        ),
      netboxVersion: z.string().optional().describe(`${kindsTaking("netboxVersion").join(", ")}: the NetBox release to target, e.g. "4.2".`),
      placeholders: z
        .boolean()
        .optional()
        .describe(`${kindsTaking("placeholders").join(", ")}: emit placements with no matching device type as placeholders.`),
      fallbackLocation: z
        .string()
        .optional()
        .describe(`${kindsTaking("fallbackLocation").join(", ")}: location name for racks with no resolvable site.`),
      saveTo: z
        .string()
        .optional()
        .describe(
          "A folder to write the files into, relative to the export folder (for example \"estate-a\"; " +
            "\".\" is the export folder itself). It is created if missing, existing files are never " +
            "overwritten, and a path outside the export folder is refused.",
        ),
      org: orgArg,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  ({ kind, ref, org, changeRequestId, versionId, scope, saveTo, ...options }) =>
    guard(async () => {
      const req: DeliverableRequest = {
        ref, kind, org, changeRequestId, versionId,
        options: { ...options, ...(scope ? { scope: { kind: "container", id: scope } } : {}) },
      };
      try {
        return ok(await exportDeliverable(client, req, saveTo));
      } catch (e) {
        throw explainOlderServer(e, req);
      }
    }),
);

// ---- write tools ------------------------------------------------------------

server.registerTool(
  "create_project",
  {
    title: "Create project",
    description:
      "Create a new, empty project with the given name and save it to the organisation. " +
      "Returns the new project's id and URL slug. Fails with a conflict if the name is already " +
      "taken in the org. (Write: requires the token user to have an editor/owner role in the org.)",
    inputSchema: {
      name: z.string().min(1).describe("Name for the new project."),
      org: orgArg,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  ({ name, org }) =>
    guard(async () => {
      const project = minimalProject(name);
      const saved = await client.saveProject(project, org);
      return ok({ created: saved, id: saved.id, slug: saved.slug });
    }),
);

server.registerTool(
  "update_project",
  {
    title: "Update / overwrite project (DESTRUCTIVE)",
    description:
      "Save changes to an existing project via a full-document PUT. DESTRUCTIVE: the saved " +
      "document REPLACES the stored one. By default (merge=true) the given `project` fields are " +
      "shallow-merged over the current document (only the top-level keys you supply are replaced, " +
      "e.g. pass just {racks:[…]} to swap the racks) — recommended. With merge=false, `project` is " +
      "taken as the entire new document and must be a complete, valid project. The project's real id " +
      "is always preserved. Concurrent browser or MCP saves are guarded by revision checks: a stale " +
      "update is refused instead of overwriting newer work. A project whose main branch is protected " +
      "refuses a direct save (403 change_request_required).\n" +
      "Prices and orders are part of the document. A merge replaces each top-level key whole, so send " +
      "the complete `bom`, `stock` or `containers` from get_project with your change made in it, or the " +
      "other prices, orders and spaces are lost.\n" +
      "- A price: `bom` maps a line key to {unitCostGbp, owned, spares}, for example " +
      "{\"device:<deviceTypeRef>\": {\"unitCostGbp\": 24500}}. Other keys: rack:<rackTypeKey>, " +
      "cable:<kind>|<media>|<order length in metres>, part:<part key>|<side>, cord:<cord>|<metres>. Despite " +
      "its name, unitCostGbp is in `bomCurrency`, excluding tax.\n" +
      "- The currency: `bomCurrency`, an ISO 4217 code (GBP when absent). Changing it relabels the costs; " +
      "nothing is converted.\n" +
      "- The margin: `bomMarginPct`, 0 to 90, as a percentage of the selling price (20 sells a part that " +
      "costs 100 at 125). Spares by rule: `bomSpareRules`.\n" +
      "- Electricity: `tariffGbpPerKwh` in `tariffCurrency`, or a space's own `energy` {pue, tariffPerKwh, " +
      "tariffCurrency} in `containers`.\n" +
      "- An order: a `stock` item {id (new and unique), deviceTypeRef, quantity, status: \"ordered\", supplier, " +
      "orderRef, expectedAt: \"YYYY-MM-DD\"}. The bill of materials counts it as on order; set status to " +
      "\"in-store\" when it arrives.",
    inputSchema: {
      id: z.string().min(1).describe("The project's id (prj_…) or slug identifying which project to update."),
      project: z
        .record(z.string(), z.unknown())
        .describe(
          "Project fields. With merge=true, a partial set of top-level keys to overwrite " +
            "(e.g. {name, racks, catalogue}). With merge=false, the complete project document.",
        ),
      merge: z
        .boolean()
        .optional()
        .default(true)
        .describe("true (default): shallow-merge over the current doc. false: replace the whole document."),
      revision: revisionArg
        .optional()
        .describe(
          "Revision returned by get_project. When present, the update is refused if the project changed " +
            "since that read. When omitted, update_project safely reads the latest revision immediately before saving.",
        ),
      org: orgArg,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  ({ id, project, merge, revision, org }) =>
    guard(async () => {
      const doMerge = merge ?? true;
      const saved = await client.updateProject(id, project, doMerge, org, revision);
      return ok({ updated: saved.value, revision: saved.etag, merged: doMerge });
    }),
);

server.registerTool(
  "rename_project",
  {
    title: "Rename project",
    description:
      "Rename a project. Updates both its display name and its URL slug together, after checking " +
      "the new name is unique in the org. Returns the new slug. (Write: editor/owner role required.)",
    inputSchema: {
      id: z.string().min(1).describe("The project's id (prj_…)."),
      name: z.string().min(1).describe("The new project name."),
      org: orgArg,
    },
    // Destructive: it overwrites the name and the URL slug, so links to the old slug stop working.
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  },
  ({ id, name, org }) => guard(async () => ok(await client.renameProject(id, name, org))),
);

// ---- organisations ----------------------------------------------------------

server.registerTool(
  "get_org_catalog",
  {
    title: "Get shared device-type library",
    description:
      "Read an organisation's shared device-type library — the catalogue of device types available " +
      "to every project in the org, separate from each project's own `catalogue`. Returns the complete " +
      "`catalogue` plus its `revision`; pass that revision to set_org_catalog. Any member may read it.",
    inputSchema: { org: orgArg },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  },
  ({ org }) =>
    guard(async () => {
      const current = await client.getOrgCatalogWithRevision(org);
      return ok({ catalogue: current.value, revision: current.etag });
    }),
);

server.registerTool(
  "set_org_catalog",
  {
    title: "Replace shared device-type library (DESTRUCTIVE)",
    description:
      "Replace an organisation's shared device-type library with the given array. DESTRUCTIVE: this " +
      "is a whole-library write, not a merge — types absent from `catalogue` are removed. Read the " +
      "current library with get_org_catalog and send it back with your additions plus its `revision`. " +
      "The write fails rather than overwriting a concurrent change. Requires an editor/owner role.",
    inputSchema: {
      catalogue: z.array(z.unknown()).describe("The complete new library: a JSON array of device types, in the shape get_org_catalog returns."),
      revision: revisionArg,
      org: orgArg,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  },
  ({ catalogue, revision, org }) =>
    guard(async () => {
      const saved = await client.setOrgCatalog(catalogue, revision, org);
      return ok({ saved: catalogue.length, revision: saved.etag });
    }),
);

server.registerTool(
  "get_org_roles",
  {
    title: "Get shared device roles",
    description:
      "Read an organisation's shared device-role vocabulary. Returns the complete `roles` array and " +
      "its `revision`; pass that revision to set_org_roles. Project-level deviceRoles are layered on top.",
    inputSchema: { org: orgArg },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  },
  ({ org }) =>
    guard(async () => {
      const current = await client.getOrgRolesWithRevision(org);
      return ok({ roles: current.value, revision: current.etag });
    }),
);

server.registerTool(
  "set_org_roles",
  {
    title: "Replace shared device roles (DESTRUCTIVE)",
    description:
      "Replace an organisation's shared device-role vocabulary. This is a whole-array write: read it " +
      "with get_org_roles, preserve the entries you still need, and pass back that response's revision. " +
      "The write fails rather than overwriting a concurrent change. Requires an editor/owner role.",
    inputSchema: {
      roles: z.array(z.string().trim().min(1)).describe("The complete new shared device-role vocabulary."),
      revision: revisionArg,
      org: orgArg,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  },
  ({ roles, revision, org }) =>
    guard(async () => {
      const saved = await client.setOrgRoles(roles, revision, org);
      return ok({ saved: roles.length, revision: saved.etag });
    }),
);

const priceBookPart = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .describe("The part as a supplier's price list names it: a part number, else the item's text in the bill of materials. Matched ignoring case.");

const currencyArg = z
  .string()
  .regex(/^[A-Z]{3}$/)
  .describe("An ISO 4217 code such as GBP, USD or EUR. A part bought in two currencies is two entries.");

/** More entries than this are left out of one reply, and the reply says so. */
const MAX_PRICE_BOOK_ENTRIES_SHOWN = 500;

server.registerTool(
  "get_org_price_book",
  {
    title: "Get the organisation's price book",
    description:
      "Read what an organisation pays for each part: `entries` of {part, unitCost, currency, description}, " +
      "each unit cost excluding tax in its own currency. Any member may read it. Pass `search` or " +
      "`currency` to narrow a long list; `total` is how many entries the price book holds and `matching` how " +
      "many fit, and a reply that leaves some out says so. A project keeps its own unit costs: to use a " +
      "price here in one, put it in that project's `bom` with update_project.",
    inputSchema: {
      search: z.string().optional().describe("Only entries whose part or description contains this text, ignoring case."),
      currency: currencyArg.optional(),
      org: orgArg,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  },
  ({ search, currency, org }) =>
    guard(async () => {
      const { value, etag } = await readPriceBook(client, org);
      const text = search?.trim().toLowerCase() ?? "";
      const matching = value.filter(
        (entry) =>
          (!currency || entry.currency === currency) &&
          (!text || `${entry.part}\n${entry.description ?? ""}`.toLowerCase().includes(text)),
      );
      const entries = matching.slice(0, MAX_PRICE_BOOK_ENTRIES_SHOWN);
      return ok({
        total: value.length,
        matching: matching.length,
        ...(entries.length < matching.length
          ? { truncated: `Only the first ${entries.length} of ${matching.length} entries are shown; pass search or currency to narrow them.` }
          : {}),
        revision: etag,
        entries,
      });
    }),
);

server.registerTool(
  "update_org_price_book",
  {
    title: "Add, update or remove prices in the organisation's price book",
    description:
      "Add prices to an organisation's price book, or update the ones already there, by part and " +
      "currency. Entries you do not name stay as they are, and one is removed only when you list it in " +
      "`remove`: do that only when the user asks for it. The change is made to the latest list and saved on its " +
      "revision, once more if someone else saved in between. Returns which entries were added, updated, " +
      "unchanged or removed. Requires an editor/owner role. It changes no project: a project holds its " +
      "own unit costs (see update_project).",
    inputSchema: {
      entries: z
        .array(
          z.object({
            part: priceBookPart,
            unitCost: z.number().min(0).max(1_000_000_000).describe("What one unit costs, excluding tax, in `currency`."),
            currency: currencyArg,
            description: z.string().max(256).optional().describe("What the part is, for people reading the list. Left as it is when omitted."),
          }),
        )
        .optional()
        .describe("The prices to add or update."),
      remove: z
        .array(z.object({ part: priceBookPart, currency: currencyArg }))
        .optional()
        .describe("Entries to take out of the price book. Only when the user asks for it."),
      org: orgArg,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  },
  ({ entries, remove, org }) =>
    guard(async () => {
      if (!entries?.length && !remove?.length) {
        throw new RailyardApiError(400, "Nothing to do: pass entries to add or update, or remove.");
      }
      return ok(await updatePriceBook(client, { entries, remove }, org));
    }),
);

// ---- members & invitations --------------------------------------------------

server.registerTool(
  "list_members",
  {
    title: "List organisation members",
    description:
      "List an organisation's members — user id, email, name, role (viewer/editor/owner) and when " +
      "they joined. Any member may read the roster. Changing a role or removing a member is done by " +
      "an owner in the Railyard web app; an access token can't.",
    inputSchema: { org: orgArg },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  },
  ({ org }) => guard(async () => ok(await client.members(org))),
);

server.registerTool(
  "list_invites",
  {
    title: "List pending invitations",
    description:
      "List an organisation's pending invitations (email, role, when sent). Requires the OWNER role, " +
      "since the list holds the addresses of people who are not members yet.",
    inputSchema: { org: orgArg },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  },
  ({ org }) => guard(async () => ok(await client.invites(org))),
);

server.registerTool(
  "list_my_invites",
  {
    title: "List my pending invitations",
    description:
      "List invitations addressed to the token user's own email — organisations they have been " +
      "invited to but not yet joined. The user accepts or declines one in the Railyard web app; an " +
      "access token can't.",
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  },
  () => guard(async () => ok(await client.myInvites())),
);

// ---- billing ----------------------------------------------------------------

server.registerTool(
  "get_billing",
  {
    title: "Get billing state",
    description:
      "Read an organisation's plan and billing state: plan (community/pro/team/partner/enterprise), " +
      "status (trialing/active/past_due/canceled), seat count, trial end, current period end, whether " +
      "the paid subscription is current (`entitled`), what the organisation may do now " +
      "(`entitlements`: rack limit per estate, editors, deliverables, branches, merge requests, live " +
      "collaboration), the plans an owner can buy here (`checkoutPlans`), whether the caller may " +
      "manage billing, and whether this server has Stripe self-serve configured at all. A lapsed plan " +
      "never makes designs read-only: it falls back to Community rules and only paid features stop. " +
      "Any member may read it.",
    inputSchema: { org: orgArg },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  },
  ({ org }) => guard(async () => ok(await client.billing(org))),
);

// ---- boot -------------------------------------------------------------------

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`railyard-mcp: connected over stdio → ${baseUrl}${defaultOrg ? ` (default org: ${defaultOrg})` : ""}`);
}

main().catch((e) => {
  console.error("railyard-mcp: fatal:", (e as Error).message);
  process.exit(1);
});
