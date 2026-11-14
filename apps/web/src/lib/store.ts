import type { StoreDoor, StoreLayout, StoreSection } from "./api"

/*
 * Walking the virtual store.
 *
 * The floor is a grid. Aisles are shelving: you can't cut across one, you walk it from one
 * end to the other (or duck in and come back out the same end). Areas — produce, the meat
 * counter along the back wall, the bakery — are open floor you can walk through. Walking
 * distances come from a breadth-first search around the aisles, so "the next aisle over"
 * means going round the end cap, not through the shelf.
 *
 * Each section has two ports (the two ends of its long side). A route is an order of
 * sections; for a fixed order a small DP picks which end you enter and leave each one by.
 * The order comes from a nearest-neighbour walk from the chosen entrance, polished with
 * 2-opt and single-move passes, ending at the nearest checkout if the store has one.
 */

export type Pt = { x: number; y: number }

export interface RouteStop { section: StoreSection; enter: Pt; exit: Pt }
export interface Route { stops: RouteStop[]; path: Pt[]; start: Pt | null; end: Pt | null }

const key = (x: number, y: number, w: number) => y * w + x

/** Cells you can't walk through: every aisle's footprint. */
function blockedGrid(l: StoreLayout): Uint8Array {
  const g = new Uint8Array(l.width * l.height)
  for (const s of l.sections) {
    if (s.kind !== "aisle") continue
    for (let y = s.y; y < s.y + s.h; y++) for (let x = s.x; x < s.x + s.w; x++) {
      if (x >= 0 && y >= 0 && x < l.width && y < l.height) g[key(x, y, l.width)] = 1
    }
  }
  return g
}

/** The walkable cell nearest to p (p itself when it's open). */
function nearestOpen(p: Pt, l: StoreLayout, blocked: Uint8Array): Pt {
  const cx = Math.max(0, Math.min(l.width - 1, Math.round(p.x)))
  const cy = Math.max(0, Math.min(l.height - 1, Math.round(p.y)))
  if (!blocked[key(cx, cy, l.width)]) return { x: cx, y: cy }
  let best: Pt | null = null, bd = Infinity
  for (let y = 0; y < l.height; y++) for (let x = 0; x < l.width; x++) {
    if (blocked[key(x, y, l.width)]) continue
    const d = Math.abs(x - p.x) + Math.abs(y - p.y)
    if (d < bd) { bd = d; best = { x, y } }
  }
  return best ?? { x: cx, y: cy }
}

/** BFS distances (and parents, for drawing) from one cell. -1 = unreachable. */
function bfs(from: Pt, l: StoreLayout, blocked: Uint8Array) {
  const n = l.width * l.height
  const dist = new Int32Array(n).fill(-1)
  const parent = new Int32Array(n).fill(-1)
  const q = new Int32Array(n)
  let h = 0, t = 0
  const s = key(from.x, from.y, l.width)
  dist[s] = 0; q[t++] = s
  while (h < t) {
    const c = q[h++], cx = c % l.width, cy = (c / l.width) | 0
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = cx + dx, ny = cy + dy
      if (nx < 0 || ny < 0 || nx >= l.width || ny >= l.height) continue
      const k = key(nx, ny, l.width)
      if (blocked[k] || dist[k] >= 0) continue
      dist[k] = dist[c] + 1; parent[k] = c; q[t++] = k
    }
  }
  return { dist, parent }
}

/** The two ends of a section's long side, as walkable cells (just past the ends for aisles). */
function portsOf(s: StoreSection, l: StoreLayout, blocked: Uint8Array): [Pt, Pt] {
  const vertical = s.h >= s.w
  const cx = s.x + (s.w - 1) / 2, cy = s.y + (s.h - 1) / 2
  let a: Pt, b: Pt
  if (s.kind === "aisle") {
    a = vertical ? { x: cx, y: s.y - 1 } : { x: s.x - 1, y: cy }
    b = vertical ? { x: cx, y: s.y + s.h } : { x: s.x + s.w, y: cy }
  } else {
    a = vertical ? { x: cx, y: s.y } : { x: s.x, y: cy }
    b = vertical ? { x: cx, y: s.y + s.h - 1 } : { x: s.x + s.w - 1, y: cy }
  }
  return [nearestOpen(a, l, blocked), nearestOpen(b, l, blocked)]
}

