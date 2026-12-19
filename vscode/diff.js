'use strict';

const MAX_DIFF_DISTANCE = 256;
const MAX_DIFF_WORK = 100000;
const DEFAULT_CONTEXT_LINES = 2;

function normalizeNewlines(text) {
  return String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function splitFileLines(text) {
  const normalized = normalizeNewlines(text);
  if (normalized === '') return [];
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function myersMidOps(oldMid, newMid, maxDistance, maxWork) {
  const n = oldMid.length;
  const m = newMid.length;
  const max = n + m;
  const offset = max;
  const v = new Int32Array(2 * max + 1);
  const trace = [];
  let work = 0;
  const limit = Math.min(maxDistance, max);
  let found = -1;

  for (let d = 0; d <= limit; d += 1) {
    const snapshot = new Int32Array(2 * d + 1);
    for (let k = -d; k <= d; k += 2) {
      work += 1;
      if (work > maxWork) return null;
      let x;
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
        x = v[offset + k + 1];
      } else {
        x = v[offset + k - 1] + 1;
      }
      let y = x - k;
      while (x < n && y < m && oldMid[x] === newMid[y]) {
        x += 1;
        y += 1;
        work += 1;
        if (work > maxWork) return null;
      }
      v[offset + k] = x;
      snapshot[k + d] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
    trace.push(snapshot);
    if (found !== -1) break;
  }

  if (found === -1) return null;

  const reversed = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d -= 1) {
    const prev = trace[d - 1];
    const prevD = d - 1;
    const get = (k) => (k < -prevD || k > prevD ? 0 : prev[k + prevD]);
    const k = x - y;
    let prevK;
    if (k === -d || (k !== d && get(k - 1) < get(k + 1))) prevK = k + 1;
    else prevK = k - 1;
    const prevX = get(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x -= 1;
      y -= 1;
      reversed.push({ type: 'equal', oldIndex: x, newIndex: y, text: oldMid[x] });
    }
    if (x === prevX) {
      y -= 1;
      reversed.push({ type: 'insert', oldIndex: null, newIndex: y, text: newMid[y] });
    } else {
      x -= 1;
      reversed.push({ type: 'delete', oldIndex: x, newIndex: null, text: oldMid[x] });
    }
  }
  reversed.reverse();

  const ops = [];
  for (let index = 0; index < reversed.length; ) {
    if (reversed[index].type === 'equal') {
      ops.push(reversed[index]);
      index += 1;
      continue;
    }
    const deletes = [];
    const inserts = [];
    while (index < reversed.length && reversed[index].type !== 'equal') {
      if (reversed[index].type === 'delete') deletes.push(reversed[index]);
      else inserts.push(reversed[index]);
      index += 1;
    }
    ops.push(...deletes, ...inserts);
  }
  return ops;
}

function computeOps(oldLines, newLines, maxDistance, maxWork) {
  let prefix = 0;
  const maxPrefix = Math.min(oldLines.length, newLines.length);
  while (prefix < maxPrefix && oldLines[prefix] === newLines[prefix]) prefix += 1;

  let suffix = 0;
  const maxSuffix = Math.min(oldLines.length - prefix, newLines.length - prefix);
  while (
    suffix < maxSuffix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const oldMid = oldLines.slice(prefix, oldLines.length - suffix);
  const newMid = newLines.slice(prefix, newLines.length - suffix);
  let midOps;

  if (oldMid.length === 0) {
    midOps = newMid.map((text, index) => ({
      type: 'insert',
      oldIndex: null,
      newIndex: index,
      text,
    }));
  } else if (newMid.length === 0) {
    midOps = oldMid.map((text, index) => ({
      type: 'delete',
      oldIndex: index,
      newIndex: null,
      text,
    }));
  } else {
    midOps = myersMidOps(oldMid, newMid, maxDistance, maxWork);
    if (!midOps) {
      midOps = [
        ...oldMid.map((text, index) => ({ type: 'delete', oldIndex: index, newIndex: null, text })),
        ...newMid.map((text, index) => ({ type: 'insert', oldIndex: null, newIndex: index, text })),
      ];
    }
  }

  const ops = [];
  for (let index = 0; index < prefix; index += 1) {
    ops.push({ type: 'equal', oldIndex: index, newIndex: index, text: oldLines[index] });
  }
  for (const op of midOps) {
    ops.push({
      type: op.type,
      oldIndex: op.oldIndex === null ? null : op.oldIndex + prefix,
      newIndex: op.newIndex === null ? null : op.newIndex + prefix,
      text: op.text,
    });
  }
  for (let index = 0; index < suffix; index += 1) {
    const oldIndex = oldLines.length - suffix + index;
    const newIndex = newLines.length - suffix + index;
    ops.push({ type: 'equal', oldIndex, newIndex, text: oldLines[oldIndex] });
  }

  let newPosition = 0;
  let firstChangedLine = null;
  for (const op of ops) {
    if (op.type === 'equal') {
      newPosition += 1;
    } else if (op.type === 'insert') {
      if (firstChangedLine === null) firstChangedLine = newPosition;
      newPosition += 1;
    } else if (firstChangedLine === null) {
      firstChangedLine = newPosition;
    }
  }

  return { ops, firstChangedLine };
}

function diffReview(before, after, options = {}) {
  const oldLines = splitFileLines(before);
  const newLines = splitFileLines(after);
  const maxRows =
    typeof options.maxRows === 'number' && Number.isFinite(options.maxRows) && options.maxRows > 0
      ? Math.floor(options.maxRows)
      : 200;
  const contextLines =
    typeof options.contextLines === 'number' &&
    Number.isFinite(options.contextLines) &&
    options.contextLines >= 0
      ? Math.min(20, Math.floor(options.contextLines))
      : DEFAULT_CONTEXT_LINES;
  const maxDistance =
    typeof options.maxDistance === 'number' && Number.isFinite(options.maxDistance) && options.maxDistance > 0
      ? Math.min(4096, Math.floor(options.maxDistance))
      : MAX_DIFF_DISTANCE;
  const maxWork =
    typeof options.maxWork === 'number' && Number.isFinite(options.maxWork) && options.maxWork > 0
      ? Math.floor(options.maxWork)
      : MAX_DIFF_WORK;

  const { ops, firstChangedLine } = computeOps(oldLines, newLines, maxDistance, maxWork);
  const changeSegments = [];
  for (let index = 0; index < ops.length; ) {
    if (ops[index].type === 'equal') {
      index += 1;
      continue;
    }
    let end = index;
    while (end < ops.length && ops[end].type !== 'equal') end += 1;
    changeSegments.push({ start: index, end });
    index = end;
  }

  if (changeSegments.length === 0) {
    const oldText = normalizeNewlines(before);
    const newText = normalizeNewlines(after);
    const oldNewline = oldText.endsWith('\n') && oldText.length > 0;
    const newNewline = newText.endsWith('\n') && newText.length > 0;
    if (oldText !== newText && oldNewline !== newNewline) {
      const kind = newNewline ? 'added' : 'removed';
      return {
        rows: [{ kind, text: `\\ EOF: final newline ${kind}`, oldLine: null, newLine: null, hunk: 0 }],
        hunks: [{ id: 0, startRow: 0, endRow: 0 }],
        truncated: false,
        firstChangedLine: Math.max(0, newLines.length - 1),
      };
    }
    return { rows: [], hunks: [], truncated: false, firstChangedLine };
  }

  const groups = [];
  for (const segment of changeSegments) {
    const last = groups[groups.length - 1];
    if (last && segment.start - last.end <= contextLines * 2) {
      last.end = segment.end;
    } else {
      groups.push({ start: segment.start, end: segment.end });
    }
  }

  const fullHunks = groups.map((group) => {
    const start = Math.max(0, group.start - contextLines);
    const end = Math.min(ops.length, group.end + contextLines);
    const rows = ops.slice(start, end).map((op) => ({
      kind: op.type === 'equal' ? 'context' : op.type === 'delete' ? 'removed' : 'added',
      text: op.text,
      oldLine: op.oldIndex === null ? null : op.oldIndex + 1,
      newLine: op.newIndex === null ? null : op.newIndex + 1,
    }));
    return { rows };
  });

  const rows = [];
  const hunks = [];
  let truncated = false;
  for (const fullHunk of fullHunks) {
    if (rows.length >= maxRows) {
      truncated = true;
      break;
    }
    const remaining = maxRows - rows.length;
    const take = Math.min(fullHunk.rows.length, remaining);
    if (take < fullHunk.rows.length) truncated = true;
    const hunkId = hunks.length;
    const startRow = rows.length;
    for (let index = 0; index < take; index += 1) {
      rows.push({ ...fullHunk.rows[index], hunk: hunkId });
    }
    hunks.push({ id: hunkId, startRow, endRow: rows.length - 1 });
    if (truncated) break;
  }

  return { rows, hunks, truncated, firstChangedLine };
}

function diffHighlights(before, after, options = {}) {
  const oldLines = splitFileLines(before);
  const newLines = splitFileLines(after);
  const maxLines =
    typeof options.maxLines === 'number' && Number.isFinite(options.maxLines) && options.maxLines > 0
      ? Math.floor(options.maxLines)
      : 200;
  const contextLines =
    typeof options.contextLines === 'number' &&
    Number.isFinite(options.contextLines) &&
    options.contextLines >= 0
      ? Math.min(20, Math.floor(options.contextLines))
      : DEFAULT_CONTEXT_LINES;
  const maxDistance =
    typeof options.maxDistance === 'number' && Number.isFinite(options.maxDistance) && options.maxDistance > 0
      ? Math.min(4096, Math.floor(options.maxDistance))
      : MAX_DIFF_DISTANCE;
  const maxWork =
    typeof options.maxWork === 'number' && Number.isFinite(options.maxWork) && options.maxWork > 0
      ? Math.floor(options.maxWork)
      : MAX_DIFF_WORK;

  const newLineCount = Math.max(1, newLines.length);
  const clampLine = (value) => Math.max(0, Math.min(newLineCount - 1, value));
  const { ops } = computeOps(oldLines, newLines, maxDistance, maxWork);

  const segments = [];
  let newCursor = 0;
  for (let index = 0; index < ops.length; ) {
    if (ops[index].type === 'equal') {
      newCursor += 1;
      index += 1;
      continue;
    }
    const opStart = index;
    const newStart = newCursor;
    const removedLines = [];
    const addedLines = [];
    while (index < ops.length && ops[index].type !== 'equal') {
      const op = ops[index];
      if (op.type === 'delete') {
        removedLines.push(op.text);
      } else {
        addedLines.push({ line: newCursor, text: op.text });
        newCursor += 1;
      }
      index += 1;
    }
    segments.push({ opStart, opEnd: index, newStart, removedLines, addedLines });
  }

  if (segments.length === 0) {
    const oldText = normalizeNewlines(before);
    const newText = normalizeNewlines(after);
    const oldNewline = oldText.endsWith('\n') && oldText.length > 0;
    const newNewline = newText.endsWith('\n') && newText.length > 0;
    if (oldText !== newText && oldNewline !== newNewline) {
      const newlineKind = newNewline ? 'added' : 'removed';
      const anchorLine = clampLine(Math.max(0, newLines.length - 1));
      return {
        hunks: [
          {
            id: 0,
            anchorLine,
            segments: [
              {
                kind: 'newline',
                newlineKind,
                anchorLine,
                addedLines: [],
                removedLines: [],
              },
            ],
          },
        ],
        truncated: false,
        omittedLines: 0,
        newLineCount,
        firstChangedLine: anchorLine,
      };
    }
    return { hunks: [], truncated: false, omittedLines: 0, newLineCount, firstChangedLine: null };
  }

  const groups = [];
  for (const segment of segments) {
    const last = groups[groups.length - 1];
    if (last && segment.opStart - last.end <= contextLines * 2) {
      last.end = segment.opEnd;
    } else {
      groups.push({ start: segment.opStart, end: segment.opEnd });
    }
  }

  const hunks = [];
  let used = 0;
  let truncated = false;
  let omittedLines = 0;
  let stop = false;
  for (const group of groups) {
    if (stop) break;
    const groupSegments = segments.filter(
      (segment) => segment.opStart >= group.start && segment.opEnd <= group.end
    );
    const hunk = { id: hunks.length, anchorLine: null, segments: [] };
    for (const segment of groupSegments) {
      const hasRemoved = segment.removedLines.length > 0;
      const hasAdded = segment.addedLines.length > 0;
      if (!hasRemoved && !hasAdded) continue;
      const anchorLine = hasAdded ? clampLine(segment.addedLines[0].line) : clampLine(segment.newStart);
      if (hasRemoved) {
        if (used >= maxLines) {
          truncated = true;
          omittedLines += 1 + segment.addedLines.length;
          stop = true;
          break;
        }
        used += 1;
      } else if (used >= maxLines) {
        truncated = true;
        omittedLines += segment.addedLines.length;
        stop = true;
        break;
      }

      const includedAdded = [];
      for (const added of segment.addedLines) {
        if (used >= maxLines) {
          truncated = true;
          omittedLines += 1;
          continue;
        }
        used += 1;
        includedAdded.push(added);
      }
      const kind = hasRemoved ? (hasAdded ? 'replace' : 'delete') : 'add';
      if (hunk.anchorLine === null) hunk.anchorLine = anchorLine;
      hunk.segments.push({ kind, anchorLine, addedLines: includedAdded, removedLines: segment.removedLines });
    }
    if (hunk.segments.length > 0) {
      if (hunk.anchorLine === null) hunk.anchorLine = hunk.segments[0].anchorLine;
      hunk.id = hunks.length;
      hunks.push(hunk);
    }
  }

  return {
    hunks,
    truncated,
    omittedLines,
    newLineCount,
    firstChangedLine: hunks.length > 0 ? hunks[0].anchorLine : null,
  };
}

module.exports = {
  MAX_DIFF_DISTANCE,
  MAX_DIFF_WORK,
  DEFAULT_CONTEXT_LINES,
  normalizeNewlines,
  splitFileLines,
  diffReview,
  diffHighlights,
};
