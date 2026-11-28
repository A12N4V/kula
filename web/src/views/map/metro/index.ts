// Variant B · Metro, free floating. Stations are symbols, never files: each
// function or method on a flow is a station; classes and interfaces are
// transparent rooms around their stations; domains are faint hulls behind
// everything. No district grid – positions come from a deterministic force
// layout (layout.ts), dragged stations pin and reset clears pins.
//
// Semantic zoom (detail changes, the map never does):
//   scale < 0.75  – far: rooms as labelled panes, interchange names, hulls
//   0.75 – 1.6    – middle: every station named, branch and loop marks
//   > 1.6         – near: function stations open into rooms with variables
//
// The shell owns the canvas, pan, zoom, hover and inspector. This variant
// adds: capture-phase drag (a drag that starts on a station, room or variable
// moves the item and pins it – the shell never sees the gesture), a Reset
// layout button and the Districts toggle, injected into the map stage because
// the header is shell-owned, and a variable peek panel (inspector + code
// excerpt at the variable's line).

import type { Variant, MapPick, VariantView, DrawOverlays } from "../Map";
import type { MapModel } from "../model";
import { api } from "../../../api";
import type { InnerSymbol } from "../../../api";
import { hashSeed, roundRect, withAlpha } from "../layout-common";
import { metroLayout, applyInner, fnRoomOf, WORLD, type MetroLayout } from "./layout";

// Canvas twin of the map palette: canvas 2D cannot read var() colours, so the
// hues are hardcoded here. Keep in sync by hand with layout-common.ts
// (FLOW_COLORS :8, LAYER_COLORS :15) and tokens.css :64-69, where the light
// mode overrides live – a palette change there must be mirrored here.
const FLOW_HEX = ["#ff6a14", "#00d2dc", "#1fd66a", "#ffc414", "#a45bff", "#2e8bff", "#ff3d8e", "#ff463a"];
const FONT_UI = "13px 'Jost Variable', sans-serif";
const FONT_MONO = "11px 'JetBrains Mono Variable', monospace";
/** Sans at a world size that draws at MIN_FONT on screen – names, never paths. */
const fontSans = (px: number) => `${px}px 'Jost Variable', sans-serif`;

const Z_FAR = 0.75;      // below: hulls + interchange names only
const Z_NEAR = 1.6;      // above: function rooms open with variables
const PIN_KEY = "kula.map.pins";
const MIN_FONT = 11;

const layoutCache = new WeakMap<MapModel, Map<string, MetroLayout>>();
function layoutFor(model: MapModel, pins: Record<string, { x: number; y: number }> = forModel(model).pins): MetroLayout {
  let m = layoutCache.get(model);
  if (!m) { m = new Map(); layoutCache.set(model, m); }
  const key = Object.keys(pins).sort().map((k) => `${k}:${pins[k].x},${pins[k].y}`).join("|");
  let l = m.get(key);
  if (!l) {
    l = metroLayout(model, WORLD, pins);
    m.set(key, l);
  }
  return l;
}

// – pins: localStorage kula.map.pins, keyed by repo and station id
let repoName: string | null = null;
/** Live instances – the repo name arrives async, pins are re-read for them then. */
const live = new Set<MetroInstance>();
api.repo().then((r) => {
  repoName = (r as unknown as { name?: string }).name ?? location.host;
  for (const i of live) {
    const np = readPins();
    if (JSON.stringify(np) !== JSON.stringify(i.pins)) { i.pins = np; relayout(i, true); }
  }
}).catch(() => { repoName = location.host; });
const repoKey = () => repoName ?? location.host;
type Pin = { x: number; y: number };
type PinStore = Record<string, Record<string, Pin>>;
function readPins(): Record<string, Pin> {
  try {
    const all = JSON.parse(localStorage.getItem(PIN_KEY) ?? "{}") as PinStore;
    return all[repoKey()] ?? {};
  } catch { return {}; }
}
function writePin(id: string, p: Pin | null) {
  let all: PinStore = {};
  try { all = JSON.parse(localStorage.getItem(PIN_KEY) ?? "{}") as PinStore; } catch { /* fresh */ }
  const repo = repoKey();
  if (p) (all[repo] ?? (all[repo] = {}))[id] = p;
  else delete (all[repo] ?? (all[repo] = {}))[id];
  localStorage.setItem(PIN_KEY, JSON.stringify(all));
}
function clearPins() {
  const all: PinStore = {};
  try { Object.assign(all, JSON.parse(localStorage.getItem(PIN_KEY) ?? "{}")); } catch { /* fresh */ }
  delete all[repoKey()];
  localStorage.setItem(PIN_KEY, JSON.stringify(all));
}

