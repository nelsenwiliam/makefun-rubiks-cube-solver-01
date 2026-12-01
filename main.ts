// Rubik's Cube solver for make.fun's rubiks-cube-solver-01-run-20261129 bounty.
// Herbert Kociemba's two-phase algorithm, implemented from scratch in pure
// Node.js (no dependencies, no network, no clock): the search is budgeted by
// counted nodes only, so two runs write byte-identical answers.
//
// Phase 1 drives the cube into the subgroup <U, D, R2, F2, L2, B2> (all
// edges and corners oriented, the four middle-slice edges in the slice).
// Phase 2 solves inside that subgroup. Both phases are IDA* over Kociemba
// coordinates with combined pruning tables built at startup by BFS:
//   phase 1: max(sliceTwist[twist][slice], sliceFlip[flip][slice])
//   phase 2: max(sliceCp[cornerPerm][slicePerm][parity],
//                sliceEp[edgePerm][slicePerm][parity])
// Per cube the search first finds any solution of at most 22 moves, then
// keeps hunting for a shorter total until its node budget is spent.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- the cube

const FACES = 'URFDLB';
// Corners URF UFL ULB UBR DFR DLF DBL DRB (0..7); edges UR UF UL UB DR DF
// DL DB FR FL BL BR (0..11). A quarter turn of face f is {cp, co, ep, eo}:
// the cubie now at slot i came from slot cp[i] with orientation change co[i]
// (corners, mod 3) / eo[i] (edges, mod 2).
const BASIC = [
  { cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2], ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0], ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] },
  { cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0], ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1], ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] },
];

// Move number m = face * 3 + power (0 quarter, 1 half, 2 counter-quarter).
const moveName = (m) => FACES[(m / 3) | 0] + ['', '2', "'"][m % 3];

// The facelet string is Kociemba's: 54 letters, faces U R F D L B, nine
// facelets each, read row by row as the face is seen from outside.
const f = (face, n) => 9 * FACES.indexOf(face) + n - 1;
const CORNER_FACELET = [
  [f('U', 9), f('R', 1), f('F', 3)], [f('U', 7), f('F', 1), f('L', 3)],
  [f('U', 1), f('L', 1), f('B', 3)], [f('U', 3), f('B', 1), f('R', 3)],
  [f('D', 3), f('F', 9), f('R', 7)], [f('D', 1), f('L', 9), f('F', 7)],
  [f('D', 7), f('B', 9), f('L', 7)], [f('D', 9), f('R', 9), f('B', 7)],
];
const EDGE_FACELET = [
  [f('U', 6), f('R', 2)], [f('U', 8), f('F', 2)], [f('U', 4), f('L', 2)], [f('U', 2), f('B', 2)],
  [f('D', 6), f('R', 8)], [f('D', 2), f('F', 8)], [f('D', 4), f('L', 8)], [f('D', 8), f('B', 8)],
  [f('F', 6), f('R', 4)], [f('F', 4), f('L', 6)], [f('B', 6), f('L', 4)], [f('B', 4), f('R', 6)],
];
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

