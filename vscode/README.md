# Gentle Live Edits

Receive Pi / Gentle Shell `write` and `edit` results over a local socket and
open a **read-only red/green inline review** of each changed file in VS Code.
Removed lines appear in red immediately above added lines in green, with
concise unchanged context. The extension never applies edits, saves, reverts,
offers Accept/Discard, or steals focus.

## Install

- **Marketplace (once published):** search for **Gentle Live Edits** in the
  Extensions view, or run:

  ```bash
  code --install-extension Mateo-EV.gentle-live-vscode
  ```

  The owner publishes this listing; until it is live, use a VSIX.
- **VSIX:** download the asset from a GitHub release, or build it locally from
  this repository:

  ```bash
  cd vscode
  npm test
  npx --yes @vscode/vsce@4.1.1 package --no-dependencies --out ../gentle-live-vscode-0.3.0.vsix
  code --install-extension ../gentle-live-vscode-0.3.0.vsix
  ```

The extension has no runtime dependencies and makes no external network calls.

## Quick setup

1. In VS Code, open a trusted local folder that matches the Pi project root.
2. Confirm the status bar says `Gentle Live: listening` (it auto-starts on
   activation).
3. Install the companion sender from the repository root:

   ```bash
   pi install git:github.com/Mateo-EV/gentle-live-vscode
   ```

   Then run `/reload` in Pi or start a new Pi session.
4. Make a Pi `write` or `edit`. The saved file opens or reveals in VS Code
   (preserving focus) and its **Gentle Live Review** panel opens or reveals
   automatically.
5. Navigate with the review panel's `Previous` / `Next` buttons, the Command
   Palette commands, or the view-scoped chords below.

## Controls

| Control | Action |
| --- | --- |
| `Gentle Live: Start` | Bind the local address and start listening. |
| `Gentle Live: Stop` | Close review panels, clear session state, and release the address. |
| `Gentle Live: Status` | Show listener state and counts. |
| `Gentle Live: Previous Change` / `Previous` button | Move to the previous review hunk with wrap-around. |
| `Gentle Live: Next Change` / `Next` button | Move to the next review hunk with wrap-around. |
| `[` then `h` | Previous change while the review panel is focused (`activeWebviewPanelId == 'gentleLive.review'`). |
| `]` then `h` | Next change while the review panel is focused. |

Navigation only selects and reveals inside the review webview; it never opens,
saves, or edits files.

## Session accumulation

Each canonical file keeps its first valid `before` baseline and latest valid
`after` for the current listener session. Exact line content, including empty
rows, is preserved. A replacement renders all removed lines before added lines;
unrelated lines stay as context. State and panels stay until `Stop`,
deactivation, or the file becomes dirty or stale.

## Address and custom endpoint

| Platform | Default address |
| --- | --- |
| Windows | `\\.\pipe\gentle-live` (local named pipe) |
| Linux/macOS | `$XDG_CACHE_HOME/nvim/gentle-live.sock` (local Unix domain socket) |

Both the sender and receiver use the same default. `GENTLE_LIVE_SOCKET`
overrides the address on both sides; set it before launching both Pi and
VS Code. Only a local Windows named pipe (`\\.\pipe\...`) or an absolute local
Unix socket path is accepted. TCP URLs, host:port values, and remote/UNC
addresses are rejected.

## One listener at a time

Only one receiver may own the address: one VS Code window, Neovim, or another
local receiver. If the address is already in use, this extension does not
reclaim or unlink it. The status bar shows an address-busy state and VS Code
shows one actionable message: stop the competing receiver, then run
`Gentle Live: Start`. `Stop` releases this extension's own listener; `Start`
binds it again.

## Security and safety bounds

