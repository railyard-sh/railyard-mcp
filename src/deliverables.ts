// Deliverables: the paid outputs Railyard generates from a STORED project — the build pack and the
// other PDFs (proposal pack, implementation pack, network overview), the handover pack (a ZIP), the
// schedules, labels, power report and bill of materials (CSV), and the NetBox and Nautobot
// bulk-import bundles and sync documents (Design Builder YAML counts as Nautobot).
//
// They come from POST /api/projects/{id}/deliverables/{kind} with the org in X-Org-Id. On a server
// with billing on, that answers 402 plan_required / plan_limit when the plan (or a Project Pass on
// the estate) does not include them; with billing off every deliverable is available. The raw
// Project JSON is not a deliverable: it stays on POST /api/export and is free everywhere.
//
// The response body is the file itself: a single file, or a zip for a multi-file bundle. Older
// servers answered the DCIM formats as JSON from /api/export, so a JSON body in that shape is read
// too, and isUnknownRoute() lets export_project fall back to /api/export on a server that predates
// the deliverables route.
//
// The server ignores an option a kind does not use, and a server older than an option or a kind
// refuses it in its own ways. Neither may end in a file that is not what was asked for: an option a
// kind does not take is refused here (KIND_OPTIONS), and a server that is too old is named as the
// reason (requireRackChoice, explainOlderServer).

import { existsSync } from "node:fs";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { inflateRawSync } from "node:zlib";

import {
  olderServerError,
  parseServerError,
  RailyardApiError,
  sanitiseText,
  unknownField,
  type DownloadedFile,
  type ExportResult,
  type RailyardClient,
  type Unresolved,
} from "./client.js";

/** Options sent as the request body's `options`; only the ones given are sent. */
export interface DeliverableOptions {
  /** Cover only these racks (for the costed kinds, the part of the estate they make). */
  rackIds?: string[];
  /** Cover one space (a row, a data centre, a site…) and every rack inside it. */
  scope?: { kind: "container"; id: string };
  /** build-pack-preview: the rack to preview. */
  rackId?: string;
  /** network-overview: the overview to print. */
  overviewId?: string;
  /** Add the running cost estimate (energy and electricity). */
  runningCost?: boolean;
  /** proposal-pack: price everything the design needs, with nothing owned or on order deducted. */
  includeOwned?: boolean;
  /** The NetBox release to target, e.g. "4.2". */
  netboxVersion?: string;
  /** DCIM kinds: emit unresolved placements as placeholder device types. */
  placeholders?: boolean;
  /** DCIM kinds: location name for racks with no resolvable site. */
  fallbackLocation?: string;
}

type OptionName = keyof DeliverableOptions;

const BUNDLE: readonly OptionName[] = ["placeholders", "fallbackLocation"];

/** Every kind POST /api/projects/{id}/deliverables/{kind} generates, and the options each one uses. */
export const KIND_OPTIONS = {
  "build-pack": ["rackIds", "scope", "runningCost"],
  "build-pack-preview": ["rackId", "runningCost"],
  "handover-pack": ["rackIds", "scope"],
  "proposal-pack": ["rackIds", "runningCost", "includeOwned"],
  "cable-schedule": ["rackIds"],
  "cable-labels": ["rackIds"],
  optics: ["rackIds"],
  "optics-schedule": ["rackIds"],
  "power-schedule": ["rackIds"],
  "power-cords": ["rackIds"],
  "power-report": ["rackIds"],
  "bill-of-materials": ["rackIds"],
  "bom-by-pod": ["rackIds"],
  quantities: ["rackIds"],
  "as-built": ["rackIds"],
  "implementation-pack": [],
  "implementation-steps": [],
  "network-overview": ["overviewId"],
  netbox: [...BUNDLE, "netboxVersion"],
  nautobot: BUNDLE,
  designbuilder: BUNDLE,
  "netbox-sync": ["rackIds", "scope", ...BUNDLE, "netboxVersion"],
  "nautobot-sync": ["rackIds", "scope", ...BUNDLE],
} as const satisfies Record<string, readonly OptionName[]>;

export type DeliverableKind = keyof typeof KIND_OPTIONS;

export const DELIVERABLE_KINDS = Object.keys(KIND_OPTIONS) as [DeliverableKind, ...DeliverableKind[]];

