'use strict';

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const test = require('node:test');

const { createReceiver, resolveEndpoint, validateEndpoint } = require('../receiver');
const {
  MockMarkdownString,
  MockThemeColor,
  createMockHost,
  createScratchWorkspace,
  makeMockDocument,
  uniqueEndpoint,
  connectAndSend,
  sendChange,
  sendRaw,
  waitFor,
  listenRaw,
  closeRaw,
} = require('./helpers');

async function setup({ hostOptions = {}, receiverOptions = {}, endpoint, env, tag = 'test' } = {}) {
  const scratch = createScratchWorkspace();
  const selectedEndpoint = endpoint || uniqueEndpoint(scratch.base, tag);
  const mock = createMockHost({ workspaceRoot: scratch.workspace, ...hostOptions });
  const receiver = createReceiver(mock.host, {
    platform: process.platform,
    env: env || { GENTLE_LIVE_SOCKET: selectedEndpoint },
    documentSyncTimeoutMs: 100,
    ...receiverOptions,
  });

  return {
    scratch,
    endpoint: selectedEndpoint,
    mock,
    host: mock.host,
    receiver,
    async cleanup() {
      try {
        await receiver.dispose();
      } finally {
        scratch.cleanup();
      }
    },
  };
}

function canonical(filePath) {
  return fs.realpathSync.native(filePath);
}

function makeFrame(ctx, filePath, before, after, overrides = {}) {
  return {
    kind: 'change',
    project: canonical(ctx.scratch.workspace),
    path: canonical(filePath),
    before,
    after,
    ...overrides,
  };
}

function sameDocumentPath(ctx, doc, file) {
  const left = doc.uri.fsPath.replace(/\\/g, '/').toLowerCase();
  const right = canonical(file).replace(/\\/g, '/').toLowerCase();
  return left === right;
}

function editorFor(ctx, file) {
  const editor = ctx.mock.editors.find((candidate) => sameDocumentPath(ctx, candidate.document, file));
  assert.ok(editor, `expected an editor for ${file}`);
  return editor;
}

function documentFor(ctx, file) {
  return ctx.mock.workspaceState.textDocuments.find((doc) => sameDocumentPath(ctx, doc, file));
}

async function sendFixture(ctx, file, before, after) {
  fs.writeFileSync(file, after, 'utf8');
  const existing = documentFor(ctx, file);
  if (existing) existing.setTextForTest(after);
  const accepted = ctx.receiver.getStatus().accepted;
  await sendChange(ctx.endpoint, makeFrame(ctx, file, before, after));
  await waitFor(() => ctx.receiver.getStatus().accepted === accepted + 1);
}

function makeLines(count, overrides = {}) {
  const lines = [];
  for (let index = 0; index < count; index += 1) {
    lines.push(Object.prototype.hasOwnProperty.call(overrides, index) ? overrides[index] : `l${index}`);
  }
  return lines.join('\n') + '\n';
}

function activeTypes(ctx, predicate) {
  const matches = ctx.mock.decorationTypes.filter((type) => predicate(type.options));
  const active = matches.filter((type) => !type.disposed);
  return active.length > 0 ? active : matches;
}

function addedType(ctx) {
  return activeTypes(
    ctx,
    (options) => options && options.backgroundColor && options.backgroundColor.id === 'gentleLive.addedLineBackground'
  ).at(-1);
}

function redAnchorType(ctx) {
  return activeTypes(
    ctx,
    (options) => options && options.backgroundColor && options.backgroundColor.id === 'gentleLive.removedLineBackground'
  ).at(-1);
}

function redAccentType(ctx) {
  return activeTypes(
    ctx,
    (options) =>
      options &&
      options.borderColor &&
      options.borderColor.id === 'gentleLive.removedAccent' &&
      !options.backgroundColor
  ).at(-1);
}

function optionsFor(editor, type) {
  if (!type) return [];
  const options = editor.decorations.get(type);
  return Array.isArray(options) ? options : [];
}

function rangeLines(options) {
  return options.map((option) => option.range.start.line);
}

function allDecorationsCleared(editor) {
  return [...editor.decorations.values()].every((options) => Array.isArray(options) && options.length === 0);
}

function hoverOf(option) {
  assert.ok(option && option.hoverMessage, 'expected a hover message');
  assert.ok(option.hoverMessage instanceof MockMarkdownString, 'hover should be a MarkdownString');
  return option.hoverMessage;
}

function assertSafeHover(hover) {
  assert.equal(hover.isTrusted, false);
  assert.equal(hover.supportHtml, false);
}

function assertHasEditableEditorShow(ctx, file, after) {
  assert.equal(ctx.mock.workspaceState.showCalls.length >= 1, true);
  const show = ctx.mock.workspaceState.showCalls.at(-1);
  assert.equal(show.options.preserveFocus, true);
  assert.equal(show.options.preview, false);
  assert.equal(sameDocumentPath(ctx, show.document, file), true);
  assert.equal(ctx.mock.workspaceState.applyEditCalls.length, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), after);
  assert.equal(documentFor(ctx, file).saveCalls, 0);
}

test('valid edit opens the actual editable file with stable theme decorations and no webview', async () => {
  const ctx = await setup({ tag: 'style' });
  try {
    await ctx.receiver.activate();
    const file = path.join(ctx.scratch.workspace, 'review.txt');
    const after = 'alpha\nbeta\n';
    fs.writeFileSync(file, after, 'utf8');

    await sendChange(ctx.endpoint, makeFrame(ctx, file, '', after));
    await waitFor(() => ctx.receiver.getStatus().accepted === 1);

    assert.equal(ctx.mock.webviewPanelCalls.length, 0, 'no WebviewPanel is created');
    assertHasEditableEditorShow(ctx, file, after);
    const document = documentFor(ctx, file);
    const editor = editorFor(ctx, file);
    assert.equal(editor.document, document);

    const added = addedType(ctx);
    const anchor = redAnchorType(ctx);
    const accent = redAccentType(ctx);
    assert.ok(added, 'added-line decoration type exists');
    assert.ok(anchor, 'red deletion anchor decoration type exists');
    assert.ok(accent, 'red modified accent decoration type exists');

    assert.ok(added.options.backgroundColor instanceof MockThemeColor);
    assert.equal(added.options.backgroundColor.id, 'gentleLive.addedLineBackground');
    assert.equal(added.options.isWholeLine, true);
    assert.equal(anchor.options.backgroundColor.id, 'gentleLive.removedLineBackground');
    assert.equal(anchor.options.borderColor.id, 'gentleLive.removedAccent');
    assert.equal(anchor.options.borderWidth, '0 0 0 2px');
    assert.equal(accent.options.borderColor.id, 'gentleLive.removedAccent');
    assert.equal(accent.options.borderWidth, '0 0 0 2px');
    assert.equal(accent.options.backgroundColor, undefined);

    const addedOptions = optionsFor(editor, added);
    assert.deepEqual(rangeLines(addedOptions), [0, 1]);
    assert.equal(addedOptions[0].range.start.character, 0);
    assert.equal(addedOptions[0].range.end.character, 'alpha'.length);
    assert.equal(addedOptions[1].range.end.character, 'beta'.length);
    assert.equal(optionsFor(editor, anchor).length, 0);
    assert.equal(optionsFor(editor, accent).length, 0);

    ctx.mock.fireActiveEditor(editor);
    assert.equal(ctx.mock.getContext('gentleLive.hasChanges'), true);
  } finally {
    await ctx.cleanup();
  }
});

