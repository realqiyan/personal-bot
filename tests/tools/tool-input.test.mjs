import test from "node:test";
import assert from "node:assert/strict";
import { searchParameters, searchInput } from "../../dist/tools/search/contract.js";
import { schema } from "../../dist/common/schema.js";

function record(parameters, values = {}) {
  return { ...Object.fromEntries(Object.keys(parameters.properties).map(key => [key, null])), ...values };
}

test("workspace_search keeps one flat parameter schema and validates scope, mode, and limits", () => {
  assert.equal(Object.hasOwn(searchParameters.properties, "scope"), true);
  assert.equal(Object.hasOwn(searchParameters.properties, "mode"), true);
  assert.equal(schema(searchParameters)(record(searchParameters, { query: "work", scope: "all", mode: "auto" })), true);
  const parsed = searchInput(record(searchParameters, { query: "work", scope: "docs", pathPrefix: "knowledge/", limit: 10 }));
  assert.deepEqual(parsed, { query: "work", scope: "docs", pathPrefix: "knowledge/", limit: 10 });
  assert.throws(() => searchInput({ scope: "summary" }));
  assert.throws(() => searchInput({ mode: "regex" }));
  assert.throws(() => searchInput({ limit: 51 }));
});
