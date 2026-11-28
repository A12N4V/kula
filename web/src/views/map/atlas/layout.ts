// Atlas layout: a squarified treemap of domains by code size, then files as
// parcels inside each district, stations as dots at their file. Deterministic:
// sizes sort desc with id as the tiebreak, no Math.random, no map iteration
// order dependence, plain string compares (never localeCompare – its order
// changes with the host locale). Same model and region in, identical
// rectangles out.
//
// Sizes come from the model itself: a station is a symbol, so a file's symbol
// count is the number of stations that name it (see atlasSizes). Files with no
// stations still count 1, so every parcel has area.
//
// Gutters are carved out of the squarified cells: every district rect is
// inset 3 px on each side (6 px between neighbouring districts), every parcel
// 1 px (2 px between parcels). Cell areas stay exactly proportional to size;
// the small gutter loss is shared evenly, so area order still follows size.

import type { MapDomain, MapModel } from "../model";
import { hashSeed } from "../layout-common";

export const ATLAS_WORLD = { w: 1600, h: 1000 };
/** Default world-space inset around the treemap when no region is given. */
const PAD = 24;
/** Inset inside a district for its label band (parcels start below it). */
const LABEL_BAND = 26;
/** Districts smaller than this on a side hold no parcels. */
const MIN_DISTRICT = 44;

export interface AtlasRect { x: number; y: number; w: number; h: number }
/** The treemap region inside the world, aspect matched to the canvas. */
export interface AtlasRegion { x: number; y: number; w: number; h: number }
export interface AtlasDistrict extends AtlasRect { domain: number }
export interface AtlasParcel extends AtlasRect { domain: number; file: string }
export interface AtlasStation { id: string; x: number; y: number; file: string | null; degree: number }
export interface AtlasLayout {
  /** The region the treemap was built into. */
  region: AtlasRegion;
  districts: AtlasDistrict[];
  parcels: AtlasParcel[];
  stations: AtlasStation[];
  byDistrict: Map<number, AtlasDistrict>;
  /** Parcels grouped per district, so the draw path never scans all parcels
   * for each district (O(D·P) per frame at kula's own scale). */
  parcelsByDistrict: Map<number, AtlasParcel[]>;
  parcelByFile: Map<string, AtlasParcel>;
  stationById: Map<string, AtlasStation>;
  /** Station metadata indexed by id: name and degree, so the draw path never
   * does model.stations.find (O(S²) per frame). */
  stationMeta: Map<string, { name: string; degree: number }>;
  domainById: Map<number, MapDomain>;
  /** Stations grouped per parcel id, for line-ordered placement checks. */
  stationsByParcel: Map<string, AtlasStation[]>;
}

/** Symbol count per file, from the model: a station is a symbol. */
export function atlasSizes(model: MapModel): Map<string, number> {
  const m = new Map<string, number>();
  for (const st of model.stations) for (const f of st.files) m.set(f, (m.get(f) ?? 0) + 1);
  return m;
}

/** The treemap region for a canvas size: the whole world fits the canvas at
 * the shell's fit scale with a 24 px screen margin, and the region aspect
 * matches the canvas aspect, so the treemap fills the window, not a letterbox.
 * Deterministic in (vw, vh). */
export function atlasRegion(vw: number, vh: number): AtlasRegion {
  const scale = Math.min(vw / ATLAS_WORLD.w, vh / ATLAS_WORLD.h) || 1;
  const inset = 24 / scale;
  let w = ATLAS_WORLD.w - inset * 2;
  let h = ATLAS_WORLD.h - inset * 2;
  const aspect = vw / Math.max(vh, 1);
  if (w / h > aspect) w = h * aspect; else h = w / aspect;
  return {
    x: (ATLAS_WORLD.w - w) / 2,
    y: (ATLAS_WORLD.h - h) / 2,
    w,
    h,
  };
}

/** Squarified treemap (Bruls, Huizing, van Wijk): rows along the shorter
 * side, greedily extended while the worst aspect ratio improves. */
function squarify(items: { key: string; size: number }[], x: number, y: number, w: number, h: number): AtlasRect[] {
  const out: AtlasRect[] = [];
  const total = items.reduce((s, i) => s + i.size, 0);
  if (total <= 0 || w <= 0 || h <= 0) return out;
  // Normalise to area units first, so row thickness and item lengths come
  // from one consistent unit – raw sizes with a separate scale factor drift.
  const k = (w * h) / total;
  const norm = items.map((i) => ({ key: i.key, size: i.size * k }));
  let rx = x, ry = y, rw = w, rh = h;
  let i = 0;
  while (i < norm.length) {
    const side = Math.min(rw, rh);
    // Zero or negative space left (a zero-size item or float drift) would
    // explode the row math – stop cleanly with the space already placed.
    if (!(side > 0) || !Number.isFinite(side)) break;
    const row = [norm[i]];
    let rowSum = norm[i].size;
    let worst = rowWorst(rowSum, side, row);
    let j = i + 1;
    while (j < norm.length) {
      const next = rowSum + norm[j].size;
      const nextRow = row.concat(norm[j]);
      const nextWorst = rowWorst(next, side, nextRow);
      if (nextWorst > worst) break;
      rowSum = next;
      row.push(norm[j]);
      worst = nextWorst;
      j++;
    }
    const thick = rowSum / side;
    if (rw >= rh) {
      let yy = ry;
      for (const it of row) {
        const hh = it.size / thick;
        out.push({ x: rx, y: yy, w: thick, h: hh });
        yy += hh;
      }
      rx += thick;
      rw -= thick;
    } else {
      let xx = rx;
      for (const it of row) {
        const ww = it.size / thick;
        out.push({ x: xx, y: ry, w: ww, h: thick });
        xx += ww;
      }
      ry += thick;
      rh -= thick;
    }
    i = j;
  }
  return out;
}

