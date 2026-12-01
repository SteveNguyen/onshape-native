import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {classify, authorize, applyPolicy, recordCreated, effectivePolicy, didFromUrl, targetFromUrl, docName, docLabel,
  jobKey, AccessError, NATIVE_READS, NATIVE_KNOWN} from '../extension/policy.js';

const A = 'a'.repeat(24), B = 'b'.repeat(24), C = 'c'.repeat(24), W = 'e'.repeat(24), E = 'f'.repeat(24);
const W2 = '1'.repeat(24), E2 = '2'.repeat(24), V = '3'.repeat(24);
// "Whole document A, read+write, tab actions on": what the v1 tests meant by an authorized document.
// The popup cannot grant "*" (all branches), so it comes from a worker-created entry.
const createdDoc = {source: 'created', added: 1, branches: {'*': {all: 'write', tabs: {}}}, actions: {tabs: true}};
// Creating documents is off by default; these helpers opt in so the other tests can create (see the dedicated test below).
const policy = (admin = false, extra = {}) => admin
  ? effectivePolicy({version: 2, docs: {[A]: {branches: {[W]: {all: 'write', tabs: {}}}, actions: {admin: true, tabs: true}}}, allow_create_documents: true, ...extra})
  : effectivePolicy({version: 2, docs: {}, allow_create_documents: true, ...extra}, {docs: {[A]: createdDoc}});
// Popup-only v2 policy (effective form).
const v2 = (docs, extra = {}) => effectivePolicy({version: 2, docs, allow_create_documents: true, ...extra});
const rest = (path, method = 'GET', more = {}) => ({kind: 'rest', method, path, query: {}, body: null, ...more});
const allowed = (job, p = policy(), ...more) => assert.doesNotThrow(() => authorize(job, p, ...more));
const refused = (job, pattern, p = policy(), ...more) => assert.throws(() => authorize(job, p, ...more), pattern);
const b64 = text => Buffer.from(text, 'latin1').toString('base64');
// Multipart body as httpx/browsers encode it: CRLF before every delimiter.
const form = (fields = [], files = [], boundary = 'XyZ') => {
  let text = '';
  for (const [name, value] of fields) text += `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  for (const [name, value] of files) text += `--${boundary}\r\nContent-Disposition: form-data; name="${name}"; filename="a.step"\r\nContent-Type: application/octet-stream\r\n\r\n${value}\r\n`;
  return {content_type: `multipart/form-data; boundary=${boundary}`, body_base64: b64(text + `--${boundary}--\r\n`)};
};
// Needs compared as a set, independent of order and key order.
const stable = v => JSON.stringify(v, Object.keys(v).sort());
const tab = (did, wid, eid, mode) => ({did, type: 'tab', wid, eid, mode});
const overview = did => ({did, type: 'overview'});
const action = (did, name) => ({did, type: 'action', action: name});
const branch = (did, wid, mode) => ({did, type: 'branch', wid, mode});
const branchWrite = (did, wid) => ({did, type: 'branch_write', wid});
const needs = (job, expected, msg) => assert.deepEqual(classify(job).needs.map(stable).sort(), expected.map(stable).sort(), msg ?? job.path ?? job.kind);
const hasNeed = (job, need) => assert.ok(classify(job).needs.map(stable).includes(stable(need)), `${job.path ?? job.kind} needs ${stable(need)}`);

test('targeted kinds use target.did', () => {
  const ui = policy(false, {allow_ui_fallback: true});
  for (const kind of ['native', 'state', 'schema', 'open', 'ui_inspect', 'ui_action', 'display']) {
    assert.deepEqual([...new Set(classify({kind, target: {did: A, wid: W, eid: E}}).needs.map(n => n.did))], [A]);
    allowed({kind, target: {did: A, wid: W, eid: E}}, ui);
    refused({kind, target: {did: B, wid: W, eid: E}}, new RegExp(`document ${B}.*popup`), ui);
  }
  assert.throws(() => classify({kind: 'state'}));
  assert.throws(() => classify({kind: 'state', target: {did: A, wid: 'x', eid: E}}));
  assert.throws(() => classify({kind: 'unknown'}));
});

test('externaldata file ids are not documents (live STEP export download)', () => {
  allowed(rest(`/api/v10/documents/d/${A}/externaldata/${C}`));
  refused(rest(`/api/v10/documents/d/${B}/externaldata/${C}`), new RegExp(`Document ${B} is not authorized`));
});

test('UI fallback needs its own popup opt-in, even with admin', () => {
  for (const kind of ['ui_inspect', 'ui_action']) {
    refused({kind, target: {did: A, wid: W, eid: E}}, /UI fallback.*popup/, policy(true));
    // A non-boolean flag is malformed, never an opt-in.
    assert.throws(() => policy(true, {allow_ui_fallback: 'true'}), /malformed/);
  }
  allowed({kind: 'state', target: {did: A, wid: W, eid: E}});
});

test('creating documents needs the allow_create_documents opt-in (create and workspace copy)', () => {
  const create = rest('/api/v6/documents', 'POST', {body: {name: 'x'}});
  const copy = rest(`/api/v6/documents/${A}/workspaces/${W}/copy`, 'POST', {body: {newName: 'x'}});
  const off = {version: 2, docs: {[A]: {branches: {[W]: {all: 'read', tabs: {}}}}}};
  const offP = effectivePolicy(off), onP = effectivePolicy({...off, allow_create_documents: true});
  refused(create, /Creating documents is disabled.*allow creating new documents.*popup/, offP);
  refused(create, /Creating documents is disabled/, effectivePolicy({...off, allow_create_documents: false}));
  allowed(create, onP);
  // The copy keeps its whole-branch read need, and the flag alone is not enough.
  refused(copy, /Creating documents is disabled/, offP);
  refused(copy, /whole branch/, effectivePolicy({version: 2, docs: {}, allow_create_documents: true}));
  allowed(copy, onP);
  // Not an AccessError: no access request is filed.
  assert.throws(() => authorize(create, offP), e => !(e instanceof AccessError));
  assert.throws(() => authorize(copy, offP), e => !(e instanceof AccessError));
  // Other routes are unaffected.
  allowed(rest(`/api/v6/documents/${A}`), offP);
  // moveelement with isNewDocument creates a document: needs the flag on top of admin.
  const mv = body => rest(`/api/v6/documents/d/${A}/w/${W}/moveelement`, 'POST', {body});
  const adminOff = policy(true, {allow_create_documents: false}), adminOn = policy(true);
  for (const body of [{isNewDocument: true}, {ISNEWDOCUMENT: 'true'}, {x: {isNewDocument: [false, true]}}]) {
    refused(mv(body), /Creating documents is disabled/, adminOff);
    allowed(mv(body), adminOn);
    refused(mv(body), /admin/i, effectivePolicy({...off, allow_create_documents: true}));
  }
  for (const body of [{isNewDocument: false}, {isNewDocument: 'false'}, {isNewDocument: null}, {isNewDocument: 0}, {name: 'x'}]) {
    allowed(mv(body), adminOff);
    assert.equal(classify(mv(body)).creates, undefined);
  }
});

test('native bodies are scanned for other documents', () => {
  const insert = body => ({kind: 'native', target: {did: A, wid: W, eid: E}, command: 'ui.assembly.GBTUiAssemblyInsertOccurrence', body});
  refused(insert({insertables: [{documentId: B, versionId: W, elementId: E}]}), new RegExp(B));
  refused(insert({insertables: [{namespace: `d${B}::v${W}::e${E}::m${W}`}]}), new RegExp(B));
  allowed(insert({insertables: [{documentId: A, versionId: W, elementId: E, microversionId: C}]}));
});

test('rest path document ids are extracted in every encoding and casing', () => {
  for (const path of [`/api/v10/documents/${A}`, `/api/partstudios/d/${A}/w/${W}/e/${E}/features`,
    `/api/v6/documents/d/${A}/w/${W}/contents`, `/api/v6/documents/D/${A.toUpperCase()}/w/${W}/elements`,
    `/api/v6/documents/d%2F${A}%2Fw%2F${W}%2Fcontents`, `/api/documents//${A}`]) {
    assert.deepEqual([...new Set(classify(rest(path)).needs.map(n => n.did))], [A], path);
    allowed(rest(path));
  }
  for (const path of [`/api/v6/documents/d%2F${B}%2Fw%2F${W}%2Fcontents`, `/api/v6/documents/D/${B.toUpperCase()}/w/${W}/contents`,
    `/api/v6/documents/${B}`, `/api/v6/partstudios/D/${B.toUpperCase()}/w/${W}/e/${E}`]) refused(rest(path), new RegExp(B));
  // Unclassified routes are refused whatever document they name.
  for (const path of [`/api/v6/partstudios/d%2F${B}%2Fw`, `/api/v6/documents/${A}/d/${B}`, `/api/v6/documents/${A}/x/${B}`,
    `/api/v6/thumbnails/document/${B}`]) refused(rest(path), /not classified/);
  refused(rest(`/api/v6/elements/copyelement/${B}/workspace/${W}`, 'POST'), new RegExp(B));
  refused(rest(`/api/v6/elements/translatorFormats/${B}/w/${W}/${E}`), new RegExp(B));
});

test('non-canonical paths are refused before parsing', () => {
  for (const path of [`/api/v6/documents/${A};x=1`, `/api/v6/documents/${A}%3Bx`, `/api/v6/partstudios/d%252F${A}%252Fw`,
    `/api/v6/documents/${A.slice(0, 5)}\t${A.slice(5)}`, `/api/v6/documents/${A}%09`, `/api/v6/documents/${A}\n`, `/api/v6/documents/${A}\x00`,
    `/api/v6/documents\\${A}`, `/api/v6/documents%5C${A}`, `/api/v6/documents/${A}?x=1`, `/api/v6/documents/${A}%23x`, '/api/v6/%E0%A4%A']) {
    refused(rest(path), /canonical/i);
  }
});

test('reviewer bypasses are refused', () => {
  const ps = `/api/v6/partstudios/d/${A}/w/${W}/e/${E}`;
  const json = body => ({content_type: 'application/JSON', body_base64: b64(JSON.stringify(body))});
  for (const [job, pattern] of [
    [rest(`/api/v6/documents/${A}`, 'POST', {body: {isPublic: true}}), /admin/i],
    [rest(`/api/v6/assemblies/d/${A}/w/${W}/e/${E}/instances`, 'POST', {body: {documentId: B}}), new RegExp(B)],
    // Raw bodies are opaque unless multipart.
    [rest(`/api/v6/documents/${A}`, 'POST', json({isPublic: true})), /multipart/],
    [rest(`/api/v6/assemblies/d/${A}/w/${W}/e/${E}/instances`, 'POST', json({documentId: B, versionId: W, elementId: E})), /multipart/],
    [rest('/api/v6/documents', 'POST', json({name: 'x', isPublic: true})), /multipart/],
    // Admin-equivalent fields.
    [rest(`/api/v6/documents/${A}`, 'POST', {body: {ownerId: 'team', ownerType: 1}}), /admin.*ownerId/i],
    [rest(`/api/v6/documents/${A}`, 'POST', {body: {parentId: 'folder', projectId: 'project'}}), /admin/i],
    [rest(`/api/v6/documents/${A}/workspaces/${W}/copy`, 'POST', {body: {newName: 'x', parentId: 'folder'}}), /admin/i],
    [rest(`${ps}/translations`, 'POST', {body: {formatName: 'STEP', emailTo: ['evil@example.com'], emailLink: true}}), /admin/i],
    [rest(`/api/v6/translations/d/${A}/w/${W}`, 'POST', {body: {makePublic: true}}), /admin/i],
    // Cross-document references under other key names.
    [rest(`${ps}/features`, 'POST', {body: {feature: {parameters: [{namespace: `d${B}::v${W}::e${E}::m${W}`}]}}}), new RegExp(B)],
    [rest(`/api/v6/documents/d/${A}/w/${W}/e/${E}/x`, 'GET', {query: {documentIds: `${B},${A}`}}), new RegExp(B)],
    // Double decoding, matrix parameters and tabs.
    [rest(`/api/v6/thumbnails/document/${B};x=%252Fd%252F${A}`), /canonical/i],
    [rest(`/api/v6/documents;x=%252Fd%252F${A}/${B.slice(0, 5)}\t${B.slice(5)}`), /canonical/i],
  ]) refused(job, pattern);
  refused({kind: 'native', target: {did: A, wid: W, eid: E}, command: 'ui.assembly.GBTUiAssemblyInsertOccurrence',
    body: {insertables: [{documentId: B, versionId: W, elementId: E}]}}, new RegExp(B));
});