/** The kinds that take an option, in the order above. */
export function kindsTaking(option: OptionName): DeliverableKind[] {
  return DELIVERABLE_KINDS.filter((kind) => (KIND_OPTIONS[kind] as readonly OptionName[]).includes(option));
}

/**
 * The kinds that existed before they could cover chosen racks. A server from that time ignores
 * `rackIds` for them and answers with the whole estate.
 */
const RACK_CHOICE_CAME_LATER: ReadonlySet<DeliverableKind> = new Set([
  "power-report", "bill-of-materials", "bom-by-pod", "quantities", "proposal-pack", "netbox-sync", "nautobot-sync",
]);

/** The kinds whose ZIP is the deliverable itself, not a wrapper: its manifest gives each file's path and hash. */
const KEPT_ZIPPED: ReadonlySet<DeliverableKind> = new Set(["handover-pack"]);

/** export_project format ids that are deliverables, and the deliverable kind each maps to. */
export const FORMAT_KINDS: Readonly<Record<string, DeliverableKind>> = {
  "netbox-csv": "netbox",
  "nautobot-csv": "nautobot",
  "designbuilder-yaml": "designbuilder",
};

export interface DeliverableRequest {
  /** A saved project's id, slug or name. */
  ref: string;
  kind: DeliverableKind;
  org?: string;
  /** Generate from this merge request's draft instead of main. */
  changeRequestId?: string;
  /** Generate from this saved version (a commit) instead of main. */
  versionId?: string;
  options?: DeliverableOptions;
}

/** One file of a deliverable, as the tool reports it. */
export interface RenderedFile {
  name: string;
  mime: string;
  bytes: number;
  /** Decoded text, for text formats (CSV, YAML, JSON, Markdown…). */
  content?: string;
  /** Base64, for a small binary file (a PDF or a handover pack) when no saveTo directory was given. */
  contentBase64?: string;
  /** Where the file was written, when a saveTo directory was given. */
  path?: string;
  truncated?: true;
  note?: string;
}

export interface DeliverableResult {
  kind: DeliverableKind;
  /** Present when the server answered with an export report rather than a bare file. */
  summary?: string;
  warnings?: string[];
  unresolved?: Unresolved[];
  files: RenderedFile[];
}

interface RawFile {
  name: string;
  mime: string;
  bytes: Buffer;
}

/** Text is decoded into the reply up to this many characters, then truncated with a marker. */
const MAX_TEXT_CHARS = 60_000;
/** A binary file up to this size is returned as base64; a larger one needs saveTo. */
const MAX_INLINE_BINARY_BYTES = 256 * 1024;

const MIME_BY_EXT: Record<string, string> = {
  ".csv": "text/csv",
  ".json": "application/json",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".md": "text/markdown",
  ".txt": "text/plain",
  ".svg": "image/svg+xml",
  ".xml": "application/xml",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
};

function mimeFor(name: string): string {
  return MIME_BY_EXT[extname(name).toLowerCase()] ?? "application/octet-stream";
}

function isText(mime: string): boolean {
  return (
    mime.startsWith("text/") ||
    ["application/json", "application/yaml", "application/x-yaml", "application/xml", "image/svg+xml"].includes(mime)
  );
}

/**
 * A saved project's id for the deliverables route: a slug or name is matched against the org's
 * project list; anything unmatched is passed through so the server answers for it.
 */
async function projectId(client: RailyardClient, ref: string, org?: string): Promise<string> {
  const projects = await client.listProjects(org);
  const match =
    projects.find((p) => p.id === ref) ?? projects.find((p) => p.slug === ref) ?? projects.find((p) => p.name === ref);
  return match?.id ?? ref;
}

/** The options given, without the ones left at their default. */
function givenOptions(options: DeliverableOptions = {}): DeliverableOptions {
  return Object.fromEntries(
    Object.entries(options).filter(([, value]) => value !== undefined && value !== "" && value !== false),
  );
}

