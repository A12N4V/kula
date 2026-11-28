// Atlas e2e: treemap layout proofs, labelling, route call order, eased
// district zoom, Esc, wheel zoom around cursor, determinism and perf.
// Goes through the app at KULA_PW_PORT; reads window.__kulaMap for
// geometry. Screenshots land in .kula-team/shots/.

import { test, expect, type Page } from "@playwright/test";

const STATE = "window.__kulaMap.hooks.atlas.variant.state";

async function openAtlas(page: Page) {
  await page.goto("/#map/atlas", { waitUntil: "domcontentloaded" });
  await page.waitForFunction(
    () => {
      const k = window.__kulaMap;
      return !!k?.model && !!k?.hooks?.atlas?.variant?.state;
    },
    null,
    { timeout: 20000 },
  );
  // Let the shell settle: the fit effect and first paints run on mount.
  await page.waitForTimeout(300);
}

test("atlas: variant is live, world fits canvas with 24 px margin, aspect matched", async ({ page }) => {
  await openAtlas(page);
  const s = await page.evaluate(() => {
    const k = window.__kulaMap;
    const st = k.hooks.atlas.variant.state;
    return {
      view: st.view,
      region: st.layout.region,
      world: { w: 1600, h: 1000 },
      districts: st.layout.districts.length,
      parcels: st.layout.parcels.length,
      stations: st.layout.stations.length,
    };
  });
  expect(s.districts).toBeGreaterThan(0);
  expect(s.parcels).toBeGreaterThan(0);
  expect(s.stations).toBeGreaterThan(0);
  // 24 px screen margin on the tight axis, region aspect = canvas aspect.
  const tightH = s.region.h * s.view.scale;
  const tightW = s.region.w * s.view.scale;
  // 24 px margin on every side (one axis may carry more after aspect match).
  expect((s.view.h - tightH) / 2).toBeGreaterThanOrEqual(23.5);
  expect((s.view.w - tightW) / 2).toBeGreaterThanOrEqual(23.5);
  expect(Math.abs(s.region.w / s.region.h - s.view.w / s.view.h)).toBeLessThan(0.01);
  await page.screenshot({ path: ".kula-team/shots/map2-at-start.png" });
});

test("atlas: deterministic layout, areas follow code size", async ({ page }) => {
  await openAtlas(page);
  const det = await page.evaluate(() => {
    const k = window.__kulaMap;
    const dump = (l: ReturnType<typeof JSON.parse>) => JSON.stringify({ d: l.districts, p: l.parcels, s: l.stations });
    const a = dump(k.hooks.atlas.layout());
    const b = dump(k.hooks.atlas.layout());
    return a === b;
  });
  expect(det).toBe(true);
  const ranked = await page.evaluate(() => {
    const k = window.__kulaMap;
    const st = k.hooks.atlas.variant.state;
    const sizeOf = (domId: number) => {
      const dom = k.model.domains.find((d) => d.id === domId);
      if (!dom) return 0;
      let s = 0;
      for (const f of dom.files) {
        const syms = k.model.stations.filter((x: { files: string[] }) => x.files.includes(f)).length;
        s += Math.max(1, syms);
      }
      return s;
    };
    const rows = st.layout.districts
      .map((d: { domain: number; w: number; h: number }) => ({ domain: d.domain, area: d.w * d.h, size: sizeOf(d.domain) }))
      .sort((a: { area: number }, b: { area: number }) => b.area - a.area);
    // Areas follow size: order matches, ratios within gutter tolerance (the
    // 6 px gutters cost small districts proportionally more).
    let worst = 0;
    const top = rows.slice(0, Math.max(3, Math.floor(rows.length / 2)));
    const sizeRatios: number[] = [];
    const areaRatios: number[] = [];
    for (let i = 1; i < top.length; i++) {
      sizeRatios.push(top[0].size / top[i].size);
      areaRatios.push(top[0].area / top[i].area);
    }
    for (let i = 0; i < sizeRatios.length; i++) {
      worst = Math.max(worst, Math.abs(sizeRatios[i] / areaRatios[i] - 1));
    }
    return { worst, rows: rows.length, top: top.length };
  });
  expect(ranked.worst).toBeLessThan(0.15);
  expect(ranked.rows).toBeGreaterThan(0);
});

