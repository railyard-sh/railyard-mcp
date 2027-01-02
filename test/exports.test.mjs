import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { RailyardApiError } from "../dist/client.js";
import { DELIVERABLE_KINDS, KIND_OPTIONS, explainOlderServer, exportDeliverable, kindsTaking } from "../dist/deliverables.js";
import { file, json, newClient, withServer, withTools } from "./fake-server.mjs";

const projects = [{ id: "prj_estate", name: "Estate", slug: "estate", updatedAt: "2026-12-01T00:00:00Z" }];
const route = (kind) => `/api/projects/prj_estate/deliverables/${kind}`;
const posts = (requests) => requests.filter((r) => r.method === "POST");

/** A server that has every kind and refuses a rack the design does not have, as Railyard does. */
function currentServer(request, response) {
  if (request.url === "/api/projects") return json(response, 200, projects);
  const unknown = (request.json.options?.rackIds ?? []).filter((id) => !id.startsWith("rack_"));
  if (unknown.length) {
    return json(response, 400, { error: `the scope names ${unknown.length} rack(s) this design does not have: "${unknown[0]}"`, code: "invalid_request" });
  }
  return file(response, "estate.csv", "text/csv; charset=utf-8", "item,required\nLeaf,2\n");
}

const isOlder = (feature) => (error) => {
  assert(error instanceof RailyardApiError);
  assert.match(error.message, /^This Railyard server is older than /);
  assert(error.message.includes(feature), `${error.message} names ${feature}`);
  assert.match(error.message, /update the server/);
  return true;
};

/** The export as the tool runs it: an older server's refusal explained. */
const exportExplained = (client, req) => exportDeliverable(client, req).catch((error) => { throw explainOlderServer(error, req); });

test("the kinds and what each takes are the ones the deliverables route documents", () => {
  assert.deepEqual([...DELIVERABLE_KINDS].sort(), [
    "as-built", "bill-of-materials", "bom-by-pod", "build-pack", "build-pack-preview", "cable-labels", "cable-schedule",
    "designbuilder", "handover-pack", "implementation-pack", "implementation-steps", "nautobot", "nautobot-sync", "netbox",
    "netbox-sync", "network-overview", "optics", "optics-schedule", "power-cords", "power-report", "power-schedule",
    "proposal-pack", "quantities",
  ]);
  assert.deepEqual(kindsTaking("scope"), ["build-pack", "handover-pack", "netbox-sync", "nautobot-sync"]);
  assert.deepEqual(kindsTaking("runningCost"), ["build-pack", "build-pack-preview", "proposal-pack"]);
  assert.deepEqual(kindsTaking("includeOwned"), ["proposal-pack"]);
  assert.deepEqual(kindsTaking("netboxVersion"), ["netbox", "netbox-sync"]);
  assert.deepEqual(kindsTaking("overviewId"), ["network-overview"]);
  // The import bundles always cover the whole estate.
  for (const kind of ["netbox", "nautobot", "designbuilder"]) assert(!KIND_OPTIONS[kind].includes("rackIds"), kind);
});

test("the source and the options are sent where the route reads them", async () => {
  const requests = await withServer(currentServer, async (baseUrl) => {
    const client = newClient(baseUrl);
    await exportDeliverable(client, { ref: "estate", kind: "build-pack", versionId: "ver_9", options: { scope: { kind: "container", id: "row_a" }, runningCost: true } });
    await exportDeliverable(client, { ref: "estate", kind: "network-overview", options: { overviewId: "ov_1" } });
    await exportDeliverable(client, { ref: "estate", kind: "cable-schedule", options: { rackIds: ["rack_1", "rack_2"], runningCost: false } });
    await exportDeliverable(client, { ref: "estate", kind: "implementation-steps", changeRequestId: "cr_1" });
  });
  assert.deepEqual(posts(requests).map(({ url, body }) => ({ url, body })), [
    { url: route("build-pack"), body: { versionId: "ver_9", options: { scope: { kind: "container", id: "row_a" }, runningCost: true } } },
    { url: route("network-overview"), body: { options: { overviewId: "ov_1" } } },
    { url: route("cable-schedule"), body: { options: { rackIds: ["rack_1", "rack_2"] } } },
    { url: route("implementation-steps"), body: { changeRequestId: "cr_1" } },
  ]);
});