test('replacement shows green added lines plus red accent and safe hover with exact removed lines', async () => {
  const ctx = await setup({ tag: 'replace' });
  try {
    await ctx.receiver.activate();
    const file = path.join(ctx.scratch.workspace, 'replace.txt');
    const before = 'keep0\nold1\nold2\nkeep3\n';
    const after = 'keep0\nnew1\nkeep3\n';

    await sendFixture(ctx, file, before, after);
    assertHasEditableEditorShow(ctx, file, after);
    const editor = editorFor(ctx, file);

    assert.deepEqual(rangeLines(optionsFor(editor, addedType(ctx))), [1]);
    assert.equal(optionsFor(editor, redAnchorType(ctx)).length, 0);
    const accentOptions = optionsFor(editor, redAccentType(ctx));
    assert.equal(accentOptions.length, 1);
    assert.equal(accentOptions[0].range.start.line, 1);

    const hover = hoverOf(accentOptions[0]);
    assertSafeHover(hover);
    assert.deepEqual(hover.appendTextCalls, ['old1', 'old2']);
    assert.ok(!hover.appendMarkdownCalls.join('').includes('old1'));
    assert.equal(ctx.mock.webviewPanelCalls.length, 0);
    assert.equal(ctx.mock.workspaceState.applyEditCalls.length, 0);
    assert.equal(documentFor(ctx, file).saveCalls, 0);
  } finally {
    await ctx.cleanup();
  }
});

test('pure deletion anchors at mid-file, start, EOF, and empty-file points with removed text in hover', async () => {
  const ctx = await setup({ tag: 'delete-anchor' });
  try {
    await ctx.receiver.activate();
    const cases = [
      {
        name: 'delete-mid.txt',
        before: 'p\nDROP\nq\n',
        after: 'p\nq\n',
        anchorLine: 1,
        removed: ['DROP'],
      },
      {
        name: 'delete-start.txt',
        before: 'DROP\na\n',
        after: 'a\n',
        anchorLine: 0,
        removed: ['DROP'],
      },
      {
        name: 'delete-eof.txt',
        before: 'a\nDROP\n',
        after: 'a\n',
        anchorLine: 0,
        removed: ['DROP'],
      },
      {
        name: 'delete-empty.txt',
        before: 'x\ny\n',
        after: '',
        anchorLine: 0,
        removed: ['x', 'y'],
      },
    ];

    for (const entry of cases) {
      const file = path.join(ctx.scratch.workspace, entry.name);
      await sendFixture(ctx, file, entry.before, entry.after);
      const editor = editorFor(ctx, file);

      assert.deepEqual(rangeLines(optionsFor(editor, addedType(ctx))), [], entry.name);
      assert.equal(optionsFor(editor, redAccentType(ctx)).length, 0, entry.name);
      const anchorOptions = optionsFor(editor, redAnchorType(ctx));
      assert.equal(anchorOptions.length, 1, entry.name);
      assert.equal(anchorOptions[0].range.start.line, entry.anchorLine, entry.name);
      const hover = hoverOf(anchorOptions[0]);
      assertSafeHover(hover);
      assert.deepEqual(hover.appendTextCalls, entry.removed, entry.name);
      assert.equal(documentFor(ctx, file).saveCalls, 0, entry.name);
      assert.equal(fs.readFileSync(file, 'utf8'), entry.after, entry.name);
    }
    assert.equal(ctx.mock.webviewPanelCalls.length, 0);
    assert.equal(ctx.mock.workspaceState.applyEditCalls.length, 0);
  } finally {
    await ctx.cleanup();
  }
});

test('blank line edits and newline-only edits remain visible and navigable', async () => {
  const ctx = await setup({ tag: 'blanks-newline' });
  try {
    await ctx.receiver.activate();

    const deleteBlank = path.join(ctx.scratch.workspace, 'delete-blank.txt');
    await sendFixture(ctx, deleteBlank, 'a\n\nb\n', 'a\nb\n');
    const deleteBlankEditor = editorFor(ctx, deleteBlank);
    const blankAnchor = optionsFor(deleteBlankEditor, redAnchorType(ctx));
    assert.equal(blankAnchor.length, 1);
    assert.equal(blankAnchor[0].range.start.line, 1);
    assert.deepEqual(hoverOf(blankAnchor[0]).appendTextCalls, ['']);
    assert.deepEqual(rangeLines(optionsFor(deleteBlankEditor, addedType(ctx))), []);

    const addBlank = path.join(ctx.scratch.workspace, 'add-blank.txt');
    await sendFixture(ctx, addBlank, 'x\ny\n', 'x\n\ny\n');
    const addBlankEditor = editorFor(ctx, addBlank);
    const blankLines = optionsFor(addBlankEditor, addedType(ctx));
    assert.deepEqual(rangeLines(blankLines), [1]);
    assert.equal(blankLines[0].range.start.character, 0);
    assert.equal(blankLines[0].range.end.character, 0);
    assert.equal(optionsFor(addBlankEditor, redAnchorType(ctx)).length, 0);

    const cases = [
      ['newline-added.txt', 'alpha\nbeta', 'alpha\nbeta\n', 'added', 1],
      ['newline-removed.txt', 'gamma\ndelta\n', 'gamma\ndelta', 'removed', 1],
    ];
    for (const [name, before, after, kind, anchorLine] of cases) {
      const file = path.join(ctx.scratch.workspace, name);
      await sendFixture(ctx, file, before, after);
      const editor = editorFor(ctx, file);
      ctx.mock.fireActiveEditor(editor);
      assert.equal(ctx.mock.getContext('gentleLive.hasChanges'), true, name);
      const anchorOptions = optionsFor(editor, redAnchorType(ctx));
      assert.equal(anchorOptions.length, 1, name);
      assert.equal(anchorOptions[0].range.start.line, anchorLine, name);
      const hover = hoverOf(anchorOptions[0]);
      assertSafeHover(hover);
      assert.match(`${hover.appendTextCalls.join(' ')} ${hover.value}`, new RegExp(`final newline ${kind}`, 'i'));
      assert.deepEqual(rangeLines(optionsFor(editor, addedType(ctx))), [], name);

      const assignmentsBefore = editor.selectionAssignments.length;
      editor.revealCalls.length = 0;
      await ctx.host.commands.invoke('gentleLive.next');
      assert.equal(editor.selectionAssignments.length, assignmentsBefore + 1, name);
      const selection = editor.selectionAssignments.at(-1);
      assert.ok(selection instanceof ctx.host.Selection);
      assert.equal(selection.start.line, anchorLine, name);
      assert.equal(selection.end.line, anchorLine, name);
      assert.equal(selection.start.character, 0, name);
      assert.equal(selection.end.character, 0, name);
      assert.equal(editor.revealCalls.length, 0, 'anchor line is already visible');
    }

    const normalized = path.join(ctx.scratch.workspace, 'normalized.txt');
    await sendFixture(ctx, normalized, 'same\r\nlines\r\n', 'same\nlines\n');
    const normalizedEditor = editorFor(ctx, normalized);
    ctx.mock.fireActiveEditor(normalizedEditor);
    assert.equal(ctx.mock.getContext('gentleLive.hasChanges'), false);
    assert.deepEqual(rangeLines(optionsFor(normalizedEditor, addedType(ctx))), []);
    assert.equal(optionsFor(normalizedEditor, redAnchorType(ctx)).length, 0);
    assert.equal(optionsFor(normalizedEditor, redAccentType(ctx)).length, 0);
    assert.equal(ctx.mock.workspaceState.applyEditCalls.length, 0);
  } finally {
    await ctx.cleanup();
  }
});