// – module state: one metro instance per model, carries view + injected UI
interface MetroInstance {
  model: MapModel;
  view: VariantView | null;
  pins: Record<string, Pin>;
  inner: Map<number, InnerSymbol>;
  innerLoaded: boolean;
  showDistricts: boolean;
  canvas: HTMLCanvasElement | null;
  labels: { id: string; x: number; y: number; w: number; h: number }[];
  /** Function rooms open at the last draw, for hit tests. */
  openRooms: Map<string, { x: number; y: number; w: number; h: number }>;
  drag: { id: string; room: number | null; dotOff: { x: number; y: number }[] } | null;
  peek: { x: number; y: number; name: string; line: number; uses: number[]; path: string } | null;
  hoverVar: { x: number; y: number; name: string; line: number; uses: number[] } | null;
  lastPick: MapPick | null;
  lastPaintMs: number[];
}
let inst: MetroInstance | null = null;
const instances = new WeakMap<MapModel, MetroInstance>();
function forModel(model: MapModel): MetroInstance {
  let i = instances.get(model);
  if (!i) {
    i = { model, view: null, pins: readPins(), inner: new Map(), innerLoaded: false, showDistricts: true, canvas: null, labels: [], openRooms: new Map(), drag: null, peek: null, hoverVar: null, lastPick: null, lastPaintMs: [] };
    instances.set(model, i);
    live.add(i);
  }
  return i;
}

// – inner data: variables of function containers, loaded once, chunked
const innerCache = new WeakMap<MapModel, Promise<Map<number, InnerSymbol>>>();
function innerFor(model: MapModel): Promise<Map<number, InnerSymbol>> {
  let p = innerCache.get(model);
  if (!p) {
    // class and interface containers carry their fields, but method and
    // function stations are not containers themselves – their own ids must be
    // requested too or their variable rooms never fill
    const ids = [...new Set([
      ...model.containers.map((c) => c.id),
      ...model.stations.filter((s) => s.kind === "function" || s.kind === "method").map((s) => Number(s.id.slice(1))),
    ])];
    p = (async () => {
      const out = new Map<number, InnerSymbol>();
      for (let i = 0; i < ids.length; i += 200) {
        try {
          const r = await api.mapInner(ids.slice(i, i + 200));
          for (const s2 of r.symbols) out.set(s2.id, s2);
        } catch { /* inner is best effort */ }
      }
      return out;
    })();
    innerCache.set(model, p);
  }
  return p;
}

/** Polyline hit: squared distance from p to every leg. */
function distToPoly(p: { x: number; y: number }, poly: { x: number; y: number }[]): number {
  let best = Infinity;
  for (let i = 0; i + 1 < poly.length; i++) {
    const a = poly[i], b = poly[i + 1];
    const dx = b.x - a.x, dy = b.y - a.y;
    const len2 = dx * dx + dy * dy;
    let t = len2 ? ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    const d = Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
    if (d < best) best = d;
  }
  return best;
}

/** Smooth open curve through pts as bezier segments (Catmull-Rom style). */
function strokeCurve(ctx: CanvasRenderingContext2D, pts: { x: number; y: number }[], off: number) {
  if (pts.length < 2) return;
  ctx.beginPath();
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const p0 = pts[Math.max(0, i - 1)], p1 = pts[i], p2 = pts[Math.min(n - 1, i + 1)], p3 = pts[Math.min(n - 1, i + 2)];
    if (i === 0) ctx.moveTo(p1.x + off, p1.y);
    else {
      const c1x = p0.x + (p2.x - p0.x) / 6 + off, c1y = p0.y + (p2.y - p0.y) / 6;
      const c2x = p2.x - (p3.x - p1.x) / 6 + off, c2y = p2.y - (p3.y - p1.y) / 6;
      ctx.bezierCurveTo(c1x, c1y, c2x, c2y, p2.x + off, p2.y);
    }
  }
  ctx.stroke();
}

/**
 * Label collision avoidance, greedy by degree: the busiest stations keep
 * their names; anything that would overlap an already placed label drops.
 * Boxes are in world units (drawn text is 11px on screen, so the world box
 * shrinks as you zoom in).
 */
function placeLabels(cands: { id: string; x: number; y: number; degree: number; text: string; interchange: boolean }[]): Set<string> {
  const placed: { x0: number; y0: number; x1: number; y1: number }[] = [];
  const keep = new Set<string>();
  for (const c of [...cands].sort((a, b) => (b.interchange ? 1 : 0) - (a.interchange ? 1 : 0) || b.degree - a.degree || Number(a.id.slice(1)) - Number(b.id.slice(1)))) {
    const w = c.text.length * 6.2 + 12;
    // reserved box must contain the drawn rect (drawn at x + r + 6, r 4..10, y - 4..y + 12)
    const box = { x0: c.x + 10, y0: c.y - 4, x1: c.x + 16 + w, y1: c.y + 12 };
    if (placed.some((r) => !(box.x1 < r.x0 || box.x0 > r.x1 || box.y1 < r.y0 || box.y0 > r.y1))) continue;
    placed.push(box);
    keep.add(c.id);
  }
  return keep;
}

function paintMs(i: MetroInstance, ms: number) {
  i.lastPaintMs.push(ms);
  if (i.lastPaintMs.length > 30) i.lastPaintMs.shift();
}

