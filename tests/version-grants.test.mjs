// Read-only version grants: a tab of a document shared at a version only (e.g. a parts library).
import test from "node:test";
import assert from "node:assert/strict";
import {anyBranchMode, branchMode, checkPolicy, effectivePolicy, grantVersionTab, hasAnyGrant, revokeVersionTab, setTab,
  summary, tabMode, versionTabGranted} from "../extension/grants.js";
import {approve, fileRequest} from "../extension/requests.js";
import {tabContext} from "../extension/tab-context.js";

const D = "a".repeat(24), V = "b".repeat(24), W = "c".repeat(24), E = "d".repeat(24), E2 = "e".repeat(24), MINE = "f".repeat(24);
const empty = {version: 2, docs: {}};

test("a version grant is read on that tab for references and history, never for a branch", () => {
  const p = grantVersionTab(empty, D, V, E, {doc: "Screw library", tab: "TCB"});
  assert.equal(versionTabGranted(p, D, V, E), true);
  assert.equal(anyBranchMode(p, D, E), "read");      // references in insert bodies, v/m tabs
  assert.equal(anyBranchMode(p, D, E2), null);       // other tabs
  assert.equal(tabMode(p, D, W, E), null);           // any branch tab: no
  assert.equal(branchMode(p, D, W), null);
  assert.equal(hasAnyGrant(p, D), true);             // the document overview is readable
  assert.equal(p.docs[D].versions[V].tabs[E].name, "TCB");
  assert.equal(p.docs[D].name, "Screw library");
  // Every action stays off.
  assert.ok(Object.values(p.docs[D].actions).every(on => on === false));
});

test("version grants are validated: read only, hex ids", () => {
  const bad = [
    {[D]: {branches: {}, versions: {[V]: {tabs: {[E]: {mode: "write"}}}}}},
    {[D]: {branches: {}, versions: {nothex: {tabs: {}}}}},
    {[D]: {branches: {}, versions: {[V]: {tabs: {nothex: {mode: "read"}}}}}},
    {[D]: {branches: {}, versions: []}},
  ];
  for (const docs of bad) assert.throws(() => checkPolicy({version: 2, docs}), /malformed/);
  assert.doesNotThrow(() => effectivePolicy({version: 2, docs: {[D]: {branches: {}, versions: {[V]: {tabs: {[E]: {mode: "read"}}}}}}}));
});

test("revoking the last version tab removes the document entry; other grants keep it", () => {
  const p = grantVersionTab(empty, D, V, E);
  assert.deepEqual(revokeVersionTab(p, D, V, E).docs, {});
  const both = grantVersionTab(setTab(empty, {did: D, wid: W}, E2, "read"), D, V, E);
  const left = revokeVersionTab(both, D, V, E);
  assert.equal(tabMode(left, D, W, E2), "read");
  assert.equal(left.docs[D].versions, undefined);
  // Removing the branch tab keeps a document that still has a version grant.
  const onlyVersion = setTab(both, {did: D, wid: W}, E2, null);
  assert.equal(versionTabGranted(onlyVersion, D, V, E), true);
});

test("the summary never hides a version grant", () => {
  const p = grantVersionTab(empty, D, V, E, {tab: 'TCB "screws"'});
  const text = summary(checkPolicy(p), {did: D, wid: "", tabs: []});
  assert.match(text, /Read only at a version: 1 tab/);
  assert.match(text, /’screws’/);  // Onshape names are quoted and neutralized
  const onBranch = summary(checkPolicy(setTab(p, {did: D, wid: W}, E2, "write")), {did: D, wid: W, tabs: []});
  assert.match(onBranch, /read and edit/);
  assert.match(onBranch, /Read only at a version: 1 tab/);
});

test("a branch-free read request is approved on the version the user views, read only", () => {
  const filed = fileRequest({}, {did: D, type: "tab", wid: null, eid: E, mode: "read"}, 1000);
  const request = Object.values(filed)[0];
  const ctx = {did: D, wid: "", vid: V, eid: E, names: {doc: "Screw library", tab: "TCB"}};
  const res = approve(empty, request, ctx);
  assert.equal(res.ok, true);
  assert.equal(versionTabGranted(res.policy, D, V, E), true);
  assert.equal(tabMode(res.policy, D, W, E), null);
  // A write request is never granted on a version.
  const write = Object.values(fileRequest({}, {did: D, type: "tab", wid: null, eid: E, mode: "write"}, 1000))[0];
  assert.equal(approve(empty, write, ctx).ok, false);
  // Another document's request is not granted from this page.
  const elsewhere = Object.values(fileRequest({}, {did: MINE, type: "tab", wid: null, eid: E, mode: "read"}, 1000))[0];
  assert.equal(approve(empty, elsewhere, ctx).ok, false);
});

test("a version-granted tab is reported as authorized at that version", async () => {
  const p = checkPolicy(grantVersionTab(empty, D, V, E));
  const urls = [`https://cad.onshape.com/documents/${D}/v/${V}/e/${E}`, `https://cad.onshape.com/documents/${D}/w/${W}/e/${E}`];
  const browser = {tabs: {query: async () => urls.map((url, i) => ({id: i + 1, windowId: 1, active: false, title: "Lib", url}))},
    windows: {getLastFocused: async () => ({id: 1, focused: true})}};
  const {tabs} = await tabContext(browser, p);
  assert.deepEqual(tabs.map(t => t.authorized), [true, false]);
});