/** Worst aspect ratio of a row laid along `side`. */
function rowWorst(sum: number, side: number, row: { size: number }[]): number {
  const thick = sum / side;
  let worst = 0;
  for (const it of row) {
    const len = (it.size * side) / sum;
    worst = Math.max(worst, len / thick, thick / len);
  }
  return worst;
}

/** Shrink a rect by `g` on every side; degenerate rects collapse to empty. */
function inset(r: AtlasRect, g: number): AtlasRect {
  return { x: r.x + g, y: r.y + g, w: Math.max(0, r.w - g * 2), h: Math.max(0, r.h - g * 2) };
}

/** District size: the code it holds, in symbols (files with none count 1).
 * A domain with no files still counts 1 so its row math stays finite. */
function districtSize(files: string[], sizes: Map<string, number>): number {
  let s = 0;
  for (const f of files) s += Math.max(1, sizes.get(f) ?? 1);
  return Math.max(1, s);
}

/** Plain `<` string order – never localeCompare, whose result depends on the
 * host locale and would break the same-repo-same-picture contract. */
function byPath(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Build the layout. Pure: same model and region, same rectangles, every
 * time. */
export function atlasLayout(model: MapModel, region?: AtlasRegion): AtlasLayout {
  const reg = region ?? atlasRegion(ATLAS_WORLD.w, ATLAS_WORLD.h);
  const sizes = atlasSizes(model);
  const districts = [...model.domains]
    .map((d) => ({ key: String(d.id), size: districtSize(d.files, sizes), domain: d.id }))
    .sort((a, b) => b.size - a.size || a.domain - b.domain);
  const cells = squarify(districts, reg.x, reg.y, reg.w, reg.h);

  const out: AtlasLayout = {
    region: reg,
    districts: [],
    parcels: [],
    stations: [],
    byDistrict: new Map(),
    parcelsByDistrict: new Map(),
    parcelByFile: new Map(),
    stationById: new Map(),
    stationMeta: new Map(),
    domainById: new Map(),
    stationsByParcel: new Map(),
  };
  for (const dom of model.domains) out.domainById.set(dom.id, dom);
  cells.forEach((r, i) => {
    // 3 px inset per side → a 6 px gutter between neighbouring districts.
    const d: AtlasDistrict = { ...inset(r, 3), domain: districts[i].domain };
    out.districts.push(d);
    out.byDistrict.set(d.domain, d);
    out.parcelsByDistrict.set(d.domain, []);
  });

  // Parcels: each district's files, size desc, path asc, inside the district
  // below the label band. 1 px inset per side → 2 px parcel gutters.
  for (const d of out.districts) {
    const dom = model.domains.find((x) => x.id === d.domain);
    if (!dom || d.w < MIN_DISTRICT || d.h < MIN_DISTRICT + LABEL_BAND) continue;
    const files = dom.files
      .map((f) => ({ key: f, size: Math.max(1, sizes.get(f) ?? 1) }))
      .sort((a, b) => b.size - a.size || byPath(a.key, b.key));
    const px = d.x + 1, py = d.y + LABEL_BAND;
    const pw = d.w - 2, ph = d.h - LABEL_BAND - 1;
    squarify(files, px, py, pw, ph).forEach((r, i) => {
      const p: AtlasParcel = { ...inset(r, 1), domain: d.domain, file: files[i].key };
      if (p.w <= 0 || p.h <= 0) return;
      out.parcels.push(p);
      out.parcelsByDistrict.get(d.domain)!.push(p);
      if (!out.parcelByFile.has(p.file)) out.parcelByFile.set(p.file, p);
    });
  }

  // Stations: a dot in its file's parcel, y set by the station's line in the
  // file (top of file = top of parcel), x spread evenly across the parcel in
  // line order so dots never stack. A station whose file holds no parcel
  // falls back to a row under its district's label, in id order.
  const perParcel = new Map<string, MapStationLine[]>();
  interface MapStationLine { id: string; line: number; degree: number; name: string }
  const fallback: { st: MapStationLine; file: string | null }[] = [];
  for (const st of model.stations) {
    let file: string | null = null;
    for (const f of st.files) if (out.parcelByFile.has(f)) { file = f; break; }
    const rec = { id: st.id, line: st.line, degree: st.degree, name: st.name };
    if (file) {
      let arr = perParcel.get(file);
      if (!arr) { arr = []; perParcel.set(file, arr); }
      arr.push(rec);
    } else {
      fallback.push({ st: rec, file });
    }
  }
  for (const [file, arr] of perParcel) {
    arr.sort((a, b) => a.line - b.line || byPath(a.id, b.id));
    const p = out.parcelByFile.get(file)!;
    const lo = arr[0].line;
    const hi = arr[arr.length - 1].line;
    const span = hi - lo || 1;
    const m = Math.max(3, p.w * 0.08);
    arr.forEach((rec, i) => {
      const x = arr.length === 1 ? p.x + p.w / 2 : p.x + m + ((i + 0.5) * (p.w - m * 2)) / arr.length;
      const y = p.y + 3 + ((rec.line - lo) / span) * (p.h - 6);
      const s: AtlasStation = { id: rec.id, x, y, file, degree: rec.degree };
      out.stations.push(s);
      out.stationById.set(s.id, s);
      out.stationMeta.set(s.id, { name: rec.name, degree: rec.degree });
      let g = out.stationsByParcel.get(file);
      if (!g) { g = []; out.stationsByParcel.set(file, g); }
      g.push(s);
    });
  }
  // Fallback row: district of the station's first flow, else world centre.
  const flowDomain = new Map<string, number>();
  for (const f of model.flows) flowDomain.set(f.id, f.domain);
  const fbByDistrict = new Map<number, MapStationLine[]>();
  for (const { st } of fallback) {
    const dom = flowDomain.get(model.stations.find((s) => s.id === st.id)?.flows[0] ?? "");
    const key = dom ?? -1;
    let arr = fbByDistrict.get(key);
    if (!arr) { arr = []; fbByDistrict.set(key, arr); }
    arr.push(st);
  }
  for (const [dom, arr] of fbByDistrict) {
    arr.sort((a, b) => byPath(a.id, b.id));
    const d = dom >= 0 ? out.byDistrict.get(dom) : undefined;
    const y = d ? d.y + LABEL_BAND + 6 : ATLAS_WORLD.h / 2;
    const x0 = d ? d.x + 8 : ATLAS_WORLD.w / 2 - arr.length * 6;
    arr.forEach((rec, i) => {
      const x = x0 + ((i + 0.5) * Math.max(40, (d?.w ?? 80) - 16)) / arr.length;
      const s: AtlasStation = { id: rec.id, x, y, file: null, degree: rec.degree };
      out.stations.push(s);
      out.stationById.set(s.id, s);
      out.stationMeta.set(s.id, { name: rec.name, degree: rec.degree });
    });
  }
  return out;
}

/** Memoised per (model, region), so drawing never relayouts (live events
 * rebuild overlays, never the layout). The default region keeps the old
 * `getAtlasLayout(model)` signature working for the shell's test hooks. */
const cache = new WeakMap<MapModel, Map<string, AtlasLayout>>();
const regionKey = (r: AtlasRegion) => `${Math.round(r.x)},${Math.round(r.y)},${Math.round(r.w)},${Math.round(r.h)}`;
export function getAtlasLayout(model: MapModel, region?: AtlasRegion): AtlasLayout {
  const reg = region ?? atlasRegion(ATLAS_WORLD.w, ATLAS_WORLD.h);
  let byRegion = cache.get(model);
  if (!byRegion) { byRegion = new Map(); cache.set(model, byRegion); }
  const key = regionKey(reg);
  let lay = byRegion.get(key);
  if (!lay) {
    lay = atlasLayout(model, reg);
    byRegion.set(key, lay);
  }
  return lay;
}

/** The selected flow's route: one point per step, in call order, over
 * stations. Consecutive repeats of the same station collapse to one point –
 * a flow that calls into itself draws one waypoint, not a zero-length hop. */
export function flowRoute(lay: AtlasLayout, model: MapModel, flowId: string): { station: string; x: number; y: number; order: number }[] {
  const f = model.flows.find((x) => x.id === flowId);
  if (!f) return [];
  const out: { station: string; x: number; y: number; order: number }[] = [];
  for (const step of f.steps) {
    const p = lay.stationById.get(step.station);
    if (!p) continue;
    const prev = out[out.length - 1];
    if (prev && prev.station === step.station) continue;
    out.push({ station: step.station, x: p.x, y: p.y, order: step.order });
  }
  return out;
}

/** Deterministic muted colour for an owner seat (owners overlay). */
const OWNER_HUES = ["#8a6a4f", "#4f6a8a", "#5f8a4f", "#8a4f6a", "#6a4f8a", "#8a7a4f"];
export function ownerColor(owner: string): string {
  return OWNER_HUES[hashSeed(owner) % OWNER_HUES.length];
}
