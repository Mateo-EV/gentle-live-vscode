'use strict';

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const test = require('node:test');

const root = path.join(__dirname, '..');

test('package manifest is installable as a local VS Code extension', () => {
  const manifestPath = path.join(root, 'package.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  assert.equal(manifest.name, 'gentle-live-vscode');
  assert.equal(manifest.version, '0.3.0');
  assert.ok(typeof manifest.publisher === 'string' && manifest.publisher.length > 0);
  assert.ok(manifest.engines && typeof manifest.engines.vscode === 'string');
  assert.match(manifest.engines.vscode, /^\^\d+\.\d+\.\d+$/);
  assert.equal(manifest.main, './extension.js');
  assert.match(manifest.license || '', /^(Apache-2\.0|MIT)$/);
  assert.equal(manifest.dependencies, undefined);
  assert.ok(manifest.contributes && Array.isArray(manifest.contributes.commands));
  assert.deepEqual(
    manifest.contributes.commands.map((command) => command.command).sort(),
    [
      'gentleLive.next',
      'gentleLive.previous',
      'gentleLive.start',
      'gentleLive.status',
      'gentleLive.stop',
    ]
  );

  for (const command of ['gentleLive.previous', 'gentleLive.next']) {
    const entry = manifest.contributes.commands.find((candidate) => candidate.command === command);
    assert.ok(entry, `${command} command should be contributed`);
    assert.match(entry.icon || '', /^\$\(arrow-(up|down)\)$/, `${command} needs an arrow button icon`);
  }

  assert.equal(manifest.contributes.colors, undefined, 'no underline decoration color is contributed');
  assert.equal(
    manifest.contributes.menus && manifest.contributes.menus['editor/title'],
    undefined,
    'navigation buttons live in the review view, not the editor title'
  );

  const keybindings = manifest.contributes.keybindings;
  assert.ok(Array.isArray(keybindings), 'normal-mode navigation chords should be contributed');
  const expectedChords = [
    ['gentleLive.previous', '[ h'],
    ['gentleLive.next', '] h'],
  ];
  for (const [command, key] of expectedChords) {
    const binding = keybindings.find((entry) => entry.command === command);
    assert.ok(binding, `${command} should have a keybinding`);
    assert.equal(binding.key, key);
    assert.match(binding.when, /activeWebviewPanelId == 'gentleLive\.review'/);
    assert.ok(!/editorTextFocus/.test(binding.when), 'chord is scoped to the review view, not editor focus');
  }

  for (const file of [
    'extension.js',
    'receiver.js',
    'diff.js',
    'inline-review.js',
    'README.md',
    'LICENSE',
    '.vscodeignore',
  ]) {
    assert.ok(fs.existsSync(path.join(root, file)), `${file} should exist`);
  }

  const ignore = fs.readFileSync(path.join(root, '.vscodeignore'), 'utf8');
  assert.match(ignore, /(^|\n)\s*test\//);
});
