'use strict';
// Compares what infra/README.md says the API returns with what the code returns.
//
// The README marks each list it promises to keep complete with a pair of HTML comments:
//   <!-- contract:NAME --> ... <!-- /contract:NAME -->
// Inside, every table row's first cell holds one name in backticks (the heading row is skipped). `documented` reads those names; `paths` lists
// the field names of a real response in the same notation: `a.b` for a field of an object, `a[].b` for a field of
// the items of an array.
const fs = require('node:fs');
const path = require('node:path');

const README = path.join(__dirname, '..', 'README.md');

exports.documented = function documented(name) {
  const text = fs.readFileSync(README, 'utf8');
  const open = `<!-- contract:${name} -->`;
  const close = `<!-- /contract:${name} -->`;
  const start = text.indexOf(open);
  const end = text.indexOf(close);
  if (start < 0 || end < start) throw new Error(`README has no list marked contract:${name}`);
  if (text.indexOf(open, start + 1) >= 0) throw new Error(`README marks contract:${name} twice`);
  const names = [];
  const lines = text.slice(start + open.length, end).split('\n');
  for (const [i, line] of lines.entries()) {
    // A table's heading is the row above its `| --- |` line; it names the column, not an entry.
    if (/^\|\s*-{3,}/.test(lines[i + 1] ?? '')) continue;
    const cell = /^\|\s*`([^`]+)`\s*\|/.exec(line);
    if (cell) names.push(cell[1]);
  }
  if (names.length === 0) throw new Error(`README list contract:${name} is empty`);
  if (new Set(names).size !== names.length) throw new Error(`README list contract:${name} repeats a name`);
  return names.sort();
};

/**
 * The field names of `value`. `keyed` names the objects whose keys are data, not field names (a map from
 * feature to figures, say), with the placeholder the README uses for the key: { 'usage_by_feature': '<feature>' }.
 * An empty array hides the fields of its items, so it is refused: the caller must give a response that shows them.
 */
exports.paths = function paths(value, keyed = {}) {
  const found = new Set();
  const walk = (node, at) => {
    if (Array.isArray(node)) {
      if (node.length === 0) throw new Error(`cannot list the fields of ${at}: the array is empty`);
      for (const item of node) walk(item, `${at}[]`);
    } else if (node !== null && typeof node === 'object') {
      for (const [key, child] of Object.entries(node)) {
        const name = keyed[at] ?? key;
        walk(child, at ? `${at}.${name}` : name);
      }
    } else {
      found.add(at);
    }
  };
  walk(value, '');
  return [...found].sort();
};
