# Changelog

Versions follow the extension manifest (`extension/manifest.json`); each entry also
covers the MCP server changes made since the previous bump. Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## 0.7.9 — 2026-12-14

### Fixed
- Onshape client 1.225 moved all five editor modules the injected adapters load (native tools failed with
  "Unsupported Onshape frontend build"); added the 1.225 profile (evidence: `docs/evidence/frontend-2026-12-14.md`).
- `tests/test_frontend_profile.py` no longer pins the adapters' newest profile, so a profile update no
  longer breaks its synthetic-build tests.

## 0.7.8 — 2026-12-01

### Added
- `ui.assembly.GBTUiAssemblyUpdateInstanceConfiguration` is a verified native command (no untested opt-in):
  change a part instance's list configuration in place (e.g. a library screw 2.5x8 -> 2x6), keeping the
  instance and its mates. Verified on a test assembly; SKILL.md has the body and the fastener-length method.

## 0.7.7 — 2026-12-01

### Added
- Read-only version grants: on a document opened at a version (e.g. a parts library shared at a version
  only), the popup offers "Add this tab: read (this version)". It allows reading that tab at versions and
  inserting from it, never a branch, another tab or a write. A refused read request can be approved from
  that version page.
- Onshape Standard Content: after `getStandardContentList` (now allowed), the worker records the listed
  component documents from Onshape's own response and treats them as read only, so their parameters can
  be read and they can be inserted into granted assemblies. Never writable, no document actions; the popup
  shows them as one line.
- `scripts/frontend_profile.py`: checks the live Onshape build against the newest extension profile and
  finds the new module IDs from the public bundles (`--apply` inserts them in both adapters, `--evidence`
  writes the record). Procedure in `docs/frontend-updates.md`.

## 0.7.6 — 2026-12-01

### Fixed
- Onshape client 1.224 moved the editor controller and serializer registry modules; added the
  1.224 profile (evidence: `docs/evidence/frontend-2026-12-01.md`).
- `measure_fit` cylinder: `a` is the bore and `b` the shaft; the diametral clearance is signed (negative = press
  fit). It used to take the larger diameter as the bore, so a press fit read as a clearance.

### Added
- `bridge_status` reports each authorized workspace editor tab's health: `editor` is `connected`,
  `disconnected`, `not_loaded`, `unknown` or `unavailable` (with `editor_error`, e.g. an unsupported
  Onshape frontend build). Read-only probe, 3 s per tab, unauthorized tabs are never touched.

### Changed
- REST 401 reports an expired Onshape session (log in again, reload the editor tabs); 403 names both
  causes (no permission, or expired session). "Editor disconnected" errors say to reload the tab.
- The installer and install docs download from this fork (`SteveNguyen/onshape-native`); the README
  recommends the pinned `v0.7.6` install, explains the first tab grant, updating and the frontend
  limitation; the agent skill says what to do when the editor or session is down.

### Known limitation
- Each Onshape frontend release renumbers its modules; native tools stop with "Unsupported Onshape
  frontend build" until a new profile is added (see `docs/evidence/`). REST tools keep working.

## 0.7.5 — 2026-11-02

### Fixed
- Onshape client 1.223 moved the editor modules the injected adapters load; added the
  1.223 profile (evidence: `docs/evidence/frontend-2026-11-02.md`).

### Changed
- `measure_fit`: the caller declares `fit="cylinder"|"planar"`; Measure's angle is never reported (unreliable).
- `measure_fit` reads values by measurement type, not the translated label; uses Onshape's parallel axis distance when given.

## 0.7.4 — 2026-10-29

### Added
- `measure_fit`: verify a named fit with Onshape's own Measure.
- `view_control` zoom to a box (`box_mm`) or to Part Studio parts (`part_ids`).

## 0.7.3 — 2026-10-29

### Added
- `feature(add)` places new features before a feature or inside a folder.
- Unit tests for the extension worker.

### Changed
- `element_tree` takes the workspace revision from the open editor (one REST call less per read).
- The editor-lag guard is dropped once the editor shows our write.

### Fixed
- Native calls time out after 60 s instead of hanging.
- Measure goes on the document connection with the view id.
- A null `tab_id` picks the single matching tab instead of failing with "Multiple matching tabs".
- `interference_check` places reused overlap bodies at their own pair.

## 0.7.2 — 2026-10-28

### Changed
- `inspect_model` asks the open editor for the revision; rate-guard keys share one budget per route.

## 0.7.1 — 2026-10-28

### Added
- Sketch builder: fully constrained sketches from a short description.
- Rate-limit avoidance: cached pinned reads, learned per-endpoint budgets, spaced calls.

## 0.7.0 — 2026-10-28

### Added
- Rate guard for REST calls sent through the browser session.
- `interference_check` on Part Studios.

## 0.6.3 — 2026-10-28

### Fixed
- Probe the bridge over HTTP before opening the WebSocket.

## 0.6.2 — 2026-10-28

### Added
- `interference_check`: Onshape's own assembly interference check.
- `inspect_model` reports sketch solve status and sketch issues.

## 0.6.1 — 2026-10-28

### Added
- `allow_create_documents` policy flag (off by default), also gating workspace copy and moves to a new document.
- Popup as a Chrome side panel; "This tab only: read only" and "Add this tab" presets; links to granted and requested tabs.

## 0.6.0 — 2026-10-27

### Added
- Tab-scoped access policy: per tab/branch read or write, document-action toggles, access requests,
  one-shot approval for merge and restore, new popup layout.

## 0.5.0 — 2026-10-26

### Added
- Access scoped to user-authorized documents, hardened bridge, view and section tools.