/** The cubie cube a 54-letter facelet string names, or null when it names none. */
function fromFacelets(s) {
  if (typeof s !== 'string' || !/^[URFDLB]{54}$/.test(s)) return null;
  for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
  const cp = new Int8Array(8), co = new Int8Array(8), ep = new Int8Array(12), eo = new Int8Array(12);
  const seenC = new Set(), seenE = new Set();
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    while (ori < 3 && s[CORNER_FACELET[i][ori]] !== 'U' && s[CORNER_FACELET[i][ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const col1 = s[CORNER_FACELET[i][(ori + 1) % 3]];
    const col2 = s[CORNER_FACELET[i][(ori + 2) % 3]];
    const j = CORNER_COLOR.findIndex((cc) => cc[0] === s[CORNER_FACELET[i][ori]] && cc[1] === col1 && cc[2] === col2);
    if (j < 0 || seenC.has(j)) return null;
    seenC.add(j);
    cp[i] = j;
    co[i] = ori;
  }
  for (let i = 0; i < 12; i++) {
    const a = s[EDGE_FACELET[i][0]];
    const b = s[EDGE_FACELET[i][1]];
    let j = EDGE_COLOR.findIndex((ec) => ec[0] === a && ec[1] === b);
    let o = 0;
    if (j < 0) {
      j = EDGE_COLOR.findIndex((ec) => ec[0] === b && ec[1] === a);
      o = 1;
    }
    if (j < 0 || seenE.has(j)) return null;
    seenE.add(j);
    ep[i] = j;
    eo[i] = o;
  }
  return { cp, co, ep, eo };
}

// ---------------------------------------------------------------- coordinates

const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320, 362880, 3628800, 39916800];
const CNK = Array.from({ length: 13 }, (_, n) => {
  const row = new Array(13).fill(0);
  row[0] = 1;
  for (let k = 1; k <= n; k++) row[k] = (row[k - 1] * (n - k + 1)) / k;
  return row;
});

const twistGet = (co) => {
  let v = 0;
  for (let i = 0; i <= 6; i++) v = 3 * v + co[i];
  return v;
};
const twistSet = (co, idx) => {
  let parity = 0;
  for (let i = 6; i >= 0; i--) {
    co[i] = idx % 3;
    idx = (idx / 3) | 0;
    parity += co[i];
  }
  co[7] = (3 - (parity % 3)) % 3;
};
const flipGet = (eo) => {
  let v = 0;
  for (let i = 0; i <= 10; i++) v = 2 * v + eo[i];
  return v;
};
const flipSet = (eo, idx) => {
  let parity = 0;
  for (let i = 10; i >= 0; i--) {
    eo[i] = idx % 2;
    idx = (idx / 2) | 0;
    parity += eo[i];
  }
  eo[11] = (2 - (parity % 2)) % 2;
};

/**
 * The index of the pieces start..end inside a permutation of n slots: the
 * combination index of their positions times (end-start+1)! plus the Lehmer
 * index of their order. fromEnd picks the combination's reading direction
 * (FRtoBR reads it from the end so the slice part is the high part).
 */
function permGet(perm, n, start, end, fromEnd) {
  const k = end - start;
  const our = new Int8Array(k + 1).fill(-1);
  let a = 0, x = 0;
  if (fromEnd) {
    for (let j = n - 1; j >= 0; j--) {
      const v = perm[j];
      if (v >= start && v <= end) {
        a += CNK[n - 1 - j][x + 1];
        our[k - x] = v;
        x++;
      }
    }
  } else {
    for (let j = 0; j < n; j++) {
      const v = perm[j];
      if (v >= start && v <= end) {
        a += CNK[j][x + 1];
        our[x] = v;
        x++;
      }
    }
  }
  let b = 0;
  for (let j = k; j >= 0; j--) {
    let t = 0;
    while (our[j] !== start + j) {
      const tmp = our[0];
      for (let i = 0; i < j; i++) our[i] = our[i + 1];
      our[j] = tmp;
      t++;
    }
    b = (j + 1) * b + t;
  }
  return a * FACT[k + 1] + b;
}

/** The inverse of permGet: writes the permutation named by idx, the pieces
 *  outside start..end in increasing order in the slots left over. */
function permSet(perm, n, start, end, fromEnd, idx) {
  const k = end - start;
  const our = new Int8Array(k + 1);
  for (let i = 0; i <= k; i++) our[i] = start + i;
  let b = idx % FACT[k + 1];
  let a = (idx / FACT[k + 1]) | 0;
  for (let j = 1; j <= k; j++) {
    let t = b % (j + 1);
    b = (b / (j + 1)) | 0;
    while (t-- > 0) {
      const tmp = our[j];
      for (let i = j; i > 0; i--) our[i] = our[i - 1];
      our[0] = tmp;
    }
  }
  const rest = [];
  for (let v = 0; v < n; v++) if (v < start || v > end) rest.push(v);
  let ri = 0, x = k;
  if (fromEnd) {
    for (let j = 0; j < n; j++) {
      const c = x >= 0 ? CNK[n - 1 - j][x + 1] : 0;
      if (x >= 0 && a >= c) {
        perm[j] = our[k - x];
        a -= c;
        x--;
      } else perm[j] = rest[ri++];
    }
  } else {
    for (let j = n - 1; j >= 0; j--) {
      const c = x >= 0 ? CNK[j][x + 1] : 0;
      if (x >= 0 && a >= c) {
        perm[j] = our[x];
        a -= c;
        x--;
      } else perm[j] = rest[ri++];
    }
  }
}

// FRtoBR (0..11879): the four middle-slice edges FR FL BL BR among the 12
// slots; slice = index / 24 (0..494), slicePerm = index % 24.
const frtobrGet = (ep) => permGet(ep, 12, 8, 11, true);
const frtobrSet = (ep, idx) => permSet(ep, 12, 8, 11, true, idx);
const urftodlfGet = (cp) => permGet(cp, 8, 0, 5, false);
const urftodlfSet = (cp, idx) => permSet(cp, 8, 0, 5, false, idx);
const urtodfGet = (ep) => permGet(ep, 12, 0, 5, false);
const urtodfSet = (ep, idx) => permSet(ep, 12, 0, 5, false, idx);

const cornerParity = (cp) => {
  let s = 0;
  for (let i = 7; i >= 1; i--) for (let j = i - 1; j >= 0; j--) if (cp[j] > cp[i]) s++;
  return s % 2;
};

// ---------------------------------------------------------------- tables

const N_TWIST = 2187, N_FLIP = 2048, N_SLICE = 495, N_SLICE_PERM = 24;
const N_FRTOBR = 11880, N_URFTODLF = 20160, N_URTODF = 20160;
/** Phase 2's moves: U U2 U' D D2 D' R2 F2 L2 B2. */
const MOVES2 = [0, 1, 2, 9, 10, 11, 4, 7, 13, 16];

let twistM, flipM, frtobrM, urftodlfM, urtodfM, sliceM, slicePermM;
let pSliceTwist, pSliceFlip, pSliceCp, pSliceEp;

/** Applies one quarter turn of face f to the scratch cube, in place. */
const _cp = new Int8Array(8), _co = new Int8Array(8), _ep = new Int8Array(12), _eo = new Int8Array(12);
const _tcp = new Int8Array(8), _tco = new Int8Array(8), _tep = new Int8Array(12), _teo = new Int8Array(12);
function applyFace(f) {
  const m = BASIC[f];
  for (let i = 0; i < 8; i++) {
    _tcp[i] = _cp[m.cp[i]];
    _tco[i] = (_co[m.cp[i]] + m.co[i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    _tep[i] = _ep[m.ep[i]];
    _teo[i] = (_eo[m.ep[i]] + m.eo[i]) % 2;
  }
  _cp.set(_tcp); _co.set(_tco); _ep.set(_tep); _eo.set(_teo);
}
function resetSolved() {
  for (let i = 0; i < 8; i++) { _cp[i] = i; _co[i] = 0; }
  for (let i = 0; i < 12; i++) { _ep[i] = i; _eo[i] = 0; }
}

/**
 * A coordinate's move table: for every value, the value after each of the 18
 * moves. The cube is reset to the coordinate's value (everything else solved)
 * and turned face by face; four quarter turns of a face restore it, so the
 * three powers are read off in one pass per face.
 */
function buildMoveTable(size, set, get) {
  const table = new Int32Array(size * 18);
  for (let i = 0; i < size; i++) {
    resetSolved();
    set(i);
    for (let f = 0; f < 6; f++) {
      for (let p = 0; p < 3; p++) {
        applyFace(f);
        table[i * 18 + f * 3 + p] = get();
      }
      applyFace(f);
    }
  }
  return table;
}

function buildTables() {
  twistM = buildMoveTable(N_TWIST, (i) => twistSet(_co, i), () => twistGet(_co));
  flipM = buildMoveTable(N_FLIP, (i) => flipSet(_eo, i), () => flipGet(_eo));
  frtobrM = buildMoveTable(N_FRTOBR, (i) => frtobrSet(_ep, i), () => frtobrGet(_ep));
  urftodlfM = buildMoveTable(N_URFTODLF, (i) => urftodlfSet(_cp, i), () => urftodlfGet(_cp));
  urtodfM = buildMoveTable(N_URTODF, (i) => urtodfSet(_ep, i), () => urtodfGet(_ep));

  // The slice and the slice permutation move on their own, so their tables
  // are read off FRtoBR's with a fixed representative of the other part.
  sliceM = new Int32Array(N_SLICE * 18);
  slicePermM = new Int32Array(N_SLICE_PERM * 18);
  for (let m = 0; m < 18; m++) {
    for (let s = 0; s < N_SLICE; s++) sliceM[s * 18 + m] = (frtobrM[s * 24 * 18 + m] / 24) | 0;
    for (let p = 0; p < N_SLICE_PERM; p++) slicePermM[p * 18 + m] = frtobrM[p * 18 + m] % 24;
  }

  pSliceTwist = buildPrune(N_TWIST * N_SLICE, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17],
    (i, m) => twistM[((i / N_SLICE) | 0) * 18 + m] * N_SLICE + sliceM[(i % N_SLICE) * 18 + m]);
  pSliceFlip = buildPrune(N_FLIP * N_SLICE, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17],
    (i, m) => flipM[((i / N_SLICE) | 0) * 18 + m] * N_SLICE + sliceM[(i % N_SLICE) * 18 + m]);
  pSliceCp = buildPrune(N_URFTODLF * N_SLICE_PERM * 2, MOVES2,
    (i, m) => (urftodlfM[((i / 2 / N_SLICE_PERM) | 0) * 18 + m] * N_SLICE_PERM + slicePermM[(((i / 2) | 0) % N_SLICE_PERM) * 18 + m]) * 2 + parityAfter(i % 2, m));
  pSliceEp = buildPrune(N_URTODF * N_SLICE_PERM * 2, MOVES2,
    (i, m) => (urtodfM[((i / 2 / N_SLICE_PERM) | 0) * 18 + m] * N_SLICE_PERM + slicePermM[(((i / 2) | 0) % N_SLICE_PERM) * 18 + m]) * 2 + parityAfter(i % 2, m));
}

/** A quarter turn is an odd permutation of the corners, a half turn even. */
const parityAfter = (parity, m) => parity ^ (m % 3 === 1 ? 0 : 1);

/** Breadth-first distances from 0 over `moves`, as bytes (255 = unreached). */
function buildPrune(size, moves, next) {
  const table = new Uint8Array(size).fill(255);
  const queue = new Int32Array(size);
  table[0] = 0;
  let head = 0, tail = 0;
  queue[tail++] = 0;
  while (head < tail) {
    const i = queue[head++];
    const d = table[i] + 1;
    for (let k = 0; k < moves.length; k++) {
      const j = next(i, moves[k]);
      if (table[j] === 255) {
        table[j] = d;
        queue[tail++] = j;
      }
    }
  }
  return table;
}

// ---------------------------------------------------------------- the search

/** The moves allowed after a move of face `last` (6 = none): no face twice
 *  running, opposite faces only in the order U D, R L, F B (they commute, so
 *  the other order would only revisit the same states). */
const NEXT1 = Array.from({ length: 7 }, (_, last) => {
  const out = [];
  for (let face = 0; face < 6; face++) {
    if (last === 6 || (face !== last && face !== last - 3)) {
      for (let p = 0; p < 3; p++) out.push(face * 3 + p);
    }
  }
  return Int8Array.from(out);
});
const NEXT2 = Array.from({ length: 7 }, (_, last) =>
  Int8Array.from(MOVES2.filter((m) => last === 6 || (((m / 3) | 0) !== last && ((m / 3) | 0) !== last - 3))));
const IN_MOVES2 = new Uint8Array(18);
for (const m of MOVES2) IN_MOVES2[m] = 1;

// Scratch arrays for replaying a phase-1 path on the start cube.
const _acp = new Int8Array(8), _aco = new Int8Array(8), _aep = new Int8Array(12), _aeo = new Int8Array(12);
const _atcp = new Int8Array(8), _atco = new Int8Array(8), _atep = new Int8Array(12), _ateo = new Int8Array(12);

/** The URtoDF coordinate of the start cube after `moves[0..len)`. */
function urtodfAfter(cp, co, ep, eo, moves, len) {
  _acp.set(cp); _aco.set(co); _aep.set(ep); _aeo.set(eo);
  for (let i = 0; i < len; i++) {
    const face = BASIC[(moves[i] / 3) | 0];
    const times = (moves[i] % 3) + 1;
    for (let t = 0; t < times; t++) {
      for (let j = 0; j < 8; j++) {
        _atcp[j] = _acp[face.cp[j]];
        _atco[j] = (_aco[face.cp[j]] + face.co[j]) % 3;
      }
      for (let j = 0; j < 12; j++) {
        _atep[j] = _aep[face.ep[j]];
        _ateo[j] = (_aeo[face.ep[j]] + face.eo[j]) % 2;
      }
      _acp.set(_atcp); _aco.set(_atco); _aep.set(_atep); _aeo.set(_ateo);
    }
  }
  return urtodfGet(_aep);
}

/** The shortest solution of `cube` the budget finds, or null. Stage one
 *  takes the first solution of at most 22 moves (longer caps on retry, so a
 *  cube always gets an answer); stage two keeps improving it for
 *  IMPROVE_NODES counted nodes. */
const IMPROVE_NODES = 30000000;
function searchCube(cube) {
  const flip0 = flipGet(cube.eo);
  const twist0 = twistGet(cube.co);
  const frtobr0 = frtobrGet(cube.ep);
  const slice0 = (frtobr0 / 24) | 0;
  const urf0 = urftodlfGet(cube.cp);
  const parity0 = cornerParity(cube.cp);

  const dist1 = (flip, twist, slice) =>
    Math.max(pSliceFlip[flip * N_SLICE + slice], pSliceTwist[twist * N_SLICE + slice]);
  const dist2 = (urtodf, urf, sperm, parity) =>
    Math.max(pSliceEp[(urtodf * N_SLICE_PERM + sperm) * 2 + parity],
      pSliceCp[(urf * N_SLICE_PERM + sperm) * 2 + parity]);

  const path = new Int8Array(64);
  let spent = 0, nodeLimit = 0, stop = false, curFirst = false;
  let best = null, bestLen = 23;

  function phase2(depth, togo, urtodf, urf, sperm, parity, last) {
    if (++spent > nodeLimit) {
      stop = true;
      return false;
    }
    if (togo === 0) return dist2(urtodf, urf, sperm, parity) === 0;
    if (dist2(urtodf, urf, sperm, parity) > togo) return false;
    const next = NEXT2[last];
    for (let k = 0; k < next.length; k++) {
      const m = next[k];
      path[depth] = m;
      if (phase2(depth + 1, togo - 1,
        urtodfM[urtodf * 18 + m], urftodlfM[urf * 18 + m], slicePermM[sperm * 18 + m],
        parityAfter(parity, m), (m / 3) | 0)) return true;
      if (stop) return false;
    }
    return false;
  }

  function startPhase2(d1) {
    // The E-slice permutation's transition depends on the slice while phase 1
    // still runs, so the full FRtoBR coordinate is tracked here, not the
    // permutation alone (the permutation table is only valid once the slice
    // is 0, which phase 2 keeps).
    let urf = urf0, frtobr = frtobr0, parity = parity0;
    for (let i = 0; i < d1; i++) {
      const m = path[i];
      urf = urftodlfM[urf * 18 + m];
      frtobr = frtobrM[frtobr * 18 + m];
      parity = parityAfter(parity, m);
    }
    const sperm = frtobr % 24;
    const urtodf = urtodfAfter(cube.cp, cube.co, cube.ep, cube.eo, path, d1);
    const last = d1 === 0 ? 6 : (path[d1 - 1] / 3) | 0;
    const d2min = dist2(urtodf, urf, sperm, parity);
    for (let d2 = d2min; d1 + d2 < bestLen; d2++) {
      if (phase2(d1, d2, urtodf, urf, sperm, parity, last)) {
        best = Array.from(path.subarray(0, d1 + d2));
        bestLen = d1 + d2;
        if (curFirst) stop = true;
        return;
      }
      if (stop) return;
    }
  }

  function phase1(depth, togo, flip, twist, slice, last) {
    if (++spent > nodeLimit) {
      stop = true;
      return;
    }
    if (togo === 0) {
      // A phase-1 solution whose last move is already a phase-2 move is the
      // same total sequence with a later split, so it is skipped here.
      if (dist1(flip, twist, slice) === 0 && (depth === 0 || !IN_MOVES2[path[depth - 1]])) startPhase2(depth);
      return;
    }
    if (dist1(flip, twist, slice) > togo) return;
    const next = NEXT1[last];
    for (let k = 0; k < next.length; k++) {
      const m = next[k];
      path[depth] = m;
      phase1(depth + 1, togo - 1,
        flipM[flip * 18 + m], twistM[twist * 18 + m], sliceM[slice * 18 + m], (m / 3) | 0);
      if (stop) return;
    }
  }

  function run(maxLen, nodes, first) {
    nodeLimit = spent + nodes;
    curFirst = first;
    stop = false;
    bestLen = best === null ? maxLen + 1 : best.length;
    for (let d1 = 0; d1 < bestLen && !stop; d1++) phase1(0, d1, flip0, twist0, slice0, 6);
  }

  for (const cap of [22, 24, 26, 28, 30]) {
    run(cap, 50000000, true);
    if (best !== null) break;
  }
  if (best === null) return null;
  run(22, IMPROVE_NODES, false);
  return best;
}

// ---------------------------------------------------------------- driver

const IN = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

buildTables();
for (const id of readdirSync(IN).sort()) {
  const cube = fromFacelets(readFileSync(join(IN, id, 'cube.txt'), 'utf8').trim());
  if (cube === null) throw new Error(`${id}/cube.txt names no cube`);
  const moves = searchCube(cube);
  const text = moves === null ? '' : moves.map(moveName).join(' ');
  mkdirSync(join(OUT, id), { recursive: true });
  writeFileSync(join(OUT, id, 'solution.txt'), text + '\n');
}