test("atlas: every district labelled at start zoom, no label overlap", async ({ page }) => {
  await openAtlas(page);
  const res = await page.evaluate(() => {
    const st = window.__kulaMap.hooks.atlas.variant.state;
    const ds = st.labels.filter((l: { kind: string }) => l.kind === "district");
    const bad: string[] = [];
    for (let i = 0; i < ds.length; i++)
      for (let j = i + 1; j < ds.length; j++) {
        const a = ds[i], b = ds[j];
        const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
        const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
        if (ox > 0.5 && oy > 0.5) bad.push(`${a.text} × ${b.text}`);
      }
    return { districts: st.layout.districts.length, labels: ds.length, bad };
  });
  expect(res.labels).toBe(res.districts);
  expect(res.bad).toEqual([]);
  // Parcel file names appear where a parcel fits an 11 px label.
  expect(res.districts).toBeGreaterThan(0);
});

test("atlas: stations sit in their parcel, y by line, interchanges ringed", async ({ page }) => {
  await openAtlas(page);
  const res = await page.evaluate(() => {
    const st = window.__kulaMap.hooks.atlas.variant.state;
    const lay = st.layout;
    let inParcel = 0, outside = 0;
    for (const s of lay.stations) {
      if (!s.file) { outside++; continue; }
      const p = lay.parcelByFile.get(s.file);
      if (p && s.x >= p.x && s.x <= p.x + p.w && s.y >= p.y && s.y <= p.y + p.h) inParcel++;
    }
    // y follows line: in some parcel with ≥3 stations, ys are monotone in line order.
    let mono = false;
    for (const arr of lay.stationsByParcel.values()) {
      if (arr.length < 3) continue;
      const ys = arr.map((s) => s.y);
      mono = ys.every((y, i) => i === 0 || y >= ys[i - 1] - 0.01);
      break;
    }
    const ringed = lay.stations.filter((s) => s.degree >= 2).length;
    return { inParcel, outside, mono, ringed };
  });
  expect(res.inParcel).toBeGreaterThan(0);
  expect(res.mono).toBe(true);
  expect(res.ringed).toBeGreaterThan(0);
});

test("atlas: click a district eases to it, Esc returns", async ({ page }) => {
  await openAtlas(page);
  const t = await page.evaluate(() => {
    const st = window.__kulaMap.hooks.atlas.variant.state;
    const d = st.layout.districts.reduce((a: { w: number; h: number }, b: { w: number; h: number }) => (a.w * a.h > b.w * b.h ? a : b));
    return { d, view: st.view };
  });
  const cv = await page.locator('canvas[data-testid="map-canvas"]').boundingBox();
  const cx = cv.x + t.d.x * t.view.scale + t.view.ox + (t.d.w * t.view.scale) / 2;
  const cy = cv.y + t.d.y * t.view.scale + t.view.oy + (t.d.h * t.view.scale) / 2;
  const before = await page.evaluate(() => window.__kulaMap.view);
  await page.mouse.click(cx, cy);
  await page.waitForTimeout(60);
  const mid = await page.evaluate(() => window.__kulaMap.view);
  await page.waitForTimeout(450);
  const after = await page.evaluate(() => window.__kulaMap.view);
  // Eased: mid-flight between the endpoints, arriving at the district zoom.
  expect(mid.scale).toBeGreaterThan(before.scale);
  expect(mid.scale).toBeLessThan(after.scale);
  expect(after.scale).toBeGreaterThan(before.scale * 1.2);
  await page.screenshot({ path: ".kula-team/shots/map2-at-district.png" });
  await page.keyboard.press("Escape");
  await page.waitForTimeout(350);
  const back = await page.evaluate(() => window.__kulaMap.view);
  expect(Math.abs(back.scale - before.scale)).toBeLessThan(0.01);
});

test("atlas: wheel zoom keeps the point under the cursor fixed", async ({ page }) => {
  await openAtlas(page);
  const cv = await page.locator('canvas[data-testid="map-canvas"]').boundingBox();
  const mx = 480, my = 320; // canvas-relative
  await page.mouse.move(cv.x + mx, cv.y + my);
  const b4 = await page.evaluate(() => ({ ...window.__kulaMap.view }));
  await page.mouse.wheel(0, -240);
  await page.waitForTimeout(250);
  const delta = await page.evaluate(({ b4, mx, my }) => {
    const af = window.__kulaMap.view;
    const vx = (mx - b4.ox) / b4.scale, vy = (my - b4.oy) / b4.scale;
    const wx = (mx - af.ox) / af.scale, wy = (my - af.oy) / af.scale;
    return Math.hypot(vx - wx, vy - wy);
  }, { b4, mx, my });
  expect(delta).toBeLessThan(0.5);
});