test("an option a kind would ignore is refused before anything is asked of the server", async () => {
  const requests = await withServer(currentServer, async (baseUrl) => {
    const client = newClient(baseUrl);
    for (const [kind, options, expected] of [
      ["netbox", { rackIds: ["rack_1"] }, /netbox does not take rackIds\. It applies to /],
      ["bill-of-materials", { scope: { kind: "container", id: "row_a" } }, /does not take scope\. For bill-of-materials, pass rackIds/],
      ["cable-schedule", { runningCost: true }, /does not take runningCost\. It applies to build-pack, build-pack-preview, proposal-pack\./],
      ["build-pack", { overviewId: "ov_1" }, /does not take overviewId/],
      ["handover-pack", { rackIds: ["rack_1"], scope: { kind: "container", id: "row_a" } }, /rackIds or scope, not both/],
    ]) {
      await assert.rejects(exportDeliverable(client, { ref: "estate", kind, options }), (error) => {
        assert(error instanceof RailyardApiError);
        assert.match(error.message, expected);
        return true;
      });
    }
  });
  assert.deepEqual(requests, []);
});

test("racks chosen for a kind that could not always be limited are checked with the server first", async () => {
  const requests = await withServer(currentServer, async (baseUrl) => {
    const result = await exportDeliverable(newClient(baseUrl), { ref: "estate", kind: "bill-of-materials", versionId: "ver_9", options: { rackIds: ["rack_1"] } });
    assert.equal(result.files[0].content, "item,required\nLeaf,2\n");
  });
  const [check, real, ...rest] = posts(requests);
  assert.equal(check.body.versionId, "ver_9");
  assert.equal(check.body.options.rackIds.length, 1);
  assert.doesNotMatch(check.body.options.rackIds[0], /^rack_/);
  assert.deepEqual(real.body, { versionId: "ver_9", options: { rackIds: ["rack_1"] } });
  assert.deepEqual(rest, []);
});

test("a server that ignores chosen racks is named as too old, and its whole-estate file is not returned", async () => {
  for (const kind of ["power-report", "bill-of-materials", "bom-by-pod", "quantities", "proposal-pack", "netbox-sync", "nautobot-sync"]) {
    const requests = await withServer((request, response) => {
      if (request.url === "/api/projects") return json(response, 200, projects);
      return file(response, "estate.csv", "text/csv", "the whole estate");
    }, async (baseUrl) => {
      await assert.rejects(exportExplained(newClient(baseUrl), { ref: "estate", kind, options: { rackIds: ["rack_1"] } }), isOlder(`choosing racks for ${kind}`));
    });
    assert.equal(posts(requests).length, 1, kind);
  }
});

test("a refusal met while checking the racks is passed on as it is", async () => {
  await withServer((request, response) => {
    if (request.url === "/api/projects") return json(response, 200, projects);
    return json(response, 402, { error: "not in this plan", code: "plan_required", requiredPlans: ["pro"] });
  }, async (baseUrl) => {
    await assert.rejects(
      exportExplained(newClient(baseUrl), { ref: "estate", kind: "quantities", options: { rackIds: ["rack_1"] } }),
      (error) => error.status === 402 && error.code === "plan_required",
    );
  });
});

test("an older server's refusal of a kind, an option or the route is one plain sentence", async () => {
  const cases = [
    // The route itself: the catch-all's bare 404, or Go's plain text.
    [{ kind: "cable-schedule" }, 404, { error: "not found" }, "exporting deliverables from a saved project"],
    [{ kind: "cable-schedule" }, 404, { error: "not found", code: "not_found" }, "exporting deliverables from a saved project"],
    // A kind it does not know. The list it gives is not relayed.
    [{ kind: "proposal-pack" }, 404, { error: 'unknown deliverable "proposal-pack"; known: [build-pack netbox]', code: "not_found" }, "the proposal-pack deliverable"],
    // A field it does not know, named by its code, in its text, or not at all.
    [{ kind: "network-overview", options: { overviewId: "ov_1" } }, 400, { error: "invalid request body", code: "unknown_field", field: "overviewId" }, "the overviewId option"],
    [{ kind: "build-pack", options: { runningCost: true } }, 400, { error: 'json: unknown field "runningCost"' }, "the runningCost option"],
    [{ kind: "build-pack", versionId: "ver_9", options: { runningCost: true } }, 400, { error: "invalid request body" }, "one of the options sent (versionId, runningCost)"],
    [{ kind: "proposal-pack", options: { includeOwned: true } }, 400, { error: "invalid request body", code: "unknown_field", field: "includeOwned" }, "the includeOwned option"],
    // A space, on a server where only the build pack took one.
    [{ kind: "netbox-sync", options: { scope: { kind: "container", id: "row_a" } } }, 400,
      { error: "options.scope applies to the build pack and the handover pack only; scope other deliverables with rackIds", code: "invalid_request" }, "choosing a space for netbox-sync"],
  ];
  for (const [req, status, body, feature] of cases) {
    await withServer((request, response) => (request.url === "/api/projects" ? json(response, 200, projects) : json(response, status, body)), async (baseUrl) => {
      await assert.rejects(exportExplained(newClient(baseUrl), { ref: "estate", ...req }), isOlder(feature));
    });
  }
});

