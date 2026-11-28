// Metro layout · free floating stations in transparent rooms.
//
// Deterministic: two layouts of one model are identical, so the e2e test can
// assert equality. Passes, in order:
//   1. ForceAtlas2 over the station graph – attraction along consecutive flow
//      steps and between members of one container, gentle repulsion – seeded
//      from a hash of the id, then noverlap to stop dots kissing.
//   2. Rooms for classes and interfaces: every member, on a flow or not,
//      packed in source order inside the room rect; rooms pushed apart, their
//      members moving with them.
// Pinned stations (dragged by the user) act as fixed points: they keep their
// world position and the rest relax around them in fixed rounds.

import Graph from "graphology";
import forceAtlas2 from "graphology-layout-forceatlas2";
import noverlap from "graphology-layout-noverlap";
import type { MapModel, MapContainer } from "../model";
import type { InnerSymbol } from "../../../api";
import { hashSeed } from "../layout-common";

export const WORLD = { w: 1600, h: 1000 };

export interface Pos { x: number; y: number }
export interface MetroDot { id: string; name: string; kind: string; line: number; onFlow: boolean; x: number; y: number; stationId: string | null }
export interface MetroRoom {
  id: number;
  kind: "class" | "interface" | "function";
  label: string;
  x: number; y: number; w: number; h: number;
  parent: number | null;
  /** Packed members in source order, positioned inside the rect. */
  dots: MetroDot[];
}
export interface MetroVar {
  id: string;
  name: string; line: number;
  kind: "param" | "local" | "field";
  uses: number[];
  x: number; y: number;
}
export interface MetroHull { id: number; label: string; pts: Pos[]; cx: number; cy: number; flows: number }
export interface MetroFlowGeo {
  id: string; color: number;
  /** Curve points: station positions in call order, entry first. */
  pts: Pos[];
  /** Parallel offset so lines between the same two stations sit side by side. */
  offset: number;
  /** branch / loop marks at the stations they qualify. */
  marks: { kind: string; x: number; y: number }[];
}
export interface MetroLayout {
  world: { w: number; h: number };
  stations: { id: string; name: string; degree: number; kind: string; path: string; flows: string[]; container?: number; x: number; y: number }[];
  rooms: MetroRoom[];
  hulls: MetroHull[];
  flows: MetroFlowGeo[];
  /** Variables of every open room, once inner data has been applied. */
  vars: MetroVar[];
}

const EDGE_LINK = 1;      // consecutive steps of one flow
const EDGE_SAME = 0.25;   // shared container membership
const FA2_ITER = 300;
const NOVERLAP_ITER = 150;
const PIN_ROUNDS = 48;
const CELL_W = 46, CELL_H = 34, ROOM_PAD = 22, ROOM_TAB = 18;
const FN_W = 150, FN_H = 88; // open function room

type Pt = { x: number; y: number };
type Rect = { x: number; y: number; w: number; h: number };

/** Deterministic scatter: seeded start positions from a hash of the id. */
function seedPos(id: string, n: number): Pt {
  const h = hashSeed(id);
  const r = 24 * Math.sqrt(n) * Math.sqrt((h % 1000) / 1000);
  const a = (((h >>> 7) % 3600) / 3600) * Math.PI * 2;
  return { x: r * Math.cos(a), y: r * Math.sin(a) };
}

/** Convex hull (gift wrapped by the monotone chain). */
function hull2(pts: Pt[]): Pt[] {
  if (pts.length <= 2) return pts.slice();
  const ps = pts.slice().sort((a, b) => a.x - b.x || a.y - b.y);
  const cross = (o: Pt, a: Pt, b: Pt) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lo: Pt[] = [], up: Pt[] = [];
  for (const p of ps) {
    while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], p) <= 0) lo.pop();
    lo.push(p);
  }
  for (let i = ps.length - 1; i >= 0; i--) {
    const p = ps[i];
    while (up.length >= 2 && cross(up[up.length - 2], up[up.length - 1], p) <= 0) up.pop();
    up.push(p);
  }
  return lo.slice(0, -1).concat(up.slice(0, -1));
}

