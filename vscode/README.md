# Gentle Live Edits

Receive Pi / Gentle Shell `write` and `edit` results over a local socket and
highlight changes **inside the real editable file** in VS Code. Added or changed
lines get a blue whole-line background; removed text appears in a red anchor or
modified-line hover. There is no separate read-only review tab, and the extension
never applies edits, saves, reverts, offers Accept/Discard, or steals focus.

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
  npx --yes @vscode/vsce@4.1.1 package --no-dependencies --out ../gentle-live-vscode-0.4.4.vsix
  code --install-extension ../gentle-live-vscode-0.4.4.vsix
  ```

The extension has no runtime dependencies and makes no external network calls.

## Quick setup

1. In VS Code, open a trusted local folder inside the Pi project root (the same folder or a nested project folder).
2. Confirm the status bar says `Gentle Live: listening` (it auto-starts on
   activation).
3. Install the companion sender from the repository root:

   ```bash
   pi install git:github.com/Mateo-EV/gentle-live-vscode
   ```

   Then run `/reload` in Pi or start a new Pi session.
4. Make a Pi `write` or `edit`. The saved file opens or reveals in an editable
   editor (`preview: false`, `preserveFocus: true`) and highlights update in
   place. Hover the red anchor or modified-line accent to read removed lines.
5. Navigate with the editor title buttons, palette commands, or editor chords
   below. Clear the active file with `Gentle Live: Clear File Highlights` or all
   files with `Gentle Live: Clear All Highlights`.

## Controls

| Control | Action |
| --- | --- |
| `Gentle Live: Start` | Bind the local address and start listening. |
| `Gentle Live: Stop` | Clear all highlights/session state and release the address. |
| `Gentle Live: Status` | Show listener state and counts. |
| `Gentle Live: Previous Change` / editor title Previous button | Move the real editor cursor to the previous change hunk, wrapping around. |
| `Gentle Live: Next Change` / editor title Next button | Move the real editor cursor to the next change hunk, wrapping around. |
| `Gentle Live: Clear File Highlights` / editor title clear button | Clear only the active tracked file's highlights/session and `gentleLive.hasChanges`; other files stay highlighted. |
| `Gentle Live: Clear All Highlights` | Clear every tracked file's highlights/session and both contexts. |
| `[` then `h` | Previous change while the editor is focused in normal Neovim mode and the active file has changes (`editorTextFocus && neovim.mode == normal && gentleLive.hasChanges`). |
| `]` then `h` | Next change with the same scope. |

Editor title buttons appear only when the active editor has tracked changes
(`gentleLive.hasChanges`); `gentleLive.hasAnyChanges` tracks any highlighted file.
Navigation moves the cursor to a collapsed selection at the target line start and reveals it centered only when outside the viewport; it never opens, saves, or edits files. Files stay fully editable.

## Highlights and removed text

- **Added changed lines:** soft whole-line background using the contributed
  highlight color `gentleLive.addedLineBackground` (muted syntax blue).
- **Replacement:** the added line keeps its blue background and gets a thin red
  left accent (`gentleLive.removedAccent`); hover shows the removed lines.
- **Pure deletion:** red anchor nearest the deletion point (including EOF and
  empty-file cases) using `gentleLive.removedLineBackground` plus a red left
  accent; hover shows removed text.
- **Newline-only change:** a red anchor and hover on the nearest line describe
  the EOF newline change; it remains navigable.
- **Theme-aware:** the extension contributes dark, light, and high-contrast
  defaults tuned to the One Dark palette (for example `#61afef30` and
  `#e06c7524` on One Dark Pro Darker). Override them in settings if you want
  another balance:

  ```json
  "workbench.colorCustomizations": {
    "gentleLive.addedLineBackground": "#61afef30",
    "gentleLive.removedLineBackground": "#e06c7524",
    "gentleLive.removedAccent": "#e06c75"
  }
  ```

Stable VS Code APIs cannot render editable removed rows inside a real file
without proposing new APIs or altering document text. Removed lines therefore
appear in a hover attached to the affected line/range, never as fake inserted
lines. The hover uses `MarkdownString` with `supportHtml: false` and
`isTrusted: false`; source text is appended as literal text (so HTML, backticks,
and command-like strings stay literal) and is bounded to 20 lines and 300
characters per line with a truncation note.

## Session accumulation and invalidation

Each canonical file keeps its first valid `before` baseline and latest valid
`after` for the current listener session, bounded per session. Line ranges are
recomputed against the latest `after`, so decorations and navigation stay
aligned after inserts, deletions, or shifts. Decorations refresh on every visible
editor for the document and when active/visible editors change.

Dirty documents and manual edits clear that file's highlights/session. A clean
document refresh that mismatches `lastAfter` hides stale marks but keeps the
baseline, so a later matching sender event preserves accumulation and shifted
ranges; a nonmatching event resets that file's baseline. `Clear File Highlights`
clears the active file only; `Clear All Highlights` clears all files/session/
context without stopping; `Stop`/deactivation/disposal clear everything.

## Address and custom endpoint

