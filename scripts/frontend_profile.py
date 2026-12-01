#!/usr/bin/env python3
"""Check whether the live Onshape frontend still matches the extension's newest module profile, and find the
new module IDs when it does not.

The injected adapters (extension/page-adapter.js, extension/display-adapter.js) load five Onshape webpack
modules by numeric ID. Onshape renumbers them on most client releases. This script:

1. downloads the public sign-in page and the JS bundles it lists (anonymous, no Onshape account involved);
2. finds, for each dependency, the single module whose export map defines the expected export names and
   whose body contains the member the adapter uses;
3. compares the result with the first (newest) profile in page-adapter.js.

The bundles are untrusted data: they are only searched with regular expressions, never executed.

Usage:
    uv run python scripts/frontend_profile.py                 # check; exit 0 = current, 1 = new profile, 2 = unresolved
    uv run python scripts/frontend_profile.py --apply         # also insert the new profile first in both adapters
    uv run python scripts/frontend_profile.py --evidence docs/evidence/frontend-YYYY-MM-DD.md
"""
from __future__ import annotations

import argparse
import datetime
import re
import sys
from pathlib import Path
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1]
ADAPTERS = [ROOT / "extension/page-adapter.js", ROOT / "extension/display-adapter.js"]
SIGNIN = "https://cad.onshape.com/signin"
USER_AGENT = "onshape-native-frontend-check"  # generic client name; no user details

# Profile key -> (export names that must all be in the module's export map, literal its body must contain).
# The export names have stayed the same across 1.222-1.224; only module IDs moved. If they change too,
# the dependency comes back unresolved and needs manual research (see docs/evidence/frontend-*.md).
DEPENDENCIES = {
    "classes": (("CJP", "D0n", "z_V"), ""),                    # message barrel: re-exports, no literal
    "controller": (("GI",), "getOpenDocumentController"),
    "registry": (("E15",), "getMessageName"),                  # serializer registry
    "sidebar": (("V",), "itemsByPath"),
    "webgl": (("aL7", "ejz", "Q0t"), ""),                      # section helpers
}
ORDER = ["classes", "controller", "registry", "sidebar", "webgl"]

# A module starts as `12345:function(e,t,i){` or `12345:(e,t,i)=>{` inside a chunk's module object.
MODULE_HEAD = re.compile(r"[{,](\d+):(?:function\([\w$,]*\)|\([\w$,]*\)=>)\{")
# Its export map is webpack's `<require>.d(<exports>,{name:function(){return x},...})` near the start.
EXPORT_MAP = re.compile(r"[\w$]\.d\([\w$]+,\{")
EXPORT_KEY = re.compile(r"(?:^|,)([\w$]+):(?:function\(\)\{return|\(\)=>)")


def fetch(url: str) -> str:
    request = Request(url, headers={"User-Agent": USER_AGENT})
    with urlopen(request, timeout=120) as response:
        return response.read().decode("utf-8", errors="replace")


def page_assets(html: str) -> tuple[str, list[str]]:
    """Client version and the JS bundle paths the sign-in page loads."""
    version = re.search(r"clientPackageVersion\s*=\s*[`'\"]([^`'\"]+)", html)
    scripts = re.findall(r"<script[^>]+src=\"(/js/[^\"]+\.js)\"", html)
    return (version.group(1) if version else "unknown"), scripts


def modules(source: str):
    """Yield (module_id, body) for every module in one bundle."""
    heads = [(m.start(), m.end(), m.group(1)) for m in MODULE_HEAD.finditer(source)]
    for index, (start, body_start, module_id) in enumerate(heads):
        end = heads[index + 1][0] if index + 1 < len(heads) else len(source)
        yield module_id, source[body_start:end]


def export_names(body: str) -> set[str]:
    """Export names of a module body (empty when it has no export map near its start)."""
    found = EXPORT_MAP.search(body, 0, 400)
    if not found:
        return set()
    close = body.find("})", found.end())
    return set(EXPORT_KEY.findall(body[found.end():close if close >= 0 else len(body)]))


def resolve(bundles: dict[str, str]) -> dict[str, list[tuple[str, str, int]]]:
    """For each dependency: every (module_id, bundle_name, export_count) that matches its signature."""
    hits = {key: [] for key in DEPENDENCIES}
    for name, source in bundles.items():
        for module_id, body in modules(source):
            names = None
            for key, (wanted, literal) in DEPENDENCIES.items():
                if literal and literal not in body:
                    continue
                names = export_names(body) if names is None else names
                if all(n in names for n in wanted):
                    hits[key].append((module_id, name, len(names)))
    return hits