/** Push two rects apart along their smallest overlap axis by factor f. */
function separate(a: Rect, b: Rect, f: number): boolean {
  const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  if (ox <= 0 || oy <= 0) return false;
  if (ox < oy) { const s2 = a.x + a.w / 2 < b.x + b.w / 2 ? -f : f; a.x += s2 * ox; b.x -= s2 * ox; }
  else { const s2 = a.y + a.h / 2 < b.y + b.h / 2 ? -f : f; a.y += s2 * oy; b.y -= s2 * oy; }
  return true;
}

/**
 * Deterministic metro layout. `pins` maps station ids to world positions;
 * pinned stations keep those positions and the rest relax around them.
 */
export function metroLayout(model: MapModel, world: { w: number; h: number }, pins: Record<string, Pt> = {}): MetroLayout {
  const sts = model.stations;
  const n = sts.length;
  const byId = new Map(sts.map((s) => [s.id, s]));
  const pos = new Map<string, Pt>();

  // – 1 · graph: flow steps and container membership
  const g = new Graph({ type: "undirected" });
  for (const s of sts) {
    const p = seedPos(s.id, n);
    g.addNode(s.id, { x: p.x, y: p.y, size: 5 + Math.min(4, s.degree) });
  }
  const addEdge = (a: string, b: string, w: number) => {
    if (!g.hasEdge(a, b)) g.addEdge(a, b, { weight: w });
  };
  for (const f of model.flows) {
    for (let i = 0; i + 1 < f.steps.length; i++) addEdge(f.steps[i].station, f.steps[i + 1].station, EDGE_LINK);
  }
  for (const c of model.containers) {
    const ms = c.members.filter((mm) => byId.has(mm.id));
    for (let i = 0; i < ms.length; i++) for (let j = i + 1; j < ms.length; j++) addEdge(ms[i].id, ms[j].id, EDGE_SAME);
  }

  // – 2 · ForceAtlas2 then noverlap, fixed iterations
  forceAtlas2.assign(g, {
    iterations: FA2_ITER,
    settings: { gravity: 1, scalingRatio: 3.5, slowDown: 5, barnesHutOptimize: false, adjustSizes: true, linLog: false, edgeWeightInfluence: 1 },
  } as never);
  noverlap.assign(g, { maxIterations: NOVERLAP_ITER, settings: { gravity: 0.8, ratio: 2, scale: 1, speed: 6, expanding: 0.5 } } as never);

  // normalise into the world rect with a margin
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  g.forEachNode((_node, attr) => {
    x0 = Math.min(x0, attr.x); y0 = Math.min(y0, attr.y);
    x1 = Math.max(x1, attr.x); y1 = Math.max(y1, attr.y);
  });
  const m = 70;
  const sc = Math.min((world.w - 2 * m) / Math.max(1, x1 - x0), (world.h - 2 * m) / Math.max(1, y1 - y0));
  const cx2 = (x0 + x1) / 2, cy2 = (y0 + y1) / 2;
  g.forEachNode((node, attr) => {
    pos.set(node, { x: world.w / 2 + (attr.x - cx2) * sc, y: world.h / 2 + (attr.y - cy2) * sc });
  });

  // – 3 · pins are world positions; they stay put, the rest relaxes around them
  const pinnedIds = Object.keys(pins).filter((k) => byId.has(k));
  if (pinnedIds.length) {
    for (const id of pinnedIds) pos.set(id, { x: pins[id].x, y: pins[id].y });
    const nbrs = new Map<string, string[]>();
    g.forEachEdge((_e, attr, a, b) => {
      if (attr.weight !== EDGE_LINK) return;
      nbrs.set(a, [...(nbrs.get(a) ?? []), b]);
      nbrs.set(b, [...(nbrs.get(b) ?? []), a]);
    });
    for (let r = 0; r < PIN_ROUNDS; r++) {
      for (const st of sts) {
        if (pins[st.id]) continue;
        const ns = nbrs.get(st.id);
        if (!ns || !ns.length) continue;
        let mx = 0, my = 0;
        for (const o of ns) { const p2 = pos.get(o)!; const p1 = pos.get(st.id)!; mx += p2.x - p1.x; my += p2.y - p1.y; }
        const p1 = pos.get(st.id)!;
        p1.x += 0.18 * mx / ns.length;
        p1.y += 0.18 * my / ns.length;
      }
    }
  }

  const layout: MetroLayout = {
    world,
    stations: sts.map((st) => {
      const p = pos.get(st.id)!;
      return { id: st.id, name: st.name, degree: st.degree, kind: st.kind, path: st.path, flows: st.flows, container: st.container, x: p.x, y: p.y };
    }),
    rooms: [], hulls: [], flows: [], vars: [],
  };

  // – 4 · rooms for classes and interfaces, members packed in source order
  const pack = (c: MapContainer, center: Pt): Rect => {
    const k = Math.max(1, Math.ceil(Math.sqrt(c.members.length)));
    return { w: Math.max(k * CELL_W + 2 * ROOM_PAD, 96), h: Math.ceil(c.members.length / k) * CELL_H + 2 * ROOM_PAD + ROOM_TAB, x: center.x, y: center.y };
  };
  for (const c of model.containers) {
    if (c.kind === "function") continue;
    const own = c.members.filter((mm) => byId.has(mm.id));
    if (!own.length) continue;
    let ax = 0, ay = 0;
    for (const mm of own) { const p = pos.get(mm.id)!; ax += p.x; ay += p.y; }
    const rect = pack(c, { x: ax / own.length, y: ay / own.length });
    rect.x -= rect.w / 2; rect.y -= rect.h / 2;
    const dots: MetroDot[] = c.members.map((mm, i) => {
      const col = i % Math.max(1, Math.ceil(Math.sqrt(c.members.length)));
      const row = Math.floor(i / Math.max(1, Math.ceil(Math.sqrt(c.members.length))));
      const st = byId.get(mm.id);
      // a pinned member keeps its dropped position – the room pane draws around it
      const pinned = st && pins[st.id];
      return {
        id: mm.id, name: mm.name, kind: mm.kind, line: mm.line, onFlow: mm.onFlow,
        stationId: st ? st.id : null,
        x: pinned ? pins[st!.id].x : rect.x + ROOM_PAD + col * CELL_W + CELL_W / 2,
        y: pinned ? pins[st!.id].y : rect.y + ROOM_TAB + ROOM_PAD + row * CELL_H + CELL_H / 2,
      };
    });
    for (const d of dots) if (d.stationId && !pins[d.stationId]) pos.set(d.stationId, { x: d.x, y: d.y });
    layout.rooms.push({ id: c.id, kind: c.kind, label: c.name, x: rect.x, y: rect.y, w: rect.w, h: rect.h, parent: c.parent ?? null, dots });
    for (const st of layout.stations) { const p = pos.get(st.id)!; st.x = p.x; st.y = p.y; }
  }

  // push rooms apart, members moving with their room
  for (let r = 0; r < 24; r++) {
    let moved = false;
    for (let i = 0; i < layout.rooms.length; i++) {
      for (let j = i + 1; j < layout.rooms.length; j++) {
        if (separate(layout.rooms[i], layout.rooms[j], 0.5)) moved = true;
      }
    }
    if (!moved) break;
  }
  // pack positions moved with the rooms: recompute member dots from room state
  // (pinned members keep their dropped position – the room pane draws around them)
  for (const r of layout.rooms) {
    const k = Math.max(1, Math.ceil(Math.sqrt(r.dots.length)));
    r.dots.forEach((d, i) => {
      if (d.stationId && pins[d.stationId]) return;
      const col = i % k, row = Math.floor(i / k);
      d.x = r.x + ROOM_PAD + col * CELL_W + CELL_W / 2;
      d.y = r.y + ROOM_TAB + ROOM_PAD + row * CELL_H + CELL_H / 2;
      if (d.stationId) { const st = layout.stations.find((s2) => s2.id === d.stationId); if (st) { st.x = d.x; st.y = d.y; } }
    });
  }

  // – 5 · flow geometry in call order; parallel lines ranked side by side
  layout.flows = model.flows.map((f, i) => {
    const pts = f.steps.map((s2) => {
      const p = pos.get(s2.station);
      return { x: p?.x ?? 0, y: p?.y ?? 0 };
    });
    const marks = f.steps.filter((s2) => s2.branch).map((s2) => {
      const p = pos.get(s2.station)!;
      return { kind: s2.branch!, x: p.x, y: p.y };
    });
    return { id: f.id, color: i, pts, offset: 0, marks };
  });
  // one offset per flow over the max rank of its shared legs: the k-th leg
  // over the same unordered pair sits ceil(k/2)*5 on one side, -ceil(k/2)*5
  // on the other, so parallel lines never land on top of each other
  // parallel legs over the same unordered station pair rank side by side:
  // rank r sits at ceil(r/2)*5 on one side and -ceil(r/2)*5 on the other, so
  // two flows over one leg never draw on top of each other
  const legs = new Map<string, number>();
  for (let fi = 0; fi < model.flows.length; fi++) {
    const f = model.flows[fi];
    const offs: number[] = [];
    for (let i = 0; i + 1 < f.steps.length; i++) {
      const key = [f.steps[i].station, f.steps[i + 1].station].sort().join(">");
      const rank = (legs.get(key) ?? 0) + 1;
      legs.set(key, rank);
      offs.push(((rank % 2 === 0 ? Math.ceil(rank / 2) : -Math.ceil(rank / 2)) * 5) || 0);
    }
    const fl = layout.flows[fi];
    // one flow draws one curve: its offset is the offset of its busiest leg
    fl.offset = offs.length ? offs.reduce((a, b) => (Math.abs(b) > Math.abs(a) ? b : a), 0) : 0;
  }

  // – 6 · domain hulls behind the stations
  layout.hulls = model.domains.map((d) => {
    const ids = new Set(d.flows);
    const pts: Pt[] = layout.stations.filter((st) => st.flows.some((f2) => ids.has(f2))).map((st) => ({ x: st.x, y: st.y }));
    const hull = hull2(pts);
    const hx = hull.reduce((a, p) => a + p.x, 0) / Math.max(1, hull.length);
    const hy = hull.reduce((a, p) => a + p.y, 0) / Math.max(1, hull.length);
    return { id: d.id, label: d.label, pts: hull, cx: hx, cy: hy, flows: d.flows.length };
  });

  return layout;
}

