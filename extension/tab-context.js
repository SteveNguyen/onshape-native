import {didFromUrl, targetFromUrl} from "./policy.js";
import {anyBranchMode, hasAnyGrant, tabMode} from "./grants.js";

// A tab is readable only when its exact element is granted (policy = effective policy).
// Versions and microversions are read-only history: any branch grant of the element counts.
// Document-only pages (no element) need any grant on the document.
function authorizedTab(policy, url) {
  const target = targetFromUrl(url);
  const p = policy ?? {};
  if (!target) { const did = didFromUrl(url); return did !== null && hasAnyGrant(p, did); }
  if (!target.eid) return false;
  const mode = target.wvm === "w" ? tabMode(p, target.did, target.wvmid, target.eid) : anyBranchMode(p, target.did, target.eid);
  return mode !== null && mode !== undefined;
}

const PROBE_TIMEOUT = 3000;

// Editor health of one authorized workspace element tab, so a dropped editor connection or an
// unsupported Onshape frontend build shows in bridge_status instead of on the next native call.
// probe(tabId, target) runs the read-only page "probe" command and resolves to its result.
async function editorHealth(tab, probe) {
  const target = targetFromUrl(tab.url);
  if (!probe || target?.wvm !== "w" || !target.eid) return {};
  if (tab.discarded || tab.status === "unloaded") return {editor: "not_loaded"};
  let timer;
  try {
    const result = await Promise.race([probe(tab.id, {did: target.did, wid: target.wvmid, eid: target.eid}),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Editor did not answer within 3 s.")), PROBE_TIMEOUT); })]);
    if (!result || result.error) return {editor: "unavailable", editor_error: String(result?.error || "No result from the page.").slice(0, 300)};
    return {editor: result.connected === true ? "connected" : result.connected === false ? "disconnected" : "unknown"};
  } catch (error) {
    return {editor: "unavailable", editor_error: String(error?.message || error).slice(0, 300)};
  } finally { clearTimeout(timer); }
}

// Report only Onshape tabs; no global tabs permission or other-site URL access.
// Titles and URLs (folder, search, document names) of unauthorized tabs are model
// text the agent must not read; only the did is reported so it can ask the user.
// Only authorized tabs are probed: an unauthorized tab is never touched.
export async function tabContext(browser, policy, probe = null) {
  const tabs = await browser.tabs.query({url: "https://cad.onshape.com/*"});
  let lastWindow = null;
  try { lastWindow = await browser.windows.getLastFocused({windowTypes: ["normal"]}); }
  catch { /* Closing windows can race the query. Let the caller request a URL. */ }
  return {
    context_version: 1,
    last_focused_window_id: lastWindow?.id ?? null,
    browser_window_focused: lastWindow?.focused ?? false,
    tabs: await Promise.all(tabs.map(async t => {
      const did = didFromUrl(t.url);
      const authorized = authorizedTab(policy, t.url);
      if (!authorized) return {id: t.id, active: t.active === true, window_id: t.windowId, authorized, ...(did ? {did} : {})};
      return {id: t.id, title: t.title, url: t.url, active: t.active === true, window_id: t.windowId, authorized,
        ...await editorHealth(t, probe)};
    })),
  };
}