/** Refuse an option the kind does not use: the server would ignore it and generate something else. */
function checkOptions(kind: DeliverableKind, options: DeliverableOptions): void {
  const takes: readonly OptionName[] = KIND_OPTIONS[kind];
  for (const option of Object.keys(options) as OptionName[]) {
    if (takes.includes(option)) continue;
    const instead = option === "scope" && takes.includes("rackIds")
      ? `For ${kind}, pass rackIds with the racks of that space instead.`
      : `It applies to ${kindsTaking(option).join(", ")}.`;
    throw new RailyardApiError(400, `Not generated: ${kind} does not take ${option}. ${instead}`);
  }
  if (options.rackIds && options.scope) {
    throw new RailyardApiError(400, "Not generated: pass rackIds or scope, not both.");
  }
}

/** A rack id no design has. */
const NO_SUCH_RACK = "railyard-mcp-no-such-rack";

/**
 * Make sure the server can limit the kind to chosen racks before asking it to, by asking for a rack
 * that does not exist. A server that can refuses it by name and generates nothing; one that
 * predates the choice ignores it and sends the whole estate, which must not pass for the part asked for.
 */
async function requireRackChoice(client: RailyardClient, path: string, orgId: string | undefined, req: DeliverableRequest): Promise<void> {
  try {
    await client.download("POST", path, { orgId, body: { ...sourceOf(req), options: { rackIds: [NO_SUCH_RACK] } } });
  } catch (e) {
    if (e instanceof RailyardApiError && e.status === 400 && e.message.includes(NO_SUCH_RACK)) return;
    throw e;
  }
  throw olderServerError(
    `choosing racks for ${req.kind}`,
    "the file it sent covers the whole estate and is not returned; leave rackIds out to get that one",
  );
}

/** The design to generate from, as the body names it: nothing for main. */
function sourceOf(req: DeliverableRequest): { changeRequestId?: string; versionId?: string } {
  return {
    ...(req.changeRequestId ? { changeRequestId: req.changeRequestId } : {}),
    ...(req.versionId ? { versionId: req.versionId } : {}),
  };
}

/** POST /api/projects/{id}/deliverables/{kind} and return the file the server sent. */
export async function requestDeliverable(client: RailyardClient, req: DeliverableRequest): Promise<DownloadedFile> {
  const options = givenOptions(req.options);
  checkOptions(req.kind, options);
  const orgId = await client.resolveOrgId(req.org);
  const id = await projectId(client, req.ref, req.org);
  const path = `/api/projects/${encodeURIComponent(id)}/deliverables/${req.kind}`;
  if (options.rackIds && RACK_CHOICE_CAME_LATER.has(req.kind)) await requireRackChoice(client, path, orgId, req);
  const body = { ...sourceOf(req), ...(Object.keys(options).length ? { options } : {}) };
  return client.download("POST", path, { orgId, body });
}

/** The codes the catch-all route's answer may carry: they repeat the status and say nothing more. */
const CATCH_ALL_CODES: ReadonlySet<string | undefined> = new Set([undefined, "not_found", "method_not_allowed"]);

/**
 * True when a request failed because the server has no such route (it predates deliverables, or the
 * price book), as opposed to a refusal or a missing project. The catch-all answers a bare "not found"
 * or "method not allowed", with no code on older servers and the status's own code on newer ones; a
 * missing project says "project not found", and a plan refusal is a 402.
 */
export function isUnknownRoute(error: unknown): boolean {
  if (!(error instanceof RailyardApiError) || (error.status !== 404 && error.status !== 405) || !CATCH_ALL_CODES.has(error.code)) {
    return false;
  }
  // Go's default mux answers in plain text, so an unrecognised body is read here (never relayed).
  const body = error.bodyText ?? "";
  const parsed = parseServerError(body);
  const message = (parsed.unrecognised ? sanitiseText(body, 100) : parsed.message).trim().toLowerCase();
  return message === "" || message === "not found" || message === "method not allowed" || message.startsWith("404 page not found");
}

/**
 * An export error in plain words when it means the server predates what was asked for: no
 * deliverables route, a kind it does not know, or a field of the request it does not know. Any
 * other error is returned as it is.
 */