test('default-deny id scan: any 24-hex token outside SAFE_ID_KEYS must be authorized', () => {
  const path = `/api/v6/partstudios/d/${A}/w/${W}/e/${E}/features`;
  refused(rest(path, 'GET', {query: {linkDocumentId: B}}), new RegExp(B));
  refused(rest(path, 'GET', {query: {documentId: [A, B]}}), new RegExp(B));
  refused(rest(path, 'GET', {query: {anything: B}}), new RegExp(B));
  for (const body of [{feature: {parameters: [{namespace: 'x', linkDocumentId: B}]}}, {documentIdSource: B}, {SourceDocumentId: B.toUpperCase()},
    {note: `see ${B} here`}, {href: `https://cad.onshape.com/api/documents/${B}/w/${W}`}, {list: `${A},${B}`}, {[B]: 1},
    {elementId: {documentId: B}}, {ref: `x_${B}`}]) refused(rest(path, 'POST', {body}), new RegExp(B), policy());
  // Deep nesting cannot hide ids.
  let deep = {documentId: B}; for (let i = 0; i < 50; i++) deep = {x: deep};
  refused(rest(path, 'POST', {body: deep}), /nesting/);
  // Non-document ids are allowed under their own keys only.
  allowed(rest(path, 'POST', {body: {feature: {linkDocumentId: A, nodeId: B, featureId: B, importMicroversion: B, parameters: [{documentVersionId: B}]},
    documentId: 'not-an-id', elementId: B, elementIds: [B, C], workspaceId: B, versionId: B, microversionId: B, sourceMicroversion: B,
    partId: B, propertyId: B, groupId: B}}));
  // Version and element namespace parts are not documents; longer hex runs (hashes) are not ids.
  allowed(rest(path, 'POST', {body: {namespace: `d${A}::v${B}::e${C}::m${B}`, hash: 'b'.repeat(40)}}));
});

test('raw bodies: only multipart, with text fields scanned and file parts opaque', () => {
  const upload = `/api/v6/blobelements/d/${A}/w/${W}`;
  allowed(rest(upload, 'POST', form([['encodedFilename', 'part.step']], [['file', `solid ${B} data`]])));
  allowed(rest(upload, 'POST', {...form([['translate', 'true']]), content_type: 'Multipart/Form-Data; boundary="XyZ"'}));
  refused(rest(upload, 'POST', form([['parentDocumentId', B]])), new RegExp(B));
  refused(rest(upload, 'POST', form([['meta', `{"documentId":"${B}"}`]])), new RegExp(B));
  refused(rest(upload, 'POST', form([['isPublic', 'true']])), /admin/i);
  refused(rest(upload, 'POST', form([['ownerId', 'company']])), /admin/i);
  refused(rest(upload, 'POST', form([['meta', '{"makePublic":true}']])), /admin/i);
  refused(rest(upload, 'POST', {...form([['translate', 'true']]), query: {makePublic: 'true'}}), /admin/i);
  allowed(rest(upload, 'POST', form([['isPublic', 'false']])));
  // A fake header inside a text value is not a file part to the server.
  const sneaky = form([['note', `x--XyZ\r\nContent-Disposition: form-data; name="f"; filename="y"\r\n\r\n${B}`]]);
  refused(rest(upload, 'POST', sneaky), new RegExp(B));
  refused(rest(upload, 'POST', form([['a; filename=b', B]])), new RegExp(B));
  refused(rest(upload, 'POST', {content_type: 'multipart/form-data', body_base64: b64('x')}), /multipart/);
  refused(rest(upload, 'POST', {content_type: 'text/plain', body_base64: b64('x')}), /multipart/);
  refused(rest(upload, 'POST', {body_base64: b64('{}')}), /multipart/);
});

test('rest without a path document id is refused except a small allowlist', () => {
  for (const job of [rest('/api/v6/documents'), rest('/api/v6/webhooks', 'POST'), rest(`/api/v6/translations/${C}`, 'POST'),
    rest('/api/folders/x'), rest('/api/v6/users/sessioninfo', 'POST'), rest('/api/v6/documents/search', 'POST'),
    rest(`/api/v6/comments/${E}`), rest(`/api/v6/comments/${E}/attachment`, 'POST', form([], [['file', 'png']])),
    rest('/api/v6/comments'), rest('/api/v6/comments', 'GET', {query: {did: 'not-an-id'}}),
    rest('/api/v6/thumbnails/abc'), rest('/api/v6/translations/translationformats', 'POST')]) refused(job, /no document id/i, policy());
  allowed(rest('/api/users/sessioninfo'));
  allowed(rest('/api/v10/users/sessioninfo'));
  allowed(rest('/api/v10/documents', 'POST', {body: {name: 'New'}}));
  allowed(rest(`/api/v6/translations/${C}`));
  allowed(rest('/api/v6/translations/translationformats'));
  // The public Standard Content catalog is a read; nothing else under standardcontent without a document.
  allowed(rest('/api/v10/standardcontent/list', 'GET', {query: {standard: 'ISO'}}));
  refused(rest('/api/v10/standardcontent/list', 'POST'), /no document id/i, policy());
  // The comments collection is scoped by its document and element, which must be granted.
  allowed(rest('/api/v6/comments', 'GET', {query: {did: A, eid: E}}));
  allowed(rest('/api/v6/comments', 'POST', {body: {documentId: A, workspaceId: W, elementId: E, message: 'hi'}}));
  refused(rest('/api/v6/comments', 'GET', {query: {did: B, eid: E}}), new RegExp(`document ${B}`));
  refused(rest('/api/v6/comments', 'POST', {body: {documentId: B, elementId: E, message: 'hi'}}), new RegExp(`document ${B}`));
});

test('reviewer regressions: legitimate document-scoped endpoints are allowed', () => {
  // structure_service duplicate_element
  allowed(rest(`/api/v6/elements/copyelement/${A}/workspace/${W}`, 'POST', {body: {documentIdSource: A, workspaceIdSource: W, elementIdSource: E}}));
  refused(rest(`/api/v6/elements/copyelement/${A}/workspace/${W}`, 'POST', {body: {documentIdSource: B, workspaceIdSource: W, elementIdSource: E}}), new RegExp(B));
  allowed(rest(`/api/v6/elements/translatorFormats/${A}/w/${W}/${E}`));
  // Document thumbnails render tab content: not an overview read, refused under v2.
  refused(rest(`/api/v6/thumbnails/document/${A}`), /not classified/);
  refused(rest(`/api/v6/thumbnails/document/${A}/version/${W}`), /not classified/);
  allowed(rest('/api/v6/comments', 'GET', {query: {documentId: A, eid: E}}));
  allowed(rest('/api/v6/translations/translationformats'));
  // api_upload to a document-scoped multipart endpoint.
  allowed(rest(`/api/v6/blobelements/d/${A}/w/${W}`, 'POST', form([['encodedFilename', 'part.step']], [['file', 'solid']])));
  allowed({kind: 'tabs'});
});

test('admin endpoints need per-document admin; segments match exactly', () => {
  for (const [path, method] of [[`/api/v6/documents/${A}/share`, 'POST'], [`/api/v6/documents/${A}/SHARE`, 'POST'],
    [`/api/v6/documents/${A}/share.json`, 'POST'], [`/api/v6/documents/${A}/unshare/${E}`, 'DELETE'], [`/api/v6/documents/${A}/acl`, 'GET'],
    [`/api/v6/documents/${A}/permissionset`, 'GET'], [`/api/v6/documents/d/${A}/publicaccess`, 'POST'],
    [`/api/v6/documents/${A}/webhooks`, 'POST'], [`/api/v6/documents/${A}/owner`, 'POST'], [`/api/v6/documents/${A}/movetofolder`, 'POST'],
    [`/api/v6/documents/${A}`, 'DELETE'], [`/api/documents/d/${A}`, 'DELETE'], [`/api/v6/documents/${A}/sharewithsupport`, 'POST']]) {
    // "permissionset" is not the "permission" segment: not admin, and not a classified route either.
    if (path.endsWith('permissionset')) { refused(rest(path, method), /not classified/, policy(true)); continue; }
    if (path.includes('/unshare/')) { refused(rest(path, method), new RegExp(E)); continue; }  // the entry id is default-denied
    assert.equal(classify(rest(path, method)).admin, true, path);
    hasNeed(rest(path, method), action(A, 'admin'));
    refused(rest(path, method), /admin/i);
    allowed(rest(path, method), policy(true));
  }
  // Ids and unrelated words are never admin by substring.
  assert.equal(classify(rest(`/api/v6/elements/d/${A}/w/${W}/e/${E}`, 'DELETE')).admin, false);
  assert.equal(classify(rest(`/api/v6/partstudios/d/${A}/w/${W}/e/${E}/features/featureid/Fowner1`, 'POST')).admin, false);
  allowed(rest(`/api/v6/elements/d/${A}/w/${W}/e/${E}`, 'DELETE'));
  // Admin on one document never covers another referenced one.
  refused(rest(`/api/v6/documents/${A}/share`, 'POST', {body: {documentId: B}}), /not authorized/, policy(true));
  const both = v2({[A]: {branches: {[W]: {all: 'write'}}, actions: {admin: true}}, [B]: {branches: {[W]: {all: 'write'}}}});
  refused(rest(`/api/v6/documents/${A}/share`, 'POST', {query: {linkDocumentId: B}}), new RegExp(`admin.*${B}|${B}.*admin`, 'i'), both);
});

test('admin body fields need per-document admin; falsy values do not', () => {
  // A whole-branch copy is not admin by itself, so the body fields decide.
  const copy = `/api/v6/documents/${A}/workspaces/${W}/copy`;
  for (const body of [{ownerId: 'x'}, {ownerType: 1}, {parentId: 'f'}, {projectId: 'p'}, {makePublic: true}, {isPublic: 'true'}, {isPublic: 1},
    {publicAccess: true}, {emailTo: ['x@y']}, {emailLink: true}, {anonymousAllowsExport: true}, {shareAction: 'x'}, {nested: [{EmailMessage: 'hi'}]}]) {
    assert.equal(classify(rest(copy, 'POST', {body})).admin, true, JSON.stringify(body));
    refused(rest(copy, 'POST', {body}), /admin/i);
    allowed(rest(copy, 'POST', {body}), policy(true));
  }
  for (const body of [{isPublic: false}, {makePublic: false}, {emailTo: []}, {emailLink: false}, {ownerType: 0}, {parentId: null}, {name: 'owner'}])
    assert.equal(classify(rest(copy, 'POST', {body})).admin, false, JSON.stringify(body));
  // Document attributes are admin whatever the body says.
  assert.equal(classify(rest(`/api/v6/documents/${A}`, 'POST', {body: {name: 'x'}})).admin, true);
  // GET queries carry no admin fields; createDocument with admin fields names no authorized document.
  assert.equal(classify(rest(`/api/v6/documents/${A}`, 'GET', {query: {ownerId: 'x'}})).admin, false);
  refused(rest('/api/v6/documents', 'POST', {body: {name: 'x', isPublic: true}}), /admin/i, policy(true));
  refused(rest('/api/v6/documents', 'POST', {body: {name: 'x', parentId: 'folder'}}), /admin/i, policy(true));
  allowed(rest('/api/v6/documents', 'POST', {body: {name: 'x', isPublic: false}}));
});

