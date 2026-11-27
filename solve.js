// solve.js — a fast drop-in for makefun-diff 1.0.0.
//
// run(input) returns exactly what makefun-diff 1.0.0's diffPatch returns for
// the same { old, new }: the same patch string, line for line. The speed comes
// from three changes over the reference implementation:
//
//   1. lines are interned to small integers once, so the search compares
//      integers instead of strings;
//   2. Myers's greedy search runs on flat Int32Array V-vectors instead of a
//      linked list of path objects, so one step allocates nothing;
//   3. the edit script is rebuilt by walking those V-vectors backwards —
//      with the same tie-break, deletion first, so it is the same script —
//      instead of carrying a history object on every diagonal.
//
// The rule, as the reference states it: split on '\n' only; keep the common
// prefix, then the common suffix; between them run Myers's greedy search
// (furthest x per diagonal, deletion on a tie, no move past either end, every
// snake followed to its end); format hunks with 3 lines of context, runs at
// most 6 kept lines apart sharing a hunk, deletions before insertions, and a
// '%' line after a line that ends its text without a newline.

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/**
 * Row pool: row d of a V-vector always has length 2d + 1, so rows are reused
 * across cases instead of allocating (and garbage-collecting) tens of
 * megabytes per case. A row is filled with -1 before each use.
 */
const rowPool = [];
function vRow(d) {
  let row = rowPool[d];
  if (row === undefined) {
    row = new Int32Array(2 * d + 1);
    rowPool[d] = row;
  }
  row.fill(-1);
  return row;
}

/** Interning maps, reused across cases (cleared per case). */
const internMap = new Map();
const internBareMap = new Map();
let internNext = 0;

/** Split a text into its lines: bodies without '\n', and whether the last line is bare. */
function splitLines(text) {
  const parts = text.split('\n');
  if (parts[parts.length - 1] === '') {
    parts.pop();
    return { parts, bare: false };
  }
  return { parts, bare: true };
}

/**
 * Intern both texts' lines to integer ids, one shared numbering so equal
 * lines share one id. A normal line keys on its body alone; a bare last line
 * (no trailing newline) keys in a separate map, because 'abc' with no newline
 * is a different line from 'abc\n'. No key string is ever built: the body
 * string split off the text is the key itself.
 */
function internLines(aLines, bLines) {
  internMap.clear();
  internBareMap.clear();
  internNext = 0;
  const intern = (lines) => {
    const parts = lines.parts;
    const n = parts.length;
    const out = new Int32Array(n);
    for (let i = 0; i < n; i++) {
      const body = parts[i];
      if (i === n - 1 && lines.bare) {
        let id = internBareMap.get(body);
        if (id === undefined) {
          id = internNext++;
          internBareMap.set(body, id);
        }
        out[i] = id;
      } else {
        let id = internMap.get(body);
        if (id === undefined) {
          id = internNext++;
          internMap.set(body, id);
        }
        out[i] = id;
      }
    }
    return out;
  };
  return [intern(aLines), intern(bLines)];
}

/**
 * The edit script of a into b as runs [{ kind, count }], in order — the same
 * runs the reference's linked-list paths produce, by the same rule.
 *
 * Forward: for d = 0, 1, 2, ... and each diagonal k = x - y, V_d[k] is the
 * furthest x a path of d edits reaches on k, after its snake. A step takes the
 * deletion from k - 1 when it reaches at least as far into the old text as
 * the insertion from k + 1, else the insertion; a move past either end is no
 * candidate. The first (d, k) to reach both ends wins.
 *
 * Backward: from the winning (D, N - M) the same rule on V_{d-1} says which
 * move step d took, the snake after it is x - xEdit, and the step before it
 * sits one edit back. Adjacent runs of one kind merge, as the reference's
 * path components do.
 *
 * The V-vectors are kept, one Int32Array per d, because the walk back
 * needs every row; a step itself allocates nothing.
 */