/**
 * Deterministic variable positions for rooms the inner data covers.
 * Params along the left edge, locals in declaration order along a thin inner
 * line, fields along the room's top. Same data, same positions, every time.
 */
export function applyInner(layout: MetroLayout, inner: Map<number, InnerSymbol>): void {
  const vars: MetroVar[] = [];
  // class and interface rooms carry their fields along the top
  for (const r of layout.rooms) {
    const sym = inner.get(r.id);
    if (!sym) continue;
    let fx = r.x + 20;
    for (const fl of sym.fields) {
      vars.push({ id: `v${r.id}f${fl.name}${fl.line}`, name: fl.name, line: fl.line, kind: "field", uses: [], x: fx, y: r.y + 6 });
      fx += Math.max(40, fl.name.length * 6 + 16);
    }
  }
  // function and method stations open into their own small rooms: params on
  // the left edge, locals in declaration order along the thin inner line
  for (const st of layout.stations) {
    if (st.kind !== "function" && st.kind !== "method") continue;
    const sym = inner.get(Number(st.id.slice(1)));
    if (!sym) continue;
    const r = fnRoomOf(st);
    let y = r.y + 20;
    for (const p of sym.params) {
      vars.push({ id: `v${st.id}p${p.name}${p.line}`, name: p.name, line: p.line, kind: "param", uses: [], x: r.x + 12, y });
      y += 14;
    }
    const lx = r.x + r.w * 0.55;
    let ly = r.y + 24;
    for (const l of sym.locals) {
      vars.push({ id: `v${st.id}l${l.name}${l.line}`, name: l.name, line: l.line, kind: "local", uses: l.uses, x: lx, y: ly });
      ly += 14;
    }
  }
  layout.vars = vars;
}

/** Room rect of a class/interface container, or undefined. */
export function roomOf(layout: MetroLayout, id: number): MetroRoom | undefined {
  return layout.rooms.find((r) => r.id === id);
}

/** A function room's rect, for the station that opens into it. */
export function fnRoomOf(st: { x: number; y: number }): Rect {
  return { x: st.x - FN_W / 2, y: st.y - FN_H / 2, w: FN_W, h: FN_H };
}