| Topic | Behavior |
| --- | --- |
| Activation | Listens only in a trusted local VS Code workspace with a local folder. Untrusted, remote, or folderless windows do not listen. |
| Transport | One newline-terminated JSON `{kind:"change",project,path,before,after}` per local connection. Malformed, incomplete, wrong-kind, invalid-UTF-8, or oversized frames are ignored. |
| Containment | `project` must exactly match a canonical workspace folder root. `path` must be a local absolute path inside that root after `realpath`; `..` traversal, sibling prefixes, directories, symlinks escaping the root, devices, and UNC/remote paths are rejected. |
| Content checks | The target must be a regular local file within size bounds; disk bytes must exactly match `after` (stale events ignored). Binary/NUL or non-UTF-8 files are ignored. |
| Unsaved work | Dirty open documents, stale clean documents, and documents whose content does not match `after` are rejected without opening, revealing, saving, reverting, or applying edits. Dirty or stale reviews are closed or suppressed; navigation is a no-op. |
| Private paths | Credential/private paths are never opened or shown in review: `.git`, `.ssh`, `.gnupg`, `.aws`, `.azure`, `.kube`, `.docker`, `.npm`, `.yarn`, `.pki`, `.password-store`, `secrets`, `credentials`, `.1password`, `.bitwarden`, `gcloud`, `.terraform`; `.env` and any `.env*` prefix; `.npmrc`, `.netrc`, `.pypirc`, `.git-credentials`; key/credential names; and suffixes such as `.pem`, `.key`, `.p12`, `.pfx`, `.jks`, `.keystore`, `.ppk`, `.kdbx`, `.gpg`, `.crt`. |
| Review view | A dedicated read-only `gentleLive.review` WebviewPanel titled `Gentle Live Review: <name>` opens or reveals with `preserveFocus: true`, reused per file. Removed rows are red above green added rows with a `-`/`+`/space gutter and concise context, using editor theme diff colors. No Accept/Discard, edit, save, rollback, or diff-setting change exists. |
| Rendering security | Static HTML/CSS/JS shell with a restrictive CSP (`default-src 'none'`; nonce-based styles/scripts, no network, no eval). Event content and paths are sent as structured messages and rendered only with DOM `textContent`; never embedded in HTML or command/resource URIs. `enableCommandUris` is false, `localResourceRoots` is empty, and webview messages accept only typed static `ready` and `navigate` events. |
| Resource bounds | At most 8 concurrent connections, 2 s connection timeout, 1 MiB frame, 256 KiB per file/payload side (512 KiB total), 200 review rows per file session, 50 tracked documents/panels, and bounded diff work. Panels and state are disposed/cleared on `Stop`/deactivation. |
| Diagnostics | Status and counts only; payload content and file paths are never logged or stored in extension settings/storage. |

## Ignored cases

- Shell commands that modify files without Pi `write`/`edit` events.
- Changes for a different project root, another workspace, or files outside the
  matched canonical root.
- Events whose `after` no longer matches the file on disk, or that target a
  missing or deleted file.
- Dirty editor buffers with unsaved changes, and clean documents whose content
  is still stale.
- Manual or unrelated external changes that break the tracked change chain;
  stale reviews close and the next matching Pi event restarts that file's
  baseline.
- Navigation in files without safe hunks, dirty documents, stale entries, or
  inactive sessions.
- Credential/private paths, binary files, files over 256 KiB, symlinks escaping
  the workspace, directories, devices, and UNC/remote paths.
- Malformed, incomplete, oversized, or unexpected frames and connections beyond
  the concurrency/timeout bounds.
- A competing receiver already owning the address; the extension reports busy
  and does not reclaim it.

## Troubleshooting

- **Status bar missing or shows no local workspace / untrusted workspace:**
  open a trusted local folder; remote, virtual, and folderless windows do not
  listen.
- **Status shows address busy:** stop the competing receiver (another VS Code
  window or Neovim), then run `Gentle Live: Start`.
- **Invalid endpoint:** set `GENTLE_LIVE_SOCKET` to a local named pipe on
  Windows or a local Unix socket path, and restart both sides.
- **No review appears:** confirm the Pi session project root matches the
  workspace folder, the file is not dirty/stale/private/binary/over 256 KiB,
  and the sender log at `~/.pi/agent/gentle-live.log` shows a `sent` line
  (`GENTLE_LIVE_LOG=0` disables sender logging).
- **Review closed unexpectedly:** an unsaved edit or clean external change
  invalidated the tracked change chain; the next matching Pi event starts a new
  baseline for that file.

## Source, docs, and license

- Repository: <https://github.com/Mateo-EV/gentle-live-vscode>
- Companion Pi sender and full setup: repository root
  (`pi install git:github.com/Mateo-EV/gentle-live-vscode`) and root `README.md`
- Owner publishing/Gentle Hub checklist: `docs/PUBLISHING.md`

License: Apache-2.0 for this VS Code extension (`LICENSE`). The companion Pi
sender at the repository root is MIT (`../LICENSE`).
