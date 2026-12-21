import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const window = {};
runInNewContext(readFileSync(new URL('../editor/word-diff.js', import.meta.url), 'utf8'), { window });

function ranges(before, after) {
  return structuredClone(window.wordDiff.ranges(before, after));
}

test('preserves punctuation and equal substrings between edits', () => {
  assert.deepEqual(ranges('call(foo, old_value);', 'call(bars, new_value);'), {
    before: [[5, 8], [10, 13]],
    after: [[5, 9], [11, 14]]
  });
  assert.deepEqual(ranges('v1.2.3', 'v7.2.8'), {
    before: [[1, 2], [5, 6]],
    after: [[1, 2], [5, 6]]
  });
});

test('finds insertions and deletions through shared whitespace', () => {
  assert.deepEqual(ranges('let x = 10', 'let xyz = 10;'), { before: [], after: [[5, 7], [12, 13]] });
  assert.deepEqual(ranges('  a + b ', 'a + b'), { before: [[0, 2], [7, 8]], after: [] });
  assert.deepEqual(ranges('a\t= 1', 'a = 1'), { before: [[1, 2]], after: [[1, 2]] });
});

test('returns no empty ranges and handles equal or empty lines', () => {
  assert.deepEqual(ranges('unchanged', 'unchanged'), { before: [], after: [] });
  assert.deepEqual(ranges('', 'new'), { before: [], after: [[0, 3]] });
  assert.deepEqual(ranges('old', ''), { before: [[0, 3]], after: [] });
});

test('uses UTF-16 offsets without splitting grapheme clusters', () => {
  assert.deepEqual(ranges('🙂👩‍💻 cafe', '🙂👨‍💻 cafe\u0301'), {
    before: [[2, 7], [11, 12]],
    after: [[2, 7], [11, 13]]
  });
  assert.deepEqual(ranges('a🇹🇭b', 'a🇯🇵b'), { before: [[1, 5]], after: [[1, 5]] });
});

test('omits intraline ranges when a Unicode line is too long to segment', () => {
  const shared = '界'.repeat(100_000);
  const expected = { before: [], after: [] };
  assert.deepEqual(ranges(`${shared}甲`, `${shared}乙`), expected);
  assert.deepEqual(ranges('short line', `${shared}乙`), expected);
});

test('keeps a long shared interior when a minified line has sparse edits', () => {
  const shared = 'payload=1234567;'.repeat(4_000);
  const lastEdit = shared.length + 1;
  assert.deepEqual(ranges(`a${shared}b`, `c${shared}d`), {
    before: [[0, 1], [lastEdit, lastEdit + 1]],
    after: [[0, 1], [lastEdit, lastEdit + 1]]
  });
});

test('keeps shared edges when a replacement exceeds the search budget', () => {
  const before = `prefix:${'x'.repeat(20_000)}:suffix`;
  const after = `prefix:${'y'.repeat(20_000)}:suffix`;
  assert.deepEqual(ranges(before, after), {
    before: [[7, 20_007]],
    after: [[7, 20_007]]
  });
});