function drawMetro(ctx: CanvasRenderingContext2D, model: MapModel, view: VariantView, _overlays: DrawOverlays, sel: MapPick | null) {
  const t0 = performance.now();
  const i = forModel(model);
  i.view = view;
  i.canvas = ctx.canvas;
  i.lastPick = sel;
  const lay = layoutFor(model, i.pins);
  // re-apply inner on every draw: a relayout that cleared the cache rebuilds
  // the layout without variables, so they must be re-attached here
  applyInner(lay, i.inner);
  const px = view.scale * (devicePixelRatio || 1);
  const text = getComputedStyle(document.documentElement).getPropertyValue("--text").trim() || "#f0ebe3";
  const line2 = getComputedStyle(document.documentElement).getPropertyValue("--line-2").trim() || "#332d28";
  const bg = getComputedStyle(document.documentElement).getPropertyValue("--bg").trim() || "#050505";
  const warm = getComputedStyle(document.documentElement).getPropertyValue("--map-orange").trim() || "#ff6a14";
  ctx.save();
  ctx.setTransform(px, 0, 0, px, view.ox * (devicePixelRatio || 1), view.oy * (devicePixelRatio || 1));
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, lay.world.w, lay.world.h);

  const vx0 = -view.ox / view.scale, vy0 = -view.oy / view.scale;
  const vx1 = vx0 + view.w / view.scale, vy1 = vy0 + view.h / view.scale;
  const vis = (x: number, y: number, m2 = 80) => x > vx0 - m2 && x < vx1 + m2 && y > vy0 - m2 && y < vy1 + m2;
  const fontWorld = MIN_FONT / view.scale;

  // – domain hulls, faint behind everything, toggle Districts
  if (i.showDistricts) {
    for (const h of lay.hulls) {
      if (h.pts.length < 3) continue;
      let hx0 = Infinity, hy0 = Infinity, hx1 = -Infinity, hy1 = -Infinity;
      for (const p of h.pts) { hx0 = Math.min(hx0, p.x); hy0 = Math.min(hy0, p.y); hx1 = Math.max(hx1, p.x); hy1 = Math.max(hy1, p.y); }
      if (hx1 < vx0 || hx0 > vx1 || hy1 < vy0 || hy0 > vy1) continue;
      const hex = FLOW_HEX[hashSeed(h.label) % FLOW_HEX.length];
      ctx.beginPath();
      ctx.moveTo(h.pts[0].x, h.pts[0].y);
      for (let k = 1; k < h.pts.length; k++) ctx.lineTo(h.pts[k].x, h.pts[k].y);
      ctx.closePath();
      ctx.fillStyle = withAlpha(hex, 0.05);
      ctx.fill();
      ctx.strokeStyle = withAlpha(hex, 0.35);
      ctx.lineWidth = 1;
      ctx.setLineDash([6, 4]);
      ctx.stroke();
      ctx.setLineDash([]);
      if (view.scale < Z_FAR * 1.4) {
        ctx.fillStyle = withAlpha(hex, 0.75);
        ctx.font = `${fontWorld}px 'Jost Variable', sans-serif`;
        ctx.textAlign = "center";
        ctx.fillText(`${h.label} · ${h.flows}`, h.cx, h.cy);
        ctx.textAlign = "left";
      }
    }
  }

  // – rooms: transparent panes with a title tab, under the lines
  for (const r of lay.rooms) {
    if (r.x + r.w < vx0 || r.x > vx1 || r.y + r.h < vy0 || r.y > vy1) continue;
    ctx.fillStyle = withAlpha("#f4e8d8", 0.04);
    roundRect(ctx, r.x, r.y, r.w, r.h, 6);
    ctx.fill();
    ctx.strokeStyle = withAlpha(warm, 0.55);
    ctx.lineWidth = 1;
    roundRect(ctx, r.x, r.y, r.w, r.h, 6);
    ctx.stroke();
    // tab with the title, top-left: measured from the sans face it draws in,
    // so the tab always fits its text
    ctx.font = fontSans(fontWorld);
    const tw = Math.max(ctx.measureText(r.label).width + 10, 40);
    ctx.fillStyle = withAlpha(warm, 0.16);
    roundRect(ctx, r.x, r.y, tw, 16, 6);
    ctx.fill();
    ctx.fillStyle = text;
    ctx.fillText(r.label, r.x + 5, r.y + 12);
    // members not on any flow: hollow dim dots so the room shows the whole class
    for (const d of r.dots) {
      if (d.onFlow || !vis(d.x, d.y, 20)) continue;
      ctx.beginPath();
      ctx.arc(d.x, d.y, 3.5, 0, Math.PI * 2);
      ctx.strokeStyle = withAlpha(text, 0.4);
      ctx.lineWidth = 1;
      ctx.stroke();
    }
  }

  // – flow curves: 3 px, round joins, parallel legs offset side by side
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  for (const f of lay.flows) {
    if (f.pts.length < 2) continue;
    const hex = FLOW_HEX[f.color % FLOW_HEX.length];
    ctx.strokeStyle = withAlpha(hex, 0.85);
    ctx.lineWidth = 3;
    strokeCurve(ctx, f.pts, f.offset);
  }
  ctx.lineWidth = 1;

  // – branch and loop marks at the steps that sit in such a block (middle+)
  if (view.scale >= Z_FAR) {
    ctx.font = fontSans(fontWorld * 1.2);
    ctx.fillStyle = withAlpha(text, 0.7);
    for (const f of lay.flows) {
      for (const mk of f.marks) {
        if (!vis(mk.x, mk.y, 10)) continue;
        ctx.fillText(mk.kind === "loop" ? "⟲" : "⑂", mk.x - 14, mk.y - 8);
      }
    }
  }

  // – near zoom: function stations open into rooms with their variables
  const open = view.scale > Z_NEAR;
  const opened = new Map<string, { x: number; y: number; w: number; h: number }>();
  if (open) {
    const inner = i.inner;
    for (const st of lay.stations) {
      // a function or method station opens its own room, keyed by its own id;
      // its container is the class room, not the function
      if (st.kind !== "function" && st.kind !== "method") continue;
      if (!inner.get(Number(st.id.slice(1)))) continue;
      const fr = fnRoomOf(st);
      if (st.x + fr.w < vx0 || st.x - fr.w > vx1 || st.y + fr.h < vy0 || st.y - fr.h > vy1) continue;
      opened.set(st.id, fr);
      ctx.fillStyle = withAlpha("#f4e8d8", 0.05);
      roundRect(ctx, fr.x, fr.y, fr.w, fr.h, 6);
      ctx.fill();
      ctx.strokeStyle = withAlpha(warm, 0.5);
      ctx.lineWidth = 1;
      roundRect(ctx, fr.x, fr.y, fr.w, fr.h, 6);
      ctx.stroke();
      ctx.fillStyle = withAlpha(text, 0.75);
      ctx.font = fontSans(fontWorld);
      ctx.fillText(st.name, fr.x + 6, fr.y + 12);
      // the thin inner line locals sit along
      ctx.strokeStyle = withAlpha(line2, 0.8);
      ctx.beginPath();
      ctx.moveTo(fr.x + fr.w * 0.55, fr.y + 18);
      ctx.lineTo(fr.x + fr.w * 0.55, fr.y + fr.h - 6);
      ctx.stroke();
    }
    for (const v of lay.vars) {
      if (!vis(v.x, v.y, 10)) continue;
      const parent = [...opened.values()].find((r2) => v.x > r2.x && v.x < r2.x + r2.w && v.y > r2.y && v.y < r2.y + r2.h);
      if (!parent) continue;
      ctx.beginPath();
      ctx.arc(v.x, v.y, v.kind === "param" ? 3.2 : 2.6, 0, Math.PI * 2);
      ctx.fillStyle = v.kind === "param" ? warm : withAlpha(text, 0.8);
      ctx.fill();
      if (view.scale > Z_NEAR * 1.3) {
        ctx.fillStyle = withAlpha(text, 0.7);
        ctx.font = fontSans(fontWorld);
        ctx.fillText(`${v.kind === "param" ? "·" : ""}${v.name}`, v.x + 5, v.y + 3);
      }
    }
  }

  i.openRooms = opened;

  // – stations: dots; interchanges are rings sized by degree, labelled first
  const stById = new Map(lay.stations.map((s2) => [s2.id, s2]));
  const flowColor = new Map(lay.flows.map((f2, k) => [f2.id, FLOW_HEX[k % FLOW_HEX.length]]));
  const colorIndexOf = (fid: string) => FLOW_HEX.indexOf(flowColor.get(fid) ?? FLOW_HEX[0]);
  const cands = lay.stations
    .filter((s2) => vis(s2.x, s2.y, 20) && s2.name.length * fontWorld * 0.62 + 20 < 400)
    .map((s2) => ({ id: s2.id, x: s2.x, y: s2.y, degree: s2.degree, text: s2.name, interchange: s2.flows.length >= 2 }));
  const labels = placeLabels(view.scale < Z_FAR ? cands.filter((c) => c.interchange) : view.scale < Z_NEAR ? cands : cands.filter((c) => !opened.has(c.id)));
  i.labels = [];
  for (const s2 of lay.stations) {
    if (!vis(s2.x, s2.y, 20)) continue;
    const inter = s2.flows.length >= 2;
    const r = inter ? 6 + Math.min(4, s2.degree) : 4;
    const hex = FLOW_HEX[(stById.get(s2.id)?.flows[0] ? colorIndexOf(stById.get(s2.id)!.flows[0]) : 0) % FLOW_HEX.length];
    ctx.beginPath();
    ctx.arc(s2.x, s2.y, r, 0, Math.PI * 2);
    if (inter) {
      ctx.fillStyle = withAlpha(hex, 0.35);
      ctx.fill();
      ctx.strokeStyle = hex;
      ctx.lineWidth = 2.5;
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(s2.x, s2.y, Math.max(1.5, r - 3.5), 0, Math.PI * 2);
      ctx.fillStyle = bg;
      ctx.fill();
    } else {
      ctx.fillStyle = withAlpha(hex, 0.95);
      ctx.fill();
    }
    if (sel && sel.kind === "station" && sel.id === s2.id) {
      ctx.strokeStyle = text;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(s2.x, s2.y, r + 4, 0, Math.PI * 2);
      ctx.stroke();
    }
    if (labels.has(s2.id) && s2.name.length * fontWorld * 0.62 + 20 < 260) {
      ctx.fillStyle = text;
      ctx.font = fontSans(fontWorld);
      ctx.fillText(s2.name, s2.x + r + 6, s2.y + 4);
      i.labels.push({ id: s2.id, x: s2.x + r + 6, y: s2.y - 4, w: s2.name.length * 6.2 + 12, h: 16 });
    }
  }
  ctx.restore();
  paintMs(i, performance.now() - t0);
}

