# Onshape Native — a reverse-engineered Onshape API with a browser extension

An MCP server for AI-assisted CAD in Onshape. It exposes Onshape's native editor commands and browser-authenticated REST calls through a local API, using a small extension connected to your signed-in browser. No Onshape API keys required.

Use it with **Codex, Claude Code, or another client supporting local stdio MCP servers**. Give your agent an Onshape URL or ask it to use the current Onshape tab.

## Install

Install [uv](https://docs.astral.sh/uv/getting-started/installation/) and your AI client first. Then run this command in Terminal or PowerShell. It installs the stable release `v0.7.7`:

```sh
uv run --python 3.12 https://raw.githubusercontent.com/SteveNguyen/onshape-native/v0.7.7/install.py --client claude --ref v0.7.7
```

Replace `claude` with `codex`, `both`, or `generic`. Add `--directory "PATH"` to choose where the source and extension live. For a local checkout, run `uv run --python 3.12 install.py --client claude` instead.

For the latest development version, replace both `v0.7.7` with `main` (or drop `--ref`): that runs whatever is on `main` when you run it ([details](docs/installation.md#one-setup-command)). Releases are listed under the repository's tags.

The installer downloads the server, creates its Python environment, generates private pairing data on your device, and registers the selected client. `generic` generates a `.mcp.json` entry to import into your client's MCP settings.

**Finish in your browser:** open its extensions page, enable Developer mode, choose **Load unpacked**, and select the extension folder printed by the installer. Sign in to Onshape, then restart your AI client. Browser approval cannot be automated by this installer.

**Grant access before the first task:** the agent can only touch the Onshape tabs you grant. Open the document tab, click the extension icon (it opens as a side panel) and choose **Add this tab: read** or **read + write**. When the agent needs more, it files a request that shows in the panel for you to approve or deny. To insert parts from a library shared at a version only, open that library tab at the version and choose **Add this tab: read (this version)**. Onshape Standard Content (fasteners, bearings) needs no grant: it is always read only.

The AI client, server and Chromium browser must run on the same computer. The installer handles macOS, Linux and Windows paths; full browser setup has been tested on macOS and Linux. See [installation and updates](docs/installation.md) and the [security model](docs/installation.md#security-model).

**Updating:** rerun the install command, restart the AI client and click **reload** on the extension. Ask the agent for `bridge_status` to check the loaded extension version and, per granted tab, whether the editor is `connected`.

## What it does

- Discover commands, inspect geometry, and edit sketches, features and assemblies.
- Traverse and edit tabs, folders and feature trees; inspect mass and materials.
- Control visibility, camera views and mate motion; capture the viewport.
- Return compact summaries, with complete saved details available through one tool: `artifact_page`.

It prefers backend commands and provides UI fallbacks where needed. This is an **unofficial, reverse-engineered integration**: complete Onshape API/UI parity is not guaranteed, and native commands can change with Onshape releases.

**Known limitation:** each Onshape client release can renumber the editor modules the native tools load. Native tools then stop with *"Unsupported Onshape frontend build"* until the extension gets an update; REST tools keep working. If a tool says the editor is disconnected or the session expired, reload (F5) the Onshape tab or log in again. See [troubleshooting](docs/installation.md#troubleshooting).

## Development

```sh
uv sync --frozen
uv run pytest            # MCP server
node --test tests/       # browser extension
uv run python scripts/package.py
```

Generated launchers, pairing tokens, caches and environments stay local and are excluded from source control and release ZIPs. [Response formats](docs/response-compression.md) · [Measured token savings](docs/token-audit/compression/README.md) · [Modeling skill](skills/onshape-native-modeling/SKILL.md)
