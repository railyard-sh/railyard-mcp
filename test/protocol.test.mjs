import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const tokenEnvName = "RAILYARD_" + "TOKEN";
const contractCredential = "fixture_contract_test";

function runNode(args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("auth helper prints the token setup URL without requiring a token", async () => {
  const response = await runNode(
    [new URL("../dist/index.js", import.meta.url).pathname, "auth", "--no-open"],
    {
      RAILYARD_TOKEN: "",
      RAILYARD_BASE_URL: "https://railyard.sh",
      RAILYARD_ORG: "acme",
    },
  );

  assert.equal(response.code, 0);
  assert.match(response.stdout, /https:\/\/railyard\.sh\/o\/acme\/user/);
  assert.match(response.stdout, /RAILYARD_TOKEN/);
  assert.equal(response.stderr, "");
});

test("auth helper defaults to hosted Railyard and login remains an alias", async () => {
  for (const command of ["auth", "login"]) {
    const response = await runNode(
      [new URL("../dist/index.js", import.meta.url).pathname, command, "--no-open"],
      { RAILYARD_TOKEN: "", RAILYARD_BASE_URL: "", RAILYARD_ORG: "" },
    );

    assert.equal(response.code, 0);
    assert.match(response.stdout, /https:\/\/railyard\.sh\//);
    assert.equal(response.stderr, "");
  }
});

test("stdio startup never writes authentication instructions to stdout", async () => {
  const response = await runNode(
    [new URL("../dist/index.js", import.meta.url).pathname],
    { RAILYARD_TOKEN: "", RAILYARD_BASE_URL: "", RAILYARD_ORG: "" },
  );

  assert.equal(response.code, 1);
  assert.equal(response.stdout, "");
  assert.match(response.stderr, /railyard-mcp auth/);
});

test("stdio initialization exposes revision-safe project, catalogue and role tools", async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [new URL("../dist/index.js", import.meta.url).pathname],
    env: {
      [tokenEnvName]: contractCredential,
      RAILYARD_BASE_URL: "http://127.0.0.1:1",
    },
    stderr: "pipe",
  });
  const client = new Client({ name: "railyard-mcp-contract-test", version: "1.0.0" });

  try {
    await client.connect(transport);
    const response = await client.listTools();
    const tools = new Map(response.tools.map((tool) => [tool.name, tool]));

    for (const name of ["get_project", "update_project", "get_org_catalog", "set_org_catalog", "get_org_roles", "set_org_roles"]) {
      assert(tools.has(name), `missing ${name}`);
    }
    // Renaming an org is owner-level administration the API keeps to browser sessions (railyard#555),
    // so a token-driven server must not offer it.
    assert(!tools.has("rename_org"), "rename_org is session-only in Railyard and must not be a tool");
    // So are deleting or moving a project, creating or deleting an org, member and invitation changes,
    // accepting an invitation and opening billing: a token gets 403 session_required (railyard#690).
    for (const name of [
      "delete_project", "move_project", "create_org", "delete_org", "set_member_role", "remove_member",
      "invite_member", "revoke_invite", "accept_invite", "billing_manage_url",
    ]) {
      assert(!tools.has(name), `${name} is session-only in Railyard and must not be a tool`);
    }
    // The client is told up front that those actions belong in the web app.
    assert.match(client.getInstructions() ?? "", /Railyard web app/);
    assert(tools.get("update_project").inputSchema.properties.revision);
    // Setting a price, a margin, a currency or an order is explained where the save is.
    for (const field of ["`bom`", "`bomCurrency`", "`bomMarginPct`", "`bomSpareRules`", "`tariffCurrency`", "`energy`", "`stock`"]) {
      assert(tools.get("update_project").description.includes(field), `update_project does not mention ${field}`);
    }
    // The health endpoint gives no release, so the tool must not promise one.
    assert.match(tools.get("server_info").description, /does not give the server's release/);
    assert(tools.get("set_org_catalog").inputSchema.required.includes("revision"));
    assert(tools.get("set_org_roles").inputSchema.required.includes("revision"));
  } finally {
    await client.close();
  }
});
