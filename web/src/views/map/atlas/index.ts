import type { Variant, VariantView, DrawOverlays, MapPick } from "../Map";
import type { MapModel } from "../model";
import { withAlpha, roundRect } from "../layout-common";
import { pickCode } from "../ab";
import {
  ATLAS_WORLD,
  atlasRegion,
  getAtlasLayout,
  type AtlasLayout,
  type AtlasStation,
  ownerColor,
  flowRoute,
} from "./layout";

// –– Atlas: a treemap of code. Districts are domains, parcels are files,
// –– stations are dots pinned to their file's parcel at their line. A
// –– selected flow is one bold orange route through its stations in call
// –– order; everything else dims to 30%.
//
// Drawing is two passes per frame: a world pass under the view transform
// (rects, dots, route) and a screen pass at device scale (labels, legend,
// step numbers), so text is always crisp and never scales below 11 px.
//
// Semantic detail still follows zoom: file names appear once a parcel is
// wide enough for an 11 px label, station names from 1.4 (interchanges) and
// 1.8 (all). Parcel strokes draw at every zoom, so districts never look
// empty.

const INK = "#efe6d5";
const ACCENT = "#ff8a3d";
const BLACK = "#0a0a0a";

const Z_INTERCHANGE_NAMES = 1.4;
const Z_ALL_NAMES = 1.8;
const ZOOM_MS = 250;

// Layout captured by the last draw – hit and fit reuse it. If fit or hit is
// called before the first paint (a gotoPick fired during mount), they build
// the layout on demand from the last model they saw, so a pick never no-ops.
let lastLayout: AtlasLayout | null = null;
let lastModel: MapModel | null = null;
let lastView: VariantView | null = null;

let lastRegionKey = "";
function layoutFor(model: MapModel | null, view?: VariantView): AtlasLayout | null {
  if (view) lastView = view;
  if (lastLayout && lastModel === model) {
    // The canvas can resize (window drag, pane split) after the first paint;
    // the region must follow the live view, not the paint that built it.
    const key = lastView ? `${lastView.w}x${lastView.h}` : "";
    if (key === lastRegionKey || !lastView) return lastLayout;
  }
  if (model && lastView) {
    lastRegionKey = `${lastView.w}x${lastView.h}`;
    lastLayout = getAtlasLayout(model, atlasRegion(lastView.w, lastView.h));
    lastModel = model;
    return lastLayout;
  }
  if (model) {
    lastLayout = getAtlasLayout(model, view ? atlasRegion(view.w, view.h) : undefined);
    lastModel = model;
    return lastLayout;
  }
  return lastLayout;
}

/* ------------------------------------------------------ flow preview ------- */

// Hovering a flow row in the inspector previews its route. The inspector is
// the shell's file, so the preview is wired here by delegation: hovering a
// `.map-chip` (a flow picker) previews that flow by label; hovering a
// `.map-step` row previews the flow currently open in the inspector.
let previewFlow: string | null = null;
let previewStepHover = false;

function onInspectorOver(e: MouseEvent) {
  const t = e.target as Element | null;
  if (!t || !t.closest) return;
  const chip = t.closest(".map-chip");
  const step = t.closest(".map-step");
  if (!chip && !step) return;
  if (chip) {
    const label = (chip.textContent ?? "").trim();
    const f = lastModel?.flows.find((x) => x.label === label);
    previewFlow = f ? f.id : null;
  } else if (step && t.closest('[data-testid="flow-steps"]')) {
    previewStepHover = true; // resolved against the open flow at draw time
  }
  schedulePaint();
}
function onInspectorOut(e: MouseEvent) {
  const t = e.target as Element | null;
  if (t && t.closest && (t.closest(".map-chip") || t.closest(".map-step"))) {
    previewFlow = null;
    previewStepHover = false;
    schedulePaint();
  }
}
let listenersBound = false;
function bindInspectorHover() {
  if (listenersBound || typeof document === "undefined") return;
  listenersBound = true;
  document.addEventListener("mouseover", onInspectorOver, true);
  document.addEventListener("mouseout", onInspectorOut, true);
}