const manhattan = (a: Pt, b: Pt) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y)

/** Center of a door's cell, as the walkable cell nearest it. */
export function doorPoint(d: StoreDoor, l: StoreLayout) { return nearestOpen(d, l, blockedGrid(l)) }

/**
 * Plan a walk through `sections` (the ones you need to visit) starting at `entranceId`.
 * Sections are visited once each; the result lists them in walking order with the ends you
 * enter and leave by, and a cell-by-cell path for drawing.
 */
export function planRoute(l: StoreLayout, sections: StoreSection[], entranceId: string | null, fixedOrder = false): Route {
  const blocked = blockedGrid(l)
  const entrance = l.doors.find((d) => d.id === entranceId && d.kind === "entrance") ?? l.doors.find((d) => d.kind === "entrance")
  const checkouts = l.doors.filter((d) => d.kind === "checkout").map((d) => nearestOpen(d, l, blocked))
  const k = sections.length
  if (!k) return { stops: [], path: [], start: entrance ? nearestOpen(entrance, l, blocked) : null, end: null }

  // nodes: 0 = start, then 2 ports per section, then checkouts
  const start = entrance ? nearestOpen(entrance, l, blocked) : null
  const ports = sections.map((s) => portsOf(s, l, blocked))
  const nodes: Pt[] = [start ?? ports[0][0], ...ports.flat(), ...checkouts]
  const P = (i: number, e: number) => 1 + i * 2 + e
  const C0 = 1 + k * 2
  const searches = nodes.map((p) => bfs(p, l, blocked))
  const D = (a: number, b: number) => {
    const d = searches[a].dist[key(nodes[b].x, nodes[b].y, l.width)]
    return d >= 0 ? d : manhattan(nodes[a], nodes[b]) * 3 // walled off: discourage, don't break
  }
  const traverse = (i: number, enter: number, exit: number) => {
    const s = sections[i]
    const len = Math.max(s.w, s.h)
    if (s.kind === "aisle") return len // through, or in and back out
    return enter === exit ? 0 : manhattan(ports[i][0], ports[i][1])
  }
  const startCost = (i: number, e: number) => (start ? D(0, P(i, e)) : 0)
  const endCost = (i: number, e: number) => (checkouts.length ? Math.min(...checkouts.map((_, c) => D(P(i, e), C0 + c))) : 0)

  /** Best total for an order, choosing each section's entry/exit ends. */
  const evaluate = (order: number[], withPlan = false) => {
    // dp[e] = best cost having left the current section by end e;
    // back[j][e] = [entry end, previous section's exit end] that achieved it
    let dp = [Infinity, Infinity]
    const back: [number, number][][] = []
    for (let j = 0; j < order.length; j++) {
      const i = order[j]
      const nd = [Infinity, Infinity]
      const nb: [number, number][] = [[0, -1], [0, -1]]
      for (const pe of j ? [0, 1] : [-1]) for (const a of [0, 1]) for (const e of [0, 1]) {
        const reach = pe < 0 ? startCost(i, a) : dp[pe] + D(P(order[j - 1], pe), P(i, a))
        const c = reach + traverse(i, a, e)
        if (c < nd[e]) { nd[e] = c; nb[e] = [a, pe] }
      }
      dp = nd; back.push(nb)
    }
    const last = order[order.length - 1]
    const totals = [0, 1].map((e) => dp[e] + endCost(last, e))
    const best = totals[0] <= totals[1] ? 0 : 1
    if (!withPlan) return { cost: totals[best], ends: [] as [number, number][] }
    const ends: [number, number][] = new Array(order.length)
    let e = best
    for (let j = order.length - 1; j >= 0; j--) {
      const [a, pe] = back[j][e]
      ends[j] = [a, e]
      e = pe
    }
    return { cost: totals[best], ends }
  }

  if (fixedOrder) {
    const { ends } = evaluate(sections.map((_, i) => i), true)
    return finish(sections.map((_, i) => i), ends)
  }

  // nearest-neighbour start
  const left = new Set(sections.map((_, i) => i))
  const order: number[] = []
  let here = start ? 0 : -1
  while (left.size) {
    let pick = -1, pickEnd = 0, best = Infinity
    for (const i of left) for (const a of [0, 1]) {
      const c = (here < 0 ? 0 : D(here, P(i, a))) + traverse(i, a, a)
      if (c < best) { best = c; pick = i; pickEnd = a }
    }
    order.push(pick); left.delete(pick)
    here = P(pick, sections[pick].kind === "aisle" ? 1 - pickEnd : pickEnd)
  }

  // local improvement: reverse a stretch (2-opt), or move one stop elsewhere
  let cur = order, curCost = evaluate(cur).cost
  for (let pass = 0, improved = true; improved && pass < 8; pass++) {
    improved = false
    for (let i = 0; i < k - 1; i++) for (let j = i + 1; j < k; j++) {
      const cand = [...cur.slice(0, i), ...cur.slice(i, j + 1).reverse(), ...cur.slice(j + 1)]
      const c = evaluate(cand).cost
      if (c < curCost - 1e-9) { cur = cand; curCost = c; improved = true }
    }
    for (let i = 0; i < k; i++) for (let j = 0; j < k; j++) {
      if (i === j) continue
      const cand = [...cur]
      const [m] = cand.splice(i, 1)
      cand.splice(j, 0, m)
      const c = evaluate(cand).cost
      if (c < curCost - 1e-9) { cur = cand; curCost = c; improved = true }
    }
  }

  return finish(cur, evaluate(cur, true).ends)

  function finish(cur: number[], ends: [number, number][]): Route {
    const stops: RouteStop[] = cur.map((i, j) => ({ section: sections[i], enter: ports[i][ends[j][0]], exit: ports[i][ends[j][1]] }))

    // path for drawing: walk between stops along the BFS tree, straight through each section
    const path: Pt[] = []
    const walk = (from: Pt, to: Pt) => {
      const sr = bfs(from, l, blocked)
      const cells: Pt[] = []
      let c = key(to.x, to.y, l.width)
      if (sr.dist[c] < 0) { path.push(from, to); return }
      while (c >= 0) { cells.push({ x: c % l.width, y: (c / l.width) | 0 }); c = sr.parent[c] }
      path.push(...cells.reverse())
    }
    let pos = start
    stops.forEach((s, j) => {
      if (pos) walk(pos, s.enter)
      else path.push(s.enter)
      const sec = sections[cur[j]]
      if (s.enter.x === s.exit.x && s.enter.y === s.exit.y && sec.kind === "aisle") {
        path.push({ x: sec.x + (sec.w - 1) / 2, y: sec.y + (sec.h - 1) / 2 }, s.exit)
      } else path.push(s.exit)
      pos = s.exit
    })
    let end: Pt | null = null
    if (checkouts.length && pos) {
      const from = P(cur[k - 1], ends[k - 1][1])
      let ci = 0
      checkouts.forEach((_, c) => { if (D(from, C0 + c) < D(from, C0 + ci)) ci = c })
      end = checkouts[ci]
      walk(pos, end)
    }
    return { stops, path: simplify(path), start, end }
  }
}