// – hit: stations and open variables and rooms; flows then domains behind
function hitMetro(i: MetroInstance, x: number, y: number, view: VariantView): MapPick | null {
  const lay = layoutFor(i.model, i.pins);
  const wx = (x - view.ox) / view.scale;
  const wy = (y - view.oy) / view.scale;
  // variables first when open: only those inside rooms the last draw opened
  if (view.scale > Z_NEAR) {
    const open = i.openRooms;
    for (const v of lay.vars) {
      if (Math.hypot(v.x - wx, v.y - wy) < 8 && [...open.values()].some((r) => v.x > r.x && v.x < r.x + r.w && v.y > r.y && v.y < r.y + r.h)) {
        return { kind: "station", id: `var:${v.id}` };
      }
    }
  }
  let best: { d: number; pick: MapPick } | null = null;
  for (const s2 of lay.stations) {
    const r = s2.flows.length >= 2 ? 10 + Math.min(4, s2.degree) : 8;
    const d = Math.hypot(s2.x - wx, s2.y - wy);
    if (d < r && (!best || d < best.d)) best = { d, pick: { kind: "station", id: s2.id } };
  }
  if (best) return best.pick;
  // rooms behind stations: the pick names the member nearest the cursor so
  // the shared inspector opens on a real station; the drag path still moves
  // the whole room (it reads `room` off the pick)
  for (const r of lay.rooms) {
    if (wx >= r.x && wx <= r.x + r.w && wy >= r.y && wy <= r.y + r.h) {
      const cand = r.dots
        .filter((d) => d.stationId)
        .sort((a, b) => Math.hypot(a.x - wx, a.y - wy) - Math.hypot(b.x - wx, b.y - wy))[0];
      if (cand?.stationId) return { kind: "station", id: cand.stationId, room: r.id } as unknown as MapPick;
    }
  }
  for (const f of lay.flows) {
    if (f.pts.length < 2) continue;
    if (distToPoly({ x: wx, y: wy }, f.pts) < 6) return { kind: "flow", id: f.id };
  }
  for (const h of lay.hulls) {
    if (h.pts.length < 3) continue;
    let inside = false;
    for (let a = 0, b = h.pts.length - 1; a < h.pts.length; b = a++) {
      const p = h.pts[a], q = h.pts[b];
      if (p.y > wy !== q.y > wy && wx < ((q.x - p.x) * (wy - p.y)) / (q.y - p.y) + p.x) inside = !inside;
    }
    if (inside) return { kind: "domain", id: String(h.id) };
  }
  return null;
}

