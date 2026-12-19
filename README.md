# Gentle Live Edits

Stream Pi / Gentle Shell `write` and `edit` results to VS Code and review each
saved file as a read-only red/green inline diff, without applying, saving, or
stealing focus.

This repository contains both halves of Gentle Live:

| Part | Location | What it does |
| --- | --- | --- |
| Pi / Gentle Shell sender | repository root (`extensions/gentle-live-edits.ts`) | Sends successful `write`/`edit` snapshots to the local Gentle Live address. |
| VS Code receiver | `vscode/` | Opens or reveals a read-only review with removed lines in red above added lines in green. |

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
   code --install-extension gentle-live-vscode-0.3.0.vsix
   ```

4. **Open the same project folder** in a trusted VS Code window. The status bar
   should show `Gentle Live: listening`.

5. **Use Pi normally.** A successful `write` or `edit` opens or reveals the saved
   file and its read-only **Gentle Live Review** panel, preserving VS Code focus.

Only one receiver may listen on the shared address at a time. If Neovim or
another VS Code window already owns it, stop that receiver, then run
`Gentle Live: Start`.

## Controls

| Action | How |
| --- | --- |
| Navigate changes in the review | `Previous` / `Next` buttons, or `Gentle Live: Previous Change` / `Gentle Live: Next Change` |
| Keyboard navigation | While the review panel is focused: `[` then `h` (previous), `]` then `h` (next) |
| Control the receiver | `Gentle Live: Start`, `Gentle Live: Stop`, `Gentle Live: Status` |

`Stop` closes review panels and clears the accumulated session. Changes for the
same file accumulate from its first valid baseline until `Stop`, deactivation,
or the file becomes dirty/stale.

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
- **Receiver safety:** reviews never apply edits, save, revert, or offer
  Accept/Discard. Dirty buffers, stale content, private/credential paths,
  binary files, and files over 256 KiB are ignored. See
  [`vscode/README.md`](vscode/README.md) for the full behavior and security
  bounds.

## Local VSIX

```bash
cd vscode
npm test
npx --yes @vscode/vsce@4.1.1 package --no-dependencies --out ../gentle-live-vscode-0.3.0.vsix
code --install-extension ../gentle-live-vscode-0.3.0.vsix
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
