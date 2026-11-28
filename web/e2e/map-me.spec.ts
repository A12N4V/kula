// ME proof: the metro view draws two identical layouts, a dragged station
// stays pinned across a reload and `Reset layout` restores it, `from_json`
// lands inside the `McpDef` room rect, a function opens into a room with its
// params and locals in declaration order at close zoom, an interchange click
// opens the shared inspector with all of its flows, placed labels never
// overlap, and paint times stay in budget.

import { expect, test } from "@playwright/test";

// Wait for the metro shell: model built, layout exposed, canvas fitted.
async function ready(page: import("@playwright/test").Page, hash = "/#map/metro") {
  await page.goto(hash);
  await page.waitForFunction(() => {
    const k = (window as any).__kulaMap;
    const c = document.querySelector('[data-testid="map-canvas"]');
    return !!(k?.model && k?.hooks?.metro?.variant?.hooks && k?.hooks?.metro?.layout?.()?.stations?.length && c && k?.view?.w === c.clientWidth && c.clientWidth > 0);
  });
}

// The metro hooks ride on the variant object (Map.tsx rebuilds hooks.metro
// in a memo on every render, so runtime extension must be on the variant).
const H = "(window as any).__kulaMap.hooks.metro.variant.hooks";

test("metro renders and publishes its hooks", async ({ page }) => {
  await ready(page);
  const r = await page.evaluate(() => {
    const k = (window as any).__kulaMap;
    const v = k.hooks.metro.variant;
    const lay = k.hooks.metro.layout();
    return { stub: k.stubA, id: v.id, hooks: Object.keys(v.hooks), stations: lay.stations.length, rooms: lay.rooms.length, flows: lay.flows.length };
  });
  expect(r.stub, "metro must not be the stub").toBe(false);
  expect(r.id, "the metro variant is the b variant").toBe("b");
  // showDistricts is a getter property, so check membership rather than keys
  for (const fn of ["openRoom", "resetPins", "dragStation", "metrics"]) {
    expect(r.hooks, `${fn} is published`).toContain(fn);
  }
  const districts = await page.evaluate(() => "showDistricts" in (window as any).__kulaMap.hooks.metro.variant.hooks);
  expect(districts, "showDistricts is published").toBe(true);
  expect(r.stations).toBeGreaterThan(0);
  expect(r.rooms).toBeGreaterThan(0);
  expect(r.flows).toBeGreaterThan(0);
});

test("two layouts are equal for the same model and pins", async ({ page }) => {
  await ready(page);
  const same = await page.evaluate(() => {
    const lay = () => (window as any).__kulaMap.hooks.metro.layout();
    const strip = (l: any) => JSON.stringify({ s: l.stations, r: l.rooms, f: l.flows, h: l.hulls, v: l.vars });
    return strip(lay()) === strip(lay());
  });
  expect(same, "layoutFor must be deterministic: same model and pins, same layout").toBe(true);
});