test('tabs are never refused and malformed policy fails closed', () => {
  // Default parameters would swallow `undefined`; call authorize directly.
  assert.doesNotThrow(() => authorize({kind: 'tabs'}, undefined));
  assert.throws(() => authorize(rest(`/api/v6/documents/${A}`), undefined), /not authorized/);
  // authorize takes the effective (v2) policy; anything else, including a raw v1 policy, fails closed.
  for (const bad of [null, 'x', [], {docs: []}, {docs: {[A]: true}}, {docs: null}, {docs: {[A]: {admin: true}}},
    {version: 2, docs: {[A]: true}}, {version: 2, docs: {[A]: {branches: []}}}]) refused({kind: 'tabs'}, /policy/i, bad);
});

test('worker overwrites bridge-supplied trust fields from policy', () => {
  const job = {kind: 'state', target: {did: A, wid: W, eid: E}, admin_allowed: true, allow_untested_native: true};
  const trusted = applyPolicy(job, policy());
  assert.equal(trusted.admin_allowed, false); assert.equal(trusted.allow_untested_native, false);
  assert.equal(job.admin_allowed, true, 'input job is not mutated');
  const elevated = applyPolicy(job, policy(true, {allow_untested_native: true}));
  assert.equal(elevated.admin_allowed, true); assert.equal(elevated.allow_untested_native, true);
  assert.equal(applyPolicy({kind: 'tabs', admin_allowed: true}, policy(true)).admin_allowed, false);
  assert.throws(() => applyPolicy({...job, target: {did: B, wid: W, eid: E}}, policy(true)), new RegExp(B));
});

test('effective policy merges worker-created documents under popup entries', () => {
  const created = {docs: {[C]: createdDoc}};
  const merged = effectivePolicy({version: 2, docs: {[A]: {branches: {[W]: {all: 'read'}}}}}, created);
  assert.deepEqual(Object.keys(merged.docs).sort(), [A, C]);
  allowed(rest(`/api/v6/documents/${C}`), merged);
  // The popup's entry (e.g. an admin toggle on a created document) wins.
  assert.equal(effectivePolicy({version: 2, docs: {[C]: {actions: {admin: true}}}}, created).docs[C].actions.admin, true);
  assert.deepEqual(effectivePolicy(undefined, undefined).docs, {});
  for (const bad of [null, [], {docs: {[C]: true}}]) assert.throws(() => effectivePolicy({version: 2, docs: {}}, bad), /policy/i);
});

const FULL = {versions: true, branches: true, tabs: true, merge: true, admin: false};
const star = (name, added = 5) => ({source: 'created', added, ...(name ? {name} : {}), branches: {'*': {all: 'write', tabs: {}}}, actions: FULL});
const ok = body => ({status: 200, body});

test('create document authorizes it fully except admin', () => {
  const popup = {version: 2, docs: {}};
  const create = rest('/api/v10/documents', 'POST', {body: {name: 'New'}});
  assert.deepEqual(recordCreated(create, ok({id: C}), popup, {}, 5), {docs: {[C]: star()}});
  assert.equal(recordCreated(create, ok({id: C, name: ' New '}), popup, {}, 5).docs[C].name, 'New');
  // Existing entries are preserved and inputs are not mutated.
  const prior = {docs: {[B]: star(undefined, 1)}, grants: {[B]: {branches: {[W]: {tabs: {}}}}}};
  const snapshot = structuredClone(prior);
  const out = recordCreated(create, ok({id: C}), popup, prior, 5);
  assert.deepEqual(Object.keys(out.docs).sort(), [B, C]);
  assert.deepEqual(out.grants, prior.grants);
  assert.deepEqual(prior, snapshot);
  // The created document is usable through the effective policy, but admin stays off.
  const eff = effectivePolicy(popup, out);
  allowed(rest(`/api/v6/documents/${C}`), eff);
  refused(rest(`/api/v6/documents/${C}/share`, 'POST'), /admin/i, eff);
  for (const bad of [{status: 403, body: {id: C}}, {error: 'failed'}, ok({id: 'not-hex'}), ok({}), {status: 200}, {status: 300, body: {id: C}}])
    assert.equal(recordCreated(create, bad, popup), null);
  assert.equal(recordCreated(rest('/api/v10/documents'), ok({id: C}), popup), null);
  assert.equal(recordCreated(rest(`/api/v6/documents/${A}/workspaces/${W}`, 'POST'), ok({id: C}), popup), null);
});

test('workspace copy needs whole-branch read', () => {
  const copy = rest(`/api/v6/documents/${A}/workspaces/${W}/copy`, 'POST', {body: {newName: 'Copy'}});
  const tabOnly = {version: 2, docs: {[A]: {branches: {[W]: {tabs: {[E]: {mode: 'write'}}}}}}, allow_create_documents: true};
  const whole = {version: 2, docs: {[A]: {branches: {[W]: {all: 'read'}}}}, allow_create_documents: true};
  refused(copy, /whole branch/i, effectivePolicy(tabOnly));
  allowed(copy, effectivePolicy(whole));
  const res = ok({newDocumentId: C, newDocumentName: ' Copy of X '});
  assert.deepEqual(recordCreated(copy, res, whole, {}, 5), {docs: {[C]: star('Copy of X')}});
  // Defense in depth: no whole-branch read, nothing recorded.
  assert.equal(recordCreated(copy, res, tabOnly, {}, 5), null);
  // Another branch's whole read does not count.
  const other = rest(`/api/v6/documents/${A}/workspaces/${W2}/copy`, 'POST');
  assert.equal(recordCreated(other, res, whole, {}, 5), null);
  // A created document ("*") is a readable source.
  const fromB = rest(`/api/v6/documents/${B}/workspaces/${W}/copy`, 'POST');
  assert.equal(recordCreated(fromB, res, whole), null);
  assert.ok(recordCreated(fromB, res, whole, {docs: {[B]: star()}}, 5).docs[C]);
  assert.equal(recordCreated(copy, ok({newDocumentId: 'bad'}), whole), null);
});

test('new branch inherits only granted tabs', () => {
  const branches = rest(`/api/v6/documents/d/${A}/workspaces`, 'POST', {body: {name: 'b', versionId: V}});
  const popup = {version: 2, docs: {[A]: {actions: FULL, branches: {
    [W]: {all: 'read', tabs: {[E]: {mode: 'write'}}},
    [W2]: {tabs: {[E]: {mode: 'read'}, [E2]: {mode: 'read'}}}}}}};
  const NEW = '4'.repeat(24);
  const out = recordCreated(branches, ok({id: NEW}), popup, {}, 5);
  assert.deepEqual(out.grants, {[A]: {branches: {[NEW]: {all: 'read', tabs: {[E]: {mode: 'write'}, [E2]: {mode: 'read'}}}}}});
  const eff = effectivePolicy(popup, out);
  assert.equal(branchModeOf(eff, NEW), 'read');
  // Nothing outside the union: no "*", no actions, other docs untouched.
  assert.equal(out.grants[A].branches['*'], undefined);
  assert.equal(out.docs, undefined);
  // Tab-only doc: only those tabs.
  const tabsOnly = {version: 2, docs: {[A]: {actions: FULL, branches: {[W]: {tabs: {[E]: {mode: 'write'}}}}}}};
  assert.deepEqual(recordCreated(branches, ok({id: NEW}), tabsOnly, {}, 5).grants[A].branches[NEW], {tabs: {[E]: {mode: 'write'}}});
  // A created document ("*") already covers new branches; a doc with no grants has nothing to inherit.
  assert.equal(recordCreated(branches, ok({id: NEW}), {version: 2, docs: {}}, {docs: {[A]: star()}}), null);
  assert.equal(recordCreated(branches, ok({id: NEW}), {version: 2, docs: {[A]: {actions: FULL}}}), null);
  assert.equal(recordCreated(branches, ok({id: 'bad'}), popup), null);
  assert.equal(recordCreated(branches, {status: 500, body: {id: NEW}}, popup), null);
  // Existing created grants are preserved and the inputs are not mutated.
  const prior = {grants: {[A]: {branches: {[W2]: {tabs: {[E2]: {mode: 'read'}}}}}}};
  const snapshot = structuredClone(prior);
  const again = recordCreated(branches, ok({id: NEW}), popup, prior, 5);
  assert.deepEqual(again.grants[A].branches[W2], prior.grants[A].branches[W2]);
  assert.ok(again.grants[A].branches[NEW]);
  assert.deepEqual(prior, snapshot);
});
const branchModeOf = (eff, wid) => eff.docs[A].branches[wid]?.all;

test('created tab gets write', () => {
  const popup = {version: 2, docs: {[A]: {actions: FULL, branches: {[W]: {tabs: {[E]: {mode: 'write'}}}}}}};
  const NEW = '5'.repeat(24);
  const routes = [`/api/v6/partstudios/d/${A}/w/${W}`, `/api/v6/assemblies/d/${A}/w/${W}`, `/api/v6/featurestudios/d/${A}/w/${W}`,
    `/api/v6/blobelements/d/${A}/w/${W}`, `/api/v6/variables/d/${A}/w/${W}/variablestudio`, `/api/v6/drawings/d/${A}/w/${W}/create`,
    `/api/v6/translations/d/${A}/w/${W}`, `/api/v6/elements/copyelement/${A}/workspace/${W}`];
  for (const path of routes) {
    const job = rest(path, 'POST', {body: {name: 'x'}});
    const out = recordCreated(job, ok({id: NEW}), popup, {}, 5);
    assert.deepEqual(out, {grants: {[A]: {branches: {[W]: {tabs: {[NEW]: {mode: 'write'}}}}}}}, path);
    assert.equal(effectivePolicy(popup, out).docs[A].branches[W].tabs[NEW].mode, 'write');
  }
  const copy = rest(`/api/v6/elements/copyelement/${A}/workspace/${W}`, 'POST');
  assert.ok(recordCreated(copy, ok({newElementId: NEW}), popup, {}, 5).grants[A].branches[W].tabs[NEW]);
  assert.ok(recordCreated(copy, ok({elementId: NEW}), popup, {}, 5).grants[A].branches[W].tabs[NEW]);
  // Existing grants for the branch are kept alongside.
  const prior = {grants: {[A]: {branches: {[W]: {tabs: {[E2]: {mode: 'read'}}}, [W2]: {tabs: {}}}}}};
  const snapshot = structuredClone(prior);
  const out = recordCreated(copy, ok({id: NEW}), popup, prior, 5);
  assert.deepEqual(Object.keys(out.grants[A].branches[W].tabs).sort(), [E2, NEW].sort());
  assert.ok(out.grants[A].branches[W2]);
  assert.deepEqual(prior, snapshot);
  // Without a document entry the grant is meaningless: nothing recorded. Bad ids and non-tab routes record nothing.
  assert.equal(recordCreated(copy, ok({id: NEW}), {version: 2, docs: {}}), null);
  assert.equal(recordCreated(copy, ok({id: 'bad'}), popup), null);
  assert.equal(recordCreated(copy, ok({}), popup), null);
  assert.equal(recordCreated(rest(`/api/v6/documents/d/${A}/w/${W}/moveelement`, 'POST'), ok({id: NEW}), popup), null);
  assert.equal(recordCreated(rest(`/api/v6/partstudios/d/${A}/w/${W}/e/${E}`, 'POST'), ok({id: NEW}), popup), null);
});

test('failed responses record nothing', () => {
  const popup = {version: 2, docs: {[A]: {actions: FULL, branches: {[W]: {all: 'write'}}}}};
  const jobs = [rest('/api/v10/documents', 'POST'), rest(`/api/v6/documents/${A}/workspaces/${W}/copy`, 'POST'),
    rest(`/api/v6/documents/d/${A}/workspaces`, 'POST'), rest(`/api/v6/partstudios/d/${A}/w/${W}`, 'POST')];
  for (const job of jobs) for (const bad of [{status: 400, body: {id: C}}, {status: 199, body: {id: C}}, {error: 'x'}, undefined, null])
    assert.equal(recordCreated(job, bad, popup), null);
  assert.equal(recordCreated({...jobs[0], kind: 'native'}, ok({id: C}), popup), null);
  assert.equal(recordCreated({...jobs[0], method: 'GET'}, ok({id: C}), popup), null);
});