/** The entrance a route starts from: the one asked for, else the first. */
export function entranceFor(l: StoreLayout, entranceId: string | null) {
  return l.doors.find((d) => d.id === entranceId && d.kind === "entrance") ?? l.doors.find((d) => d.kind === "entrance") ?? null
}

/** Whether this entrance has a hand-set walking order. */
export const hasCustomOrder = (l: StoreLayout, entranceId: string | null) => {
  const e = entranceFor(l, entranceId)
  return !!(e && l.routes?.[e.id]?.length)
}

/**
 * The walk through `sections` from an entrance: its hand-set order when there is one
 * (sections it doesn't mention, e.g. newly drawn ones, follow in computed order), else
 * the computed route.
 */
export function walkRoute(l: StoreLayout, sections: StoreSection[], entranceId: string | null): Route {
  const e = entranceFor(l, entranceId)
  const custom = e ? l.routes?.[e.id] : undefined
  if (!custom?.length) return planRoute(l, sections, entranceId)
  const at = new Map(custom.map((id, i) => [id, i]))
  const listed = sections.filter((s) => at.has(s.id)).sort((a, b) => at.get(a.id)! - at.get(b.id)!)
  const rest = sections.filter((s) => !at.has(s.id))
  const restOrdered = rest.length ? planRoute(l, rest, entranceId).stops.map((s) => s.section) : []
  return planRoute(l, [...listed, ...restOrdered], entranceId, true)
}

