// kula's mark: the kula ring drawn with kula rings.
// A 7×7 ring with a node at its centre; every lit cell of it is the whole mark
// again, two levels deep (49×49). The centre node is a fixed point: it holds a
// complete copy of the mark.
// usage: node scripts/logo.mjs   → rewrites logo.svg
import { writeFileSync } from "node:fs";

const BASE = [
  "..###..",
  ".#...#.",
  "#.....#",
  "#..#..#",
  "#.....#",
  ".#...#.",
  "..###..",
];
const N = BASE.length;
const lit = (x, y) => BASE[y]?.[x] === "#";

/** Lit pixels of the mark recursed `depth` levels, as one SVG path on an N^depth grid. */
function path(depth) {
  const S = N ** depth;
  let d = "";
  for (let y = 0; y < S; y++)
    for (let x = 0; x < S; x++) {
      let on = true;
      for (let k = 0, X = x, Y = y; k < depth; k++, X = Math.floor(X / N), Y = Math.floor(Y / N))
        if (!lit(X % N, Y % N)) { on = false; break; }
      if (on) d += `M${x} ${y}h1v1h-1z`;
    }
  return d;
}

const ACCENT = "#F05201";
const two = path(2);
const S = N * N;

writeFileSync("docs/assets/logo.svg",
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${S} ${S}" shape-rendering="crispEdges" role="img" aria-label="kula"><path fill="${ACCENT}" d="${two}"/></svg>\n`);

// The README hero and its other animated art come from scripts/readme-art.mjs.

console.log(`wrote logo.svg · ${S}×${S} · ${(two.match(/M/g) ?? []).length} cells`);