test('document names are bounded optional strings, labelled "name — id"', () => {
  assert.equal(docName(`  ${'x'.repeat(200)}  `), 'x'.repeat(120));
  assert.equal(docName('  Gearbox | Onshape '), 'Gearbox | Onshape');
  for (const bad of [undefined, null, 5, {}]) assert.equal(docName(bad), '');
  assert.equal(docLabel(A, {name: 'Gearbox'}), `Gearbox — ${A}`);
  assert.equal(docLabel(A, {}), A);
  // Optional name keeps entries valid; a non-string name is malformed.
  assert.doesNotThrow(() => authorize(rest(`/api/v6/documents/${A}`), v2({[A]: {name: 'Gearbox', branches: {[W]: {tabs: {[E]: {mode: 'read'}}}}}})));
  assert.throws(() => v2({[A]: {name: 5}}), /policy/i);
  assert.throws(() => effectivePolicy({version: 2, docs: {}}, {docs: {[C]: {name: ['x']}}}), /policy/i);
  const popup = {version: 2, docs: {[A]: {branches: {[W]: {all: 'read'}}}}};
  const copy = rest(`/api/v6/documents/${A}/workspaces/${W}/copy`, 'POST', {body: {newName: 'Copy'}});
  assert.equal(recordCreated(copy, {status: 200, body: {newDocumentId: C, newDocumentName: ' Copy of X '}}, popup, {}, 5).docs[C].name, 'Copy of X');
  const create = rest('/api/v10/documents', 'POST', {body: {name: 'New'}});
  assert.equal(recordCreated(create, {status: 200, body: {id: C, name: 'New'}}, popup, {}, 5).docs[C].name, 'New');
});

test('tab URLs map to document ids and targets', () => {
  assert.equal(didFromUrl(`https://cad.onshape.com/documents/${A}/w/${W}/e/${E}`), A);
  assert.equal(didFromUrl('https://cad.onshape.com/documents'), null);
  assert.equal(didFromUrl(`https://evil.example/documents/${A}/w/${W}`), null);
  assert.equal(didFromUrl(undefined), null);
  assert.deepEqual(targetFromUrl(`https://cad.onshape.com/documents/${A}/w/${W}/e/${E}`), {did: A, wvm: 'w', wvmid: W, eid: E});
  assert.deepEqual(targetFromUrl(`https://cad.onshape.com/documents/${A}/v/${V}/e/${E}?x=1`), {did: A, wvm: 'v', wvmid: V, eid: E});
  assert.deepEqual(targetFromUrl(`https://cad.onshape.com/documents/${A}/m/${V}`), {did: A, wvm: 'm', wvmid: V, eid: null});
  for (const url of [`https://cad.onshape.com/documents/${A}`, `https://evil.example/documents/${A}/w/${W}/e/${E}`,
    `https://cad.onshape.com.evil.example/documents/${A}/w/${W}`, `https://cad.onshape.com/documents/${A}/x/${W}`, 'nope', undefined])
    assert.equal(targetFromUrl(url), null, String(url));
});

// ---- Task 2: classification into needs ----

test('element paths map to tab needs', () => {
  const ps = `/api/v6/partstudios/d/${A}/w/${W}/e/${E}/features`;
  needs(rest(ps), [tab(A, W, E, 'read')]);
  needs(rest(ps, 'POST', {body: {}}), [tab(A, W, E, 'write')]);
  needs(rest(`/api/v6/partstudios/d/${A}/w/${W}/e/${E}/features/featureid/F1`, 'DELETE'), [tab(A, W, E, 'write')]);
  // Versions and microversions are history: read on the tab in any branch, never a write.
  for (const wvm of ['v', 'm']) {
    needs(rest(`/api/v6/partstudios/d/${A}/${wvm}/${V}/e/${E}/features`), [tab(A, null, E, 'read')]);
    assert.throws(() => classify(rest(`/api/v6/partstudios/d/${A}/${wvm}/${V}/e/${E}/features`, 'POST', {body: {}})), /workspace/);
    assert.throws(() => classify(rest(`/api/v6/metadata/d/${A}/${wvm}/${V}/e/${E}`, 'POST', {body: {}})), /workspace/);
  }
  // Paths without a branch segment are read-only too.
  needs(rest(`/api/v6/partstudios/d/${A}/e/${E}/namedViews`), [tab(A, null, E, 'read')]);
  assert.throws(() => classify(rest(`/api/v6/partstudios/d/${A}/e/${E}/namedViews`, 'POST')), /workspace/);
  needs(rest(`/api/v6/elements/translatorFormats/${A}/v/${V}/${E}`), [tab(A, null, E, 'read')]);
  needs(rest(`/api/v6/elements/translatorFormats/${A}/w/${W}/${E}`), [tab(A, W, E, 'read')]);
  // Tab deletion and BOM creation also need the tabs action.
  needs(rest(`/api/v6/elements/d/${A}/w/${W}/e/${E}`, 'DELETE'), [tab(A, W, E, 'write'), action(A, 'tabs')]);
  needs(rest(`/api/v6/assemblies/d/${A}/w/${W}/e/${E}/bomelement`, 'POST'), [tab(A, W, E, 'read'), branchWrite(A, W), action(A, 'tabs')]);
  // Element metadata holds the tab name: renaming a tab is a tabs action.
  needs(rest(`/api/v6/metadata/d/${A}/w/${W}/e/${E}`, 'POST', {body: {}}), [tab(A, W, E, 'write'), action(A, 'tabs')]);
  needs(rest(`/api/v6/metadata/d/${A}/w/${W}/e/${E}`), [tab(A, W, E, 'read')]);
  // A second element in the path is never ignored.
  assert.throws(() => classify(rest(`/api/v6/partstudios/d/${A}/w/${W}/e/${E}/x/e/${E2}`)), /not classified/);
  // An admin segment never classifies a path that names an element; only /api/ paths are classified.
  assert.throws(() => classify(rest(`/api/v6/partstudios/d/${A}/w/${W}/share/e/${E2}`, 'POST')), /not classified/);
  assert.throws(() => classify(rest(`/documents/${A}`)), /api/);
  // Unknown methods are refused.
  assert.throws(() => classify(rest(ps, 'get')), /method/);
  assert.throws(() => classify(rest(ps, 'HEAD')), /method/);
});

test('read-only POSTs are reads', () => {
  for (const tail of ['featurescript', 'idtranslations', 'export', 'export/gltf', 'export/obj', 'export/step', 'translations', 'content/jsonpaths']) {
    needs(rest(`/api/v6/partstudios/d/${A}/w/${W}/e/${E}/${tail}`, 'POST', {body: {}}), [tab(A, W, E, 'read')], tail);
    needs(rest(`/api/v6/partstudios/d/${A}/v/${V}/e/${E}/${tail}`, 'POST', {body: {}}), [tab(A, null, E, 'read')], tail);
    // Read-only POSTs are POST only.
    needs(rest(`/api/v6/partstudios/d/${A}/w/${W}/e/${E}/${tail}`, 'DELETE'), [tab(A, W, E, 'write')], tail);
  }
  needs(rest(`/api/v6/elements/d/${A}/e/${E}/configurationencodings`, 'POST', {body: {}}), [tab(A, null, E, 'read')]);
  // A translation stored in the document creates a tab.
  const tr = `/api/v6/partstudios/d/${A}/w/${W}/e/${E}/translations`;
  needs(rest(tr, 'POST', {body: {storeInDocument: false}}), [tab(A, W, E, 'read')]);
  needs(rest(tr, 'POST', {body: {storeInDocument: 'false'}}), [tab(A, W, E, 'read')]);
  for (const v of [true, 'true', 1]) needs(rest(tr, 'POST', {body: {storeInDocument: v}}), [tab(A, W, E, 'write'), action(A, 'tabs')]);
  needs(rest(tr, 'POST', {body: {StoreInDocument: true}}), [tab(A, W, E, 'write'), action(A, 'tabs')]);
  // Arrays store if any item is not explicitly false.
  needs(rest(tr, 'POST', {body: {storeInDocument: ['false', 'true']}}), [tab(A, W, E, 'write'), action(A, 'tabs')]);
  needs(rest(tr, 'POST', {body: {storeInDocument: ['false', false]}}), [tab(A, W, E, 'read')]);
  needs(rest(tr, 'POST', form([['storeInDocument', 'false'], ['storeInDocument', 'true']])), [tab(A, W, E, 'write'), action(A, 'tabs')]);
  // Updating a blob tab with storeInDocument may create a tab.
  const blob = `/api/v6/blobelements/d/${A}/w/${W}/e/${E}`;
  needs(rest(blob, 'POST', {body: {storeInDocument: true}}), [tab(A, W, E, 'write'), action(A, 'tabs')]);
  needs(rest(blob, 'POST', form([['storeInDocument', 'true']], [['file', 'x']])), [tab(A, W, E, 'write'), action(A, 'tabs')]);
  needs(rest(blob, 'POST', form([['storeInDocument', 'false']], [['file', 'x']])), [tab(A, W, E, 'write')]);
  // Every exporting read-only POST stores into the document the same way, for parts studios and assemblies.
  for (const kind of ['partstudios', 'assemblies']) for (const tail of ['export', 'export/step', 'export/gltf', 'export/obj', 'translations']) {
    needs(rest(`/api/v6/${kind}/d/${A}/w/${W}/e/${E}/${tail}`, 'POST', {body: {storeInDocument: true}}), [tab(A, W, E, 'write'), action(A, 'tabs')], `${kind} ${tail}`);
    for (const wvm of ['v', 'm'])
      assert.throws(() => classify(rest(`/api/v6/${kind}/d/${A}/${wvm}/${V}/e/${E}/${tail}`, 'POST', {body: {storeInDocument: true}})), /workspace/, `${kind} ${wvm} ${tail}`);
  }
});

test('catalog read-only POSTs that can store in the document are not reads when they do', () => {
  const spec = JSON.parse(fs.readFileSync(new URL('../data/openapi.json', import.meta.url), 'utf8'));
  const deref = s => { while (s?.$ref) s = s.$ref.split('/').slice(1).reduce((o, k) => o[k], spec); return s; };
  const stores = (s, seen = new Set()) => {
    s = deref(s); if (!plain(s) || seen.has(s)) return false; seen.add(s);
    if (Object.keys(s.properties ?? {}).some(k => k.toLowerCase() === 'storeindocument')) return true;
    return [...(s.allOf ?? []), ...(s.oneOf ?? []), ...(s.anyOf ?? []), ...Object.values(s.properties ?? {}), s.items].some(x => stores(x, seen));
  };
  const plain = v => v !== null && typeof v === 'object' && !Array.isArray(v);
  const fill = (path, wvm) => path.replace(/\{(wvm|wv|wm)\}/g, wvm).replace(/\{did\}/g, A).replace(/\{eid\}/g, E).replace(/\{\w+\}/g, wvm === 'w' ? W : V);
  let checked = 0;
  for (const [path, ops] of Object.entries(spec.paths)) {
    const op = ops.post;
    if (!op || !Object.values(op.requestBody?.content ?? {}).some(c => stores(c.schema))) continue;
    // Only operations the classifier would otherwise treat as reads.
    let read;
    try { read = classify(rest(`/api/v10${fill(path, 'w')}`, 'POST', {body: {}})).needs.some(n => n.type === 'tab' && n.eid === E && n.mode === 'read'); }
    catch { continue; }
    if (!read) continue;
    hasNeed(rest(`/api/v10${fill(path, 'w')}`, 'POST', {body: {storeInDocument: true}}), tab(A, W, E, 'write'));
    hasNeed(rest(`/api/v10${fill(path, 'w')}`, 'POST', {body: {storeInDocument: true}}), action(A, 'tabs'));
    if (/\{(wvm|wv)\}/.test(path)) assert.throws(() => classify(rest(`/api/v10${fill(path, 'v')}`, 'POST', {body: {storeInDocument: true}})), /workspace/, path);
    checked++;
  }
  assert.ok(checked >= 11, `checked ${checked}`);
});