// – fit: whole world, a domain, a flow, or close on a station
function fitMetro(i: MetroInstance, pick: MapPick, view: VariantView, set: (v: VariantView) => void) {
  const lay = layoutFor(i.model, i.pins);
  if (pick.kind === "domain") {
    const h = lay.hulls.find((x) => String(x.id) === pick.id);
    if (!h || !h.pts.length) return;
    const xs = h.pts.map((p) => p.x), ys = h.pts.map((p) => p.y);
    const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
    const s2 = Math.max(0.2, Math.min(2.5, Math.min(view.w / (x1 - x0 + 120), view.h / (y1 - y0 + 120))));
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    set({ w: view.w, h: view.h, scale: s2, ox: view.w / 2 - cx * s2, oy: view.h / 2 - cy * s2 });
    return;
  }
  if (pick.kind === "flow") {
    const f = lay.flows.find((x) => x.id === pick.id);
    if (!f || f.pts.length < 2) return;
    const xs = f.pts.map((p) => p.x), ys = f.pts.map((p) => p.y);
    const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    const s2 = Math.max(0.2, Math.min(2.5, Math.min(view.w / (x1 - x0 + 120), view.h / (y1 - y0 + 120))));
    set({ w: view.w, h: view.h, scale: s2, ox: view.w / 2 - cx * s2, oy: view.h / 2 - cy * s2 });
    return;
  }
  const st = lay.stations.find((x) => x.id === pick.id);
  if (!st) return;
  const s2 = 2.2; // close zoom: function rooms are open above 1.6
  set({ w: view.w, h: view.h, scale: s2, ox: view.w / 2 - st.x * s2, oy: view.h / 2 - st.y * s2 });
}