test("other refusals are not blamed on the server's age", async () => {
  for (const [status, body] of [
    [404, { error: "project not found", code: "not_found" }],
    [400, { error: "a network overview export needs options.overviewId: the overview to print", code: "invalid_request" }],
    [400, { error: "invalid request body", code: "wrong_type", detail: "rackIds must be a JSON array" }],
    [409, { error: "version control is off", code: "version_control_disabled" }],
  ]) {
    await withServer((request, response) => (request.url === "/api/projects" ? json(response, 200, projects) : json(response, status, body)), async (baseUrl) => {
      await assert.rejects(exportExplained(newClient(baseUrl), { ref: "estate", kind: "network-overview" }), (error) => {
        assert.equal(error.status, status);
        assert.doesNotMatch(error.message, /older/);
        assert(error.message.includes(body.error), error.message);
        return true;
      });
    });
  }
});

test("a handover pack stays one ZIP, saved whole in the export folder", async () => {
  // Not a readable archive on purpose: nothing may try to take it apart.
  const pack = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from("photos/rack-1/front.jpg …")]);
  const folder = await mkdtemp(join(tmpdir(), "railyard-mcp-"));
  try {
    await withServer((request, response) => (request.url === "/api/projects"
      ? json(response, 200, projects)
      : file(response, "estate-row-a-handover-pack.zip", "application/zip", pack)), async (baseUrl) => {
      const result = await exportDeliverable(newClient(baseUrl), { ref: "estate", kind: "handover-pack" }, "estate", folder);
      const path = join(folder, "estate", "estate-row-a-handover-pack.zip");
      assert.deepEqual(result.files, [{ name: "estate-row-a-handover-pack.zip", mime: "application/zip", bytes: pack.length, path }]);
      assert.deepEqual(await readFile(path), pack);
    });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("a sync document is one JSON file, not an export report", async () => {
  const document = { format: "railyard-netbox-sync", version: 1, project: { id: "prj_estate" }, objects: { sites: [] }, unresolved: [], warnings: [] };
  await withServer((request, response) => (request.url === "/api/projects" ? json(response, 200, projects) : json(response, 200, document)), async (baseUrl) => {
    const result = await exportDeliverable(newClient(baseUrl), { ref: "estate", kind: "netbox-sync" });
    assert.equal(result.files.length, 1);
    assert.deepEqual(JSON.parse(result.files[0].content), document);
  });
});

test("the export tool sends a space as the route's scope and explains an older server", async () => {
  let known = true;
  const requests = await withServer((request, response) => {
    if (request.url === "/api/projects") return json(response, 200, projects);
    if (!known) return json(response, 404, { error: 'unknown deliverable "quantities"; known: [build-pack]' });
    return file(response, "estate-row-a-build-pack.pdf", "application/pdf", "%PDF-1.7 fixture");
  }, async (baseUrl) => {
    await withTools(baseUrl, async (call) => {
      const pack = await call("export_deliverable", { kind: "build-pack", ref: "estate", scope: "row_a" });
      assert.equal(pack.isError, false, pack.text);
      known = false;
      const refused = await call("export_deliverable", { kind: "quantities", ref: "estate" });
      assert.equal(refused.isError, true);
      assert.match(refused.text, /^This Railyard server is older than the quantities deliverable, so nothing was generated\./);
      const nothing = await call("export_deliverable", { kind: "quantities", ref: "estate", rackIds: [] });
      assert.equal(nothing.isError, true, "an empty rack list is not the whole estate");
    });
  });
  assert.deepEqual(posts(requests)[0].body, { options: { scope: { kind: "container", id: "row_a" } } });
});

test("export_project still falls back to /api/export on a server without the deliverables route", async () => {
  const requests = await withServer((request, response) => {
    if (request.url === "/api/projects") return json(response, 200, projects);
    if (request.url === "/api/projects/estate") return json(response, 200, { schemaVersion: "1", id: "prj_estate" });
    if (request.url.startsWith("/api/export?format=netbox-csv")) {
      return json(response, 200, { format: "netbox-csv", summary: "1 file", unresolved: [], warnings: [], files: [] });
    }
    return json(response, 404, { error: "not found" });
  }, async (baseUrl) => {
    await withTools(baseUrl, async (call) => {
      const exported = await call("export_project", { format: "netbox-csv", ref: "estate" });
      assert.equal(exported.isError, false, exported.text);
      assert.equal(JSON.parse(exported.text).summary, "1 file");
    });
  });
  assert.deepEqual(posts(requests).map((r) => r.url), [route("netbox"), "/api/export?format=netbox-csv"]);
});