export function explainOlderServer(error: unknown, req: DeliverableRequest): unknown {
  const older = (feature: string) => olderServerError(feature, "nothing was generated");
  if (isUnknownRoute(error)) return older("exporting deliverables from a saved project");
  if (!(error instanceof RailyardApiError)) return error;
  if (error.status === 404 && error.message.includes(`unknown deliverable "${req.kind}"`)) return older(`the ${req.kind} deliverable`);
  // `scope` came to the sync documents after the build pack; a server from between refuses it by name.
  if (error.status === 400 && /options\.scope applies to/.test(error.message)) return older(`choosing a space for ${req.kind}`);
  const field = unknownField(error);
  if (field === undefined) return error;
  const sent = [...Object.keys(sourceOf(req)), ...Object.keys(givenOptions(req.options))];
  return older(field ? `the ${field} option` : `one of the options sent (${sent.join(", ")})`);
}

/** Read the entries of a zip archive (stored or deflated; no zip64), skipping directories. */
export function readZip(buf: Buffer): RawFile[] {
  const EOCD = 0x06054b50;
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new RailyardApiError(502, "Railyard sent a zip archive this client could not read.");
  const count = buf.readUInt16LE(eocd + 10);
  let at = buf.readUInt32LE(eocd + 16);
  const files: RawFile[] = [];
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(at) !== 0x02014b50) {
      throw new RailyardApiError(502, "Railyard sent a zip archive with a malformed directory.");
    }
    const method = buf.readUInt16LE(at + 10);
    const compressed = buf.readUInt32LE(at + 20);
    const nameLength = buf.readUInt16LE(at + 28);
    const extraLength = buf.readUInt16LE(at + 30);
    const commentLength = buf.readUInt16LE(at + 32);
    const local = buf.readUInt32LE(at + 42);
    const name = buf.toString("utf8", at + 46, at + 46 + nameLength);
    at += 46 + nameLength + extraLength + commentLength;
    if (name.endsWith("/")) continue;
    // Sizes come from the central directory: Go's archive/zip writes them after the data
    // (a data descriptor), leaving the local header's copy zero.
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + compressed);
    let bytes: Buffer;
    if (method === 0) bytes = Buffer.from(data);
    else if (method === 8) bytes = inflateRawSync(data);
    else throw new RailyardApiError(502, `Railyard sent a zip entry (${name}) with an unsupported compression method.`);
    files.push({ name, mime: mimeFor(name), bytes });
  }
  return files;
}

/** Split a downloaded deliverable into its files, plus the export report when the server sent one. */
export function unpack(
  file: DownloadedFile,
  kind: DeliverableKind,
): { files: RawFile[]; report?: Pick<ExportResult, "summary" | "warnings" | "unresolved"> } {
  if (file.contentType === "application/json") {
    try {
      const parsed = JSON.parse(file.bytes.toString("utf8")) as Partial<ExportResult>;
      if (parsed && Array.isArray(parsed.files)) {
        return {
          files: parsed.files.map((f) => ({ name: f.name, mime: f.mime, bytes: Buffer.from(f.contentBase64, "base64") })),
          report: { summary: parsed.summary ?? "", warnings: parsed.warnings ?? [], unresolved: parsed.unresolved ?? [] },
        };
      }
    } catch {
      // not an export report — treat it as a single JSON file below
    }
  }
  const zip = file.contentType === "application/zip" || file.bytes.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  if (zip && !KEPT_ZIPPED.has(kind)) return { files: readZip(file.bytes) };
  const name = file.filename || `railyard-${kind}`;
  return { files: [{ name, mime: file.contentType || mimeFor(name), bytes: file.bytes }] };
}

// Device names Windows reserves in any folder, with or without an extension ("nul.txt" too).
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;

/**
 * A filename safe to create inside the saveTo directory on any platform: no path separators, no
 * characters Windows refuses (":" would also name an NTFS alternate data stream), no leading or
 * trailing dots or spaces, and never a reserved device name such as CON or COM1.
 */
