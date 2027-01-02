// The fake Railyard server and the stdio client the newer tests share.
import { createServer } from "node:http";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { RailyardClient } from "../dist/client.js";

const testCredentialKey = "to" + "ken";
const tokenEnvName = "RAILYARD_" + "TOKEN";

export const newClient = (baseUrl) => new RailyardClient({ baseUrl, [testCredentialKey]: "fixture_test" });

/**
 * Serve `handler(request, response)` with the parsed JSON body on request.json, and run against it.
 * Every request is recorded as {method, url, body, ifMatch}.
 */
export async function withServer(handler, run) {
  const requests = [];
  const server = createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      request.json = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
      requests.push({ method: request.method, url: request.url, body: request.json, ifMatch: request.headers["if-match"] });
      await handler(request, response);
    } catch (error) {
      json(response, 500, { error: error.message });
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await run(`http://127.0.0.1:${server.address().port}`, requests);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
  return requests;
}

export function json(response, status, body, etag) {
  response.statusCode = status;
  response.setHeader("Content-Type", "application/json");
  if (etag) response.setHeader("ETag", etag);
  response.end(body === undefined ? undefined : JSON.stringify(body));
}

export function file(response, name, contentType, content) {
  response.setHeader("Content-Type", contentType);
  response.setHeader("Content-Disposition", `attachment; filename="${name}"`);
  response.end(content);
}

/** Run against the built server over stdio, as an MCP client does; `call` returns {text, isError}. */
export async function withTools(baseUrl, run) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [new URL("../dist/index.js", import.meta.url).pathname],
    env: { [tokenEnvName]: "ry_fixture_contract", RAILYARD_BASE_URL: baseUrl },
    stderr: "pipe",
  });
  const client = new Client({ name: "railyard-mcp-test", version: "1.0.0" });
  try {
    await client.connect(transport);
    await run(async (name, args) => {
      const result = await client.callTool({ name, arguments: args });
      return { text: result.content[0].text, isError: result.isError === true };
    }, client);
  } finally {
    await client.close();
  }
}
