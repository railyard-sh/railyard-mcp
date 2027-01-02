import assert from "node:assert/strict";
import test from "node:test";

import { RailyardApiError } from "../dist/client.js";
import { applyPriceBookChange, readPriceBook, updatePriceBook } from "../dist/priceBook.js";
import { json, newClient, withServer, withTools } from "./fake-server.mjs";

const orgs = [{ id: "org_home", name: "Home", slug: "home", personal: true, plan: "community", status: "active", createdAt: "" }];
const leaf = { part: "EX-LEAF-64", unitCost: 24500, currency: "GBP", description: "Leaf switch" };
const leafUSD = { part: "EX-LEAF-64", unitCost: 31000, currency: "USD" };
const patch = { part: "OS2 MPO-12 (patch)", unitCost: 30, currency: "GBP" };
const url = "/api/orgs/org_home/price-book";

/** A price book kept as Railyard keeps it: a list, a revision, and a PUT that needs the current one. */
function priceBookServer(entries, revision = 7, beforePut = () => {}) {
  const state = { entries, revision };
  return Object.assign((request, response) => {
    if (request.url === "/api/orgs") return json(response, 200, orgs);
    if (request.url !== url) return json(response, 404, { error: "not found" });
    if (request.method === "GET") return json(response, 200, state.entries, `"${state.revision}"`);
    beforePut(state);
    if (request.headers["if-match"] !== `"${state.revision}"`) return json(response, 412, { error: "revision conflict" });
    state.entries = request.json;
    state.revision += 1;
    response.setHeader("ETag", `"${state.revision}"`);
    response.statusCode = 204;
    return response.end();
  }, { state });
}

const puts = (requests) => requests.filter((r) => r.method === "PUT");

test("a change touches only the entries it names, by part ignoring case and by currency", () => {
  const { entries, outcome } = applyPriceBookChange([leaf, leafUSD, patch], {
    entries: [
      { part: " ex-leaf-64 ", unitCost: 23900, currency: "GBP" },
      { part: "EX-SPINE-32", unitCost: 41000, currency: "GBP" },
      { ...patch },
    ],
  });
  assert.deepEqual(entries, [
    // The listed spelling and the description stay; the dollar price is another entry.
    { ...leaf, unitCost: 23900 },
    leafUSD,
    patch,
    { part: "EX-SPINE-32", unitCost: 41000, currency: "GBP" },
  ]);
  assert.deepEqual(outcome, {
    added: [{ part: "EX-SPINE-32", currency: "GBP" }],
    updated: [{ part: "EX-LEAF-64", currency: "GBP" }],
    unchanged: [{ part: "OS2 MPO-12 (patch)", currency: "GBP" }],
    removed: [],
    notFound: [],
  });
});

test("an entry is removed only when the change says so, in the currency it names", () => {
  const { entries, outcome } = applyPriceBookChange([leaf, leafUSD], {
    remove: [{ part: "ex-leaf-64", currency: "USD" }, { part: "EX-GONE", currency: "GBP" }],
  });
  assert.deepEqual(entries, [leaf]);
  assert.deepEqual(outcome.removed, [{ part: "EX-LEAF-64", currency: "USD" }]);
  assert.deepEqual(outcome.notFound, [{ part: "EX-GONE", currency: "GBP" }]);
});

test("a part named twice in one currency is refused, whether to set or to remove", () => {
  for (const change of [
    { entries: [leaf, { ...leaf, part: "ex-leaf-64" }] },
    { entries: [leaf], remove: [{ part: "EX-LEAF-64", currency: "GBP" }] },
  ]) {
    assert.throws(() => applyPriceBookChange([], change), (error) => error instanceof RailyardApiError && /named more than once in GBP/.test(error.message));
  }
});

test("fields of an entry this client does not know are kept", () => {
  const { entries } = applyPriceBookChange([{ ...leaf, supplier: "Acme" }], { entries: [{ part: leaf.part, unitCost: 1, currency: "GBP" }] });
  assert.deepEqual(entries, [{ ...leaf, unitCost: 1, supplier: "Acme" }]);
});

test("an update is saved on the revision it was read at, the first one included", async () => {
  const requests = await withServer(priceBookServer([], 0), async (baseUrl) => {
    const saved = await updatePriceBook(newClient(baseUrl), { entries: [leaf] });
    assert.equal(saved.revision, '"1"');
    assert.equal(saved.total, 1);
  });
  assert.deepEqual(puts(requests).map(({ body, ifMatch }) => ({ body, ifMatch })), [{ body: [leaf], ifMatch: '"0"' }]);
});