// – drag + injected controls -----------------------------------------------
function pointInView(i: MetroInstance, e: PointerEvent): VariantView | null {
  const cv = i.canvas;
  if (!cv || !i.view) return null;
  const r = cv.getBoundingClientRect();
  if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) return null;
  return i.view;
}

/** Pointer position in canvas-relative pixels – what hitMetro expects. */
function canvasXY(i: MetroInstance, e: PointerEvent): { x: number; y: number } | null {
  const cv = i.canvas;
  if (!cv) return null;
  const r = cv.getBoundingClientRect();
  return { x: e.clientX - r.left, y: e.clientY - r.top };
}
function onDownCapture(e: PointerEvent) {
  const i = inst;
  if (!i || !i.canvas) return;
  const view = pointInView(i, e);
  if (!view) return;
  const pt = canvasXY(i, e);
  if (!pt) return;
  const hit = hitMetro(i, pt.x, pt.y, view);
  if (!hit) return;
  if (hit.kind === "flow" || hit.kind === "domain") return; // let the shell pan
  e.preventDefault();
  e.stopImmediatePropagation();
  const lay = layoutFor(i.model, i.pins);
  if (hit.kind === "station" && hit.id.startsWith("var:")) {
    // variables are not draggable pins; the release shows the peek panel
    i.drag = { id: hit.id, room: null, dotOff: [] };
    return;
  }
  if (hit.kind === "station") {
    const rid = (hit as unknown as { room?: number }).room;
    if (rid != null) {
      // a pick carrying `room` is a click on the room pane, not on a station:
      // dragging it moves the whole room with its members
      const room = lay.rooms.find((r) => r.id === rid);
      if (!room) return;
      const wx = (pt.x - view.ox) / view.scale, wy = (pt.y - view.oy) / view.scale;
      i.drag = { id: `room:${room.id}`, room: room.id, dotOff: room.dots.map((d) => ({ x: d.x - wx, y: d.y - wy })) };
      return;
    }
    const st = lay.stations.find((s2) => s2.id === hit.id);
    if (!st) return;
    i.drag = { id: hit.id, room: null, dotOff: [{ x: st.x - (pt.x - view.ox) / view.scale, y: st.y - (pt.y - view.oy) / view.scale }] };
    return;
  }
}
function onMoveCapture(e: PointerEvent) {
  const i = inst;
  if (!i || !i.drag || !i.view) return;
  const view = i.view;
  const pt = canvasXY(i, e);
  if (!pt) return;
  const wx = (pt.x - view.ox) / view.scale, wy = (pt.y - view.oy) / view.scale;
  const lay = layoutFor(i.model, i.pins);
  if (i.drag.room != null) {
    const room = lay.rooms.find((r) => r.id === i.drag!.room);
    if (!room) return;
    i.drag.dotOff.forEach((o, k) => {
      const d = room.dots[k];
      if (!d) return;
      d.x = wx + o.x; d.y = wy + o.y;
      if (d.stationId) {
        const st = lay.stations.find((s2) => s2.id === d.stationId);
        if (st) { st.x = d.x; st.y = d.y; writePin(st.id, { x: d.x, y: d.y }); i.pins[st.id] = { x: d.x, y: d.y }; }
      }
    });
    relayout(i, false); // positions already moved on the cached layout
  } else {
    const st = lay.stations.find((s2) => s2.id === i.drag!.id);
    const o = i.drag.dotOff[0];
    if (!st || !o) return;
    st.x = o.x + wx; st.y = o.y + wy;
    writePin(st.id, { x: st.x, y: st.y });
    i.pins[st.id] = { x: st.x, y: st.y };
    relayout(i, false);
  }
}
function onUpCapture() {
  const i = inst;
  if (!i) return;
  const wasVar = i.drag?.id.startsWith("var:");
  const drop = i.drag;
  i.drag = null;
  if (wasVar && drop) {
    const view = i.view;
    const lay = layoutFor(i.model, i.pins);
    if (view) {
      const v = varInfo(lay, drop.id);
      if (v) showPeek(i, v);
    }
  } else {
    // the gesture ended: rebuild once from the settled pins
    i.pins = readPins();
    relayout(i, true);
  }
}

// repaint through the hook's own draw call; `clear` drops the cached layout,
// so a full relayout with pins happens once per gesture, not per frame
let relayoutQueued = false;
function relayout(i: MetroInstance, clear: boolean) {
  if (relayoutQueued) return;
  relayoutQueued = true;
  requestAnimationFrame(() => {
    relayoutQueued = false;
    if (!i.canvas || !i.view) return;
    const ctx = i.canvas.getContext("2d");
    if (!ctx) return;
    if (clear) layoutCache.get(i.model)?.clear();
    drawMetro(ctx, i.model, i.view, { fences: [], live: null, churn: null, owners: null, show: { fences: false, live: false, churn: false, owners: false } } as unknown as DrawOverlays, i.lastPick);
  });
}