test('accumulates first baseline to latest after and recomputes shifted decoration ranges', async () => {
  const ctx = await setup({ tag: 'accumulate' });
  try {
    await ctx.receiver.activate();
    const file = path.join(ctx.scratch.workspace, 'accumulate.txt');
    const initial = ['a0', 'a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'old', 'a9'].join('\n') + '\n';
    const after1 = ['a0', 'a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'first', 'a9'].join('\n') + '\n';
    const after2 = ['new0', 'new1', 'a0', 'a1', 'a2', 'changed3', 'a3', 'a4', 'a5', 'a6', 'a7', 'first'].join('\n') + '\n';

    await sendFixture(ctx, file, initial, after1);
    const editor = editorFor(ctx, file);
    assert.deepEqual(rangeLines(optionsFor(editor, addedType(ctx))), [8]);
    const firstAccent = optionsFor(editor, redAccentType(ctx));
    assert.equal(firstAccent.length, 1);
    assert.equal(firstAccent[0].range.start.line, 8);
    assert.deepEqual(hoverOf(firstAccent[0]).appendTextCalls, ['old']);
    ctx.mock.fireActiveEditor(editor);
    assert.equal(ctx.mock.getContext('gentleLive.hasChanges'), true);
    fs.writeFileSync(file, after2, 'utf8');
    const document = documentFor(ctx, file);
    document.setTextForTest(after2);
    ctx.mock.fireDocumentChange(document);
    assert.equal(allDecorationsCleared(editor), true, 'disk refresh hides stale marks');
    assert.equal(ctx.mock.getContext('gentleLive.hasChanges'), false);

    await sendFixture(ctx, file, after1, after2);
    assert.equal(ctx.mock.webviewPanelCalls.length, 0);
    assert.equal(editorFor(ctx, file), editor, 'same document editor is retained');
    assert.deepEqual(rangeLines(optionsFor(editor, addedType(ctx))), [0, 1, 5, 11]);

    const accentOptions = optionsFor(editor, redAccentType(ctx));
    assert.equal(accentOptions.length, 1);
    assert.equal(accentOptions[0].range.start.line, 11);
    assert.deepEqual(hoverOf(accentOptions[0]).appendTextCalls, ['old', 'a9']);
    assert.equal(ctx.mock.getContext('gentleLive.hasChanges'), true);
    assert.equal(optionsFor(editor, redAnchorType(ctx)).length, 0);
    assert.equal(ctx.mock.workspaceState.applyEditCalls.length, 0);
    assert.equal(documentFor(ctx, file).saveCalls, 0);
    assert.equal(fs.readFileSync(file, 'utf8'), after2);
  } finally {
    await ctx.cleanup();
  }
});

test('previous and next move the real editor selection, reveal only outside the viewport, and wrap around', async () => {
  const ctx = await setup({ tag: 'navigation' });
  try {
    await ctx.receiver.activate();
    const file = path.join(ctx.scratch.workspace, 'navigate.txt');
    const initial = makeLines(21);
    const after = makeLines(21, { 2: 'c2', 10: 'c10', 18: 'c18' });
    await sendFixture(ctx, file, initial, after);

    const editor = editorFor(ctx, file);
    ctx.mock.fireActiveEditor(editor);
    assert.equal(ctx.mock.getContext('gentleLive.hasChanges'), true);
    assert.deepEqual(rangeLines(optionsFor(editor, addedType(ctx))), [2, 10, 18]);

    editor.revealCalls.length = 0;
    editor.visibleRanges = [new ctx.host.Range(0, 0, 5, 0)];

    const expectations = [
      ['next', 10, true],
      ['next', 18, true],
      ['next', 2, false],
      ['previous', 18, true],
      ['previous', 10, true],
      ['previous', 2, false],
    ];
    let reveals = 0;
    for (const [command, expectedLine, shouldReveal] of expectations) {
      await ctx.host.commands.invoke(`gentleLive.${command}`);
      const selection = editor.selectionAssignments.at(-1);
      assert.ok(selection instanceof ctx.host.Selection, command);
      assert.equal(selection.start.line, expectedLine, command);
      assert.equal(selection.end.line, expectedLine, command);
      assert.equal(selection.start.character, 0, command);
      assert.equal(selection.end.character, 0, command);
      if (shouldReveal) {
        reveals += 1;
        assert.equal(editor.revealCalls.length, reveals, command);
        const reveal = editor.revealCalls.at(-1);
        assert.equal(reveal.type, ctx.host.TextEditorRevealType.InCenter, command);
        assert.equal(reveal.range.start.line, expectedLine, command);
      } else {
        assert.equal(editor.revealCalls.length, reveals, command);
      }
    }
    assert.equal(ctx.mock.workspaceState.applyEditCalls.length, 0);
    assert.equal(documentFor(ctx, file).saveCalls, 0);
    assert.equal(fs.readFileSync(file, 'utf8'), after);
  } finally {
    await ctx.cleanup();
  }
});

test('navigation covers accumulated hunks with deletion anchors and clear resets all highlights and session', async () => {
  const ctx = await setup({ tag: 'nav-delete-clear' });
  try {
    await ctx.receiver.activate();
    const file = path.join(ctx.scratch.workspace, 'nav-delete.txt');
    const before = 'a\nDROP\nb\nc\nd\ne\nf\ng\nh\nold\ni\n';
    const after = 'a\nb\nc\nd\ne\nf\ng\nh\nnew\ni\n';
    await sendFixture(ctx, file, before, after);

    const editor = editorFor(ctx, file);
    ctx.mock.fireActiveEditor(editor);
    assert.equal(ctx.mock.getContext('gentleLive.hasChanges'), true);
    assert.deepEqual(rangeLines(optionsFor(editor, addedType(ctx))), [8]);
    const anchorOptions = optionsFor(editor, redAnchorType(ctx));
    assert.equal(anchorOptions.length, 1);
    assert.equal(anchorOptions[0].range.start.line, 1);
    assert.deepEqual(hoverOf(anchorOptions[0]).appendTextCalls, ['DROP']);
    const accentOptions = optionsFor(editor, redAccentType(ctx));
    assert.equal(accentOptions.length, 1);
    assert.equal(accentOptions[0].range.start.line, 8);
    assert.deepEqual(hoverOf(accentOptions[0]).appendTextCalls, ['old']);

    editor.visibleRanges = [new ctx.host.Range(0, 0, 4, 0)];
    editor.revealCalls.length = 0;

    await ctx.host.commands.invoke('gentleLive.next');
    assert.equal(editor.selectionAssignments.at(-1).start.line, 8);
    assert.equal(editor.revealCalls.at(-1).type, ctx.host.TextEditorRevealType.InCenter);

    await ctx.host.commands.invoke('gentleLive.next');
    assert.equal(editor.selectionAssignments.at(-1).start.line, 1, 'wraps to deletion anchor');
    assert.equal(editor.revealCalls.length, 1, 'wrapped anchor is visible');

    await ctx.host.commands.invoke('gentleLive.previous');
    assert.equal(editor.selectionAssignments.at(-1).start.line, 8);

    await ctx.host.commands.invoke('gentleLive.clear');
    assert.equal(allDecorationsCleared(editor), true);
    assert.equal(ctx.mock.getContext('gentleLive.hasChanges'), false);
    assert.equal(ctx.mock.getContext('gentleLive.hasAnyChanges'), false);
    assert.equal(ctx.receiver.getStatus().state, 'listening');

    const selections = editor.selectionAssignments.length;
    const reveals = editor.revealCalls.length;
    await ctx.host.commands.invoke('gentleLive.next');
    await ctx.host.commands.invoke('gentleLive.previous');
    assert.equal(editor.selectionAssignments.length, selections);
    assert.equal(editor.revealCalls.length, reveals);

    const freshAfter = after.replace('new\n', 'changed\n');
    await sendFixture(ctx, file, after, freshAfter);
    const freshAccent = optionsFor(editor, redAccentType(ctx));
    assert.equal(freshAccent.length, 1);
    assert.deepEqual(hoverOf(freshAccent[0]).appendTextCalls, ['new']);
    assert.deepEqual(rangeLines(optionsFor(editor, addedType(ctx))), [8]);
    assert.equal(ctx.mock.workspaceState.applyEditCalls.length, 0);
    assert.equal(documentFor(ctx, file).saveCalls, 0);
  } finally {
    await ctx.cleanup();
  }
});

test('context follows the active tracked editor and visible-editor changes refresh every editor for the document', async () => {
  const ctx = await setup({ tag: 'visible-context' });
  try {
    await ctx.receiver.activate();
    const fileA = path.join(ctx.scratch.workspace, 'a.txt');
    const fileB = path.join(ctx.scratch.workspace, 'b.txt');
    const a0 = 'a0\na1\na2\n';
    const a1 = 'a0\nA1\na2\n';
    const b0 = 'b0\nb1\nb2\nb3\n';
    const b1 = 'b0\nb1\nB2\nb3\n';

    await sendFixture(ctx, fileA, a0, a1);
    const editorA = editorFor(ctx, fileA);
    const docA = documentFor(ctx, fileA);
    const editorA2 = ctx.mock.createEditor(docA, { visible: false });
    assert.equal(editorA2.decorations.size, 0);

    await sendFixture(ctx, fileB, b0, b1);
    const editorB = editorFor(ctx, fileB);

    ctx.mock.fireVisibleEditors([editorA, editorA2, editorB]);
    assert.deepEqual(rangeLines(optionsFor(editorA2, addedType(ctx))), [1]);
    assert.equal(optionsFor(editorA2, redAccentType(ctx))[0].range.start.line, 1);
    assert.deepEqual(hoverOf(optionsFor(editorA2, redAccentType(ctx))[0]).appendTextCalls, ['a1']);

    ctx.mock.fireActiveEditor(editorA);
    assert.equal(ctx.mock.getContext('gentleLive.hasChanges'), true);
    assert.equal(ctx.mock.getContext('gentleLive.hasAnyChanges'), true);
    ctx.mock.fireActiveEditor(editorB);
    assert.equal(ctx.mock.getContext('gentleLive.hasChanges'), true);

    const cleanEditor = ctx.mock.createEditor(makeMockDocument(path.join(ctx.scratch.workspace, 'clean.txt'), 'clean\n'));
    ctx.mock.fireVisibleEditors([editorA, editorA2, editorB, cleanEditor]);
    ctx.mock.fireActiveEditor(cleanEditor);
    assert.equal(ctx.mock.getContext('gentleLive.hasChanges'), false);
    assert.equal(ctx.mock.getContext('gentleLive.hasAnyChanges'), true);
    ctx.mock.fireActiveEditor(editorA2);
    assert.equal(ctx.mock.getContext('gentleLive.hasChanges'), true);

    const a2 = 'top\na0\nA1\na2\n';
    await sendFixture(ctx, fileA, a1, a2);
    for (const editor of [editorA, editorA2]) {
      assert.deepEqual(rangeLines(optionsFor(editor, addedType(ctx))), [0, 2]);
      const accents = optionsFor(editor, redAccentType(ctx));
      assert.equal(accents.length, 1);
      assert.equal(accents[0].range.start.line, 2);
      assert.deepEqual(hoverOf(accents[0]).appendTextCalls, ['a1']);
    }
    assert.deepEqual(rangeLines(optionsFor(editorB, addedType(ctx))), [2], 'file B remains isolated');
    assert.equal(ctx.mock.getContext('gentleLive.hasChanges'), true);
    await ctx.host.commands.invoke('gentleLive.clear');
    assert.equal(allDecorationsCleared(editorA), true);
    assert.equal(allDecorationsCleared(editorA2), true);
    assert.equal(optionsFor(editorB, addedType(ctx)).length, 1);
    assert.equal(ctx.mock.getContext('gentleLive.hasChanges'), false);
    assert.equal(ctx.mock.getContext('gentleLive.hasAnyChanges'), true);
    ctx.mock.fireActiveEditor(editorB);
    assert.equal(ctx.mock.getContext('gentleLive.hasChanges'), true);
    await ctx.host.commands.invoke('gentleLive.clearAll');
    assert.equal(allDecorationsCleared(editorB), true);
    assert.equal(ctx.mock.getContext('gentleLive.hasAnyChanges'), false);
    assert.equal(ctx.mock.workspaceState.applyEditCalls.length, 0);
  } finally {
    await ctx.cleanup();
  }
});

test('manual edits and unrelated changes clear that file highlights and session without stale marks or writes', async () => {
  const ctx = await setup({ tag: 'invalidate' });
  try {
    await ctx.receiver.activate();
    const file = path.join(ctx.scratch.workspace, 'recover.txt');
    const initial = 'one\ntwo\nthree\nfour\n';
    const after1 = 'one\nTWO\nthree\nfour\n';
    await sendFixture(ctx, file, initial, after1);

    const editor = editorFor(ctx, file);
    const document = documentFor(ctx, file);
    ctx.mock.fireActiveEditor(editor);
    assert.equal(ctx.mock.getContext('gentleLive.hasChanges'), true);
    assert.deepEqual(rangeLines(optionsFor(editor, addedType(ctx))), [1]);
    assert.equal(optionsFor(editor, redAccentType(ctx))[0].range.start.line, 1);

    document.setTextForTest('one\nTWO\nthree\nEXTERNAL\n');
    ctx.mock.fireDocumentChange(document);
    assert.equal(allDecorationsCleared(editor), true, 'stale decorations are cleared');
    assert.equal(ctx.mock.getContext('gentleLive.hasChanges'), false);

    const selections = editor.selectionAssignments.length;
    const reveals = editor.revealCalls.length;
    await ctx.host.commands.invoke('gentleLive.next');
    await ctx.host.commands.invoke('gentleLive.previous');
    assert.equal(editor.selectionAssignments.length, selections);
    assert.equal(editor.revealCalls.length, reveals);

    const after2 = 'one\nTWO\nthree\nFIVE\n';
    await sendFixture(ctx, file, 'one\nTWO\nthree\nEXTERNAL\n', after2);
    assert.deepEqual(rangeLines(optionsFor(editor, addedType(ctx))), [3]);
    const accents = optionsFor(editor, redAccentType(ctx));
    assert.equal(accents.length, 1);
    assert.equal(accents[0].range.start.line, 3);
    assert.deepEqual(hoverOf(accents[0]).appendTextCalls, ['EXTERNAL']);
    assert.equal(ctx.mock.getContext('gentleLive.hasChanges'), true);

    document.setTextForTest(`${after2}unsaved\n`);
    document.isDirty = true;
    ctx.mock.fireDocumentChange(document);
    assert.equal(allDecorationsCleared(editor), true, 'dirty manual edit clears marks');
    assert.equal(ctx.mock.getContext('gentleLive.hasChanges'), false);
    assert.equal(document.saveCalls, 0);
    assert.equal(ctx.mock.workspaceState.applyEditCalls.length, 0);
    assert.equal(fs.readFileSync(file, 'utf8'), after2);
  } finally {
    await ctx.cleanup();
  }
});

test('isolates tracked changes per file and rejects events for dirty buffers without touching them', async () => {
  const ctx = await setup({ tag: 'isolation' });
  try {
    await ctx.receiver.activate();
    const fileA = path.join(ctx.scratch.workspace, 'file-a.txt');
    const fileB = path.join(ctx.scratch.workspace, 'file-b.txt');
    const a0 = 'a0\na1\na2\n';
    const a1 = 'a0\nA1\na2\n';
    const b0 = 'b0\nb1\nb2\nb3\n';
    const b1 = 'b0\nb1\nB2\nb3\n';

    await sendFixture(ctx, fileA, a0, a1);
    const editorA = editorFor(ctx, fileA);
    const docA = documentFor(ctx, fileA);
    await sendFixture(ctx, fileB, b0, b1);
    const editorB = editorFor(ctx, fileB);
    const docB = documentFor(ctx, fileB);

    assert.deepEqual(rangeLines(optionsFor(editorA, addedType(ctx))), [1]);
    assert.deepEqual(rangeLines(optionsFor(editorB, addedType(ctx))), [2]);
    assert.deepEqual(hoverOf(optionsFor(editorA, redAccentType(ctx))[0]).appendTextCalls, ['a1']);
    assert.deepEqual(hoverOf(optionsFor(editorB, redAccentType(ctx))[0]).appendTextCalls, ['b2']);

    ctx.mock.fireActiveEditor(editorA);
    docA.setTextForTest('unsaved user edit\n');
    docA.isDirty = true;
    ctx.mock.fireDocumentChange(docA);
    assert.equal(allDecorationsCleared(editorA), true);
    assert.equal(ctx.mock.getContext('gentleLive.hasChanges'), false);
    assert.deepEqual(rangeLines(optionsFor(editorB, addedType(ctx))), [2], 'unrelated file keeps its marks');

    const openCalls = ctx.mock.workspaceState.openCalls.length;
    const showCalls = ctx.mock.workspaceState.showCalls.length;
    fs.writeFileSync(fileA, 'agent disk version\n', 'utf8');
    await sendChange(ctx.endpoint, makeFrame(ctx, fileA, a1, 'agent disk version\n'));
    await waitFor(() => ctx.receiver.getStatus().ignored >= 1);
    assert.equal(ctx.mock.workspaceState.openCalls.length, openCalls);
    assert.equal(ctx.mock.workspaceState.showCalls.length, showCalls);
    assert.equal(ctx.mock.workspaceState.applyEditCalls.length, 0);
    assert.equal(docA.getText(), 'unsaved user edit\n');
    assert.equal(docA.isDirty, true);
    assert.equal(docA.saveCalls, 0);
    assert.equal(allDecorationsCleared(editorA), true);
    assert.equal(ctx.mock.webviewPanelCalls.length, 0);
    assert.equal(docB.isDirty, false);
  } finally {
    await ctx.cleanup();
  }
});

test('hover text stays literal and injection-safe for HTML, backticks, and command URIs', async () => {
  const ctx = await setup({ tag: 'injection' });
  try {
    await ctx.receiver.activate();
    const file = path.join(ctx.scratch.workspace, "a&b'c#d.txt");
    const payload =
      '</script><script>window.PWNED=1</script><img src=x onerror=alert(1)><a href="command:workbench.action.files.save">`x`</a>&"\'';
    await sendFixture(ctx, file, `${payload}\n`, 'safe\n');

    const editor = editorFor(ctx, file);
    const accents = optionsFor(editor, redAccentType(ctx));
    assert.equal(accents.length, 1);
    const hover = hoverOf(accents[0]);
    assertSafeHover(hover);
    assert.deepEqual(hover.appendTextCalls, [payload]);
    const markdown = hover.appendMarkdownCalls.join('');
    assert.ok(!markdown.includes('PWNED'));
    assert.ok(!markdown.includes('<script'));
    assert.ok(!markdown.includes('<img'));
    assert.ok(!markdown.includes('command:'));
    assert.ok(!markdown.includes('`x`'));
    assert.equal(ctx.mock.webviewPanelCalls.length, 0);
    assert.equal(ctx.mock.workspaceState.applyEditCalls.length, 0);
  } finally {
    await ctx.cleanup();
  }
});

test('removed-line hover is bounded in lines and characters with a truncation note', async () => {
  const ctx = await setup({ tag: 'hover-bounds' });
  try {
    await ctx.receiver.activate();
    const file = path.join(ctx.scratch.workspace, 'long-removed.txt');
    const longLine = 'L'.repeat(1200);
    const removed = [longLine, ...Array.from({ length: 24 }, (_, index) => `removed-${index + 2}`)];
    const before = `${removed.join('\n')}\n`;
    const after = 'keep\n';
    await sendFixture(ctx, file, before, after);

    const editor = editorFor(ctx, file);
    const accents = optionsFor(editor, redAccentType(ctx));
    assert.equal(accents.length, 1);
    const hover = hoverOf(accents[0]);
    assertSafeHover(hover);
    assert.ok(hover.appendTextCalls.length <= 20);
    assert.ok(hover.appendTextCalls[0].length <= 300);
    assert.ok(hover.appendTextCalls.includes('removed-2'));
    assert.ok(!hover.appendTextCalls.includes('removed-25'));
    const markdown = hover.appendMarkdownCalls.join('');
    assert.match(markdown, /truncated/i);
    assert.match(markdown, /more removed/i);
    assert.ok(hover.appendMarkdownCalls.length > 0);
  } finally {
    await ctx.cleanup();
  }
});

test('stop clears all decorations and context, releases listeners, and restart starts a fresh session', async () => {
  const ctx = await setup({ tag: 'lifecycle' });
  try {
    await ctx.receiver.activate();
    const file = path.join(ctx.scratch.workspace, 'lifecycle.txt');
    const initial = 'zero\none\ntwo\n';
    const after1 = 'zero\nONE\ntwo\n';
    await sendFixture(ctx, file, initial, after1);

    const editor = editorFor(ctx, file);
    const document = documentFor(ctx, file);
    ctx.mock.fireActiveEditor(editor);
    assert.equal(ctx.mock.getContext('gentleLive.hasChanges'), true);
    assert.deepEqual(rangeLines(optionsFor(editor, addedType(ctx))), [1]);
    assert.ok(ctx.mock.listenerCounts().active >= 1);
    assert.ok(ctx.mock.listenerCounts().visible >= 1);
    assert.ok(ctx.mock.listenerCounts().document >= 1);
    const firstTypes = ctx.mock.decorationTypes.slice();

    await ctx.receiver.stop();
    assert.equal(allDecorationsCleared(editor), true);
    assert.ok(firstTypes.length > 0 && firstTypes.every((type) => type.disposed));
    assert.equal(ctx.mock.getContext('gentleLive.hasChanges'), false);
    assert.equal(ctx.mock.getContext('gentleLive.hasAnyChanges'), false);
    assert.deepEqual(ctx.mock.listenerCounts(), { active: 0, visible: 0, document: 0 });

    const selections = editor.selectionAssignments.length;
    const reveals = editor.revealCalls.length;
    await ctx.host.commands.invoke('gentleLive.next');
    await ctx.host.commands.invoke('gentleLive.previous');
    assert.equal(editor.selectionAssignments.length, selections);
    assert.equal(editor.revealCalls.length, reveals);

    await ctx.receiver.start();
    assert.equal(ctx.receiver.getStatus().state, 'listening');
    assert.ok(ctx.mock.listenerCounts().active >= 1);
    const after2 = 'zero\nONE\ntwo\nTHREE\n';
    await sendFixture(ctx, file, after1, after2);
    assert.deepEqual(rangeLines(optionsFor(editor, addedType(ctx))), [3]);
    assert.equal(optionsFor(editor, redAccentType(ctx)).length, 0);
    assert.ok(ctx.mock.decorationTypes.some((type) => !type.disposed));
    assert.equal(ctx.mock.getContext('gentleLive.hasChanges'), true);
  } finally {
    await ctx.cleanup();
  }
});

test('bounds decorated lines and tracked documents, then dispose clears decorations, types, commands, and socket', async () => {
  const ctx = await setup({
    receiverOptions: {
      maxHighlightLines: 3,
      maxDecoratedDocuments: 2,
    },
    tag: 'bounds',
  });
  try {
    await ctx.receiver.activate();
    const lines = Array.from({ length: 10 }, (_, index) => `line-${index}`).join('\n') + '\n';
    for (let index = 0; index < 3; index += 1) {
      const file = path.join(ctx.scratch.workspace, `bounded-${index}.txt`);
      await sendFixture(ctx, file, '', lines);
      const editor = editorFor(ctx, file);
      const added = optionsFor(editor, addedType(ctx));
      assert.equal(added.length, 3, `file ${index} decorations are bounded`);
      assert.deepEqual(rangeLines(added), [0, 1, 2]);
    }

    const editor0 = editorFor(ctx, path.join(ctx.scratch.workspace, 'bounded-0.txt'));
    const editor1 = editorFor(ctx, path.join(ctx.scratch.workspace, 'bounded-1.txt'));
    const editor2 = editorFor(ctx, path.join(ctx.scratch.workspace, 'bounded-2.txt'));
    assert.equal(allDecorationsCleared(editor0), true, 'oldest tracked document decorations are evicted');
    assert.equal(optionsFor(editor1, addedType(ctx)).length, 3);
    assert.equal(optionsFor(editor2, addedType(ctx)).length, 3);
    assert.equal(ctx.mock.statusItems[0].disposed, false);

    ctx.mock.fireActiveEditor(editor0);
    assert.equal(ctx.mock.getContext('gentleLive.hasChanges'), false);
    ctx.mock.fireActiveEditor(editor1);
    assert.equal(ctx.mock.getContext('gentleLive.hasChanges'), true);

    const types = ctx.mock.decorationTypes.slice();
    await ctx.receiver.dispose();
    assert.ok(types.length > 0 && types.every((type) => type.disposed));
    for (const editor of [editor0, editor1, editor2]) {
      assert.equal(allDecorationsCleared(editor), true);
    }
    assert.equal(ctx.mock.statusItems[0].disposed, true);
    for (const command of [
      'gentleLive.start',
      'gentleLive.stop',
      'gentleLive.status',
      'gentleLive.previous',
      'gentleLive.next',
      'gentleLive.clear',
      'gentleLive.clearAll',
    ]) {
      assert.equal(ctx.host.commands.has(command), false, `${command} unregisters on dispose`);
    }
    assert.deepEqual(ctx.mock.listenerCounts(), { active: 0, visible: 0, document: 0 });
    assert.equal(ctx.mock.getContext('gentleLive.hasChanges'), false);

    const attempt = await connectAndSend(ctx.endpoint, 'noop', { timeoutMs: 300 });
    assert.ok(attempt.error || attempt.timeout);
  } finally {
    await ctx.cleanup();
  }
});

test('rejects malformed, oversized, incomplete, and wrong-kind frames without opening, decorating, or logging payload', async () => {
  const ctx = await setup({ receiverOptions: { maxFrameBytes: 512 }, tag: 'malformed' });
  const logged = [];
  const original = { log: console.log, warn: console.warn, error: console.error };
  const marker = 'SENSITIVE_PAYLOAD_MARKER';
  console.log = (...args) => logged.push(args.join(' '));
  console.warn = (...args) => logged.push(args.join(' '));
  console.error = (...args) => logged.push(args.join(' '));
  try {
    await ctx.receiver.activate();
    const file = path.join(ctx.scratch.workspace, 'malformed-target.txt');
    const after = `${marker}\n`;
    fs.writeFileSync(file, after, 'utf8');
    const valid = makeFrame(ctx, file, '', after);

    await sendRaw(ctx.endpoint, 'not-json\n');
    await sendRaw(ctx.endpoint, `${JSON.stringify({ ...valid, kind: 'other' })}\n`);
    await sendRaw(ctx.endpoint, `${JSON.stringify({ kind: 'change', project: valid.project })}\n`);
    await sendRaw(ctx.endpoint, `${JSON.stringify({ ...valid, after: 42 })}\n`);
    await sendRaw(ctx.endpoint, `${JSON.stringify([valid])}\n`);
    await sendRaw(ctx.endpoint, Buffer.from([0xff, 0xfe, 0x0a]));
    await sendRaw(ctx.endpoint, JSON.stringify(valid));
    await sendRaw(ctx.endpoint, `${'x'.repeat(600)}\n`);

    await waitFor(() => ctx.receiver.getStatus().ignored >= 8);
    assert.equal(ctx.mock.workspaceState.openCalls.length, 0);
    assert.equal(ctx.mock.workspaceState.showCalls.length, 0);
    assert.equal(ctx.mock.editors.length, 0);
    assert.equal(ctx.mock.decorationTypes.length, 0);
    assert.equal(ctx.mock.webviewPanelCalls.length, 0);
    assert.equal(fs.readFileSync(file, 'utf8'), after);
    assert.ok(logged.every((line) => !line.includes(marker)));
    assert.ok(logged.every((line) => !line.includes(ctx.scratch.workspace)));
  } finally {
    console.log = original.log;
    console.warn = original.warn;
    console.error = original.error;
    await ctx.cleanup();
  }
});

test('rejects outside, sibling-prefix, traversal, non-exact project, directory, and junction-escape paths without opening', async () => {
  const ctx = await setup({ tag: 'outside' });
  try {
    await ctx.receiver.activate();
    const root = canonical(ctx.scratch.workspace);
    const outsideDir = path.join(ctx.scratch.base, 'outside');
    fs.mkdirSync(outsideDir);
    const outsideFile = path.join(outsideDir, 'outside.txt');
    const outsideContent = 'outside\n';
    fs.writeFileSync(outsideFile, outsideContent, 'utf8');

    const siblingDir = `${root}-sibling`;
    fs.mkdirSync(siblingDir);
    const siblingFile = path.join(siblingDir, 'sibling.txt');
    fs.writeFileSync(siblingFile, outsideContent, 'utf8');

    const nestedDir = path.join(ctx.scratch.workspace, 'nested');
    fs.mkdirSync(nestedDir);
    const nestedFile = path.join(nestedDir, 'nested.txt');
    fs.writeFileSync(nestedFile, outsideContent, 'utf8');

    const traversalAttempt = path.join(root, '..', 'outside', 'outside.txt');
    const frames = [
      makeFrame(ctx, outsideFile, '', outsideContent),
      makeFrame(ctx, outsideFile, '', outsideContent, { project: path.dirname(root) }),
      makeFrame(ctx, siblingFile, '', outsideContent),
      makeFrame(ctx, nestedFile, '', outsideContent, { project: canonical(nestedDir) }),
      makeFrame(ctx, nestedFile, '', outsideContent, { path: traversalAttempt }),
      makeFrame(ctx, nestedFile, '', outsideContent, { path: root }),
    ];

    let junctionMade = false;
    const linkPath = path.join(ctx.scratch.workspace, 'linked-outside');
    try {
      fs.symlinkSync(outsideDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
      junctionMade = true;
      frames.push(
        makeFrame(ctx, path.join(linkPath, 'outside.txt'), '', outsideContent, {
          path: path.join(linkPath, 'outside.txt'),
          project: root,
        })
      );
    } catch {
      // Symlink creation can be unavailable on locked-down Windows machines.
    }

    for (const frame of frames) {
      await sendChange(ctx.endpoint, frame);
    }
    await waitFor(() => ctx.receiver.getStatus().ignored >= frames.length);

    assert.equal(ctx.mock.workspaceState.openCalls.length, 0);
    assert.equal(ctx.mock.workspaceState.showCalls.length, 0);
    assert.equal(ctx.mock.workspaceState.applyEditCalls.length, 0);
    assert.equal(ctx.mock.editors.length, 0);
    assert.equal(fs.readFileSync(outsideFile, 'utf8'), outsideContent);
    if (junctionMade) {
      try {
        fs.unlinkSync(linkPath);
      } catch {
        // Temporary base cleanup removes it.
      }
    }
  } finally {
    await ctx.cleanup();
  }
});

test('accepts an ancestor Pi project when the changed file is inside a workspace folder', async () => {
  const ctx = await setup({ tag: 'ancestor-project' });
  try {
    await ctx.receiver.activate();
    const root = canonical(ctx.scratch.workspace);
    const project = path.dirname(root);
    const file = path.join(root, 'ancestor.txt');
    const before = 'old line\n';
    const after = 'new line\n';
    fs.writeFileSync(file, after, 'utf8');

    const accepted = ctx.receiver.getStatus().accepted;
    await sendChange(ctx.endpoint, makeFrame(ctx, file, before, after, { project }));
    await waitFor(() => ctx.receiver.getStatus().accepted === accepted + 1);

    const editor = editorFor(ctx, file);
    assert.equal(optionsFor(editor, redAccentType(ctx)).length, 1);
    assert.equal(optionsFor(editor, addedType(ctx)).length, 1);
    assert.equal(ctx.mock.webviewPanelCalls.length, 0);
  } finally {
    await ctx.cleanup();
  }
});

test('rejects stale disk content and missing files without opening or mutating', async () => {
  const ctx = await setup({ tag: 'stale' });
  try {
    await ctx.receiver.activate();
    const file = path.join(ctx.scratch.workspace, 'stale.txt');
    fs.writeFileSync(file, 'newer disk content\n', 'utf8');
    const missing = path.join(ctx.scratch.workspace, 'missing.txt');

    const staleFrame = makeFrame(ctx, file, 'old content\n', 'expected content\n');
    const missingFrame = {
      kind: 'change',
      project: canonical(ctx.scratch.workspace),
      path: missing,
      before: '',
      after: 'created later\n',
    };
    await sendChange(ctx.endpoint, staleFrame);
    await sendChange(ctx.endpoint, missingFrame);
    await waitFor(() => ctx.receiver.getStatus().ignored >= 2);

    assert.equal(ctx.mock.workspaceState.openCalls.length, 0);
    assert.equal(ctx.mock.workspaceState.showCalls.length, 0);
    assert.equal(ctx.mock.editors.length, 0);
    assert.equal(fs.readFileSync(file, 'utf8'), 'newer disk content\n');
    assert.equal(fs.existsSync(missing), false);
  } finally {
    await ctx.cleanup();
  }
});

test('rejects dirty buffers and stale clean documents without opening, saving, or modifying them', async () => {
  const ctx = await setup({ tag: 'dirty' });
  try {
    await ctx.receiver.activate();
    const dirtyFile = path.join(ctx.scratch.workspace, 'dirty.txt');
    const dirtyAfter = 'agent disk version\n';
    fs.writeFileSync(dirtyFile, dirtyAfter, 'utf8');
    const dirtyDoc = makeMockDocument(canonical(dirtyFile), 'unsaved user buffer\n', { isDirty: true });
    ctx.mock.workspaceState.textDocuments.push(dirtyDoc);

    const cleanStaleFile = path.join(ctx.scratch.workspace, 'clean-stale.txt');
    const cleanAfter = 'agent cleaned version\n';
    fs.writeFileSync(cleanStaleFile, cleanAfter, 'utf8');
    const cleanStaleDoc = makeMockDocument(canonical(cleanStaleFile), 'old clean view\n', { isDirty: false });
    ctx.mock.workspaceState.textDocuments.push(cleanStaleDoc);

    await sendChange(ctx.endpoint, makeFrame(ctx, dirtyFile, 'old\n', dirtyAfter));
    await sendChange(ctx.endpoint, makeFrame(ctx, cleanStaleFile, 'old\n', cleanAfter));
    await waitFor(() => ctx.receiver.getStatus().ignored >= 2);

    assert.equal(ctx.mock.workspaceState.openCalls.length, 0);
    assert.equal(ctx.mock.workspaceState.showCalls.length, 0);
    assert.equal(ctx.mock.workspaceState.applyEditCalls.length, 0);
    assert.equal(ctx.mock.editors.length, 0);
    assert.equal(dirtyDoc.getText(), 'unsaved user buffer\n');
    assert.equal(dirtyDoc.isDirty, true);
    assert.equal(dirtyDoc.saveCalls, 0);
    assert.equal(cleanStaleDoc.getText(), 'old clean view\n');
    assert.equal(cleanStaleDoc.saveCalls, 0);
    assert.equal(fs.readFileSync(dirtyFile, 'utf8'), dirtyAfter);
    assert.equal(fs.readFileSync(cleanStaleFile, 'utf8'), cleanAfter);
  } finally {
    await ctx.cleanup();
  }
});

test('rejects private credential paths, binary files, and oversized files without opening or decorating', async () => {
  const ctx = await setup({ receiverOptions: { maxContentBytes: 32 }, tag: 'private' });
  try {
    await ctx.receiver.activate();
    const candidates = [
      '.env',
      '.envproduction',
      '.envbackup',
      'nested/.ENVPRODUCTION',
      '.ssh/id_rsa',
      'nested/server.pem',
      'secrets/token.json',
      '.git/config',
      'credentials.json',
      'nested/key.p12',
      'nested/id_ed25519',
      '.npmrc',
    ];
    const frames = [];
    for (const relative of candidates) {
      const absolute = path.join(ctx.scratch.workspace, relative);
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, 'sensitive\n', 'utf8');
      frames.push(makeFrame(ctx, absolute, '', 'sensitive\n'));
    }

    const binary = path.join(ctx.scratch.workspace, 'binary.dat');
    fs.writeFileSync(binary, Buffer.from([0x00, 0x01, 0x02]));
    frames.push({
      kind: 'change',
      project: canonical(ctx.scratch.workspace),
      path: canonical(binary),
      before: '',
      after: '\u0000\u0001\u0002',
    });

    const large = path.join(ctx.scratch.workspace, 'large.txt');
    fs.writeFileSync(large, 'x'.repeat(64), 'utf8');
    frames.push({
      kind: 'change',
      project: canonical(ctx.scratch.workspace),
      path: canonical(large),
      before: '',
      after: 'x'.repeat(16),
    });

    for (const frame of frames) {
      await sendChange(ctx.endpoint, frame);
    }
    await waitFor(() => ctx.receiver.getStatus().ignored >= frames.length);

    assert.equal(ctx.mock.workspaceState.openCalls.length, 0);
    assert.equal(ctx.mock.workspaceState.showCalls.length, 0);
    assert.equal(ctx.mock.workspaceState.applyEditCalls.length, 0);
    assert.equal(ctx.mock.editors.length, 0);
    assert.equal(ctx.mock.decorationTypes.length, 0);
    assert.equal(ctx.mock.webviewPanelCalls.length, 0, 'private paths are never opened or decorated');
    for (const relative of candidates) {
      const absolute = path.join(ctx.scratch.workspace, relative);
      assert.equal(fs.readFileSync(absolute, 'utf8'), 'sensitive\n');
    }
  } finally {
    await ctx.cleanup();
  }
});

test('waits boundedly for a clean open document to refresh before accumulating a fast next event', async () => {
  const ctx = await setup({ tag: 'refresh' });
  try {
    await ctx.receiver.activate();
    const file = path.join(ctx.scratch.workspace, 'refresh.txt');
    const initial = 'one\ntwo\nthree\n';
    const after1 = 'one\nTWO\nthree\n';
    const after2 = 'one\nTWO\nthree\nFOUR\n';
    await sendFixture(ctx, file, initial, after1);
    const editor = editorFor(ctx, file);
    assert.deepEqual(rangeLines(optionsFor(editor, addedType(ctx))), [1]);

    const document = documentFor(ctx, file);
    fs.writeFileSync(file, after2, 'utf8');
    await sendChange(ctx.endpoint, makeFrame(ctx, file, after1, after2));
    setTimeout(() => {
      document.setTextForTest(after2);
      ctx.mock.fireDocumentChange(document);
    }, 20);

    await waitFor(() => ctx.receiver.getStatus().accepted === 2);
    assert.equal(ctx.mock.webviewPanelCalls.length, 0);
    assert.deepEqual(rangeLines(optionsFor(editor, addedType(ctx))), [1, 3]);
    const accents = optionsFor(editor, redAccentType(ctx));
    assert.equal(accents.length, 1);
    assert.deepEqual(hoverOf(accents[0]).appendTextCalls, ['two']);
    assert.equal(document.getText(), after2);
    assert.equal(document.isDirty, false);
    assert.equal(ctx.mock.workspaceState.applyEditCalls.length, 0);
    assert.equal(document.saveCalls, 0);
  } finally {
    await ctx.cleanup();
  }
});

test('accepts canonical project and file paths with Windows case, separator, trailing separator, and extended aliases', async () => {
  const ctx = await setup({ tag: 'alias' });
  try {
    await ctx.receiver.activate();
    const file = path.join(ctx.scratch.workspace, 'aliases.txt');
    const after = 'alias line\n';
    fs.writeFileSync(file, after, 'utf8');

    const rootCanonical = canonical(ctx.scratch.workspace);
    const fileCanonical = canonical(file);
    const isWindows = process.platform === 'win32';
    let project = `${rootCanonical}${isWindows ? '\\' : '/'}`;
    let target = fileCanonical;
    if (isWindows) {
      project = `\\\\?\\${rootCanonical.toLowerCase()}`;
      target = fileCanonical.replace(/\\/g, '/').toLowerCase();
    }

    await sendChange(ctx.endpoint, makeFrame(ctx, file, '', after, { project, path: target }));
    await waitFor(() => ctx.receiver.getStatus().accepted === 1);
    assert.equal(ctx.mock.workspaceState.openCalls.length, 1);
    assert.equal(ctx.mock.workspaceState.showCalls.length, 1);
    assert.deepEqual(rangeLines(optionsFor(editorFor(ctx, file), addedType(ctx))), [0]);
  } finally {
    await ctx.cleanup();
  }
});

test('endpoint resolution and validation match the Pi sender and reject TCP or remote addresses', () => {
  assert.equal(resolveEndpoint('win32', {}), '\\\\.\\pipe\\gentle-live');
  assert.equal(resolveEndpoint('win32', { GENTLE_LIVE_SOCKET: '\\\\.\\pipe\\custom-live' }), '\\\\.\\pipe\\custom-live');
  assert.equal(resolveEndpoint('linux', { GENTLE_LIVE_SOCKET: '/tmp/gentle-live.sock' }), '/tmp/gentle-live.sock');
  assert.equal(resolveEndpoint('linux', { XDG_CACHE_HOME: '/cache' }), '/cache/nvim/gentle-live.sock');

  for (const address of ['\\\\.\\pipe\\gentle-live', '\\\\.\\pipe\\custom-live']) {
    assert.equal(validateEndpoint('win32', address).ok, true, address);
  }
  for (const address of [
    '',
    '\\\\.\\pipe\\',
    '\\\\.\\pipe\\foo/bar',
    '\\\\server\\pipe\\gentle-live',
    '\\\\.\\pipe\\a\\..\\b',
    'tcp://127.0.0.1:4100',
    '127.0.0.1:4100',
    'http://localhost:4100',
    'C:\\temp\\gentle-live.sock',
    '/tmp/gentle-live.sock',
  ]) {
    assert.equal(validateEndpoint('win32', address).ok, false, address);
  }

  assert.equal(validateEndpoint('linux', '/tmp/gentle-live.sock').ok, true);
  for (const address of [
    '',
    'relative.sock',
    '\\\\.\\pipe\\gentle-live',
    '//server/share/gentle-live.sock',
    'tcp://127.0.0.1:4100',
    '127.0.0.1:4100',
    '/tmp/bad\u0000.sock',
  ]) {
    assert.equal(validateEndpoint('linux', address).ok, false, address);
  }
});

test('activation does not listen in untrusted, remote, or folderless workspaces and Start explains why once', async () => {
  const cases = [
    { name: 'untrusted', hostOptions: { isTrusted: false } },
    { name: 'remote', hostOptions: { remoteName: 'ssh-remote' } },
    { name: 'folderless', hostOptions: {}, noWorkspace: true },
  ];

  for (const entry of cases) {
    const ctx = await setup({ hostOptions: entry.hostOptions, tag: entry.name });
    if (entry.noWorkspace) {
      ctx.host.workspace.workspaceFolders = undefined;
    }
    try {
      await ctx.receiver.activate();
      assert.equal(ctx.receiver.getStatus().state, 'inactive', entry.name);
      assert.equal(ctx.receiver.getStatus().listening, false, entry.name);
      assert.match(ctx.mock.statusItems[0].text, /untrusted|no local workspace/i, entry.name);

      await ctx.host.commands.invoke('gentleLive.start');
      await ctx.host.commands.invoke('gentleLive.start');
      const warnings = ctx.mock.messages.filter((message) => message.level === 'warning');
      assert.equal(warnings.length, 1, entry.name);
      assert.match(warnings[0].message, /trusted local/i, entry.name);
      assert.ok(!warnings[0].message.includes(ctx.scratch.workspace), entry.name);

      const attempt = await connectAndSend(ctx.endpoint, 'noop', { timeoutMs: 250 });
      assert.ok(attempt.error || attempt.timeout, entry.name);
    } finally {
      await ctx.cleanup();
    }
  }
});

test('invalid endpoint override refuses to listen and shows one actionable message', async () => {
  const ctx = await setup({
    env: { GENTLE_LIVE_SOCKET: 'tcp://127.0.0.1:4100' },
    tag: 'invalid-endpoint',
  });
  try {
    await ctx.receiver.activate();
    assert.equal(ctx.receiver.getStatus().state, 'invalid-endpoint');
    assert.equal(ctx.receiver.getStatus().listening, false);
    await ctx.host.commands.invoke('gentleLive.start');

    const messages = ctx.mock.messages.filter((message) => /GENTLE_LIVE_SOCKET/i.test(message.message));
    assert.equal(messages.length, 1);
    assert.match(messages[0].message, /local named pipe|local Unix socket/i);
    assert.ok(!messages[0].message.includes('tcp://127.0.0.1:4100'));
    assert.equal(ctx.mock.workspaceState.openCalls.length, 0);
  } finally {
    await ctx.cleanup();
  }
});

test('busy address is not reclaimed, warns once, and explicit Stop/Start manage the single listener', async () => {
  const scratch = createScratchWorkspace();
  const endpoint = uniqueEndpoint(scratch.base, 'busy');
  const competitor = await listenRaw(endpoint);
  const ctx = await setup({
    endpoint,
    hostOptions: {},
    tag: 'busy-receiver',
  });
  try {
    await ctx.receiver.activate();
    assert.equal(ctx.receiver.getStatus().state, 'busy');
    assert.equal(ctx.receiver.getStatus().listening, false);
    assert.match(ctx.mock.statusItems[0].text, /busy/i);

    const busyWarnings = ctx.mock.messages.filter(
      (message) => message.level === 'warning' && /already in use/i.test(message.message)
    );
    assert.equal(busyWarnings.length, 1);
    assert.match(busyWarnings[0].message, /Start/i);

    await ctx.host.commands.invoke('gentleLive.start');
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(
      ctx.mock.messages.filter((message) => message.level === 'warning' && /already in use/i.test(message.message)).length,
      1
    );
    assert.equal(ctx.receiver.getStatus().state, 'busy');

    await connectAndSend(endpoint, 'probe\n', { timeoutMs: 500 });
    await waitFor(() => competitor.connectionCount >= 1);

    await closeRaw(competitor, endpoint);
    await ctx.host.commands.invoke('gentleLive.start');
    assert.equal(ctx.receiver.getStatus().state, 'listening');
    assert.equal(ctx.receiver.getStatus().listening, true);
    assert.match(ctx.mock.statusItems[0].text, /listening/i);
    assert.ok(
      ctx.mock.messages.some((message) => message.level === 'info' && /listening/i.test(message.message))
    );

    await ctx.host.commands.invoke('gentleLive.stop');
    assert.equal(ctx.receiver.getStatus().state, 'stopped');
    assert.equal(ctx.receiver.getStatus().listening, false);
    assert.match(ctx.mock.statusItems[0].text, /stopped/i);
    const stoppedAttempt = await connectAndSend(endpoint, 'probe\n', { timeoutMs: 250 });
    assert.ok(stoppedAttempt.error || stoppedAttempt.timeout);

    await ctx.host.commands.invoke('gentleLive.start');
    assert.equal(ctx.receiver.getStatus().state, 'listening');
  } finally {
    await ctx.cleanup();
    try {
      await closeRaw(competitor, endpoint);
    } catch {
      // Already closed.
    }
    scratch.cleanup();
  }
});