export function safeName(name: string): string {
  const flat = name
    .replace(/[\\/]+/g, "_")
    .replace(/[\u0000-\u001f<>:"|?*]/g, "_")
    .trim()
    .replace(/^[.\s]+/, "")
    .replace(/[.\s]+$/, "");
  if (!flat) return "railyard-deliverable";
  return WINDOWS_RESERVED.test(flat) ? `_${flat}` : flat;
}

/**
 * The folder export_deliverable may write into: RAILYARD_EXPORT_DIR when set (an absolute path; a
 * leading ~ is the home folder), else a "railyard" folder in the user's Downloads folder, or in
 * their home folder when there is no Downloads.
 */
export function exportFolder(setting: string | undefined = process.env.RAILYARD_EXPORT_DIR, home: string = homedir()): string {
  const value = setting?.trim() ?? "";
  // A desktop host leaves an optional setting the user did not fill in as its "${user_config.…}" placeholder.
  if (value && !value.startsWith("${")) {
    const expanded = value === "~" || /^~[\\/]/.test(value) ? join(home, value.slice(1)) : value;
    if (!isAbsolute(expanded)) {
      throw new RailyardApiError(400, `Not saved: RAILYARD_EXPORT_DIR must be an absolute path, not "${sanitiseText(value, 200)}".`);
    }
    return resolve(expanded);
  }
  const downloads = join(home, "Downloads");
  return join(existsSync(downloads) ? downloads : home, "railyard");
}

const within = (base: string, path: string): boolean => {
  const rel = relative(base, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

/** The real path of `path`, or of its nearest ancestor that exists. */
async function realAncestor(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT" || dirname(path) === path) throw e;
    return realAncestor(dirname(path));
  }
}

/**
 * The directory saveTo names, created if missing. saveTo is read relative to the export folder; an
 * absolute path must already be inside it. Anything that leaves the folder, by ".." or through a
 * link inside it, is refused before a directory is created.
 */
export async function saveDirectory(saveTo: string, folder: string): Promise<string> {
  const base = resolve(folder);
  const dir = resolve(base, saveTo);
  const refuse = () =>
    new RailyardApiError(
      400,
      `Not saved: saveTo must be a folder inside the export folder ${base}, and "${sanitiseText(saveTo, 200)}" is not. ` +
        `Pass a folder name such as "estate-a" (it is created inside the export folder), or set RAILYARD_EXPORT_DIR ` +
        `to choose another export folder.`,
    );
  if (!within(base, dir)) throw refuse();
  await mkdir(base, { recursive: true });
  const realBase = await realpath(base);
  if (!within(realBase, await realAncestor(dir))) throw refuse();
  await mkdir(dir, { recursive: true });
  if (!within(realBase, await realpath(dir))) throw refuse();
  return dir;
}

/**
 * Present files for the model: write them into the saveTo folder inside the export folder when given
 * (never overwriting), else decode text inline (truncated past MAX_TEXT_CHARS) and return a small
 * binary file as base64.
 */
export async function present(files: RawFile[], saveTo?: string, folder?: string): Promise<RenderedFile[]> {
  const dir = saveTo ? await saveDirectory(saveTo, folder ?? exportFolder()) : undefined;
  const out: RenderedFile[] = [];
  for (const f of files) {
    const base = { name: f.name, mime: f.mime, bytes: f.bytes.byteLength };
    if (dir) {
      const path = join(dir, safeName(f.name));
      try {
        await writeFile(path, f.bytes, { flag: "wx" });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EEXIST") {
          throw new RailyardApiError(409, `Not saved: ${path} already exists. Choose another saveTo folder.`);
        }
        throw e;
      }
      out.push({ ...base, path });
      continue;
    }
    if (isText(f.mime)) {
      const text = f.bytes.toString("utf8");
      out.push(
        text.length <= MAX_TEXT_CHARS
          ? { ...base, content: text }
          : { ...base, content: `${text.slice(0, MAX_TEXT_CHARS)}\n… truncated (${f.bytes.byteLength} bytes total) …`, truncated: true },
      );
      continue;
    }
    out.push(
      f.bytes.byteLength <= MAX_INLINE_BINARY_BYTES
        ? { ...base, contentBase64: f.bytes.toString("base64") }
        : { ...base, note: `Binary file of ${f.bytes.byteLength} bytes not returned inline; pass saveTo to write it to disk.` },
    );
  }
  return out;
}

/**
 * Fetch a deliverable and present its files: the whole path export tools take. `folder` is the
 * export folder saveTo is confined to (default: exportFolder()).
 */
export async function exportDeliverable(
  client: RailyardClient,
  req: DeliverableRequest,
  saveTo?: string,
  folder?: string,
): Promise<DeliverableResult> {
  const downloaded = await requestDeliverable(client, req);
  const { files, report } = unpack(downloaded, req.kind);
  return { kind: req.kind, ...(report ?? {}), files: await present(files, saveTo, folder) };
}
