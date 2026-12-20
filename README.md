# Gentle Live Edits

![Gentle Live Edits cover](docs/media/cover.png)

Stream Pi / Gentle Shell `write` and `edit` results to VS Code and highlight each
changed file **inside the real editable editor**: blue whole-line added/changed
highlights, red deletion/modified anchors, and removed text in a safe hover. The
extension never applies, saves, reverts, or steals focus, and it creates no
separate read-only review tab.

![Gentle Live Edits highlighting a change in the editable VS Code editor](docs/media/vscode-live.png)

This repository contains both halves of Gentle Live:

| Part | Location | What it does |
| --- | --- | --- |
| Pi / Gentle Shell sender | repository root (`extensions/gentle-live-edits.ts`) | Sends successful `write`/`edit` snapshots to the local Gentle Live address. |
| VS Code receiver | `vscode/` | Opens or reveals the editable file with stable in-editor blue/red highlights and removed lines in hover. |

## Quick start (Gentle Shell / Pi + VS Code)

1. **Install the sender** from this repository root:

   ```bash
   pi install git:github.com/Mateo-EV/gentle-live-vscode
   ```

2. **Load it in Pi** with `/reload` (or start a new Pi session).

3. **Install the VS Code extension**:
   - **Marketplace** once the owner has published it: search for **Gentle Live
     Edits** in the Extensions view.
   - **VSIX** if not listed yet: install the asset from a GitHub release, or
     build locally from `vscode/` (see [Local VSIX](#local-vsix)).

   ```bash
   code --install-extension gentle-live-vscode-0.4.4.vsix
   ```

4. **Open the same project folder** (or a nested folder inside it) in a trusted VS Code window. The status bar
   should show `Gentle Live: listening`.

5. **Use Pi normally.** A successful `write` or `edit` opens or reveals the saved
   file in an editable editor, preserving VS Code focus, and updates highlights
   in place. Hover a red deletion anchor or modified-line accent to read removed
   lines.

Only one receiver may listen on the shared address at a time. If Neovim or
another VS Code window already owns it, stop that receiver, then run
`Gentle Live: Start`.

## Controls

| Action | How |
| --- | --- |
| Navigate changes in the active file | Editor title `Previous` / `Next` buttons, or `Gentle Live: Previous Change` / `Gentle Live: Next Change` |
| Clear highlights | `Gentle Live: Clear File Highlights` (editor title clear button); `Gentle Live: Clear All Highlights` |
| Keyboard navigation | While editor focused in normal Neovim mode and active file changed: `[` then `h` (previous), `]` then `h` (next) |
| Control the receiver | `Gentle Live: Start`, `Gentle Live: Stop`, `Gentle Live: Status` |

Editor title buttons and `gentleLive.hasChanges` appear only when the active
editor has tracked changes; `gentleLive.hasAnyChanges` tracks any highlighted file.
Navigation moves the real editor cursor to a collapsed selection (wrapping around)
without writing or saving and reveals centered only when outside the viewport.
`Clear File Highlights` clears the active file; `Clear All Highlights`
clears all files; `Stop`/deactivation clear all state while
keeping per-file first-baseline->latest-after accumulation. Space-prefixed
chords are intentionally not contributed because they conflict with VSCode
Neovim's Space leader; map the clear commands in your Neovim init if desired.

**Colors:** added lines use muted One Dark blue (`gentleLive.addedLineBackground`),
deleted or modified zones use a soft red left accent (`gentleLive.removedAccent`), and
deletion anchors use a red background (`gentleLive.removedLineBackground`).
All three have dark/light/high-contrast defaults and can be overridden in
`workbench.colorCustomizations`.

**Stable-API limitation:** removed lines appear in a hover attached to the
relevant line/range, not as editable red rows or fake inserted lines. The file
text is never altered.

## How the sender behaves

- Only successful `write` and `edit` tool calls are reported; files changed by
  shell commands or scripts are not.
- Only files inside the Pi session project root are reported, symlinks included.
- Files above 256 KiB and binary files are skipped.
- Sending is best effort with a 400 ms timeout; a closed editor never blocks or
  fails the agent.
- Frame payload: one newline-terminated JSON object
  `{ "kind": "change", "project": "...", "path": "...", "before": "...", "after": "..." }`.

## Address

| Platform | Default address |
| --- | --- |
| Windows | `\\.\pipe\gentle-live` (named pipe) |
| Linux/macOS | `$XDG_CACHE_HOME/nvim/gentle-live.sock` (Unix domain socket) |

### Advanced: custom address

Set `GENTLE_LIVE_SOCKET` before launching **both** Pi and VS Code to override
the default. The receiver accepts only a local Windows named pipe
(`\\.\pipe\...`) or an absolute local Unix socket path; TCP URLs, host:port
values, and remote/UNC addresses are rejected. On Windows a filesystem path
fails with `EACCES`.

## Troubleshooting

- **Nothing appears in VS Code:** confirm the project folder is the same folder
  Pi is working in, the VS Code workspace is trusted and local, and the status
  bar says `Gentle Live: listening` (or `Status` explains why not).
- **Status says address busy:** stop the competing receiver (Neovim or another
  VS Code window), then run `Gentle Live: Start`.
- **Sender diagnostics:** every event appends one line to
  `~/.pi/agent/gentle-live.log` (bounded at 128 KiB): whether the extension
  loaded and on which address, which paths were staged and sent, and why events
  were skipped. `GENTLE_LIVE_LOG=0` disables the log. No `sent` line means the
  sender skipped or could not reach the address.
- **Receiver safety:** highlights never apply edits, save, revert, or offer
  Accept/Discard. Dirty buffers, stale content, manual/unrelated changes that
  break a tracked file's chain, private/credential paths, binary files, and
  files over 256 KiB are ignored or cleared. Removed lines are shown in a
  bounded, literal `MarkdownString` hover (no raw HTML); added lines and red
  zones use VS Code theme diff colors. See [`vscode/README.md`](vscode/README.md)
  for the full behavior and security bounds.

## Local VSIX

```bash
cd vscode
npm test
npx --yes @vscode/vsce@4.1.1 package --no-dependencies --out ../gentle-live-vscode-0.4.4.vsix
code --install-extension ../gentle-live-vscode-0.4.4.vsix
```

The extension has no runtime dependencies and makes no external network calls.

## Update or remove the sender

`pi list` shows installed packages and `pi remove` drops the sender. A `/reload`
or new session applies changes.

An earlier version of this sender lived as a loose file at
`~/.pi/agent/extensions/gentle-live-edits.ts`. If that file exists, delete it so
both copies do not send every edit twice.

## Publishing and discovery

Marketplace publication and Gentle Hub discovery are owner-only steps. The
checklist lives in [`docs/PUBLISHING.md`](docs/PUBLISHING.md). This repository
does not claim the extension is already published or listed; Gentle Hub
indexing is eventual via the public `gentle-hub-project` GitHub topic with no
schedule promised.

## License

License split by component:

- Pi sender at the repository root: MIT (`LICENSE`).
- VS Code extension under `vscode/`: Apache-2.0 (`vscode/LICENSE`).
