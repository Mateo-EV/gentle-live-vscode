# Publishing checklist (owner-only)

This repository is prepared for publication, but publishing, repository visibility,
and credential creation are owner actions. Do not commit tokens or VSIX files.

## 1. Marketplace publisher

1. Sign in at <https://marketplace.visualstudio.com/manage> and confirm the
   publisher ID `Mateo-EV` exists and matches `vscode/package.json`.
   Do not use the Gentleman Programming publisher ID `gentle-ai` for this
   extension.
2. Create a Azure DevOps Personal Access Token (PAT) for Marketplace publishing
   with the Marketplace **Manage** scope and a short expiry.
3. Keep the PAT in a password manager. Never ask anyone to share a token, never
   paste one into docs, issues, CI, shell history, or chat, and revoke/rotate it
   after use or if exposed.

## 2. Preflight checks

From a clean checkout with no VSIX tracked:

```bash
cd vscode
npm test
npx --yes @vscode/vsce@4.1.1 package --no-dependencies --out ../gentle-live-vscode-0.4.0.vsix
unzip -l ../gentle-live-vscode-0.4.0.vsix
```

Confirm the VSIX contains only the runtime extension (`extension.js`,
`receiver.js`, `diff.js`), `package.json`, `README.md`, and `LICENSE`. It must
not contain `inline-review.js`, `test/`, `odd/`, root sender files, docs, local
configuration, or secrets.

Metadata checklist:

- [ ] `vscode/package.json`: `publisher` is `Mateo-EV`, version is `0.4.0` for
      this release, `repository.directory` is `vscode`, and homepage/bugs
      point to `Mateo-EV/gentle-live-vscode`.
- [ ] `vscode/README.md` is self-contained, matches the current controls and
      behavior, and does not claim the extension is already listed.
- [ ] `vscode/LICENSE` is Apache-2.0; root `LICENSE` is MIT for the Pi sender.
- [ ] No dependencies were added; commands/keybindings match
      `vscode/package.json` (including Previous/Next, Clear Highlights, editor
      title buttons, and the Neovim-normal-mode scoped chords).
- [ ] Do not commit the generated `*.vsix` (it is ignored by `.gitignore`).

## 3. Login and publish

Log in with the publisher ID (the command prompts for the PAT without echoing
it; alternatively set `VSCE_PAT` only in a private shell and clear it afterward):

```bash
cd vscode
npx --yes @vscode/vsce@4.1.1 login Mateo-EV
npx --yes @vscode/vsce@4.1.1 publish --no-dependencies
```

Versioning:

- Keep `0.4.0` for this release.
- Before every later publish, bump `version` in `vscode/package.json` using
  semantic versioning. The Marketplace rejects a duplicate version.
- Update `vscode/README.md` if behavior or controls changed, and keep any
  user-facing release notes in the GitHub release.

## 4. Optional GitHub release with VSIX

The Marketplace install is primary; a GitHub release gives a direct VSIX
fallback:

```bash
cd vscode
npx --yes @vscode/vsce@4.1.1 package --no-dependencies --out ../gentle-live-vscode-0.4.0.vsix
gh release create v0.4.0 ../gentle-live-vscode-0.4.0.vsix \
  --repo Mateo-EV/gentle-live-vscode \
  --title "Gentle Live Edits 0.4.0" \
  --notes "Same-file editable inline highlights with safe removed-line hover and clear/navigation controls."
```

Do not add the VSIX to Git history.

## 5. Gentle Hub discovery

Gentle Hub's public community projects are discovered through the GitHub topic
`gentle-hub-project` (official page:
<https://gentlemanprogramming.com/gentle-hub/>). Indexing is an eventual
snapshot with no schedule promised; adding the topic makes the repository
eligible, not automatically listed.

- Make the repository public.
- Add the topic `gentle-hub-project`.
- Do **not** use `gentle-shell-package`: that topic is for public Gentle Shell
  resources (for example skills or Shell packages), not a VS Code extension.
  Optional subtype topics do not fit this repository.
- Suggested technical topics: `gentle-live`, `gentle-shell`, `pi-package`,
  `vscode-extension`, `inline-diff`, `code-review`.

Owner commands (run only after the repository exists):

```bash
# Make public in GitHub Settings if it is still private. With a current gh:
# gh repo edit Mateo-EV/gentle-live-vscode --visibility public --accept-visibility-change-consequences

# Description and discovery/technical topics
gh repo edit Mateo-EV/gentle-live-vscode \
  --description "Pi/Gentle Shell sender + VS Code extension for in-editor inline highlights of live file changes" \
  --add-topic gentle-hub-project \
  --add-topic gentle-live \
  --add-topic gentle-shell \
  --add-topic pi-package \
  --add-topic vscode-extension \
  --add-topic inline-diff \
  --add-topic code-review

# Verify public visibility, description, and topics
gh repo view Mateo-EV/gentle-live-vscode \
  --json visibility,isPrivate,description,repositoryTopics
```

Check the public repository page as a logged-out viewer to confirm the
description and topics are visible.