/** Drop points that sit on a straight line between their neighbours. */
function simplify(p: Pt[]): Pt[] {
  const out: Pt[] = []
  for (const q of p) {
    const n = out.length
    if (n && out[n - 1].x === q.x && out[n - 1].y === q.y) continue
    if (n >= 2) {
      const a = out[n - 2], b = out[n - 1]
      if ((a.x === b.x && b.x === q.x) || (a.y === b.y && b.y === q.y)) { out[n - 1] = q; continue }
    }
    out.push(q)
  }
  return out
}

/**
 * Which section an item belongs to: its own placement if that section still exists, else
 * the first section that claims its category, else null (not on the map).
 */
export function sectionFor(l: StoreLayout, sectionId: string | null | undefined, category: string): StoreSection | null {
  if (sectionId) {
    const s = l.sections.find((x) => x.id === sectionId)
    if (s) return s
  }
  return l.sections.find((x) => x.categories.includes(category)) ?? null
}

export const newId = (p: string) => `${p}-${Math.random().toString(36).slice(2, 9)}`

/** A typical supermarket to start from: produce by the doors, aisles in the middle, fresh stuff round the walls. */
export function templateStore(): StoreLayout {
  const aisle = (n: number, cats: string[], name = `Aisle ${n}`): StoreSection =>
    ({ id: newId("sec"), name, kind: "aisle", x: 11 + (n - 1) * 3, y: 6, w: 2, h: 14, categories: cats })
  return {
    width: 40, height: 28,
    sections: [
      { id: newId("sec"), name: "Produce", kind: "area", x: 1, y: 5, w: 7, h: 10, categories: ["Produce"] },
      { id: newId("sec"), name: "Bakery", kind: "area", x: 1, y: 16, w: 7, h: 5, categories: ["Bakery"] },
      { id: newId("sec"), name: "Meat & seafood", kind: "area", x: 9, y: 1, w: 15, h: 2, categories: ["Meat & Seafood"] },
      { id: newId("sec"), name: "Dairy & eggs", kind: "area", x: 25, y: 1, w: 14, h: 2, categories: ["Dairy & Eggs"] },
      aisle(1, ["Pantry"], "Aisle 1 · Pasta & canned"),
      aisle(2, [], "Aisle 2 · Baking & spices"),
      aisle(3, ["Snacks"], "Aisle 3 · Snacks"),
      aisle(4, ["Beverages"], "Aisle 4 · Drinks"),
      aisle(5, ["Household"], "Aisle 5 · Household"),
      aisle(6, [], "Aisle 6 · Health & beauty"),
      aisle(7, ["Frozen"], "Aisle 7 · Frozen"),
      aisle(8, [], "Aisle 8 · Frozen"),
      { id: newId("sec"), name: "Deli", kind: "area", x: 36, y: 6, w: 3, h: 14, categories: ["Other"] },
    ],
    doors: [
      { id: newId("door"), name: "West entrance", kind: "entrance", x: 3, y: 27 },
      { id: newId("door"), name: "East entrance", kind: "entrance", x: 36, y: 27 },
      { id: newId("door"), name: "Checkout", kind: "checkout", x: 20, y: 24 },
    ],
  }
}
