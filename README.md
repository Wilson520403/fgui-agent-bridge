# FairyGUI Agent Bridge

**English** | [简体中文](README.zh-CN.md)

Enable AI coding assistants to inspect and edit running FairyGUI Editor projects over MCP or CLI.

[![CI](https://github.com/Wilson520403/fgui-agent-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/Wilson520403/fgui-agent-bridge/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

FairyGUI Agent Bridge provides tools for component creation, UI layout, asset management, animations, and publishing. Any MCP stdio client can invoke these tools directly, or you can run the CLI standalone without an AI client.

**Current Version: 0.8.28** · **76 MCP Tools** · **Primary Verified Environment: FairyGUI Editor 6.1.4 / macOS**

[Quick Start](#quick-start) · [Usage Examples](#usage-examples) · [Tool & Behavior Reference (zh-CN)](docs/usage.md) · [Compatibility](#compatibility-and-scope) · [Contributing](#contributing)

## What's New in 0.8.28

- **Client-side safety gate for legacy `insert_text`**: `BridgeClient` now blocks `insert_text` before writing any request when the target project's plugin is older than `0.8.27` (or missing the capability), preventing the `0.8.20`–`0.8.26` `CreateChild + AddChild` bug from stalling FairyGUI Editor's main loop, and prompts running `fgui-agent update --apply`. Also registers `PACKAGE_ITEM_CAPABILITIES` (`>= 0.8.22`) in the optional capability guard.
- **Wall-clock request polling fallback**: `onUpdate()` now polls the request queue whenever either `POLL_INTERVAL_FRAMES` (6 frames) or `POLL_MAX_INTERVAL_MS` (`250ms` wall clock) elapses, preventing command timeouts when macOS throttles Editor frame rate in the background.
- **Component `mask` / `reversedMask` and text `singleLine`**:
  - `set_property` now supports root-component `mask` (direct non-group child object ID, or `""` / `null` to clear) and `reversedMask` (requires an active `mask`, since FairyGUI does not serialize `reversedMask` without a `mask`), with full XML & `external_reload` verification and `get_tree` readout.
  - `get_text_style`, `set_text_style`, and `insert_text` now support `singleLine` (boolean) with full XML & `external_reload` verification.
- **Clearer `replace_object_resource` `expected_type` guidance**: CLI `--help`, MCP docs, and plugin error messages now explicitly distinguish the **target package resource type** (`image` / `component`) from the host object type (such as `loader`).

## What's Fixed in 0.8.27

- Text creation now uses the native document entry point, fixing vertical alignment and line-gap field mapping. If a failure occurs before saving, the bridge attempts to clean up the newly inserted node while preserving existing unsaved edits.
- MCP errors preserve `isError=true` and structured error details, and the item-list response contract now matches the plugin.
- When reading the object tree, finding objects by resource URL, or verifying object values, a single dangling resource reference whose `resourceURL` getter throws no longer aborts the entire tree read (degrades gracefully to `null`).
- Added mock-host and MCP SDK regression tests; verified 9 text creation, save, and document reload runs each on Windows FairyGUI Editor 6.0.4 and 6.1.4. See [text-creation-windows.json](tests/reports/text-creation-windows.json) for scope and evidence (does not represent full coverage of all tools or long-running sessions).

## What You Can Do

| Workflow | Supported Operations |
| --- | --- |
| Build UI | Create components, buttons, text, Lists, and Loaders; insert resource instances; group, duplicate, and adjust display depth |
| Adjust Layout | Edit position, size, text styles, List/Group layouts, Relations, Controllers, and `gearDisplay` |
| Maintain Lists | Read default item and entries of an existing List; batch-update titles, icons, and order; add, remove, or clear entries |
| Manage Assets | Import images, fonts, and sounds; downscale oversized images; rename, move, duplicate, or delete package items |
| Handle References | Query references and dependencies, replace object resources or project-wide references, and find unused or duplicate assets |
| Author Animations | Create and edit Transitions, manipulate keyframes, build MovieClips, and control live animation previews |
| Verify & Publish | Read back disk XML after save and verify via close/reopen; analyze atlas constraints; publish active, selected, or all packages |

For example, you can ask an agent to *"Inspect the current component, add an image Loader in the top-right corner, and create a three-item menu using the existing button component."* The agent executes edits through the bridge tools, and you can inspect the result live in FairyGUI Editor.

## Quick Start

### Requirements

- Python **3.10+** and [uv](https://docs.astral.sh/uv/).
- FairyGUI Editor installed with an openable `.fairy` project.
- For MCP usage, a client supporting **stdio** MCP servers with local access to both this repository and the FairyGUI project directory.

This repository contains both the Python MCP/CLI server and the FairyGUI Editor plugin. The plugin is installed into each FairyGUI project, while the Python server runs from this repository.

### Let an AI Install It for You

Give the following prompt to any coding assistant that can run local terminal commands:

```text
Please install FairyGUI Agent Bridge and verify the connection.
Source repository: https://github.com/Wilson520403/fgui-agent-bridge.git

First check Python, uv, and FairyGUI Editor. Clone the repository and run `uv sync --frozen`,
then use `scripts/sync_to_project.py` to install the plugin into the target FairyGUI project.
Target project: search the current workspace for `.fairy` files; if multiple or none are found, ask me to choose.
If the client supports MCP, configure the `fgui-agent-mcp` stdio server from this repository.
Optionally install the Skill into `.agents/skills/` of the current code repository.
After installation, verify `status`, `ping`, `project`, and `packages` in order and report the actual results.
```

### Manual Installation

**1. Clone and install dependencies**

```bash
git clone https://github.com/Wilson520403/fgui-agent-bridge.git
cd fgui-agent-bridge
uv sync --frozen
```

**2. Install the Editor plugin into your FairyGUI project**

Launch the directory picker and choose the folder containing your `.fairy` file:

```bash
uv run python scripts/sync_to_project.py --choose-project --apply
```

Or pass the path explicitly (ideal for scripts or headless terminals):

```bash
uv run python scripts/sync_to_project.py \
  --project /ABSOLUTE/PATH/TO/FAIRYGUI-PROJECT \
  --apply
```

The plugin is installed to `plugins/agent-bridge/` inside the target project. **Reopen the FairyGUI project** to load the plugin, and add `.agent/` to that project's `.gitignore`.

By default, the sync script runs in dry-run mode and only writes files when `--apply` is passed. It never deletes unrelated files in the target directory.

**3. Verify the connection**

Keep FairyGUI Editor running with the target project open. Run the following commands from the Bridge repository directory (replacing the path with your project path):

```bash
uv run fgui-agent --project /ABSOLUTE/PATH/TO/FAIRYGUI-PROJECT status
uv run fgui-agent --project /ABSOLUTE/PATH/TO/FAIRYGUI-PROJECT ping
uv run fgui-agent --project /ABSOLUTE/PATH/TO/FAIRYGUI-PROJECT project
uv run fgui-agent --project /ABSOLUTE/PATH/TO/FAIRYGUI-PROJECT packages
```

`status` reads the latest heartbeat; `ping` waits for a live response from the editor. Check that the plugin/bridge versions match and that the reported project path and package list look right.

**4. Connect an MCP client (optional)**

Add a stdio MCP server in your client. Below is a common JSON format (exact config file location depends on your client); you can copy [.mcp.example.json](.mcp.example.json) and replace both absolute paths with your local paths:

```json
{
  "mcpServers": {
    "fgui": {
      "command": "uv",
      "args": [
        "run",
        "--project",
        "/ABSOLUTE/PATH/TO/fgui-agent-bridge",
        "fgui-agent-mcp"
      ],
      "env": {
        "FGUI_PROJECT_PATH": "/ABSOLUTE/PATH/TO/FAIRYGUI-PROJECT"
      }
    }
  }
}
```

The first path points to the **Bridge repository**, and the second points to the **FairyGUI project**. If a GUI client cannot locate `uv` in `PATH`, set `command` to the absolute path of the `uv` binary. After reloading MCP servers, call `fgui_status` and `fgui_ping` to verify connectivity.

### Optional: Install the Agent Skill

The [fgui-agent-bridge Skill (zh-CN)](.agents/skills/fgui-agent-bridge/SKILL.md) documents component hierarchy and reuse conventions, workflows, property rules, and verification boundaries (inspect existing components first, share source components across identical styles, and express variations via instance overrides or data). For agents that support repository skills, you can sync it into your target code repository:

```bash
uv run python scripts/sync_to_project.py \
  --project /ABSOLUTE/PATH/TO/FAIRYGUI-PROJECT \
  --skill-root /ABSOLUTE/PATH/TO/YOUR-CODE-REPOSITORY \
  --apply
```

The Skill is optional; both MCP and CLI work independently without it.

## Usage Examples

In an MCP client, you can describe UI assembly tasks directly:

```text
Use the Lanhu MCP to read http://xxxx and assemble the UI from the concept mockup, paying attention to component reuse and sub-component hierarchy.
Assemble the UI from the PSD, paying attention to component reuse and sub-component hierarchy.
Assemble the UI from the mockups in this folder, paying attention to component reuse and sub-component hierarchy.
```

The CLI examples below are run from the Bridge repository directory. Replace the project path and `ui://` URLs with your actual values (query resource URLs via `items <package-name>`). Open the target component in FairyGUI Editor before inserting objects.

```bash
# Create an image Loader and verify persistence after save + close/reopen
uv run fgui-agent --project /PATH/TO/PROJECT insert-loader \
  --name cover --url ui://PACKAGE_ID_IMAGE_ID \
  --x 40 --y 40 --width 180 --height 90 \
  --fill scale --align center --v-align middle \
  --save --external-reload

# Create a List using an existing component as the item template
uv run fgui-agent --project /PATH/TO/PROJECT insert-list \
  --name menu --x 40 --y 160 --width 240 --height 300 \
  --default-item ui://PACKAGE_ID_BUTTON_ID \
  --layout single_column --line-gap 12 \
  --items '[{"title":"Start"},{"title":"Settings"},{"title":"Quit"}]' \
  --save --external-reload

# Read and batch-update items of an existing List
uv run fgui-agent --project /PATH/TO/PROJECT get-list-items --name menu
uv run fgui-agent --project /PATH/TO/PROJECT set-list-items --name menu \
  '[{"title":"Settings"},{"title":"Start"}]' --save --external-reload

# Inspect the object tree and publish settings
uv run fgui-agent --project /PATH/TO/PROJECT tree
uv run fgui-agent --project /PATH/TO/PROJECT publish-settings
```

`insert-loader` and `insert-list` create objects directly under the active document's root component and do not save by default. Loaders accept an empty URL or an in-project image/MovieClip; List items reference components. See `uv run fgui-agent insert-loader --help` and `uv run fgui-agent insert-list --help` for full arguments.

For more tools, asset management, animation, and publishing details, see [Usage Reference (zh-CN)](docs/usage.md).

## Saving and Verification

Document edits do not save by default. Write operations that support verification accept the following options:

| Option | Behavior |
| --- | --- |
| `save=true` / `--save` | Saves the entire active document, including any preexisting unsaved changes |
| `verify=true` (default) | Reads back editor state; when saved, also verifies serialized XML on disk |
| `external_reload=true` / `--external-reload` | Closes and reopens the document after saving and compares again (requires both save and verify) |

The `strength` field in responses indicates actual verification depth: `none` (persistence not proven), `disk` (verified against disk files), or `reload` (verified after close/reopen). Exact reload mechanisms and verified fields vary by tool; see [Verification Details (zh-CN)](docs/usage.md#写入验证与撤销).

Property edits and some Transition edits participate in Agent undo/redo. Structural creations (such as List/Loader) and batch List item updates do not enter the Agent undo stack; if unsaved, use `discard` to drop all unsaved edits in the active document. Asset imports, package item operations, and branch operations may write to disk immediately—check each tool's documentation for details.

## How It Works

```mermaid
graph LR
    Client["MCP Client / CLI"] --> Bridge["Python Bridge"]
    Bridge -->|Local JSON Queue| Plugin["FairyGUI Project Plugin"]
    Plugin -->|Editor API| Editor["FairyGUI Editor"]
```

Requests and responses are exchanged via the `.agent/` directory inside the FairyGUI project. The editor plugin invokes native Editor APIs, and the Bridge waits for the matching request ID result. Do not commit the runtime queue or logs in `.agent/` to Git.

## Updating

```bash
uv run python scripts/sync_to_project.py \
  --pull --project /ABSOLUTE/PATH/TO/FAIRYGUI-PROJECT --apply
```

To update the optional Skill at the same time, append `--skill-root /PATH/TO/YOUR-CODE-REPOSITORY`. Reopen the FairyGUI project after updating the plugin. As long as the Bridge repository path and launch command remain unchanged, your existing MCP configuration will continue to work.

## Troubleshooting

| Issue | What to Check |
| --- | --- |
| `ping` timed out | Ensure FairyGUI Editor is open on the target project and the plugin is loaded; inspect `.agent/bridge.log` inside the project |
| Version mismatch | Pull the latest Bridge, re-sync the plugin, and reopen the project in Editor |
| No tools appear in MCP client | Verify both absolute paths, confirm `uv` is runnable, and reload MCP servers in the client |
| Import cannot find file | Use an absolute local file path and confirm the file exists |
| Uncertain if a timed-out write took effect | Check `status` and the active document before retrying to avoid duplicate mutations |
| Atlas analysis returns `unknown` | Atlas constraints are incomplete; confirm or complete atlas settings in FairyGUI Editor |

When opening an Issue, please include your Bridge version, FairyGUI Editor version, OS, reproduction steps, and error output. Strip personal file paths or sensitive data before sharing logs.

## Compatibility and Scope

- Primarily developed and tested on **FairyGUI Editor 6.1.4 / macOS**. Windows and other Editor versions have not yet been exhaustively tested; compatibility reports are welcome.
- Requires a running FairyGUI Editor with an open project; no headless FairyGUI editing mode is provided.
- Animation support covers native Transitions and MovieClips; Spine, DragonBones, Loader3D, and SWF are out of scope.
- Grouping, duplication, and depth adjustment currently apply only to unlocked, ungrouped objects directly under the root component; full group duplication and in-group member editing are not yet supported.
- Editor save verification and Unity runtime rendering are separate checks; editor acceptance reports in this repository do not imply Unity runtime or published output verification.
- Automatic Lanhu manifest mapping, automated Unity integration, and visual diffing remain on the roadmap.

## Contributing

Bug reports via [Issues](https://github.com/Wilson520403/fgui-agent-bridge/issues) and Pull Requests are welcome. When adding or changing interfaces, keep the plugin, MCP, CLI, versions, and documentation (`README.md` and `README.zh-CN.md`) in sync, and validate write operations on an isolated copy of a FairyGUI project.

- [plugin/main.ts](plugin/main.ts): Editor plugin source; commit the compiled `main.js` alongside changes.
- [src/fairygui_agent](src/fairygui_agent): Python MCP server and CLI.
- [tests](tests): Offline regression tests and [Editor acceptance reports](tests/reports).
- [scripts/sync_to_project.py](scripts/sync_to_project.py): Sync entry point for the plugin and optional Skill.
- [Improvement Plan (zh-CN)](FGUI-BRIDGE-IMPROVEMENT-PLAN.md) · [Editor API Capability Map (zh-CN)](docs/fgui-editor-api-capability-map.md).

```bash
uv sync --frozen
uv run python -m compileall -q src scripts
npx -y -p typescript@5.4.5 tsc -p plugin/tsconfig.json --pretty false
uv run python -m unittest discover -s tests -v
git diff --check
```

Offline tests cover protocol behavior and the mocked host; real Editor acceptance must be run separately. Do not commit `.agent/`, local virtual environments, caches, or personal configuration files.

## License

[MIT](LICENSE)
