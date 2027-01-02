import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../", import.meta.url);
const read = (path) => readFile(new URL(path, root), "utf8");

test("every workflow action is pinned to a full commit SHA with a version comment", async () => {
  const dir = new URL(".github/workflows/", root);
  const files = (await readdir(dir)).filter((name) => /\.ya?ml$/.test(name));
  assert(files.includes("release.yml"));
  for (const name of files) {
    const source = await readFile(new URL(name, dir), "utf8");
    for (const [, ref] of source.matchAll(/^\s*(?:-\s*)?uses:\s*(\S+.*)$/gm)) {
      assert.match(ref, /^[\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\d+(\.\d+)*$/, `${name}: ${ref}`);
    }
  }
});

test("npm releases use trusted publishing with provenance and locked installs", async () => {
  const release = await read(".github/workflows/release.yml");
  assert.match(release, /^on:\n {2}release:\n {4}types: \[published\]/m);
  assert.match(release, /npm publish --provenance --access public/);
  assert.match(release, /id-token: write/);
  assert.match(release, /registry-url: https:\/\/registry\.npmjs\.org/);
  assert.doesNotMatch(release, /NPM_TOKEN|NODE_AUTH_TOKEN/);
  assert.doesNotMatch(release, /npm install(?! --ignore-scripts)/);
  assert.match(release, /sha256sum .*> SHA256SUMS/);
  for (const name of ["ci.yml", "release.yml"]) {
    const workflow = await read(`.github/workflows/${name}`);
    assert.match(workflow, /run: npm ci/, name);
  }
});

test("the desktop bundle is packed by an mcpb installed from its own lockfile", async () => {
  const release = await read(".github/workflows/release.yml");
  assert.doesNotMatch(release, /npx\b/, "no package is fetched unpinned at release time");
  assert.match(release, /run: npm ci --prefix tools\/mcpb --ignore-scripts$/m);
  assert.match(release, /tools\/mcpb\/node_modules\/\.bin\/mcpb pack \. /);
  const tool = JSON.parse(await read("tools/mcpb/package.json"));
  const pinned = tool.devDependencies["@anthropic-ai/mcpb"];
  assert.match(pinned, /^\d+\.\d+\.\d+$/, "an exact version");
  const lock = JSON.parse(await read("tools/mcpb/package-lock.json"));
  assert.equal(lock.packages["node_modules/@anthropic-ai/mcpb"].version, pinned);
  // The packer never ships: the bundle leaves it out, and npm publishes only `files`.
  assert.match(await read(".mcpbignore"), /^tools\/$/m);
  const { files } = JSON.parse(await read("package.json"));
  assert(!files.some((entry) => entry.startsWith("tools")));
});

test("the published package carries its lockfile as npm-shrinkwrap.json", async () => {
  const pkg = JSON.parse(await read("package.json"));
  const shrinkwrap = JSON.parse(await read("npm-shrinkwrap.json"));
  assert.equal(shrinkwrap.name, pkg.name);
  assert(pkg.files.includes("npm-shrinkwrap.json"), "npm publishes the shrinkwrap only when files lists it");
  assert.equal(shrinkwrap.version, pkg.version);
  assert.deepEqual(shrinkwrap.packages[""].dependencies, pkg.dependencies);
  assert.deepEqual(shrinkwrap.packages[""].devDependencies, pkg.devDependencies);
  // One lockfile: npm ignores package-lock.json beside a shrinkwrap, so a second one would drift.
  await assert.rejects(read("package-lock.json"), { code: "ENOENT" });
});

test("install docs pin the package to the current version", async () => {
  const { version } = JSON.parse(await read("package.json"));
  for (const path of ["README.md", "INSTALL.md"]) {
    const doc = await read(path);
    assert.doesNotMatch(doc, /npx (-y )?railyard-mcp(?!@)/, `${path} has an unpinned npx railyard-mcp`);
    assert.doesNotMatch(doc, /"railyard-mcp"\]/, `${path} has an unpinned railyard-mcp in args`);
    const pins = [...doc.matchAll(/railyard-mcp(?:@|-)(\d+\.\d+\.\d+[\w.-]*?)(?=\.mcpb|[^\w.-]|\.?$)/gm)].map((match) => match[1]);
    assert(pins.length > 0, `${path} pins no version`);
    for (const pin of pins) assert.equal(pin, version, `${path} pins railyard-mcp@${pin}`);
    assert.match(doc, /npm audit signatures/, `${path} explains how to verify provenance`);
  }
});