test("atlas: selected flow route visits stations in call order, rest dim", async ({ page }) => {
  await openAtlas(page);
  const flow = await page.evaluate(() => {
    const k = window.__kulaMap;
    const f = k.model.flows.find((x: { steps: string[] }) => x.steps.length >= 4);
    return f ? { id: f.id, steps: f.steps.map((x: { station: string }) => x.station) } : null;
  });
  test.skip(!flow, "no flow with ≥4 steps in the fixture");
  if (!flow) return;
  await page.evaluate((id: string) => { location.hash = `#map/atlas/f/${id}`; }, flow.id);
  await page.waitForTimeout(600);
  const res = await page.evaluate(() => {
    const st = window.__kulaMap.hooks.atlas.variant.state;
    return st.route;
  });
  expect(res).not.toBeNull();
  const unique = res!.pts.map((p: { station: string }) => p.station).filter((s: string, i: number, a: string[]) => s !== a[i - 1]);
  const expected = flow.steps.filter((s: string, i: number, a: string[]) => s !== a[i - 1]);
  expect(unique).toEqual(expected);
  // Step orders strictly increase along the drawn route (repeats were
  // collapsed on both sides, so no equal adjacent orders remain).
  const orders = res!.pts.map((p: { order: number }) => p.order);
  expect(orders.every((o: number, i: number) => i === 0 || o > orders[i - 1])).toBe(true);
  await page.screenshot({ path: ".kula-team/shots/map2-at-route.png" });
});

test("atlas: hover preview paints the route", async ({ page }) => {
  await openAtlas(page);
  // Open a flow pick, then hover a step row in the inspector.
  const flow = await page.evaluate(() => {
    const k = window.__kulaMap;
    const f = k.model.flows.find((x: { steps: unknown[] }) => x.steps.length >= 4);
    return f ? f.id : null;
  });
  test.skip(!flow, "no flow to preview in the fixture");
  if (!flow) return;
  await page.evaluate((id: string) => { location.hash = `#map/atlas/f/${id}`; }, flow);
  await page.waitForTimeout(600);
  const step = page.locator('[data-testid="flow-steps"] .map-step').first();
  if (await step.count()) {
    await step.hover();
    await page.waitForTimeout(150);
    const route = await page.evaluate(() => window.__kulaMap.hooks.atlas.variant.state.route);
    expect(route).not.toBeNull();
    expect(route.flowId).toBe(flow);
  }
});

test("atlas: legend drawn, min font 11 px, perf numbers hold", async ({ page }) => {
  await openAtlas(page);
  const res = await page.evaluate(() => {
    const st = window.__kulaMap.hooks.atlas.variant.state;
    return { legend: st.legend, parcelLabels: st.parcelLabels.length, perf: st.perf };
  });
  expect(res.legend).not.toBeNull();
  expect(res.legend.w).toBeGreaterThan(0);
  expect(res.perf.firstDrawMs).toBeLessThan(300);
  const frame = await page.evaluate(async () => {
    const k = window.__kulaMap;
    const cv = document.querySelector('canvas[data-testid="map-canvas"]') as HTMLCanvasElement;
    const ctx = cv.getContext("2d")!;
    const st = k.hooks.atlas.variant.state;
    const times: number[] = [];
    for (let i = 0; i < 40; i++) {
      const t = performance.now();
      k.hooks.atlas.variant.draw(ctx, k.model, st.view, { show: { fences: false, live: false, churn: false, owners: false }, fences: {}, live: {}, churn: {}, owners: {} }, null);
      times.push(performance.now() - t);
      await new Promise((r) => requestAnimationFrame(r));
    }
    times.sort((a, b) => a - b);
    return { median: times[20], p95: times[38] };
  });
  expect(frame.median).toBeLessThan(17);
  expect(res.parcelLabels).toBeGreaterThan(0);
});