// injected controls: Districts toggle + Reset layout, inside the map stage
function injectControls(i: MetroInstance) {
  const stage = i.canvas?.closest(".map-pane")?.parentElement;
  if (!stage || stage.querySelector("[data-me-controls]")) return;
  const bar = document.createElement("div");
  bar.setAttribute("data-me-controls", "");
  bar.style.cssText = "position:absolute;left:12px;bottom:12px;display:flex;gap:8px;z-index:5";
  const mkBtn = (label: string, id: string, on: boolean) => {
    const b = document.createElement("button");
    b.textContent = label;
    b.dataset.meBtn = id;
    b.style.cssText = `font:600 12px 'Jost Variable',sans-serif;padding:4px 10px;border-radius:8px;border:1px solid var(--line);background:var(--bg-2, #141210);color:var(--text);opacity:${on ? 1 : 0.6};cursor:pointer`;
    return b;
  };
  const districts = mkBtn("Districts", "districts", i.showDistricts);
  districts.onclick = () => {
    i.showDistricts = !i.showDistricts;
    districts.style.opacity = i.showDistricts ? "1" : "0.6";
    relayout(i, true);
  };
  const reset = mkBtn("Reset layout", "reset", true);
  reset.onclick = () => {
    clearPins();
    i.pins = {};
    layoutCache.get(i.model)?.clear();
    relayout(i, true);
  };
  bar.append(districts, reset);
  stage.appendChild(bar);
}

// variable peek: small panel with name, line, uses and the code at the line
function varInfo(lay: MetroLayout, id: string) {
  const v = lay.vars.find((x) => x.id === id.slice(4));
  return v ?? null;
}
function showPeek(i: MetroInstance, v: { name: string; line: number; uses: number[]; x: number; y: number }) {
  hidePeek();
  const stage = i.canvas?.closest(".map-pane")?.parentElement;
  if (!stage) return;
  const model = i.model;
  const lay = layoutFor(model, i.pins);
  const host = [...i.openRooms.values()].find((r) => v.x > r.x && v.x < r.x + r.w && v.y > r.y && v.y < r.y + r.h);
  const hostId = [...i.openRooms.entries()].find(([, r]) => r === host)?.[0];
  const hostSt = lay.stations.find((s2) => s2.id === hostId);
  const path = hostSt?.path ?? "";
  const div = document.createElement("div");
  div.dataset.mePeek = "";
  div.style.cssText = "position:absolute;left:12px;top:12px;z-index:6;max-width:360px;background:var(--bg-2,#141210);border:1px solid var(--line);border-radius:8px;padding:10px 12px;font:12px 'JetBrains Mono Variable',monospace;color:var(--text)";
  const uses = v.uses.length ? `uses at lines ${v.uses.join(", ")}` : "no uses";
  div.innerHTML = "";
  const title = document.createElement("div");
  title.textContent = `${v.name} · line ${v.line} · ${uses}`;
  title.style.cssText = "font-weight:600";
  const code = document.createElement("pre");
  code.style.cssText = "margin:6px 0 0;white-space:pre;overflow:auto;max-height:160px;opacity:.85";
  code.textContent = "…";
  div.append(title, code);
  stage.appendChild(div);
  if (path) api.file(path).then((f) => {
    const lines = (f.content ?? "").split("\n");
    code.textContent = lines.slice(Math.max(0, v.line - 3), v.line + 4).join("\n");
  }).catch(() => { code.textContent = "(no source)"; });
}
function hidePeek() {
  document.querySelectorAll("[data-me-peek]").forEach((n) => n.remove());
}
function onMoveHover(e: PointerEvent) {
  const i = inst;
  if (!i || !i.canvas || !i.view) return;
  const view = i.view;
  const pt = canvasXY(i, e);
  if (!pt) return;
  const hit = hitMetro(i, pt.x, pt.y, view);
  const lay = layoutFor(i.model, i.pins);
  // hover a variable: name, line, uses, in a small injected tooltip
  if (view.scale > Z_NEAR && hit && hit.kind === "station" && hit.id.startsWith("var:")) {
    const v = varInfo(lay, hit.id);
    if (v) {
      i.hoverVar = { x: v.x, y: v.y, name: v.name, line: v.line, uses: v.uses };
      let tip = document.querySelector<HTMLElement>("[data-me-hover]");
      if (!tip) {
        tip = document.createElement("div");
        tip.setAttribute("data-me-hover", "");
        tip.style.cssText = "position:fixed;z-index:20;pointer-events:none;background:var(--bg-2,#141210);border:1px solid var(--line);border-radius:6px;padding:4px 8px;font:11px 'JetBrains Mono Variable',monospace;color:var(--text)";
        document.body.appendChild(tip);
      }
      const uses = v.uses.length ? v.uses.length + (v.uses.length === 1 ? " use" : " uses") : "no uses";
      tip.textContent = `${v.name} · line ${v.line} · ${uses}`;
      tip.style.left = `${e.clientX + 12}px`;
      tip.style.top = `${e.clientY + 12}px`;
      return;
    }
  }
  i.hoverVar = null;
  document.querySelector("[data-me-hover]")?.remove();
}