test("someone else's save in between is kept: the change is applied again to the new list, once", async () => {
  let raced = false;
  const handler = priceBookServer([leaf], 7, (state) => {
    if (raced) return;
    raced = true;
    state.entries = [...state.entries, leafUSD];
    state.revision += 1;
  });
  const requests = await withServer(handler, async (baseUrl) => {
    const saved = await updatePriceBook(newClient(baseUrl), { entries: [patch] });
    assert.deepEqual(saved.added, [{ part: patch.part, currency: "GBP" }]);
    assert.equal(saved.total, 3);
  });
  assert.deepEqual(handler.state.entries, [leaf, leafUSD, patch]);
  assert.deepEqual(puts(requests).map((r) => r.ifMatch), ['"7"', '"8"']);
});

test("a second conflict is reported, not retried again", async () => {
  const requests = await withServer(priceBookServer([leaf], 7, (state) => { state.revision += 1; }), async (baseUrl) => {
    await assert.rejects(updatePriceBook(newClient(baseUrl), { entries: [patch] }), (error) => error.status === 412 && /no changes were saved/.test(error.message));
  });
  assert.equal(puts(requests).length, 2);
});

test("a change that changes nothing is not saved", async () => {
  const requests = await withServer(priceBookServer([leaf]), async (baseUrl) => {
    const result = await updatePriceBook(newClient(baseUrl), { entries: [{ part: leaf.part, unitCost: leaf.unitCost, currency: "GBP" }] });
    assert.deepEqual(result.unchanged, [{ part: leaf.part, currency: "GBP" }]);
    assert.equal(result.revision, '"7"');
  });
  assert.deepEqual(puts(requests), []);
});

test("a server without a price book is named as too old; a refusal is passed on", async () => {
  for (const missing of [{ error: "not found" }, { error: "not found", code: "not_found" }]) {
    await withServer((request, response) => (request.url === "/api/orgs" ? json(response, 200, orgs) : json(response, 404, missing)), async (baseUrl) => {
      for (const run of [() => readPriceBook(newClient(baseUrl)), () => updatePriceBook(newClient(baseUrl), { entries: [leaf] })]) {
        await assert.rejects(run(), (error) => /^This Railyard server is older than the organisation price book, so there is none to read or change\./.test(error.message));
      }
    });
  }
  await withServer((request, response) => {
    if (request.url === "/api/orgs") return json(response, 200, orgs);
    if (request.method === "GET") return json(response, 200, [], '"0"');
    return json(response, 403, { error: "your role is read-only in this organisation" });
  }, async (baseUrl) => {
    await assert.rejects(updatePriceBook(newClient(baseUrl), { entries: [leaf] }), (error) => error.status === 403 && !/older/.test(error.message));
  });
});

test("the price book tools read, narrow, change and report", async () => {
  const many = Array.from({ length: 501 }, (_, n) => ({ part: `CABLE-${n}`, unitCost: n, currency: "EUR" }));
  const handler = priceBookServer([leaf, leafUSD, ...many]);
  const requests = await withServer(handler, async (baseUrl) => {
    await withTools(baseUrl, async (call) => {
      const found = JSON.parse((await call("get_org_price_book", { search: "leaf SWITCH" })).text);
      assert.deepEqual(found, { total: 503, matching: 1, revision: '"7"', entries: [leaf] });
      const dollars = JSON.parse((await call("get_org_price_book", { currency: "USD", org: "home" })).text);
      assert.deepEqual(dollars.entries, [leafUSD]);
      const euros = JSON.parse((await call("get_org_price_book", { currency: "EUR" })).text);
      assert.equal(euros.entries.length, 500);
      assert.match(euros.truncated, /first 500 of 501/);

      const changed = JSON.parse((await call("update_org_price_book", { entries: [{ part: "EX-LEAF-64", unitCost: 24000, currency: "GBP" }] })).text);
      assert.deepEqual(changed.updated, [{ part: "EX-LEAF-64", currency: "GBP" }]);
      assert.equal(changed.total, 503);

      const nothing = await call("update_org_price_book", {});
      assert.equal(nothing.isError, true);
      assert.match(nothing.text, /Nothing to do/);
    });
  });
  assert.equal(puts(requests).length, 1);
  assert.deepEqual(handler.state.entries[0], { ...leaf, unitCost: 24000 });
});