test('document routes are classified', () => {
  const d = `/api/v6/documents`;
  for (const path of [`${d}/${A}`, `${d}/d/${A}/w/${W}/contents`, `${d}/d/${A}/v/${V}/elements`, `${d}/d/${A}/m/${V}/unitinfo`,
    `${d}/d/${A}/w/${W}/currentmicroversion`, `${d}/d/${A}/w/${W}/documenthistory`,
    `${d}/d/${A}/versions`, `${d}/d/${A}/versions/${V}`, `${d}/d/${A}/workspaces`, `${d}/${A}/w/${W}/mergePreview`,
    `/api/v6/appelements/d/${A}/w/${W}/resolvereferences`, `${d}/d/${A}/externaldata/${C}`]) needs(rest(path), [overview(A)], path);
  needs(rest(`${d}/d/${A}/versions`, 'POST', {body: {name: 'V1'}}), [overview(A), action(A, 'versions')]);
  needs(rest(`${d}/d/${A}/workspaces`, 'POST', {body: {name: 'b'}}), [overview(A), action(A, 'branches')]);
  const merge = classify(rest(`${d}/${A}/workspaces/${W}/merge`, 'POST', {body: {id: V, type: 'version'}}));
  assert.equal(merge.critical, 'merge');
  needs(rest(`${d}/${A}/workspaces/${W}/merge`, 'POST', {body: {id: V, type: 'version'}}), [action(A, 'merge'), branch(A, W, 'write')]);
  for (const vm of ['v', 'm']) {
    assert.equal(classify(rest(`${d}/${A}/w/${W}/restore/${vm}/${V}`, 'POST')).critical, 'restore');
    needs(rest(`${d}/${A}/w/${W}/restore/${vm}/${V}`, 'POST'), [action(A, 'merge'), branch(A, W, 'write')]);
  }
  for (const path of [`/api/v6/partstudios/d/${A}/w/${W}`, `/api/v6/assemblies/d/${A}/w/${W}`, `/api/v6/featurestudios/d/${A}/w/${W}`,
    `/api/v6/blobelements/d/${A}/w/${W}`, `/api/v6/variables/d/${A}/w/${W}/variablestudio`, `/api/v6/drawings/d/${A}/w/${W}/create`,
    `/api/v6/translations/d/${A}/w/${W}`]) needs(rest(path, 'POST', {body: {}}), [branchWrite(A, W), action(A, 'tabs')], path);
  needs(rest(`/api/v6/elements/copyelement/${A}/workspace/${W}`, 'POST', {body: {documentIdSource: B, workspaceIdSource: W2, elementIdSource: E2}}),
    [branchWrite(A, W), action(A, 'tabs'), tab(B, null, E2, 'read')]);
  needs(rest(`${d}/${A}/workspaces/${W}/copy`, 'POST', {body: {newName: 'x'}}), [branch(A, W, 'read')]);
  for (const [path, method] of [[`${d}/${A}`, 'POST'], [`${d}/${A}/notes`, 'POST'], [`${d}/d/${A}/w/${W}/moveelement`, 'POST'],
    [`${d}/${A}`, 'DELETE'], [`${d}/${A}/share`, 'POST']]) {
    const c = classify(rest(path, method, {body: {}}));
    assert.equal(c.admin, true, path);
    needs(rest(path, method, {body: {}}), [overview(A), action(A, 'admin')], path);
  }
  // No critical flag outside merge/restore.
  assert.equal(classify(rest(`${d}/d/${A}/versions`, 'POST', {body: {}})).critical, undefined);
});

test('unlisted document routes are refused', () => {
  const d = `/api/v6/documents`;
  for (const [path, method] of [[`${d}/d/${A}/w/${W}/frobnicate`, 'POST'], [`${d}/d/${A}/workspaces/${W}`, 'DELETE'],
    [`/api/v6/metadata/d/${A}/w/${W}`, 'POST'], [`/api/v6/metadata/d/${A}/v/${V}`, 'POST'], [`${d}/d/${A}/w/${W}/revertunchangedtorevisions`, 'POST'],
    [`${d}/d/${A}/w/${W}/syncAppElements`, 'POST'], [`/api/v6/appelements/d/${A}/w/${W}`, 'POST'], [`/api/v6/appelements/d/${A}/w/${W}/bulkcreate`, 'POST'],
    [`/api/v6/appelements/d/${A}/w/${W}/transactions`, 'POST'], [`/api/v6/parts/d/${A}/w/${W}`, 'GET'], [`${d}/d/${A}/w/${W}`, 'GET'],
    [`/api/v6/thumbnails/d/${A}/w/${W}`, 'GET'], [`${d}/${A}/workspaces/${W}/merge`, 'GET'], [`${d}/d/${A}/versions`, 'DELETE']]) {
    assert.throws(() => classify(rest(path, method, {body: {}})), /not classified/, `${method} ${path}`);
    refused(rest(path, method, {body: {}}), /not classified/, policy(true));
  }
});

test('element ids hidden in bodies are needs', () => {
  const asm = `/api/v6/assemblies/d/${A}/w/${W}/e/${E}/instances`;
  // Assembly createInstance: the inserted tab is a read need in any branch.
  needs(rest(asm, 'POST', {body: {documentId: A, elementId: E2, versionId: V}}), [tab(A, W, E, 'write'), tab(A, null, E2, 'read')]);
  // A document key in the object scopes its element ids; the request document is only the fallback.
  needs(rest(asm, 'POST', {body: {documentId: B, elementId: E2}}), [tab(A, W, E, 'write'), tab(B, null, E2, 'read')]);
  // No documentId: the request's document. Keys are case-insensitive, lists and arrays are split.
  needs(rest(asm, 'POST', {body: {ElementID: E2}}), [tab(A, W, E, 'write'), tab(A, null, E2, 'read')]);
  needs(rest(asm, 'POST', {body: {elementIds: `${E2},${C}`}}), [tab(A, W, E, 'write'), tab(A, null, E2, 'read'), tab(A, null, C, 'read')]);
  needs(rest(asm, 'POST', {body: {items: [{elementIds: [E2]}]}}), [tab(A, W, E, 'write'), tab(A, null, E2, 'read')]);
  // Derived feature namespaces, with or without a document part.
  const ps = `/api/v6/partstudios/d/${A}/w/${W}/e/${E}/features`;
  needs(rest(ps, 'POST', {body: {feature: {parameters: [{namespace: `d${B}::v${V}::e${E2}::m${V}`}]}}}),
    [tab(A, W, E, 'write'), tab(B, null, E2, 'read')]);
  needs(rest(ps, 'POST', {body: {feature: {parameters: [{namespace: `e${E2}::m${V}`}]}}}), [tab(A, W, E, 'write'), tab(A, null, E2, 'read')]);
  // An "e<id>" token outside a namespace field is still an element reference.
  needs(rest(ps, 'POST', {body: {anything: `x e${E2}`}}), [tab(A, W, E, 'write'), tab(A, null, E2, 'read')]);
  // A reference object's documentId scopes its namespaces too.
  hasNeed(rest(ps, 'POST', {body: {documentId: B, namespace: `e${E2}::m${V}`}}), tab(B, null, E2, 'read'));
  // Query strings and multipart fields.
  needs(rest(ps, 'GET', {query: {elementId: E2}}), [tab(A, W, E, 'read'), tab(A, null, E2, 'read')]);
  hasNeed(rest(`/api/v6/blobelements/d/${A}/w/${W}`, 'POST', form([['elementId', E2]])), tab(A, null, E2, 'read'));
  hasNeed(rest(`/api/v6/blobelements/d/${A}/w/${W}`, 'POST', form([['meta', `{"documentId":"${B}","elementId":"${E2}"}`]])), tab(B, null, E2, 'read'));
  // copyelement source.
  hasNeed(rest(`/api/v6/elements/copyelement/${A}/workspace/${W}`, 'POST', {body: {documentIdSource: A, elementIdSource: E2}}), tab(A, null, E2, 'read'));
  // Native insert.
  const insert = {kind: 'native', target: {did: A, wid: W, eid: E}, command: 'ui.assembly.GBTUiAssemblyInsertOccurrence',
    body: {insertables: [{documentId: B, versionId: V, elementId: E2}, {namespace: `d${C}::v${V}::e${E2}`}]}};
  needs(insert, [tab(A, W, E, 'write'), tab(B, null, E2, 'read'), tab(C, null, E2, 'read')]);
  // Without any document to scope it, an element reference is refused.
  assert.throws(() => classify(rest('/api/v6/comments', 'POST', {body: {elementId: E2, message: 'x'}})), /no document id/);
  // Authorization: a tab-only grant refuses a reference to another tab of the same document.
  const only = v2({[A]: {branches: {[W]: {tabs: {[E]: {mode: 'write'}}}}}});
  refused(rest(asm, 'POST', {body: {documentId: A, elementId: E2}}), new RegExp(`tab ${E2}.*document ${A}`), only);
  allowed(rest(asm, 'POST', {body: {documentId: A, elementId: E}}), only);
  refused(rest(ps, 'POST', {body: {namespace: `e${E2}::m${V}`}}), new RegExp(E2), only);
});

test('native commands map to modes', () => {
  const native = (command, body = {}) => ({kind: 'native', target: {did: A, wid: W, eid: E}, command, body});
  needs(native('ui.GBTUiMassPropCall'), [tab(A, W, E, 'read')]);
  needs(native('ui.GBTUiCommit'), [tab(A, W, E, 'write')]);
  needs(native('ui.document.GBTUiEditElementGroups'), [tab(A, W, E, 'write'), action(A, 'tabs')]);
  // Changing an instance's list configuration is a plain write on the assembly tab (instance node ids are not documents).
  needs(native('ui.assembly.GBTUiAssemblyUpdateInstanceConfiguration', {instanceNodeIds: ['MzGajzstpXOaOPK14'],
    configuration: [{$type: 'bsedit.GBTMParameterEnum', parameterId: 'List_x', enumName: 'List_x_conf', value: '_2x5', namespace: ''}]}),
    [tab(A, W, E, 'write')]);
  for (const c of ['ui.document.GBTUiDeleteElements', 'ui.document.GBTUiCopyElements', 'ui.document.GBTUiRenameElement', 'ui.document.GBTUiInsertElement'])
    hasNeed(native(c), action(A, 'tabs'));
  // Branch, version and document-level commands are refused; mirroring creates derived tabs.
  for (const c of ['ui.document.GBTUiUpgradeWorkspaceCall', 'ui.GBTUiWorkspaceRenamed', 'ui.assembly.GBTUiCreateExternalReferenceVersion', 'ui.GBTUiDocumentRenamed'])
    assert.throws(() => classify(native(c)), /refused/, c);
  hasNeed(native('ui.GBTUiAssemblyMirrorCreateDerivedElements'), action(A, 'tabs'));
  // An unknown or non-string command is a write.
  needs(native(undefined), [tab(A, W, E, 'write')]);
  for (const kind of ['state', 'schema', 'open', 'ui_inspect']) needs({kind, target: {did: A, wid: W, eid: E}}, [tab(A, W, E, 'read')], kind);
  needs({kind: 'ui_action', target: {did: A, wid: W, eid: E}}, [tab(A, W, E, 'write')]);
  needs({kind: 'tabs'}, []);
  // The extension's read list mirrors onshape_native/native_catalog.py READS (sync test in Task 6).
  assert.equal(NATIVE_READS.size, 9);
});

// ---- Task 3: authorization against grants ----

test('tab grant read vs write', () => {
  const ps = `/api/v6/partstudios/d/${A}/w/${W}/e/${E}/features`;
  const read = v2({[A]: {branches: {[W]: {tabs: {[E]: {mode: 'read'}}}}}});
  allowed(rest(ps), read);
  allowed({kind: 'state', target: {did: A, wid: W, eid: E}}, read);
  refused(rest(ps, 'POST', {body: {}}), new RegExp(`No write access to tab ${E} in branch ${W} of document ${A}\\. An access request was filed`), read);
  refused({kind: 'native', target: {did: A, wid: W, eid: E}, command: 'ui.GBTUiCommit', body: {}}, /No write access/, read);
  const write = v2({[A]: {branches: {[W]: {tabs: {[E]: {mode: 'write'}}}}}});
  allowed(rest(ps, 'POST', {body: {}}), write);
  allowed(rest(ps), write);
  // Other tab of the same branch.
  refused(rest(`/api/v6/partstudios/d/${A}/w/${W}/e/${E2}/features`), new RegExp(`No read access to tab ${E2}`), write);
  // The thrown error names the first unmet need.
  try { authorize(rest(ps, 'POST', {body: {}}), read); assert.fail('not refused'); }
  catch (error) { assert.ok(error instanceof AccessError); assert.deepEqual(error.need, tab(A, W, E, 'write')); }
});