def choose(key: str, candidates: list[tuple[str, str, int]], previous: int | None) -> tuple[int | None, str]:
    """Pick one module ID for a dependency; returns (id or None, note)."""
    ids = sorted({module_id for module_id, _, _ in candidates})
    if len(ids) == 1:
        return int(ids[0]), ""
    if not ids:
        return None, "no module matches"
    # Several modules can re-export the same names (webgl: 79244 and the big 47267 in 1.224).
    # The previous ID still matching wins: an unchanged module keeps its ID across releases.
    if str(previous) in ids:
        return previous, ""
    if key == "webgl":
        # Both re-export the same helpers; take the dedicated module (fewest exports).
        module_id, _, count = min(candidates, key=lambda c: c[2])
        return int(module_id), f"picked {module_id} ({count} exports) among {', '.join(ids)}; check `section` live"
    return None, "several modules match: " + ", ".join(ids)


def current_profile(adapter: Path = ADAPTERS[0]) -> dict[str, int | None]:
    """The first (newest) entry of the adapter's `profiles` array."""
    text = adapter.read_text()
    block = text[text.index("const profiles = ["):]
    first = re.search(r"\{([^}]*)\}", block).group(1)
    return {k: (None if v == "null" else int(v)) for k, v in re.findall(r"(\w+):\s*(\d+|null)", first)}


def profile_line(profile: dict[str, int | None]) -> str:
    return "{" + ", ".join(f"{k}:{'null' if profile[k] is None else profile[k]}" for k in ORDER) + "}"


def apply(profile: dict[str, int | None], version: str) -> None:
    """Insert the new profile first in both adapters' identical bootstrap."""
    line = f"    {profile_line(profile)},  // {version}\n"
    for adapter in ADAPTERS:
        text = adapter.read_text()
        marker = "  const profiles = [\n"
        if text.count(marker) != 1:
            raise SystemExit(f"{adapter.name}: expected one `const profiles = [` block; edit by hand.")
        adapter.write_text(text.replace(marker, marker + line))


def evidence(path: Path, version: str, scripts: list[str], old: dict, new: dict, hits: dict) -> None:
    today = datetime.date.today().isoformat()
    rows = "\n".join(f"| {k} | {old.get(k)} | {new[k]} | {', '.join(DEPENDENCIES[k][0])} | "
                     f"{DEPENDENCIES[k][1] or '-'} | "
                     f"{next((b for m, b, _ in hits[k] if int(m) == new[k]), '-')} |" for k in ORDER)
    path.write_text(f"""# Frontend mapping repair — {today}

Onshape client `{version}`. Found by `scripts/frontend_profile.py` from the public sign-in page assets
(anonymous download, regex search only, nothing executed):

{chr(10).join(f'- https://cad.onshape.com{s}' for s in scripts)}

Each module is the single one whose export map defines every listed export and whose body contains the
listed member.

| Dependency | Previous | New | Exports | Body check | Bundle |
| --- | --- | --- | --- | --- | --- |
{rows}
""")


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--apply", action="store_true", help="insert the new profile first in both adapters")
    parser.add_argument("--evidence", type=Path, help="write an evidence markdown file")
    args = parser.parse_args(argv)

    version, scripts = page_assets(fetch(SIGNIN))
    print(f"Onshape client {version}; {len(scripts)} bundles")
    # Bundles stay in memory; nothing downloaded is written to disk.
    bundles = {s.rsplit("/", 1)[-1]: fetch("https://cad.onshape.com" + s) for s in scripts}
    hits = resolve(bundles)

    old = current_profile()
    new, notes, problems = {}, {}, []
    for key in ORDER:
        new[key], notes[key] = choose(key, hits[key], old.get(key))
        if new[key] is None:
            problems.append(f"{key}: {notes[key]} (exports {DEPENDENCIES[key][0]}, body {DEPENDENCIES[key][1] or '-'})")
    for key in ORDER:
        flag = "" if new[key] == old.get(key) else "   <- changed"
        note = f"   ({notes[key]})" if notes[key] and new[key] is not None else ""
        print(f"  {key:10} {old.get(key)!s:>6} -> {new[key]!s:>6}{flag}{note}")
    if problems:
        print("Unresolved (manual research needed, see docs/evidence/frontend-*.md):\n  " + "\n  ".join(problems))
        return 2
    if new == old:
        print("Up to date: the newest extension profile matches this Onshape build.")
        return 0
    print("New profile: " + profile_line(new))
    if args.apply:
        apply(new, version)
        print("Inserted first in " + ", ".join(a.name for a in ADAPTERS) + ". Add a regression test and bump the version.")
    if args.evidence:
        evidence(args.evidence, version, scripts, old, new, hits)
        print(f"Evidence written to {args.evidence}")
    return 1


if __name__ == "__main__":
    sys.exit(main())