function myersRuns(a, b) {
  const N = a.length;
  const M = b.length;
  if (N === 0 && M === 0) return [];

  // V-vectors, one per d: row d holds V_d[k] at index k + d, -1 when the
  // diagonal is unreachable at that d. Rows come from the pool, so a case
  // allocates no V memory after the first.
  const vs = [];

  // d = 0: the snake from (0, 0).
  let v = vRow(0);
  let x = 0;
  while (x < N && x < M && a[x] === b[x]) x++;
  v[0] = x;
  vs.push(v);
  if (x === N && x === M) return [];

  let winD = -1;
  let winK = 0;
  for (let d = 1; d <= N + M; d++) {
    const prev = vs[d - 1];
    const cur = vRow(d);
    let done = false;

    // k = -d: only the insertion from k + 1 can reach it.
    {
      const k = -d;
      const xa = prev[0];
      if (xa >= 0 && xa - (k + 1) < M) {
        let x = xa;
        let y = x - k;
        while (x < N && y < M && a[x] === b[y]) {
          x++;
          y++;
        }
        cur[0] = x;
        if (x === N && y === M) {
          winD = d;
          winK = k;
          done = true;
        }
      }
    }

    // Interior diagonals: both candidates in range, no bounds checks needed.
    // The three cursors walk the rows in step with k, so no index math runs
    // in the hot loop.
    if (!done) {
      let ir = 0;
      let ia = 2;
      let ic = 2;
      for (let k = -d + 2; k <= d - 2; k += 2, ir += 2, ia += 2, ic += 2) {
        const xr = prev[ir];
        const xa = prev[ia];
        const canR = xr >= 0 && xr < N;
        const canA = xa >= 0 && xa - (k + 1) < M;
        if (!canR && !canA) continue;
        let x;
        if (canR && (!canA || xr >= xa - 1)) x = xr + 1;
        else x = xa;
        let y = x - k;
        while (x < N && y < M && a[x] === b[y]) {
          x++;
          y++;
        }
        cur[ic] = x;
        if (x === N && y === M) {
          winD = d;
          winK = k;
          done = true;
          break;
        }
      }
    }

    // k = d: only the deletion from k - 1 can reach it.
    if (!done) {
      const k = d;
      const xr = prev[2 * d - 2];
      if (xr >= 0 && xr < N) {
        let x = xr + 1;
        let y = x - k;
        while (x < N && y < M && a[x] === b[y]) {
          x++;
          y++;
        }
        cur[2 * d] = x;
        if (x === N && y === M) {
          winD = d;
          winK = k;
          done = true;
        }
      }
    }

    vs.push(cur);
    if (done) break;
  }
  if (winD < 0) throw new Error('makefun-diff: the search ended without reaching both ends');

  // Walk the winning path back: step d's edit and the snake after it.
  const steps = new Array(winD + 1);
  x = N;
  let y = M;
  for (let d = winD; d >= 1; d--) {
    const k = x - y;
    const prev = vs[d - 1];
    const xr = prev[k + d - 2];
    const xa = prev[k + d];
    const canR = xr >= 0 && xr < N;
    const canA = xa >= 0 && xa - (k + 1) < M;
    let del;
    if (canR && (!canA || xr >= xa - 1)) del = true;
    else del = false;
    const xEdit = del ? xr + 1 : xa;
    steps[d] = { edit: del ? DELETE : INSERT, snake: x - xEdit };
    if (del) {
      x = xEdit - 1;
      y = xEdit - k;
    } else {
      x = xEdit;
      y = xEdit - k - 1;
    }
  }

  // Forward again: the d = 0 snake, then each step's edit and snake, merging
  // adjacent runs of one kind.
  const runs = [];
  const pushRun = (kind, count) => {
    if (count <= 0) return;
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === kind) last.count += count;
    else runs.push({ kind, count });
  };
  pushRun(KEEP, x);
  for (let d = 1; d <= winD; d++) {
    pushRun(steps[d].edit, 1);
    pushRun(KEEP, steps[d].snake);
  }
  return runs;
}

/** One patch line: its op, the line body, and its terminator. */
function pushLine(out, op, lines, i) {
  out.push(op, lines.parts[i]);
  if (i === lines.parts.length - 1 && lines.bare) out.push('\n%\n');
  else out.push('\n');
}

/** The patch of the two texts, from the runs of their whole line lists. */
function buildPatch(aLines, bLines, runs) {
  const n = aLines.parts.length;
  const m = bLines.parts.length;

  // The change runs: each a stretch of deletions and insertions between two
  // kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * 3 kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 6) h.push(c);
    else hunks.push([c]);
  }

  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - 3);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(3, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) pushLine(out, '=', aLines, at);
      for (let i = 0; i < c.dels; i++) pushLine(out, '-', aLines, c.o + i);
      for (let i = 0; i < c.ins; i++) pushLine(out, '+', bLines, c.p + i);
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) pushLine(out, '=', aLines, at);
  }
  return out.join('');
}

/** makefun-diff 1.0.0's answer for one case's input: its patch of { old, new }. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const aLines = splitLines(input.old);
  const bLines = splitLines(input.new);
  const [aIds, bIds] = internLines(aLines, bLines);
  const n = aIds.length;
  const m = bIds.length;

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && aIds[prefix] === bIds[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && aIds[n - 1 - suffix] === bIds[m - 1 - suffix]) suffix++;

  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  runs.push(...myersRuns(aIds.subarray(prefix, n - suffix), bIds.subarray(prefix, m - suffix)));
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  return buildPatch(aLines, bLines, runs);
}