// – export ------------------------------------------------------------------
/** Metro variant bound to one model: drag wiring, pins, inner data. */
let wired = false;
export function metroVariantFor(model: MapModel): Variant {
  const i = forModel(model);
  inst = i;
  i.pins = readPins();
  // inner data: apply once loaded, then repaint so rooms open with variables
  void innerFor(model).then((m2) => {
    i.inner = m2;
    i.innerLoaded = true;
    const lay = layoutFor(model, i.pins);
    applyInner(lay, m2);
    relayout(i, true);
  });
  // capture-phase drag: a gesture that starts on a station, room or variable
  // never reaches the shell's pan. Wired once – variantFor can run per model.
  if (!wired) {
    wired = true;
    window.addEventListener("pointerdown", onDownCapture, true);
    window.addEventListener("pointermove", onMoveCapture, true);
    window.addEventListener("pointerup", onUpCapture, true);
    window.addEventListener("pointermove", onMoveHover);
    // the shell's wheel listener is passive and cannot preventDefault; stop
    // the page scroll here from a non-passive capture listener instead
    window.addEventListener("wheel", (e) => {
      if (inst?.canvas && e.target === inst.canvas) e.preventDefault();
    }, { passive: false, capture: true });
  }
  setTimeout(() => injectControls(i), 0);
  // test handle: e2e specs read placed labels, open rooms and paint times
  (globalThis as unknown as Record<string, unknown>).__me = i;
  // publish the metro hooks onto the shell's reserved slot without touching
  // Map.tsx: specs drive rooms, pins and districts through these
  // Map.tsx rebuilds its hooks object in a useMemo on every render, so the
  // metro hooks ride on the variant itself – always the object the shell
  // exposes this render, and no edit to Map.tsx.
  const metroHooks = {
    openRoomIds: () => [...i.openRooms.keys()],
    openRoom: (id: string) => {
      const lay = layoutFor(i.model, i.pins);
      const st = lay.stations.find((s) => s.id === id);
      const cv = i.canvas;
      if (!st || !cv || !i.view) return false;
      const r = cv.getBoundingClientRect();
      cv.dispatchEvent(new MouseEvent("dblclick", {
        bubbles: true, cancelable: true,
        clientX: r.left + st.x * i.view.scale + i.view.ox,
        clientY: r.top + st.y * i.view.scale + i.view.oy,
      }));
      return true;
    },
    resetPins: () => { clearPins(); i.pins = {}; layoutCache.get(i.model)?.clear(); relayout(i, true); },
    dragStation: (id: string, x: number, y: number) => {
      const st = layoutFor(i.model, i.pins).stations.find((s) => s.id === id);
      if (!st) return false;
      st.x = x; st.y = y;
      writePin(id, { x, y });
      i.pins[id] = { x, y };
      relayout(i, true);
      return true;
    },
    metrics: () => {
      const lay = layoutFor(i.model, i.pins);
      return {
        pins: Object.keys(i.pins).length, innerLoaded: i.innerLoaded, vars: lay.vars,
        openRooms: [...i.openRooms.keys()], stations: lay.stations.length,
        labels: i.labels, offsets: [...new Set(lay.flows.map((f) => f.offset))],
        paint: [...i.lastPaintMs], scale: i.view?.scale ?? 0,
      };
    },
  };
  Object.defineProperty(metroHooks, "showDistricts", {
    get: () => i.showDistricts,
    set: (v: boolean) => { i.showDistricts = v; relayout(i, true); },
    configurable: true,
  });
  const legacy = (globalThis as unknown as { __kulaMap?: { hooks?: { metro?: Record<string, unknown> } } }).__kulaMap?.hooks?.metro;
  if (legacy) Object.assign(legacy, metroHooks);
  return {
    id: "b",
    draw: (ctx, m, view, overlays, sel) => drawMetro(ctx, m, view, overlays, sel),
    hit: (x, y, view) => hitMetro(i, x, y, view),
    fit: (pick, view, set) => fitMetro(i, pick, view, set),
    hooks: metroHooks,
  } as Variant & { hooks: typeof metroHooks };
}

/** Pure layout for tests and the shell hook: same model and pins, same layout. */
export function metroLayoutFor(model: MapModel): MetroLayout | null {
  return layoutFor(model, forModel(model).pins);
}

export const metroVariant: Variant = {
  id: "b",
  draw: (ctx, model, view, overlays, sel) => drawMetro(ctx, model, view, overlays, sel),
  hit: (x, y, view) => (inst ? hitMetro(inst, x, y, view) : null),
  fit: (pick, view, set) => { if (inst) fitMetro(inst, pick, view, set); },
};

export { layoutFor, placeLabels };