test('branch isolation', () => {
  const p = v2({[A]: {branches: {[W]: {tabs: {[E]: {mode: 'write'}}}}}});
  allowed(rest(`/api/v6/partstudios/d/${A}/w/${W}/e/${E}/features`, 'POST', {body: {}}), p);
  refused(rest(`/api/v6/partstudios/d/${A}/w/${W2}/e/${E}/features`, 'POST', {body: {}}), new RegExp(`branch ${W2}`), p);
  refused(rest(`/api/v6/partstudios/d/${A}/w/${W2}/e/${E}/features`), new RegExp(`No read access to tab ${E} in branch ${W2}`), p);
  refused({kind: 'native', target: {did: A, wid: W2, eid: E}, command: 'ui.GBTUiMassPropCall', body: {}}, /No read access/, p);
  // History of the granted tab is readable from any version.
  allowed(rest(`/api/v6/partstudios/d/${A}/v/${V}/e/${E}/features`), p);
  allowed(rest(`/api/v6/partstudios/d/${A}/m/${V}/e/${E}/featurescript`, 'POST', {body: {}}), p);
  // A whole-branch grant on W says nothing about W2.
  const whole = v2({[A]: {branches: {[W]: {all: 'write'}}}});
  allowed(rest(`/api/v6/partstudios/d/${A}/w/${W}/e/${E2}/features`, 'POST', {body: {}}), whole);
  refused(rest(`/api/v6/partstudios/d/${A}/w/${W2}/e/${E2}/features`), /No read access/, whole);
});

test('history reads need a grant on any branch', () => {
  const p = v2({[A]: {branches: {[W2]: {tabs: {[E]: {mode: 'read'}}}}}});
  allowed(rest(`/api/v6/partstudios/d/${A}/v/${V}/e/${E}/features`), p);
  refused(rest(`/api/v6/partstudios/d/${A}/v/${V}/e/${E2}/features`), new RegExp(`No read access to tab ${E2} in any branch of document ${A}`), p);
  refused(rest(`/api/v6/partstudios/d/${B}/v/${V}/e/${E}/features`), new RegExp(`document ${B}`), p);
  // A whole-branch read covers history of every tab.
  allowed(rest(`/api/v6/partstudios/d/${A}/m/${V}/e/${E2}/features`), v2({[A]: {branches: {[W]: {all: 'read'}}}}));
});

test('overview needs any grant', () => {
  const contents = rest(`/api/v6/documents/d/${A}/w/${W}/contents`);
  allowed(contents, v2({[A]: {branches: {[W2]: {tabs: {[E]: {mode: 'read'}}}}}}));
  allowed(rest(`/api/v6/documents/d/${A}/versions`), v2({[A]: {branches: {[W]: {all: 'read'}}}}));
  // An entry with actions but no grant, or another document's grant, is not enough.
  refused(contents, new RegExp(`Document ${A} is not authorized`), v2({[A]: {actions: {versions: true}}}));
  refused(contents, /not authorized/, v2({[B]: {branches: {[W]: {all: 'write'}}}}));
  // A document id in a body needs a grant on that document.
  refused(rest(`/api/v6/partstudios/d/${A}/w/${W}/e/${E}/features`, 'POST', {body: {linkDocumentId: B}}), new RegExp(`Document ${B}`),
    v2({[A]: {branches: {[W]: {all: 'write'}}}}));
});

test('each action toggle', () => {
  const grant = actions => v2({[A]: {branches: {[W]: {all: 'write'}}, actions}});
  for (const [job, name] of [[rest(`/api/v6/documents/d/${A}/versions`, 'POST', {body: {}}), 'versions'],
    [rest(`/api/v6/documents/d/${A}/workspaces`, 'POST', {body: {}}), 'branches'],
    [rest(`/api/v6/partstudios/d/${A}/w/${W}`, 'POST', {body: {}}), 'tabs'],
    [rest(`/api/v6/elements/d/${A}/w/${W}/e/${E}`, 'DELETE'), 'tabs'],
    [{kind: 'native', target: {did: A, wid: W, eid: E}, command: 'ui.document.GBTUiRenameElement', body: {}}, 'tabs']]) {
    refused(job, new RegExp(`Document action "${name}" is off for ${A}\\. An access request was filed`), grant({}));
    try { authorize(job, grant({})); } catch (error) { assert.deepEqual(error.need, action(A, name)); }
    allowed(job, grant({[name]: true}));
    // Another action's toggle does not help.
    refused(job, /is off/, grant(Object.fromEntries(['versions', 'branches', 'tabs'].filter(a => a !== name).map(a => [a, true]))));
  }
});

test('tab creation needs a write grant in the destination branch', () => {
  const creates = wid => [rest(`/api/v6/partstudios/d/${A}/w/${wid}`, 'POST', {body: {name: 'x'}}),
    rest(`/api/v6/assemblies/d/${A}/w/${wid}`, 'POST', {body: {}}), rest(`/api/v6/featurestudios/d/${A}/w/${wid}`, 'POST', {body: {}}),
    rest(`/api/v6/blobelements/d/${A}/w/${wid}`, 'POST', form([['encodedFilename', 'a.step']], [['file', 'x']])),
    rest(`/api/v6/variables/d/${A}/w/${wid}/variablestudio`, 'POST', {body: {}}), rest(`/api/v6/drawings/d/${A}/w/${wid}/create`, 'POST', {body: {}}),
    rest(`/api/v6/translations/d/${A}/w/${wid}`, 'POST', {body: {}}),
    rest(`/api/v6/elements/copyelement/${A}/workspace/${wid}`, 'POST', {body: {documentIdSource: A, elementIdSource: E}})];
  // Read-only in W, tabs on: refused.
  const readOnly = v2({[A]: {branches: {[W]: {all: 'read'}}, actions: {tabs: true}}});
  for (const job of creates(W)) {
    refused(job, new RegExp(`No write access in branch ${W} of document ${A}`), readOnly);
    try { authorize(job, readOnly); } catch (error) { assert.deepEqual(error.need, branchWrite(A, W)); }
  }
  // One written tab in W, tabs on: allowed in W, refused in W2.
  const oneTab = v2({[A]: {branches: {[W]: {tabs: {[E]: {mode: 'write'}}}}, actions: {tabs: true}}});
  for (const job of creates(W)) allowed(job, oneTab);
  for (const job of creates(W2)) refused(job, new RegExp(`branch ${W2}`), oneTab);
  // BOM creation too.
  refused(rest(`/api/v6/assemblies/d/${A}/w/${W}/e/${E}/bomelement`, 'POST'), /No write access in branch/, readOnly);
});

test('native tab edits need write on the referenced tabs in the target branch', () => {
  const native = (command, body) => ({kind: 'native', target: {did: A, wid: W, eid: E}, command, body});
  needs(native('ui.document.GBTUiDeleteElements', {elementIdsToDelete: [E2]}), [tab(A, W, E, 'write'), tab(A, W, E2, 'write'), action(A, 'tabs')]);
  needs(native('ui.document.GBTUiRenameElement', {elementId: E2, name: 'x'}), [tab(A, W, E, 'write'), tab(A, W, E2, 'write'), action(A, 'tabs')]);
  hasNeed(native('ui.document.GBTUiEditElementGroups', {groupChanges: {edits: [{elementId: E2}]}}), tab(A, W, E2, 'write'));
  // Copy and insert only read their source tabs.
  needs(native('ui.document.GBTUiCopyElements', {elementIdsToCopy: [E2]}), [tab(A, W, E, 'write'), tab(A, null, E2, 'read'), action(A, 'tabs')]);
  hasNeed(native('ui.document.GBTUiInsertElement', {insertAfterElementId: E2, name: 'x'}), tab(A, null, E2, 'read'));
  // Write on (W, E), read on E2 only in W2, tabs on: deleting E2 from W is refused.
  const p = v2({[A]: {branches: {[W]: {tabs: {[E]: {mode: 'write'}}}, [W2]: {tabs: {[E2]: {mode: 'read'}}}}, actions: {tabs: true}}});
  for (const body of [{elementIds: [E2]}, {elementIdsToDelete: [E2]}])
    refused(native('ui.document.GBTUiDeleteElements', body), new RegExp(`No write access to tab ${E2} in branch ${W}`), p);
  allowed(native('ui.document.GBTUiCopyElements', {elementIdsToCopy: [E2]}), p);
  allowed(native('ui.document.GBTUiDeleteElements', {elementIdsToDelete: [E2]}),
    v2({[A]: {branches: {[W]: {tabs: {[E]: {mode: 'write'}, [E2]: {mode: 'write'}}}}, actions: {tabs: true}}}));
});

test('comments need tab access on the referenced element', () => {
  const p = v2({[A]: {branches: {[W]: {tabs: {[E]: {mode: 'write'}, [E2]: {mode: 'read'}}}}}});
  // Writes: tab write in any branch on (documentId, elementId); no element → refused.
  needs(rest('/api/v6/comments', 'POST', {body: {documentId: A, workspaceId: W, elementId: E, message: 'hi'}}), [tab(A, null, E, 'write')]);
  allowed(rest('/api/v6/comments', 'POST', {body: {documentId: A, elementId: E, message: 'hi'}}), p);
  refused(rest('/api/v6/comments', 'POST', {body: {documentId: A, elementId: E2, message: 'hi'}}), new RegExp(`No write access to tab ${E2}`), p);
  for (const body of [{documentId: A, message: 'hi'}, {documentId: A, workspaceId: W, message: 'hi'}])
    refused(rest('/api/v6/comments', 'POST', {body}), /element/, p);
  refused(rest('/api/v6/comments', 'DELETE', {body: {documentId: A, elementId: E2}}), /No write access/, p);
  // Reads: tab read on the eid query parameter; a document-only listing is refused.
  needs(rest('/api/v6/comments', 'GET', {query: {did: A, eid: E2}}), [tab(A, null, E2, 'read')]);
  allowed(rest('/api/v6/comments', 'GET', {query: {did: A, eid: E2}}), p);
  refused(rest('/api/v6/comments', 'GET', {query: {did: A, eid: C}}), new RegExp(`No read access to tab ${C}`), p);
  for (const query of [{did: A}, {documentId: A}]) refused(rest('/api/v6/comments', 'GET', {query}), /element/, p);
  // The element must be a top-level field of the comment (or query), never only nested.
  refused(rest('/api/v6/comments', 'POST', {body: {documentId: A, message: 'hi', extra: {elementId: E}}}), /element/, p);
  refused(rest('/api/v6/comments', 'POST', {body: {documentId: A, message: `see e${E}`}}), /element/, p);
  refused(rest('/api/v6/comments', 'GET', {query: {did: A, filter: {eid: E}}}), /element/, p);
  // And it is a comment on the top-level document, which must be given.
  refused(rest('/api/v6/comments', 'POST', {body: {did: 'x', elementId: E, ref: {documentId: A}}}), /element/, p);
});

