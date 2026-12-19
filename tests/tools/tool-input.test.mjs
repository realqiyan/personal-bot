import test from "node:test";
import assert from "node:assert/strict";
import { searchParameters, searchInput, threadParameters, threadInput } from "../../dist/tools/search/contract.js";
import { schema } from "../../dist/common/schema.js";

function record(parameters, values = {}) {
  return { ...Object.fromEntries(Object.keys(parameters.properties).map(key => [key, null])), ...values };
}

test("workspace_search keeps a minimal flat parameter schema and validates scope, exact, full, and limits", () => {
  assert.deepEqual(Object.keys(searchParameters.properties), ["query", "scope", "from", "to", "pathPrefix", "host", "exact", "full", "sessionOffset", "limit"]);
  assert.equal(schema(searchParameters)(record(searchParameters, { query: "work", scope: "all", exact: false })), true);
  const parsed = searchInput(record(searchParameters, { query: "work", scope: "docs", pathPrefix: "knowledge/", limit: 10 }));
  assert.deepEqual(parsed, { query: "work", scope: "docs", pathPrefix: "knowledge/", limit: 10 });
  assert.deepEqual(searchInput({ full: true }), { full: true });
  assert.throws(() => searchInput({ full: "true" }));
  assert.throws(() => searchInput({ scope: "summary" }));
  assert.throws(() => searchInput({ mode: "auto" }));
  assert.throws(() => searchInput({ offset: 0 }));
  assert.throws(() => searchInput({ sessionOffset: -1 }));
  assert.throws(() => searchInput({ sessionId: "abc" }));
  assert.throws(() => searchInput({ limit: 51 }));
});

test("workspace_thread validates id, view, branch, and window bounds", () => {
  assert.deepEqual(Object.keys(threadParameters.properties), ["id", "from", "to", "view", "branch", "before", "after", "expectedTurnId", "fromTurn", "limit"]);
  assert.equal(schema(threadParameters)(record(threadParameters, { id: "pi-01-s1", view: "user_only", before: 1, after: 6 })), true);
  const parsed = threadInput(record(threadParameters, { id: "pi-01-s1:0:e1", view: "turns", after: 10 }));
  assert.deepEqual(parsed, { id: "pi-01-s1:0:e1", view: "turns", after: 10 });
  assert.throws(() => threadInput({}));
  assert.throws(() => threadInput({ id: "" }));
  assert.throws(() => threadInput({ id: "pi-01-s1", view: "summary" }));
  assert.throws(() => threadInput({ id: "pi-01-s1", branch: 0 }));
  assert.throws(() => threadInput({ id: "pi-01-s1", after: 31 }));
});
