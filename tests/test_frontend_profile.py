"""scripts/frontend_profile.py on synthetic bundles (no network)."""
import importlib.util
from pathlib import Path

ROOT = Path(__file__).parents[1]
spec = importlib.util.spec_from_file_location("frontend_profile", ROOT / "scripts/frontend_profile.py")
fp = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fp)

# Baseline of the synthetic builds below (the 1.224 layout); independent of the adapters' newest profile.
CURRENT = {"classes": 58519, "controller": 86407, "registry": 96119, "sidebar": 62454, "webgl": 79244}


def module(module_id, exports, body=""):
    """One minified webpack module with an export map, as Onshape's bundles write it."""
    keys = ",".join(f"{name}:function(){{return a}}" for name in exports)
    return f",{module_id}:function(e,t,i){{i.d(t,{{{keys}}});{body}}}"


def bundle(*mods):
    return '(self.webpackChunkNewton=self.webpackChunkNewton||[]).push([[1],{0:function(){}' + "".join(mods) + "}]);"


def release(controller=11111, webgl=(79244,), sidebar_decoy=True):
    """A synthetic Onshape build: the five dependencies plus decoys."""
    main = bundle(module(controller, ["GI", "x"], "getOpenDocumentController"),
                  module(62454, ["V"], "static itemsByPath=new Map"),
                  *( [module(77777, ["V"], "other class")] if sidebar_decoy else []),
                  module(33333, ["GI"], "no accessor here"))
    serialize = bundle(module(58519, ["CJP", "D0n", "z_V", "more"]), module(96119, ["E15"], "getMessageName"))
    gl = bundle(*(module(i, ["aL7", "ejz", "Q0t"] + ["k%d" % n for n in range(k * 50)]) for k, i in enumerate(webgl)))
    return {"main.js": main, "serialize.js": serialize, "webgl.js": gl}


def test_sign_in_page_gives_version_and_bundles():
    html = ('<script>clientPackageVersion = `1.224.179`;</script><script src="/js/runtime.a.js"></script>'
            '<link href="/js/x.css" rel="stylesheet"><script src="/js/js/vendor.b.js"></script>')
    assert fp.page_assets(html) == ("1.224.179", ["/js/runtime.a.js", "/js/js/vendor.b.js"])


def test_moved_controller_is_found_and_decoys_ignored():
    hits = fp.resolve(release(controller=86407))
    picked = {k: fp.choose(k, hits[k], CURRENT[k])[0] for k in fp.ORDER}
    # Decoys: 33333 exports GI without the accessor, 77777 exports V without itemsByPath.
    assert picked == CURRENT


def test_previous_id_wins_when_several_modules_re_export():
    hits = fp.resolve(release(webgl=(79244, 47267)))
    assert fp.choose("webgl", hits["webgl"], 79244) == (79244, "")


def test_renumbered_webgl_takes_the_dedicated_module_and_says_so():
    hits = fp.resolve(release(webgl=(12345, 47267)))  # 12345 has fewer exports
    module_id, note = fp.choose("webgl", hits["webgl"], 79244)
    assert module_id == 12345 and "check `section` live" in note


def test_ambiguous_or_missing_core_dependency_is_unresolved():
    hits = fp.resolve(release())
    hits["controller"].append(("22222", "main.js", 2))
    assert fp.choose("controller", hits["controller"], 99999)[0] is None
    assert fp.choose("registry", [], 96119) == (None, "no module matches")


def test_both_adapters_share_one_profile_list_and_it_parses():
    blocks = []
    for adapter in fp.ADAPTERS:
        text = adapter.read_text()
        start = text.index("const profiles = [")
        blocks.append(text[start:text.index("];", start)])
    assert blocks[0] == blocks[1], "keep the bootstrap identical in both injected adapters"
    newest = fp.current_profile()
    assert list(newest) == list(fp.ORDER) and all(isinstance(v, int) for v in newest.values())


def test_apply_inserts_the_profile_first_in_both_adapters(tmp_path, monkeypatch):
    copies = []
    for adapter in fp.ADAPTERS:
        copy = tmp_path / adapter.name
        copy.write_text(adapter.read_text())
        copies.append(copy)
    monkeypatch.setattr(fp, "ADAPTERS", copies)
    new = {**CURRENT, "controller": 12345}
    fp.apply(new, "1.225.1")
    for copy in copies:
        assert fp.current_profile(copy) == new
        assert "// 1.225.1" in copy.read_text()


def run(monkeypatch, build, *args):
    html = "<script>clientPackageVersion = `1.225.1`;</script>" + "".join(
        f'<script src="/js/{name}"></script>' for name in build)
    monkeypatch.setattr(fp, "fetch", lambda url: html if url == fp.SIGNIN else build[url.rsplit("/", 1)[-1]])
    monkeypatch.setattr(fp, "current_profile", lambda: CURRENT)  # compare with the synthetic baseline
    return fp.main(list(args))


def test_exit_codes(monkeypatch, tmp_path, capsys):
    assert run(monkeypatch, release(controller=86407)) == 0
    assert "Up to date" in capsys.readouterr().out
    evidence = tmp_path / "evidence.md"
    assert run(monkeypatch, release(controller=11111), "--evidence", str(evidence)) == 1
    assert "controller:11111" in capsys.readouterr().out
    assert "| controller | 86407 | 11111 |" in evidence.read_text()
    broken = release()
    broken["serialize.js"] = bundle(module(58519, ["CJP", "D0n", "z_V"]))  # registry gone
    assert run(monkeypatch, broken) == 2
    assert "registry: no module matches" in capsys.readouterr().out