| Platform | Default address |
| --- | --- |
| Windows | `\\.\pipe\gentle-live` (local named pipe) |
| Linux/macOS | `$XDG_CACHE_HOME/nvim/gentle-live.sock` (local Unix domain socket) |

Both the sender and receiver use the same default. `GENTLE_LIVE_SOCKET`
overrides the address on both sides; set it before launching both Pi and VS
Code. Only a local Windows named pipe (`\\.\pipe\...`) or an absolute local Unix
socket path is accepted. TCP URLs, host:port values, and remote/UNC addresses are
rejected.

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
| Containment | `project` must match a canonical workspace folder root or be an ancestor directory containing it. `path` must still be a local absolute path inside a workspace folder after `realpath`; `..` traversal, sibling prefixes, directories, symlinks escaping the root, devices, and UNC/remote paths are rejected. |
| Content checks | The target must be a regular local file within size bounds; disk bytes must exactly match `after` (stale events ignored). Binary/NUL or non-UTF-8 files are ignored. |
| Unsaved work | Dirty open documents, stale clean documents, and documents whose content does not match `after` are rejected without opening, revealing, saving, reverting, or applying edits. Manual/dirty edits clear that file; clean mismatches hide stale marks while keeping the baseline for a matching later sender event; navigation is a no-op on stale files. |
| Private paths | Credential/private paths are never opened or highlighted: `.git`, `.ssh`, `.gnupg`, `.aws`, `.azure`, `.kube`, `.docker`, `.npm`, `.yarn`, `.pki`, `.password-store`, `secrets`, `credentials`, `.1password`, `.bitwarden`, `gcloud`, `.terraform`; `.env` and any `.env*` prefix; `.npmrc`, `.netrc`, `.pypirc`, `.git-credentials`; key/credential names; and suffixes such as `.pem`, `.key`, `.p12`, `.pfx`, `.jks`, `.keystore`, `.ppk`, `.kdbx`, `.gpg`, `.crt`. |
| In-editor decorations | Stable `TextEditorDecorationType`/`setDecorations` on the real editable editor opened with `preview: false` and `preserveFocus: true`. No `WebviewPanel`, review tab, fake inserted lines, Accept/Discard, write, save, revert, rollback, or diff-setting change exists. Decoration types are disposed on `Stop`/deactivation. |
| Hover rendering | `MarkdownString` with `supportHtml: false` and `isTrusted: false`; arbitrary removed lines are appended with literal text (`appendText`), never raw HTML or command URIs; bounded to 20 lines and 300 characters per line with an explicit truncation note. |
| Resource bounds | At most 8 concurrent connections, 2 s connection timeout, 1 MiB frame, 256 KiB per file/payload side (512 KiB total), 200 highlighted decoration lines per file session, 50 tracked documents, and bounded diff work. Decorations, types, and state are disposed/cleared on `Stop`/deactivation. |
| Diagnostics | Status and counts only; payload content and file paths are never logged or stored in extension settings/storage. |

## Ignored cases

- Shell commands that modify files without Pi `write`/`edit` events.
- Changes whose Pi project does not contain the workspace folder, files outside
  every workspace folder, or files from another workspace.
- Events whose `after` no longer matches the file on disk, or that target a
  missing or deleted file.
- Dirty editor buffers with unsaved changes, and clean documents whose content
  is still stale.
- Manual/unrelated changes that break the tracked chain; dirty edits clear the
  file, clean mismatches hide stale marks, and a nonmatching next event resets its baseline.
- Navigation in files without safe hunks or active tracked changes.
- Removing text as editable rows: removed content is hover-only by stable-API
  design.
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
- **No highlights appear:** confirm the Pi session project root contains the
  workspace folder (open the project root or a nested folder inside it), the
  active file has tracked changes, and the file is not dirty/stale/private/binary/over 256 KiB. Check the sender log at
  `~/.pi/agent/gentle-live.log` for a `sent` line (`GENTLE_LIVE_LOG=0` disables
  sender logging).
- **Removed lines are not visible as red rows:** that is the stable-API
  limitation; hover the red anchor or modified-line accent instead.
- **Highlights disappeared unexpectedly:** dirty manual edits clear that file;
  clean mismatches hide stale marks and a nonmatching Pi event resets the baseline.
  Use `Gentle Live: Clear File Highlights` or `Gentle Live: Clear All Highlights`.

No Space-prefixed chords are contributed by the extension: in VS Code they
conflict with VSCode Neovim's Space leader handling. Map the two clear commands
in your own Neovim init if you want `<leader>v` / `<leader>V`.

## Source, docs, and license

- Repository: <https://github.com/Mateo-EV/gentle-live-vscode>
- Companion Pi sender and full setup: repository root
  (`pi install git:github.com/Mateo-EV/gentle-live-vscode`) and root `README.md`
- Owner publishing/Gentle Hub checklist: `docs/PUBLISHING.md`

License: Apache-2.0 for this VS Code extension (`LICENSE`). The companion Pi
sender at the repository root is MIT (`../LICENSE`).