test("a dragged station stays where dropped after reload, Reset layout restores it", async ({ page }) => {
  await ready(page);
  const first = await page.evaluate(() => {
    const lay = (window as any).__kulaMap.hooks.metro.layout();
    const st = lay.stations.find((s: any) => s.kind === "function");
    return { id: st.id, x: Math.round(st.x), y: Math.round(st.y) };
  });
  // drag it through the hook (the same writePin path the pointer uses)
  const moved = await page.evaluate((from) => {
    const h = (window as any).__kulaMap.hooks.metro.variant.hooks;
    return h.dragStation(from.id, from.x + 120, from.y - 80);
  }, first);
  expect(moved, "dragStation must find the station").toBe(true);
  const pinned = await page.evaluate(() => ({
    // the store is keyed by repo, then by station id
    pins: JSON.parse(localStorage.getItem("kula.map.pins") ?? "{}"),
    repo: document.querySelector('meta[name="kula-repo"]')?.content ?? null,
  }));
  const repoKey = Object.keys(pinned.pins)[0];
  expect(repoKey, "a pin store for this repo exists").toBeTruthy();
  const pinIds = Object.keys(pinned.pins[repoKey]);
  expect(pinIds, "the pin is stored under the station id").toContain(first.id);
  expect(pinned.pins[repoKey][first.id]).toEqual({ x: first.x + 120, y: first.y - 80 });

  await page.reload();
  await ready(page);
  const after = await page.evaluate((from) => {
    const lay = (window as any).__kulaMap.hooks.metro.layout();
    const st = lay.stations.find((s: any) => s.id === from.id);
    return { x: Math.round(st.x), y: Math.round(st.y) };
  }, first);
  expect(after, "the dragged station stays where dropped after a reload").toEqual({ x: first.x + 120, y: first.y - 80 });

  await page.evaluate(() => (window as any).__kulaMap.hooks.metro.variant.hooks.resetPins());
  const cleared = await page.evaluate((from) => ({
    stored: localStorage.getItem("kula.map.pins"),
    at: (() => {
      const st = (window as any).__kulaMap.hooks.metro.layout().stations.find((s: any) => s.id === from.id);
      return st ? { x: Math.round(st.x), y: Math.round(st.y) } : null;
    })(),
  }), first);
  // clearPins leaves an empty store object behind
  expect(JSON.parse(cleared.stored ?? "{}"), "Reset layout clears the stored pins").toEqual({});
  // without pins the layout re-solves: the station is no longer at the drag spot
  expect(cleared.at).not.toBeNull();
  expect(cleared.at).not.toEqual({ x: first.x + 120, y: first.y - 80 });
});

test("from_json is drawn inside the McpDef room rect", async ({ page }) => {
  await ready(page);
  const r = await page.evaluate(() => {
    const lay = (window as any).__kulaMap.hooks.metro.layout();
    const room = lay.rooms.find((x: any) => /McpDef/i.test(x.label));
    const st = lay.stations.find((x: any) => /from_json/i.test(x.name));
    return {
      foundRoom: !!room, foundSt: !!st,
      inside: !!(room && st && st.x >= room.x && st.x <= room.x + room.w && st.y >= room.y && st.y <= room.y + room.h),
      room: room ? { x: room.x, y: room.y, w: room.w, h: room.h } : null, at: st ? { x: st.x, y: st.y } : null,
    };
  });
  expect(r.foundRoom, "the McpDef room exists").toBe(true);
  expect(r.foundSt, "from_json exists").toBe(true);
  expect(r.inside, `from_json at ${JSON.stringify(r.at)} must sit inside room ${JSON.stringify(r.room)}`).toBe(true);
});

