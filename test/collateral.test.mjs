import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { DELIVERABLE_KINDS } from "../dist/deliverables.js";

test("the desktop manifest lists every registered MCP tool", async () => {
  const [source, rawManifest] = await Promise.all([
    readFile(new URL("../src/index.ts", import.meta.url), "utf8"),
    readFile(new URL("../manifest.json", import.meta.url), "utf8"),
  ]);
  const manifest = JSON.parse(rawManifest);
  const registered = [...source.matchAll(/server\.registerTool\(\s*\n\s*"([^"]+)"/g)].map((match) => match[1]).sort();
  const documented = manifest.tools.map((tool) => tool.name).sort();

  assert.deepEqual(documented, registered);
});

test("the README and the repository guide describe the tools and deliverables there are", async () => {
  const [readme, guide, rawManifest] = await Promise.all(
    ["../README.md", "../CLAUDE.md", "../manifest.json"].map((path) => readFile(new URL(path, import.meta.url), "utf8")),
  );
  const tools = JSON.parse(rawManifest).tools.map((tool) => tool.name);
  const listed = [...readme.matchAll(/^\| `([a-z_]+)` \| (?:read|write)/gm)].map((match) => match[1]);
  assert.deepEqual(listed.sort(), [...tools].sort());
  assert.match(guide, new RegExp(`all ${tools.length} tools`));

  const section = readme.slice(readme.indexOf("### Deliverables"), readme.indexOf("### Prices and orders"));
  const kinds = [...section.matchAll(/^\| (`[^|]+) \|/gm)].flatMap((row) => [...row[1].matchAll(/`([a-z-]+)`/g)].map((match) => match[1]));
  assert.deepEqual(kinds.sort(), [...DELIVERABLE_KINDS].sort());
});

test("package, server and desktop manifest versions stay aligned", async () => {
  const [source, rawManifest, rawPackage] = await Promise.all([
    readFile(new URL("../src/index.ts", import.meta.url), "utf8"),
    readFile(new URL("../manifest.json", import.meta.url), "utf8"),
    readFile(new URL("../package.json", import.meta.url), "utf8"),
  ]);
  const manifest = JSON.parse(rawManifest);
  const packageJSON = JSON.parse(rawPackage);

  assert.equal(manifest.version, packageJSON.version);
  assert.match(source, new RegExp(`name: "railyard-mcp", version: "${packageJSON.version.replaceAll(".", "\\.")}"`));
});
