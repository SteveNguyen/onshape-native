// Onshape Standard Content: document ids from Onshape's own standardcontent/list become read-only grants.
import test from "node:test";
import assert from "node:assert/strict";
import {execute} from "../extension/execute.js";
import {authorize, effectivePolicy, recordStandardContent} from "../extension/policy.js";
import {STANDARD_MAX, actionOn, branchMode, standardIds} from "../extension/grants.js";

const A = "a".repeat(24), W = "b".repeat(24), E = "c".repeat(24);
const S1 = "0c9a5360bb68caefd51e5978", S2 = "bcd39df52bab78c0b9f19c14", SE = "d".repeat(24), SV = "e".repeat(24);
const list = (path = "/api/v10/standardcontent/list", method = "GET") => ({kind: "rest", method, path, query: {}});
const listing = ids => ({status: 200, body: ids.map(id => ({id, component: "Socket head cap screw", category: "Bolts & screws", standard: "ISO"}))});
const mine = {version: 2, docs: {[A]: {branches: {[W]: {tabs: {[E]: {mode: "write"}}}}}}};
const insert = {kind: "rest", method: "POST", path: `/api/v10/assemblies/d/${A}/w/${W}/e/${E}/instances`, query: {},
  body: {documentId: S1, elementId: SE, versionId: SV, partId: "JHD"}};

test("only a successful GET of the exact listing route is recorded", () => {
  assert.deepEqual(recordStandardContent(list(), listing([S1, S2]), undefined, 5), {ids: [S1, S2], at: 5});
  assert.deepEqual(recordStandardContent(list("/api/standardcontent/list"), listing([S1]), undefined, 5), {ids: [S1], at: 5});
  for (const [job, result] of [
    [list("/api/v10/standardcontent/list", "POST"), listing([S1])],
    [list("/api/v10/documents"), listing([S1])],                       // another route answering an array
    [list(), {status: 404, body: []}],
    [list(), {status: 200, body: {items: [{id: S1}]}}],
    [list(), {status: 200, body: [{id: S1}, {id: "not-an-id"}]}],      // one bad id: nothing recorded
    [list(), {status: 200, body: []}],
  ]) assert.equal(recordStandardContent(job, result, undefined, 5), null);
});

test("a filtered listing adds to the previous record", () => {
  assert.deepEqual(recordStandardContent(list(), listing([S2]), {ids: [S1], at: 1}, 9), {ids: [S1, S2], at: 9});
});

test("standard content documents are readable and insertable, never writable", () => {
  const p = effectivePolicy(mine, {}, {ids: [S1], at: 1});
  assert.doesNotThrow(() => authorize(insert, p));
  assert.doesNotThrow(() => authorize(list(`/api/v10/standardcontent/d/${S1}/parametervalues`), p));
  assert.doesNotThrow(() => authorize(list(`/api/v10/partstudios/d/${S1}/v/${SV}/e/${SE}/features`), p));
  assert.equal(branchMode(p, S1, W), "read");
  assert.throws(() => authorize({kind: "rest", method: "POST", path: `/api/v10/partstudios/d/${S1}/w/${W}/e/${SE}/features`, query: {}, body: {}}, p), /No write access/);
  assert.ok(["versions", "branches", "merge", "tabs", "admin"].every(a => !actionOn(p, S1, a)));
  // A document not in the listing stays refused.
  assert.throws(() => authorize({...insert, body: {...insert.body, documentId: S2}}, p), /not authorized|No read access/);
});

test("a malformed record grants nothing", () => {
  for (const bad of [null, {ids: "x"}, {ids: [S1, "nope"]}, {ids: Array(STANDARD_MAX + 1).fill(S1)}])
    assert.deepEqual(standardIds(bad), []);
  assert.throws(() => authorize(insert, effectivePolicy(mine, {}, {ids: [S1, 5]})), /not authorized|No read access/);
});

test("the worker records the listing, then allows the insert", async () => {
  const data = {policy: mine};
  const storage = {async get(keys) { return Object.fromEntries([keys].flat().filter(k => k in data).map(k => [k, structuredClone(data[k])])); },
    async set(items) { Object.assign(data, structuredClone(items)); }};
  await assert.rejects(execute(insert, {storage, run: async () => ({status: 200, body: {}})}));
  await execute(list(), {storage, run: async () => listing([S1, S2])});
  assert.deepEqual(data.standard_content.ids, [S1, S2]);
  assert.deepEqual(await execute(insert, {storage, run: async () => ({status: 200, body: {}})}), {status: 200, body: {}});
});