test('prefixed element ids are scoped by their prefixed document id', () => {
  const T = '4'.repeat(24);
  const p = v2({[A]: {branches: {[W]: {all: 'write'}}}, [B]: {branches: {[W]: {tabs: {[E]: {mode: 'read'}}}}}});
  const withT = v2({[A]: {branches: {[W]: {all: 'write'}}}, [B]: {branches: {[W]: {tabs: {[T]: {mode: 'read'}}}}}});
  const app = `/api/v10/appelements/d/${A}/w/${W}/e/${E}`;
  for (const [path, body] of [[`${app}/references`, {targetDocumentId: B, targetElementId: T}],
    [`${app}/copyassociativedata`, {sourceDocumentId: B, sourceElementId: T}],
    [`/api/v10/partstudios/d/${A}/w/${W}/e/${E}/features`, {feature: {proxyDocumentId: B, proxyElementIds: [T]}}],
    [`${app}/references`, {TargetDocumentID: B.toUpperCase(), TARGETELEMENTID: T}]]) {
    const job = rest(path, 'POST', {body});
    hasNeed(job, tab(B, null, T, 'read'));
    refused(job, new RegExp(`tab ${T} in any branch of document ${B}`), p);
    allowed(job, withT);
  }
  // A prefixed pair keeps its own document; the plain element id is checked against every document of the object.
  const mixed = rest(`${app}/references`, 'POST', {body: {documentId: A, elementId: E2, targetDocumentId: B, targetElementId: T}});
  needs(mixed, [tab(A, W, E, 'write'), tab(A, null, E2, 'read'), tab(B, null, E2, 'read'), tab(B, null, T, 'read')]);
  // Without its prefixed document, a prefixed element id is checked like a plain one (the object's documents).
  needs(rest(`${app}/references`, 'POST', {body: {documentId: B, targetElementId: T}}), [tab(A, W, E, 'write'), tab(B, null, T, 'read')]);
  hasNeed(rest(`${app}/references`, 'POST', {body: {targetElementId: T}}), tab(A, null, T, 'read'));
});

test('merge needs toggle, whole-branch write and approval', () => {
  const merge = rest(`/api/v6/documents/${A}/workspaces/${W}/merge`, 'POST', {body: {id: V, type: 'version'}});
  const key = jobKey(merge);
  const ok = {[key]: 2000};
  const p = (actions, branches = {[W]: {all: 'write'}}) => v2({[A]: {branches, actions}});
  refused(merge, /"merge" is off/, p({}), ok, {}, 1000);
  refused(merge, /whole branch/, p({merge: true}, {[W]: {tabs: {[E]: {mode: 'write'}}}}), ok, {}, 1000);
  refused(merge, /whole branch/, p({merge: true}, {[W]: {all: 'read'}}), ok, {}, 1000);
  refused(merge, /whole branch/, p({merge: true}, {[W2]: {all: 'write'}}), ok, {}, 1000);
  // Approval: missing, expired, consumed, or for another body.
  for (const [approvals, consumed, now] of [[{}, {}, 1000], [ok, {}, 2000], [ok, {[key]: 2000}, 1000],
    [{[jobKey({...merge, body: {id: W2, type: 'version'}})]: 2000}, {}, 1000], [ok, [key], 1000], [ok, 'x', 1000]]) {
    try { authorize(merge, p({merge: true}), approvals, consumed, now); assert.fail('not refused'); }
    catch (error) {
      assert.ok(error instanceof AccessError, error.message);
      assert.deepEqual(error.need, {did: A, type: 'approval', critical: 'merge', key});
      assert.match(error.message, /approv/);
    }
  }
  assert.deepEqual(authorize(merge, p({merge: true}), ok, {}, 1000).approvalKey, key);
  assert.equal(applyPolicy(merge, p({merge: true}), ok, {}, 1000).method, 'POST');
  // Restore is critical the same way.
  const restore = rest(`/api/v6/documents/${A}/w/${W}/restore/v/${V}`, 'POST');
  refused(restore, /approv/, p({merge: true}), {}, {}, 1000);
  allowed(restore, p({merge: true}), {[jobKey(restore)]: 2000}, {}, 1000);
  // Non-critical jobs have no approval key.
  assert.equal(authorize(rest(`/api/v6/documents/d/${A}/versions`, 'POST', {body: {}}), p({versions: true})).approvalKey, undefined);
  // Raw bodies cannot be bound to an approval.
  assert.throws(() => classify({...merge, body: null, ...form([['id', W2]])}), /raw/i);
});

test('jobKey is stable JSON of method, path, query and body', () => {
  const a = jobKey({kind: 'rest', method: 'POST', path: '/x', query: {b: 1, a: 2}, body: {y: [1, {d: 1, c: 2}], x: null}, tab_id: 3});
  const b = jobKey({body: {x: null, y: [1, {c: 2, d: 1}]}, query: {a: 2, b: 1}, path: '/x', method: 'POST', kind: 'rest'});
  assert.equal(a, b);
  assert.equal(a, '{"body":{"x":null,"y":[1,{"c":2,"d":1}]},"method":"POST","path":"/x","query":{"a":2,"b":1}}');
  assert.notEqual(jobKey({method: 'POST', path: '/x', query: {}, body: {}}), jobKey({method: 'POST', path: '/x', query: {}, body: {z: 1}}));
});

test('catalog versioning endpoints refused by default', () => {
  const spec = JSON.parse(fs.readFileSync(new URL('../data/openapi.json', import.meta.url), 'utf8'));
  const ids = {did: A, wid: W, eid: E};
  const fill = path => path.replace(/\{(wvm|wv|wm)\}/g, 'w').replace(/\{vm\}/g, 'v').replace(/\{(\w+)\}/g, (_, n) => ids[n] ?? C);
  const p = v2({[A]: {branches: {[W]: {all: 'write'}}}});
  let checked = 0;
  for (const [path, ops] of Object.entries(spec.paths)) {
    if (!/versions|workspaces|merge|restore|revert/i.test(path)) continue;
    for (const method of Object.keys(ops).filter(m => ['post', 'put', 'patch', 'delete'].includes(m))) {
      // A workspace copy creates a new document and changes nothing here: it needs a whole-branch read (Task 4 records it).
      if (ops[method].operationId === 'copyWorkspace') { allowed(rest(`/api/v10${fill(path)}`, 'POST', {body: {}}), p); continue; }
      refused(rest(`/api/v10${fill(path)}`, method.toUpperCase(), {body: {}}), /not classified|is off|approv|workspace/, p);
      checked++;
    }
  }
  assert.ok(checked >= 6, `checked ${checked}`);
});

test('admin unchanged: the admin document action', () => {
  const share = rest(`/api/v6/documents/${A}/share`, 'POST', {body: {}});
  refused(share, /Admin action \(share endpoint\) on document/, v2({[A]: {branches: {[W]: {all: 'write'}}, actions: {tabs: true, versions: true}}}));
  allowed(share, v2({[A]: {branches: {[W]: {tabs: {[E]: {mode: 'read'}}}}, actions: {admin: true}}}));
  // Admin without any grant on the document is still refused.
  refused(share, /not authorized/, v2({[A]: {actions: {admin: true}}}));
  assert.equal(applyPolicy({kind: 'state', target: {did: A, wid: W, eid: E}}, v2({[A]: {branches: {[W]: {all: 'read'}}, actions: {admin: true}}})).admin_allowed, true);
});

const W3 = '4'.repeat(24);
test('merge/restore bodies: source branch, version source and override element ids are references', () => {
  const p = (branches, actions = {merge: true}) => v2({[A]: {branches, actions}});
  const url = `/api/v6/documents/${A}/workspaces/${W}/merge`;
  const mk = body => rest(url, 'POST', {body});
  const appr = job => ({[jobKey(job)]: 2000});
  const pol = p({[W]: {all: 'write'}, [W2]: {all: 'read'}});
  const job = mk({id: W2, type: 'Workspace', defaultMergeStrategy: 'OVERWRITE', mergeStrategyElementOverrides: {[E]: 'KEEP'}});
  assert.ok(authorize(job, pol, appr(job), {}, 1000).approvalKey);
  // Source branch not readable, or not a workspace/version at all.
  const noSource = p({[W]: {all: 'write'}});
  refused(mk({id: W2, type: 'workspace'}), /whole branch/, noSource, appr(mk({id: W2, type: 'workspace'})), {}, 1000);
  for (const body of [{id: W2, type: 'microversion'}, {id: W2}, {type: 'workspace'}, {id: 'zz', type: 'workspace'}, {id: W2, type: 'workspace', mergeStrategyElementOverrides: {nope: 'x'}}])
    assert.throws(() => classify(mk(body)), /refused|source|override/i, JSON.stringify(body));
  // A version source needs no source-branch grant.
  const ver = mk({id: V, type: 'version'});
  assert.ok(authorize(ver, noSource, appr(ver), {}, 1000).approvalKey);
  // Override keys are tab reads on the request's document (any branch). They are always covered by the
  // whole-branch write merge/restore already require, so they cannot add a refusal; they must just not be read as documents.
  const bad = mk({id: W2, type: 'workspace', mergeStrategyElementOverrides: {[E2]: 'KEEP'}});
  hasNeed(bad, tab(A, null, E2, 'read'));
  hasNeed(bad, branch(A, W2, 'read'));
  assert.ok(authorize(bad, pol, appr(bad), {}, 1000).approvalKey);
  const restore = rest(`/api/v6/documents/${A}/w/${W}/restore/v/${V}`, 'POST', {body: {defaultRestoreStrategy: 'KEEP', elementIdToStrategyOverride: {[E2]: 'OVERWRITE'}}});
  hasNeed(restore, tab(A, null, E2, 'read'));
  assert.ok(authorize(restore, pol, appr(restore), {}, 1000).approvalKey);
  assert.throws(() => classify(rest(restore.path, 'POST', {body: {elementIdToStrategyOverride: {[C]: 'x', zz: 'y'}}})), /element id/);
  // Other ids in the body are still scanned as documents.
  refused(mk({id: W2, type: 'workspace', note: C}), /not authorized/, pol, {}, {}, 1000);
});

// ---- final review fixes ----

test('element ids are scoped to every document the object names (BTDrawingParams)', () => {
  const SECRET = '5'.repeat(24), WC = '6'.repeat(24);
  // C is a Claude-created document ("*" write, tabs on); B has a single read grant on E.
  const created = {docs: {[C]: {source: 'created', added: 1, branches: {'*': {all: 'write', tabs: {}}}, actions: {versions: true, branches: true, tabs: true, merge: true}}}};
  const bTab = effectivePolicy({version: 2, docs: {[B]: {branches: {[W]: {tabs: {[E]: {mode: 'read'}}}}}}}, created);
  const bSecret = effectivePolicy({version: 2, docs: {[B]: {branches: {[W]: {tabs: {[E]: {mode: 'read'}, [SECRET]: {mode: 'read'}}}}}}}, created);
  const path = `/api/v10/drawings/d/${C}/w/${WC}/create`;
  for (const body of [
    {documentId: C, externalDocumentId: B, workspaceId: W, elementId: SECRET, drawingName: 'x'},
    // Nested params object, and a nested object without document keys inheriting the union.
    {params: {documentId: C, externalDocumentId: B, workspaceId: W, elementId: SECRET}},
    {documentId: C, externalDocumentId: B, view: {elementId: SECRET}},
    {documentId: C, externalDocumentId: B, view: {ref: `e${SECRET}`}},
  ]) {
    const job = rest(path, 'POST', {body});
    hasNeed(job, tab(B, null, SECRET, 'read'));
    refused(job, new RegExp(`tab ${SECRET} in any branch of document ${B}`), bTab);
    allowed(job, bSecret);
  }
  // BTDrawingParams needs read on both document keys, C and B.
  hasNeed(rest(path, 'POST', {body: {documentId: C, externalDocumentId: B, elementId: SECRET}}), tab(C, null, SECRET, 'read'));
  // Only prefixed document keys: a bare element id needs read on each of them, not on the enclosing document.
  const T = '7'.repeat(24);
  needs(rest(`/api/v10/appelements/d/${A}/w/${W}/e/${E}/references`, 'POST', {body: {sourceDocumentId: B, elementId: T}}),
    [tab(A, W, E, 'write'), tab(B, null, T, 'read')]);
  // The enclosing document is the fallback for an object (and its nested values) without any document key.
  needs(rest(`/api/v10/appelements/d/${A}/w/${W}/e/${E}/references`, 'POST', {body: {ref: {elementId: T}}}),
    [tab(A, W, E, 'write'), tab(A, null, T, 'read')]);
  // Cross-document insert into an assembly of A: read on (B, E2) only.
  const tabOnlyA = effectivePolicy({version: 2, docs: {[A]: {branches: {[W]: {tabs: {[E]: {mode: 'write'}}}}},
    [B]: {branches: {[W]: {tabs: {[E2]: {mode: 'read'}}}}}}});
  const insert = rest(`/api/v10/assemblies/d/${A}/w/${W}/e/${E}/instances`, 'POST', {body: {documentId: B, elementId: E2, versionId: V}});
  needs(insert, [tab(A, W, E, 'write'), tab(B, null, E2, 'read')]);
  allowed(insert, tabOnlyA);
  // A prefixed element id with its own prefixed document stays scoped to it.
  needs(rest(`/api/v10/appelements/d/${A}/w/${W}/e/${E}/references`, 'POST', {body: {documentId: A, targetDocumentId: B, targetElementId: T}}),
    [tab(A, W, E, 'write'), tab(B, null, T, 'read')]);
  // Version/microversion keys of the external document are still scanned as documents (fail closed).
  refused(rest(path, 'POST', {body: {documentId: C, externalDocumentId: B, externalDocumentVersionId: V, elementId: SECRET}}), new RegExp(V), bSecret);
});