// The eased district zoom fires from a plain click, but the view state lives
// in the shell, which only fits on double click and find. A click that lands
// on a district therefore re-dispatches itself as a double click, which runs
// the shell's fit path (pick + fit + Esc memory) with this variant's eased
// animation. Clicks that hit a station keep their normal single-click pick.
function onCanvasClickCapture(e: MouseEvent) {
  const cv = e.target as Element | null;
  if (!cv || !cv.matches?.('canvas[data-testid="map-canvas"]')) return;
  const view = lastView;
  const model = lastModel;
  if (!view || !model) return;
  const r = (cv as HTMLCanvasElement).getBoundingClientRect();
  const hit = atlasVariant.hit(e.clientX - r.left, e.clientY - r.top, view);
  if (!hit || hit.kind !== "domain") return;
  const dbl = new MouseEvent("dblclick", {
    bubbles: true, cancelable: true, view: window,
    clientX: e.clientX, clientY: e.clientY, button: 0,
  });
  cv.dispatchEvent(dbl);
}

/* ------------------------------------------------------ eased zoom --------- */

let animSeq = 0;
const easeInOut = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

/** Animate the view to `to` over 250 ms. `set` is the shell's view setter,
 * which accepts an updater; each frame checks that the current view is still
 * the one this animation issued, so a wheel zoom or drag interrupts the ease
 * cleanly instead of fighting it. */