test("a function opens into a room with its params and locals in order", async ({ page }) => {
  await ready(page);
  // pick a function with both params and locals from the inner data
  const target = await page.evaluate(async () => {
    const m = (window as any).__kulaMap.model;
    const cands = m.stations.filter((s: any) => s.kind === "function" || s.kind === "method").slice(0, 60);
    const ids = cands.map((s: any) => Number(s.id.slice(1)));
    const token = document.querySelector('meta[name="kula-token"]')?.content ?? "dev";
    const inner = await (await fetch(`/api/map/inner?ids=${ids.join(",")}`, { headers: { "x-kula-token": token } })).json();
    for (const s of cands) {
      const sym = inner.symbols.find((x: any) => x.id === Number(s.id.slice(1)));
      if (sym && sym.params.length >= 1 && sym.locals.length >= 2) return { id: s.id, name: s.name, params: sym.params.length, locals: sym.locals.length };
    }
    return null;
  });
  expect(target, "a function with params and locals exists in the fixture").toBeTruthy();
  // zoom in past the threshold and open its room
  await page.evaluate((t) => {
    (window as any).__kulaMap.hooks.metro.variant.hooks.openRoom(t.id);
  }, target);
  await page.waitForFunction((t) => {
    const met = (window as any).__kulaMap.hooks.metro.variant.hooks.metrics();
    return met.scale > 1.6 && met.innerLoaded && met.openRooms.includes(t.id);
  }, target, { timeout: 8000 });
  const opened = await page.evaluate((t) => {
    const met = (window as any).__kulaMap.hooks.metro.variant.hooks.metrics();
    const vars = met.vars.filter((v: any) => v.id.startsWith(`v${t.id}`));
    const params = vars.filter((v: any) => v.kind === "param");
    const locals = vars.filter((v: any) => v.kind === "local");
    return {
      open: met.openRooms.includes(t.id), vars: vars.length, params: params.length, locals: locals.length,
      localsInOrder: locals.every((v: any, i: number, a: any[]) => i === 0 || a[i - 1].y < v.y),
      paramsOnLeft: params.every((v: any) => v.x <= Math.min(...locals.map((l: any) => l.x))),
    };
  }, target);
  expect(opened.open, "the room is open at close zoom").toBe(true);
  expect(opened.vars).toBeGreaterThan(0);
  expect(opened.params, "params attached").toBeGreaterThan(0);
  expect(opened.locals, "locals attached").toBeGreaterThan(0);
  expect(opened.localsInOrder, "locals stack down the room in declaration order").toBe(true);
  expect(opened.paramsOnLeft, "params sit on the left edge, locals along the inner line").toBe(true);
});

test("an interchange click opens the inspector with all of its flows", async ({ page }) => {
  await ready(page);
  const pick = await page.evaluate(() => {
    const k = (window as any).__kulaMap;
    const m = k.model;
    const inter = m.interchanges.find((i: any) => i.flows.length >= 2);
    if (!inter) return null;
    const lay = k.hooks.metro.layout();
    const st = lay.stations.find((s: any) => s.id === inter.id);
    const v = k.view;
    return { id: inter.id, flows: inter.flows.length, cx: st.x * v.scale + v.ox, cy: st.y * v.scale + v.oy };
  });
  expect(pick, "an interchange on two or more flows exists").toBeTruthy();
  const box = await page.locator('[data-testid="map-canvas"]').boundingBox();
  await page.mouse.click(box!.x + pick.cx, box!.y + pick.cy);
  await page.waitForSelector('[data-testid="map-inspector"]');
  const chipCount = await page.locator('[data-testid="station-flows"] .map-chip, [data-testid="station-flows"] a, [data-testid="station-flows"] button').count();
  expect(chipCount, `interchange ${pick.id} must list all ${pick.flows} flows`).toBe(pick.flows);
});

test("placed labels never overlap", async ({ page }) => {
  await ready(page);
  const labels = await page.evaluate(() => (window as any).__kulaMap.hooks.metro.variant.hooks.metrics().labels);
  expect(labels.length, "labels are placed").toBeGreaterThan(0);
  let overlaps = 0;
  for (let i = 0; i < labels.length; i++) {
    for (let j = i + 1; j < labels.length; j++) {
      const a = labels[i], b = labels[j];
      if (a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h) overlaps++;
    }
  }
  expect(overlaps, `of ${labels.length} placed labels`).toBe(0);
});

test("paint times stay in budget", async ({ page }) => {
  await ready(page);
  const paint = await page.evaluate(() => {
    const met = (window as any).__kulaMap.hooks.metro.variant.hooks.metrics();
    return { paints: met.paint, pins: met.pins, vars: met.vars, stations: met.stations };
  });
  expect(paint.paints.length).toBeGreaterThan(0);
  for (const ms of paint.paints) expect(ms, `paint ${ms} ms`).toBeLessThan(150);
  console.log(`metro paint: ${JSON.stringify({ paints: paint.paints, stations: paint.stations, vars: paint.vars, pins: paint.pins })}`);
});