test('a version-only read grant on a library tab allows inserting from it, and nothing more', () => {
  // Library B is shared at version V only: the user granted read on its tab E2 at V.
  const lib = effectivePolicy({version: 2, docs: {[A]: {branches: {[W]: {tabs: {[E]: {mode: 'write'}}}}},
    [B]: {branches: {}, versions: {[V]: {tabs: {[E2]: {mode: 'read'}}}}}}});
  const insert = rest(`/api/v10/assemblies/d/${A}/w/${W}/e/${E}/instances`, 'POST', {body: {documentId: B, elementId: E2, versionId: V}});
  allowed(insert, lib);
  allowed(rest(`/api/v10/partstudios/d/${B}/v/${V}/e/${E2}/features`), lib);         // read the library tab at a version
  refused(rest(`/api/v10/partstudios/d/${B}/w/${W}/e/${E2}/features`), /No read access/, lib);  // never a branch
  refused(rest(`/api/v10/partstudios/d/${B}/v/${V}/e/${E}/features`), /No read access/, lib);   // never another tab
  const other = rest(`/api/v10/assemblies/d/${A}/w/${W}/e/${E}/instances`, 'POST', {body: {documentId: B, elementId: E, versionId: V}});
  refused(other, /No read access/, lib);
  // A version grant is read only, by construction.
  assert.throws(() => effectivePolicy({version: 2, docs: {[B]: {branches: {}, versions: {[V]: {tabs: {[E2]: {mode: 'write'}}}}}}}), /malformed/);
});

test('metadata listing and insertables need whole-branch read on /w/ and are refused on /v/ /m/', () => {
  const lists = [`/api/v10/metadata/d/${A}/w/${W}/e`, `/api/v10/documents/d/${A}/w/${W}/insertables`];
  const tabOnly = v2({[A]: {branches: {[W]: {tabs: {[E]: {mode: 'write'}}}}}});
  for (const path of lists) {
    needs(rest(path), [branch(A, W, 'read')], path);
    refused(rest(path), new RegExp(`No read access to the whole branch ${W}`), tabOnly);
    allowed(rest(path), v2({[A]: {branches: {[W]: {all: 'read'}}}}));
    refused(rest(path), /whole branch/, v2({[A]: {branches: {[W2]: {all: 'write'}}}}));
  }
  for (const path of [`/api/v10/metadata/d/${A}/v/${V}/e`, `/api/v10/metadata/d/${A}/m/${V}/e`,
    `/api/v10/documents/d/${A}/v/${V}/insertables`, `/api/v10/documents/d/${A}/m/${V}/insertables`, `/api/v10/insertables/d/${A}/latest`])
    refused(rest(path), /not classified/, policy());
  // The native insertables query is the same listing.
  const query = {kind: 'native', target: {did: A, wid: W, eid: E}, command: 'ui.document.GBTUiQueryInsertables', body: {}};
  needs(query, [tab(A, W, E, 'read'), branch(A, W, 'read')]);
  refused(query, /whole branch/, tabOnly);
  allowed(query, v2({[A]: {branches: {[W]: {all: 'read'}}}}));
});

test('overview routes refuse content flags', () => {
  const d = `/api/v10/documents`;
  const tabOnly = v2({[A]: {branches: {[W]: {tabs: {[E]: {mode: 'read'}}}}}});
  for (const path of [`${d}/${A}`, `${d}/d/${A}/w/${W}/contents`, `${d}/d/${A}/w/${W}/elements`, `${d}/d/${A}/v/${V}/elements`, `${d}/d/${A}/versions`]) {
    for (const query of [{withThumbnails: true}, {withThumbnails: 'true'}, {thumbnail: 1}, {thumbnailSize: '300x300'}, {WithThumbnails: true}])
      refused(rest(path, 'GET', {query}), /thumbnail/i, tabOnly);
    allowed(rest(path, 'GET', {query: {withThumbnails: false}}), tabOnly);
    allowed(rest(path), tabOnly);
  }
  // A whole-branch route may return thumbnails of that branch.
  allowed(rest(`/api/v10/metadata/d/${A}/w/${W}/e`, 'GET', {query: {thumbnail: true}}), v2({[A]: {branches: {[W]: {all: 'read'}}}}));
});

test('content-hash thumbnails are refused', () => {
  for (const path of ['/api/thumbnails/b2d11bdb54b4bdfb7ccf9a634e69232b80156648', '/api/v10/thumbnails/b2d11bdb54b4bdfb7ccf9a634e69232b80156648/s/300x170'])
    refused(rest(path), /no document id/i, policy(true));
});

test('display mode by operation', () => {
  const display = (operation, args = {}) => ({kind: 'display', target: {did: A, wid: W, eid: E}, operation, args});
  const reads = [display('inspect'), display('capture', {max_size: 512}),
    ...['read', 'save', 'restore', 'standard', 'orientation', 'fit', 'zoom', 'normal_to', 'section', 'section_off',
      'isolate', 'exit_isolate', 'make_transparent', 'exit_make_transparent'].map(action => display('camera', {action})),
    ...['start', 'stop', 'step', 'status', 'restore'].map(action => display('motion', {action}))];
  // Visibility persists in the document; motion prepare sends a native solver RPC (conservatively a write).
  const writes = [display('visibility', {changes: []}), display('motion', {action: 'prepare'}), display('camera', {action: 'bogus'}),
    display('motion', {action: 'bogus'}), display('bogus'), display(undefined), display('camera'), {kind: 'display', target: {did: A, wid: W, eid: E}, operation: 'camera', args: 'x'}];
  for (const job of reads) needs(job, [tab(A, W, E, 'read')], JSON.stringify(job.args) + job.operation);
  for (const job of writes) needs(job, [tab(A, W, E, 'write')], JSON.stringify(job.args) + job.operation);
  const read = v2({[A]: {branches: {[W]: {tabs: {[E]: {mode: 'read'}}}}}});
  refused(display('visibility', {changes: []}), /No write access to tab/, read);
  allowed(display('inspect'), read);
});

test('untested native commands cannot reach document-level operations', () => {
  const native = command => ({kind: 'native', target: {did: A, wid: W, eid: E}, command, body: {}});
  const p = v2({[A]: {branches: {[W]: {all: 'write'}}, actions: {tabs: true, versions: true, branches: true, merge: true, admin: true}}}, {allow_untested_native: true});
  for (const c of ['ui.collaboration.GBTUiReleasePackageWorkflowMessage', 'ui.document.GBTUiSetDocumentThumbnailMessage', 'ui.GBTUiElementLockRequest',
    'ui.GBTUiCreateVersionCall', 'ui.GBTUiMergeWorkspaces', 'ui.GBTUiRestoreElement', 'ui.GBTUiBranchFromHere', 'ui.GBTUiAddCommentCall',
    'ui.GBTUiSharePublicLink', 'ui.GBTUiSetPermission', 'ui.GBTUiPublicationAdd', 'ui.GBTUiRevisionCreate', 'ui.GBTUiPublish', 'ui.document.GBTUiAnything', 'ui.collaboration.GBTUiAnything'])
    refused(native(c), /refused/, p);
  // Verified, read and tab commands keep working; untested modeling commands still pass to the page's own opt-in check.
  for (const c of ['ui.GBTUiCommit', 'ui.document.GBTUiEditElementGroups', 'ui.document.GBTUiRenameElement', 'ui.document.GBTUiQueryInsertables',
    'ui.GBTUiAddFeatureCall', 'ui.sketch.GBTUiSketchAddLineCall']) allowed(native(c), p);
});

test('known native commands mirror the page adapter allowlist', () => {
  const text = fs.readFileSync(new URL('../extension/page-adapter.js', import.meta.url), 'utf8');
  const block = text.slice(text.indexOf('const allowed = new Set(['), text.indexOf(']);', text.indexOf('const allowed = new Set([')));
  const page = new Set([...block.matchAll(/"([\w.]+)"/g)].map(m => m[1]));
  assert.ok(page.size >= 20);
  assert.deepEqual([...NATIVE_KNOWN].sort(), [...new Set([...page, ...NATIVE_READS])].sort());
});

test('merge/restore bodies with case-variant duplicates of decisive keys are refused', () => {
  const url = `/api/v10/documents/${A}/workspaces/${W}/merge`;
  for (const body of [{ID: W2, id: V, type: 'workspace'}, {id: W2, Type: 'version', type: 'workspace'},
    {id: V, type: 'version', DefaultMergeStrategy: 'KEEP_TARGET', defaultMergeStrategy: 'KEEP_SOURCE'}, {id: V, type: 'version', DEFAULTMERGESTRATEGY: 'x'}])
    assert.throws(() => classify(rest(url, 'POST', {body})), /case/i, JSON.stringify(body));
  const restore = `/api/v10/documents/${A}/w/${W}/restore/v/${V}`;
  assert.throws(() => classify(rest(restore, 'POST', {body: {DefaultRestoreStrategy: 'x', defaultRestoreStrategy: 'y'}})), /case/i);
  // Exact keys still classify.
  assert.equal(classify(rest(url, 'POST', {body: {id: V, type: 'version', defaultMergeStrategy: 'KEEP_SOURCE'}})).critical, 'merge');
  assert.equal(classify(rest(restore, 'POST', {body: {defaultRestoreStrategy: 'y'}})).critical, 'restore');
});

test('element tokens in object keys use the object scope', () => {
  const SECRET = '5'.repeat(24);
  needs(rest(`/api/v10/partstudios/d/${A}/w/${W}/e/${E}/features`, 'POST', {body: {documentId: B, [`e${SECRET}`]: 1}}),
    [tab(A, W, E, 'write'), tab(B, null, SECRET, 'read')]);
});

test('refusals say whether a request was filed or what to enable', () => {
  const tabOnly = v2({[A]: {branches: {[W]: {tabs: {[E]: {mode: 'write'}}}}}});
  refused(rest(`/api/v10/documents/${A}/workspaces/${W}/copy`, 'POST', {body: {}}),
    new RegExp(`No read access to the whole branch ${W} of document ${A}\\. An access request was filed`), tabOnly);
  refused(rest(`/api/v10/documents/d/${A}/versions`, 'POST', {body: {}}),
    new RegExp(`Document action "versions" is off for ${A}\\. An access request was filed`), tabOnly);
  refused(rest(`/api/v10/documents/${A}/w/${W}/restore/v/${V}`, 'POST'),
    /Document action "merge" is off.*enable "Merge \/ restore" in the Onshape Native popup/, v2({[A]: {branches: {[W]: {all: 'write'}}}}));
  refused(rest(`/api/v10/partstudios/d/${A}/w/${W}`, 'POST', {body: {}}),
    /No write access in branch.*Ask the user to grant write on a tab of that branch, or the whole branch, in the Onshape Native popup/, v2({[A]: {branches: {[W]: {all: 'read'}}, actions: {tabs: true}}}));
});
