# Onshape frontend updates

The native tools load five Onshape webpack modules by numeric ID (the *profile* in
`extension/page-adapter.js` and `extension/display-adapter.js`). Onshape renumbers them on most client
releases (roughly every three weeks). Native tools then stop with *"Unsupported Onshape frontend build"*
and `bridge_status` shows `editor: unavailable`; REST tools keep working.

## Check

```sh
uv run python scripts/frontend_profile.py
```

It downloads the public sign-in page and its JS bundles (anonymous; searched with regular expressions,
never executed), finds each module by its export names and the member the adapter uses, and compares
with the newest profile:

| Exit | Meaning |
| --- | --- |
| 0 | Up to date. |
| 1 | New profile found (printed). |
| 2 | A dependency could not be resolved: Onshape changed more than module IDs. Research by hand as in `docs/evidence/frontend-*.md`. |

Run it after an Onshape release, or whenever a native tool reports an unsupported frontend build.

## Update (exit 1)

```sh
uv run python scripts/frontend_profile.py --apply --evidence docs/evidence/frontend-YYYY-MM-DD.md
```

1. `--apply` inserts the new profile first in both adapters (older profiles stay as fallbacks).
2. Add a regression test like `1.224 frontend profile resolves state` in `tests/adapter.test.mjs` and
   `tests/display-adapter.test.mjs`.
3. Bump `extension/manifest.json`, add a CHANGELOG entry, run `uv run pytest` and `node --test tests/`.
4. Reload the extension, reload an Onshape tab, check `bridge_status` (`editor: connected`), then one
   native read and one `view_control` section (the WebGL helpers are the least certain match).
5. Merge, tag, and tell users to update (rerun the install command, reload the extension).