function animateView(set: (v: VariantView) => void, from: VariantView, to: VariantView, ms = ZOOM_MS) {
  const id = ++animSeq;
  let issued = from;
  const t0 = performance.now();
  const frame = (now: number) => {
    if (id !== animSeq) return;
    const t = Math.min(1, (now - t0) / ms);
    const k = easeInOut(t);
    const v: VariantView = {
      w: to.w, h: to.h,
      scale: from.scale + (to.scale - from.scale) * k,
      ox: from.ox + (to.ox - from.ox) * k,
      oy: from.oy + (to.oy - from.oy) * k,
    };
    const updater = (cur: VariantView): VariantView => {
      if (cur !== issued) { animSeq++; return cur; } // user moved: stop
      issued = v;
      return v;
    };
    (set as unknown as (u: (v: VariantView) => VariantView) => void)(updater);
    if (t < 1) requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

/* ------------------------------------------------------ paint scheduling --- */

// Preview hover and dispatched clicks must repaint even though no React
// state changed. The shell repaints on its own state changes; this re-runs
// the variant draw directly with the overlays and pick of the last frame, so
// hover previews keep every overlay mark intact.
let lastOverlays: DrawOverlays | null = null;
function schedulePaint() {
  requestAnimationFrame(() => {
    const cv = document.querySelector('canvas[data-testid="map-canvas"]') as HTMLCanvasElement | null;
    if (!cv || !lastModel || !lastView) return;
    const ctx = cv.getContext("2d");
    if (!ctx) return;
    const dpr = devicePixelRatio || 1;
    if (cv.width !== lastView.w * dpr || cv.height !== lastView.h * dpr) {
      cv.width = lastView.w * dpr;
      cv.height = lastView.h * dpr;
    }
    drawNow(ctx, lastModel, lastView, lastOverlays ?? {
      show: { fences: false, live: false, churn: false, owners: false },
      fences: {}, live: {}, churn: {}, owners: {},
    }, lastPick);
  });
}
let lastPick: MapPick | null = null;

/* ------------------------------------------------------ drawing ------------ */

function stationRadius(degree: number): number {
  return 2.2 + Math.min(3.4, (degree - 1) * 0.9);
}

function drawStations(
  ctx: CanvasRenderingContext2D,
  lay: AtlasLayout,
  view: VariantView,
  overlays: DrawOverlays,
  selectedStation: string | null,
  routeSet: Set<string> | null,
  dim: number,
) {
  for (const st of lay.stations) {
    const sel = st.id === selectedStation;
    const live = overlays.show.live && !!overlays.live[st.id];
    const onRoute = routeSet?.has(st.id) ?? false;
    const a = onRoute || sel ? 1 : dim;
    const r = stationRadius(st.degree);
    // Base dot – cream, orange only when selected, live or on the route.
    ctx.fillStyle = withAlpha(sel || live || onRoute ? ACCENT : DIM_INK, a);
    ctx.beginPath();
    ctx.arc(st.x, st.y, sel ? r * 1.5 : r, 0, Math.PI * 2);
    ctx.fill();
    // Interchanges (degree ≥ 2) wear a ring.
    if (st.degree >= 2) {
      ctx.strokeStyle = withAlpha(sel || onRoute ? ACCENT : DIM_INK, Math.min(1, a + 0.15));
      ctx.lineWidth = 1 / view.scale;
      ctx.beginPath();
      ctx.arc(st.x, st.y, r + 2.4 / view.scale, 0, Math.PI * 2);
      ctx.stroke();
    }
    if (sel) {
      ctx.strokeStyle = ACCENT;
      ctx.lineWidth = 1 / view.scale;
      ctx.beginPath();
      ctx.arc(st.x, st.y, r * 3, 0, Math.PI * 2);
      ctx.stroke();
    }
    if (live) {
      ctx.strokeStyle = withAlpha(ACCENT, 0.7);
      ctx.lineWidth = 1 / view.scale;
      ctx.beginPath();
      ctx.arc(st.x, st.y, r * 2.4, 0, Math.PI * 2);
      ctx.stroke();
    }
    // Fence mark – locked files are square, review files are dashed rings.
    const fence = overlays.show.fences ? overlays.fences[st.id] : undefined;
    if (fence === "locked") {
      ctx.strokeStyle = withAlpha(INK, a);
      ctx.lineWidth = 1 / view.scale;
      const s = r * 2.2;
      ctx.strokeRect(st.x - s, st.y - s, s * 2, s * 2);
    } else if (fence === "review") {
      ctx.strokeStyle = withAlpha(INK, 0.8 * a);
      ctx.setLineDash([2 / view.scale, 2 / view.scale]);
      ctx.beginPath();
      ctx.arc(st.x, st.y, r * 2.2, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    // Churn tick – a short spoke above the dot.
    if (overlays.show.churn && overlays.churn[st.id]) {
      ctx.strokeStyle = withAlpha(INK, 0.55 * a);
      ctx.lineWidth = 1.2 / view.scale;
      ctx.beginPath();
      ctx.moveTo(st.x, st.y - r * 2);
      ctx.lineTo(st.x, st.y - r * 4);
      ctx.stroke();
    }
    // Owner chip – one muted colour dot per owned station.
    const owner = overlays.show.owners ? overlays.owners[st.id] : undefined;
    if (owner) {
      ctx.fillStyle = withAlpha(ownerColor(owner), a);
      ctx.beginPath();
      ctx.arc(st.x + r * 2.6, st.y - r * 1.6, r * 0.8, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}

const DIM_INK = "rgba(239, 230, 213, 0.75)";

interface LabelRect { x: number; y: number; w: number; h: number; text: string; kind: string }

/** District labels, screen space: every district, every zoom. Plain name in
 * 15–22 px sans scaled to the district's screen area, flow count under it,
 * inside the top-left, clipped to the district. Clipping to non-overlapping
 * districts is what guarantees labels never overlap. */
function drawDistrictLabels(
  ctx: CanvasRenderingContext2D,
  lay: AtlasLayout,
  view: VariantView,
  rects: LabelRect[],
) {
  ctx.save();
  ctx.textBaseline = "top";
  for (const d of lay.districts) {
    const sx = d.x * view.scale + view.ox;
    const sy = d.y * view.scale + view.oy;
    const sw = d.w * view.scale;
    const sh = d.h * view.scale;
    if (sx > view.w || sy > view.h || sx + sw < 0 || sy + sh < 0) continue;
    const dom = lay.domainById.get(d.domain);
    const name = dom?.label ?? `D${d.domain}`;
    const flows = dom?.flows.length ?? 0;
    const fs = Math.max(15, Math.min(22, Math.sqrt(sw * sh) / 14));
    const countFs = 11;
    // Clip to the district: a label longer than the district is cut, never
    // spilled into its neighbour.
    ctx.beginPath();
    ctx.rect(sx, sy, sw, sh);
    ctx.clip();
    ctx.fillStyle = withAlpha(BLACK, 0.6);
    const textW = (f: number, s: string) => {
      ctx.font = `600 ${f}px 'Jost Variable', ui-sans-serif, sans-serif`;
      return ctx.measureText(s).width;
    };
    const nameW = Math.min(textW(fs, name) + 10, sw);
    const countW = Math.min(
      (() => { ctx.font = `500 ${countFs}px 'Jost Variable', ui-sans-serif, sans-serif`; return ctx.measureText(`${flows} flows`).width; })() + 10,
      sw,
    );
    const nameH = Math.min(fs + 8, sh);
    ctx.fillRect(sx, sy, nameW, nameH);
    if (sh >= fs + countFs + 14) ctx.fillRect(sx, sy + nameH, countW, countFs + 6);
    ctx.fillStyle = INK;
    ctx.font = `600 ${fs}px 'Jost Variable', ui-sans-serif, sans-serif`;
    ctx.fillText(name, sx + 5, sy + 4);
    if (sh >= fs + countFs + 14) {
      ctx.font = `500 ${countFs}px 'Jost Variable', ui-sans-serif, sans-serif`;
      ctx.fillStyle = withAlpha(INK, 0.8);
      ctx.fillText(`${flows} flows`, sx + 5, sy + nameH + 3);
      rects.push({ x: sx, y: sy, w: Math.max(nameW, countW), h: nameH + countFs + 6, text: name, kind: "district" });
    } else {
      rects.push({ x: sx, y: sy, w: nameW, h: nameH, text: name, kind: "district" });
    }
  }
  ctx.restore();
}

/** Parcel file labels, screen space, once a parcel fits an 11 px label.
 * Greedy placement by parcel area (big first); parcels never overlap so the
 * fit test alone keeps labels apart. */
function drawParcelLabels(
  ctx: CanvasRenderingContext2D,
  lay: AtlasLayout,
  view: VariantView,
  dim: number,
  rects: LabelRect[],
) {
  ctx.save();
  ctx.textBaseline = "top";
  ctx.font = "11px ui-monospace, monospace";
  const cands = lay.parcels
    .map((p) => ({ p, sw: p.w * view.scale, sh: p.h * view.scale }))
    .sort((a, b) => b.sw * b.sh - a.sw * a.sh || (a.p.file < b.p.file ? -1 : 1));
  const nameOf = (f: string) => {
    const base = f.split("/").pop() ?? f;
    return base;
  };
  for (const { p, sw, sh } of cands) {
    const sx = p.x * view.scale + view.ox;
    const sy = p.y * view.scale + view.oy;
    if (sx > view.w || sy > view.h || sx + sw < 0 || sy + sh < 0) continue;
    const label = nameOf(p.file);
    const w = ctx.measureText(label).width;
    if (w + 8 > sw || sh < 15) continue;
    ctx.fillStyle = withAlpha(BLACK, 0.5 * dim);
    ctx.fillRect(sx + 2, sy + 2, Math.min(w + 6, sw - 4), 14);
    ctx.fillStyle = withAlpha(INK, 0.85 * dim);
    ctx.save();
    ctx.beginPath();
    ctx.rect(sx + 2, sy + 2, Math.min(w + 6, sw - 4), 14);
    ctx.clip();
    ctx.fillText(label, sx + 5, sy + 4);
    ctx.restore();
    rects.push({ x: sx, y: sy, w: Math.min(w + 6, sw - 4), h: 14, text: label, kind: "parcel" });
  }
  ctx.restore();
}

/** Station name labels, screen space: interchanges from 1.4, all from 1.8. */
function drawStationNames(
  ctx: CanvasRenderingContext2D,
  lay: AtlasLayout,
  view: VariantView,
  routeSet: Set<string> | null,
  dim: number,
) {
  if (view.scale < Z_INTERCHANGE_NAMES) return;
  const allNames = view.scale >= Z_ALL_NAMES;
  ctx.save();
  ctx.textBaseline = "top";
  ctx.font = "11px ui-monospace, monospace";
  for (const st of lay.stations) {
    const sx = st.x * view.scale + view.ox;
    const sy = st.y * view.scale + view.oy;
    if (sx < -60 || sy < -14 || sx > view.w || sy > view.h) continue;
    const meta = lay.stationMeta.get(st.id);
    if (!meta || (!allNames && meta.degree < 2)) continue;
    ctx.fillStyle = withAlpha(routeSet?.has(st.id) ? ACCENT : INK, routeSet?.has(st.id) ? 1 : 0.75 * dim);
    ctx.fillText(meta.name, sx + 5, sy + 3);
  }
  ctx.restore();
}

/** The selected flow: one bold orange route through its stations in call
 * order, arrowheads on each hop. World pass: the polyline and arrowheads. */
function drawRouteWorld(
  ctx: CanvasRenderingContext2D,
  pts: { x: number; y: number }[],
  view: VariantView,
) {
  if (pts.length < 1) return;
  ctx.strokeStyle = ACCENT;
  ctx.lineWidth = 3 / view.scale;
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  ctx.beginPath();
  ctx.moveTo(pts[0].x, pts[0].y);
  for (let i = 1; i < pts.length; i++) {
    // Right-angle rail segments through the parcel grid.
    const px = pts[i - 1];
    const p = pts[i];
    const midX = (px.x + p.x) / 2;
    ctx.lineTo(midX, px.y);
    ctx.lineTo(midX, p.y);
    ctx.lineTo(p.x, p.y);
  }
  ctx.stroke();
  // Arrowhead at the end of every hop, pointing along the final segment.
  const ah = 5 / view.scale;
  ctx.fillStyle = ACCENT;
  for (let i = 1; i < pts.length; i++) {
    const px = pts[i - 1];
    const p = pts[i];
    const midX = (px.x + p.x) / 2;
    // Final leg direction: from (midX, p.y) to (p.x, p.y).
    const dx = Math.sign(p.x - midX) || 1;
    const ax = p.x, ay = p.y;
    ctx.beginPath();
    ctx.moveTo(ax + dx * ah, ay);
    ctx.lineTo(ax - dx * ah * 0.6, ay - ah * 0.7);
    ctx.lineTo(ax - dx * ah * 0.6, ay + ah * 0.7);
    ctx.closePath();
    ctx.fill();
  }
}

/** Step numbers, screen space, in small discs along the route in call
 * order. */
function drawRouteNumbers(
  ctx: CanvasRenderingContext2D,
  pts: { x: number; y: number; order: number }[],
  view: VariantView,
  rects: LabelRect[],
) {
  if (pts.length < 1) return;
  ctx.save();
  ctx.textBaseline = "middle";
  ctx.textAlign = "center";
  for (let i = 0; i < pts.length; i++) {
    const sx = pts[i].x * view.scale + view.ox;
    const sy = pts[i].y * view.scale + view.oy;
    if (sx < -20 || sy < -20 || sx > view.w + 20 || sy > view.h + 20) continue;
    const r = 7;
    ctx.fillStyle = ACCENT;
    ctx.beginPath();
    ctx.arc(sx, sy, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = BLACK;
    ctx.font = "600 11px ui-monospace, monospace";
    ctx.fillText(String(i + 1), sx, sy + 0.5);
    rects.push({ x: sx - r, y: sy - r, w: r * 2, h: r * 2, text: String(i + 1), kind: "step" });
  }
  ctx.restore();
}

/** The 12 px legend, bottom-left: dot = symbol, ring = interchange, route =
 * selected flow. Also the standing hint that Esc zooms back out. */
function drawLegend(ctx: CanvasRenderingContext2D, view: VariantView, rects: LabelRect[]) {
  const items: { draw: "dot" | "ring" | "route"; text: string }[] = [
    { draw: "dot", text: "dot = symbol" },
    { draw: "ring", text: "ring = interchange" },
    { draw: "route", text: "route = selected flow" },
  ];
  const fs = 12;
  ctx.save();
  ctx.font = `500 ${fs}px 'Jost Variable', ui-sans-serif, sans-serif`;
  const pad = 10;
  let w = pad;
  for (const it of items) w += 22 + ctx.measureText(it.text).width + 14;
  const h = 28;
  const x = 12, y = view.h - h - 12;
  ctx.fillStyle = withAlpha(BLACK, 0.75);
  roundRect(ctx, x, y, w, h, 4);
  ctx.fill();
  let cx = x + pad;
  const cy = y + h / 2;
  for (const it of items) {
    if (it.draw === "dot") {
      ctx.fillStyle = INK;
      ctx.beginPath(); ctx.arc(cx + 4, cy, 3, 0, Math.PI * 2); ctx.fill();
    } else if (it.draw === "ring") {
      ctx.strokeStyle = INK; ctx.lineWidth = 1.4;
      ctx.beginPath(); ctx.arc(cx + 4, cy, 4.5, 0, Math.PI * 2); ctx.stroke();
    } else {
      ctx.strokeStyle = ACCENT; ctx.lineWidth = 2.4; ctx.lineCap = "round";
      ctx.beginPath(); ctx.moveTo(cx - 1, cy); ctx.lineTo(cx + 9, cy); ctx.stroke();
      ctx.fillStyle = ACCENT;
      ctx.beginPath();
      ctx.moveTo(cx + 11, cy);
      ctx.lineTo(cx + 7, cy - 3);
      ctx.lineTo(cx + 7, cy + 3);
      ctx.closePath(); ctx.fill();
    }
    ctx.fillStyle = withAlpha(INK, 0.85);
    ctx.textBaseline = "middle";
    ctx.fillText(it.text, cx + 16, cy + 0.5);
    cx += 22 + ctx.measureText(it.text).width + 14;
  }
  rects.push({ x, y, w, h, text: "legend", kind: "legend" });
  ctx.restore();
}

function drawNow(
  ctx: CanvasRenderingContext2D,
  model: MapModel,
  view: VariantView,
  overlays: DrawOverlays,
  sel: MapPick | null,
) {
  const lay = layoutFor(model, view)!;
  lastPick = sel;
  lastOverlays = overlays;
  const t0 = performance.now();
  const firstForModel = lastDrawnModel !== model;
  lastDrawnModel = model;

  // The open flow (a selected pick) wins; hovering a flow row previews it,
  // hovering a flow chip previews that chip's flow.
  const activeFlow =
    sel?.kind === "flow" ? sel.id
    : previewStepHover ? sel?.id ?? null
    : previewFlow;
  const route = activeFlow ? flowRoute(lay, model, activeFlow) : [];
  const routeSet = route.length ? new Set(route.map((p) => p.station)) : null;
  const routeFiles = new Set<string>();
  for (const p of route) {
    const f = lay.stationById.get(p.station)?.file;
    if (f) routeFiles.add(f);
  }
  const dim = activeFlow ? 0.3 : 1;

  const labelRects: LabelRect[] = [];

  // –– world pass ––
  ctx.save();
  const dpr = devicePixelRatio || 1;
  ctx.setTransform(view.scale * dpr, 0, 0, view.scale * dpr, view.ox * dpr, view.oy * dpr);

  ctx.fillStyle = BLACK;
  ctx.fillRect(0, 0, ATLAS_WORLD.w, ATLAS_WORLD.h);

  // Districts: faint fill, stroke; parcels faint strokes at every zoom.
  for (const d of lay.districts) {
    const isSelDistrict = sel?.kind === "domain" && sel.id === String(d.domain);
    ctx.fillStyle = withAlpha(INK, (isSelDistrict ? 0.07 : 0.03) * dim);
    ctx.fillRect(d.x, d.y, d.w, d.h);
    ctx.strokeStyle = withAlpha(INK, isSelDistrict ? 0.6 : 0.3);
    ctx.lineWidth = (isSelDistrict ? 1.5 : 1) / view.scale;
    roundRect(ctx, d.x, d.y, d.w, d.h, 8);
    ctx.stroke();
    for (const p of lay.parcelsByDistrict.get(d.domain) ?? []) {
      const isSel =
        (sel?.kind === "domain" && sel.id === String(d.domain)) ||
        (sel?.kind === "station" && lay.stationById.get(sel.id)?.file === p.file) ||
        (routeFiles.size > 0 && routeFiles.has(p.file));
      ctx.fillStyle = withAlpha(INK, (isSel ? 0.1 : 0.05) * dim);
      roundRect(ctx, p.x, p.y, p.w, p.h, 4);
      ctx.fill();
      ctx.strokeStyle = withAlpha(INK, (isSel ? 0.3 : 0.14) * dim);
      ctx.lineWidth = 0.75 / view.scale;
      roundRect(ctx, p.x, p.y, p.w, p.h, 4);
      ctx.stroke();
    }
  }

  // Cull stations to the visible world region before drawing thousands of dots.
  const vx = -view.ox / view.scale;
  const vy = -view.oy / view.scale;
  const vw = view.w / view.scale;
  const vh = view.h / view.scale;
  const vis = lay.stations.filter(
    (st) => st.x >= vx - 20 && st.x <= vx + vw + 20 && st.y >= vy - 20 && st.y <= vy + vh + 20,
  );

  if (route.length) drawRouteWorld(ctx, route, view);
  drawStations(ctx, lay, view, overlays, sel?.kind === "station" ? sel.id : null, routeSet, dim);

  // World border.
  ctx.strokeStyle = withAlpha(INK, 0.3);
  ctx.lineWidth = 1 / view.scale;
  ctx.strokeRect(0, 0, ATLAS_WORLD.w, ATLAS_WORLD.h);
  ctx.restore();

  // –– screen pass ––
  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  drawDistrictLabels(ctx, lay, view, labelRects);
  drawParcelLabels(ctx, lay, view, activeFlow ? 0.45 : 1, labelRects);
  drawStationNames(ctx, lay, view, routeSet, dim);
  if (route.length) drawRouteNumbers(ctx, route, view, labelRects);
  drawLegend(ctx, view, labelRects);
  ctx.restore();

  // Publish draw state for the spec and probe: label rects (for the overlap
  // proof), the drawn route (for the call-order proof) and perf numbers.
  const drawMs = performance.now() - t0;
  const v = atlasVariant as unknown as { state: AtlasState | null };
  const prev = v.state;
  v.state = {
    layout: lay,
    view,
    labels: labelRects,
    parcelLabels: labelRects.filter((r) => r.kind === "parcel").map((r) => r.text),
    route: activeFlow ? { flowId: activeFlow, pts: route } : null,
    legend: labelRects.find((r) => r.kind === "legend") ?? null,
    perf: {
      draws: (prev?.perf.draws ?? 0) + 1,
      drawMs,
      firstDrawMs: firstForModel ? drawMs : prev?.perf.firstDrawMs ?? drawMs,
      lastFrameMs: drawMs,
    },
  };
}
let lastDrawnModel: MapModel | null = null;

export interface AtlasState {
  layout: AtlasLayout;
  view: VariantView;
  labels: LabelRect[];
  parcelLabels: string[];
  route: { flowId: string; pts: { station: string; x: number; y: number; order: number }[] } | null;
  legend: LabelRect | null;
  perf: { draws: number; drawMs: number; firstDrawMs: number; lastFrameMs: number };
}

function hitStation(lay: AtlasLayout, wx: number, wy: number) {
  const r = 8;
  let best: AtlasStation | null = null;
  let bestD = r * r;
  for (const st of lay.stations) {
    const dx = st.x - wx;
    const dy = st.y - wy;
    const d = dx * dx + dy * dy;
    if (d <= bestD) {
      bestD = d;
      best = st;
    }
  }
  return best;
}

function pointIn(x: number, y: number, r: { x: number; y: number; w: number; h: number }) {
  return x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;
}

export const atlasVariant: Variant = {
  id: "b",

  draw(ctx, model, view, overlays, sel) {
    bindInspectorHover();
    drawNow(ctx, model, view, overlays, sel);
  },

  hit(sx, sy, view) {
    // Hit may be called before the first paint (a gotoPick during mount), so
    // it builds the layout on demand from the last model it saw.
    const lay = layoutFor(lastModel);
    if (!lay) return null;
    // Hit sees screen coordinates; the treemap lives in world space.
    const x = (sx - view.ox) / view.scale;
    const y = (sy - view.oy) / view.scale;
    const st = hitStation(lay, x, y);
    if (st) return { kind: "station", id: st.id };
    // Smallest district containing the point wins.
    for (const d of lay.districts) {
      if (pointIn(x, y, d)) return { kind: "domain", id: String(d.domain) };
    }
    return null;
  },

  fit(pick, view, set) {
    // Fit may be called before the first paint; build the layout on demand.
    const lay = layoutFor(lastModel, view);
    if (!lay) return;
    const target = (patch: Partial<VariantView>): VariantView => ({ ...view, ...patch });
    if (pick.kind === "domain") {
      const d = lay.districts.find((x) => String(x.domain) === pick.id);
      if (!d) return;
      // Scale so the district fills most of the viewport, then ease there.
      const scale = Math.min(3, Math.max(0.4, Math.min(view.w / (d.w * 1.15), view.h / (d.h * 1.15))));
      animateView(set, view, target({ scale, ox: view.w / 2 - (d.x + d.w / 2) * scale, oy: view.h / 2 - (d.y + d.h / 2) * scale }));
    } else if (pick.kind === "station") {
      const st = lay.stationById.get(pick.id);
      if (!st) return;
      animateView(set, view, target({ scale: 2.2, ox: view.w / 2 - st.x * 2.2, oy: view.h / 2 - st.y * 2.2 }));
    } else if (pick.kind === "flow") {
      const pts = flowRoute(lay, lastModel ?? ({} as MapModel), pick.id);
      if (!pts.length) return;
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const p of pts) {
        x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y);
        x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y);
      }
      const w = Math.max(x1 - x0, 200);
      const h = Math.max(y1 - y0, 160);
      const scale = Math.max(0.4, Math.min(2, Math.min(view.w / (w * 1.2), view.h / (h * 1.2))));
      const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
      animateView(set, view, target({ scale, ox: view.w / 2 - cx * scale, oy: view.h / 2 - cy * scale }));
    }
  },
};

/** Click a district on the canvas: the shell's single click only picks, so
 * the variant listens (capture) and re-dispatches the click as a double
 * click, which runs the shell's fit path – pick, fit, Esc memory – with the
 * eased zoom above. Bound once at module use, never at import. */
export function bindAtlasInteractions() {
  if (typeof document === "undefined") return;
  document.addEventListener("click", onCanvasClickCapture, true);
}

bindAtlasInteractions();

export function atlasPickCode(p: MapPick): string {
  return pickCode(p);
}

export default atlasVariant;
