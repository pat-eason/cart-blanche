import { useMutation, useQueryClient } from "@tanstack/react-query"
import { AnimatePresence, motion, Reorder, useDragControls } from "framer-motion"
import { useEffect, useMemo, useRef, useState, type PointerEvent as RPointerEvent, type KeyboardEvent as RKeyboardEvent } from "react"
import { Icon } from "../components/Icon"
import { Spinner, useConfirm, useToast } from "../components/ui"
import { api, ApiError, type Ingredient, type StoreDoor, type StoreLayout, type StoreSection } from "../lib/api"
import { useIngredients, useStore } from "../lib/hooks"
import { entranceFor, hasCustomOrder, newId, sectionFor, templateStore, walkRoute, type Pt } from "../lib/store"
import { CATEGORIES } from "../lib/util"

const CELL = 20
type Sel = { kind: "section" | "door"; id: string } | null
type Tab = "order" | "ingredients"
type Drag = { mode: "move" | "resize"; target: "section" | "door"; id: string; from: Pt; orig: { x: number; y: number; w: number; h: number } }

export default function StorePage() {
  const storeQ = useStore()
  const ingQ = useIngredients()
  const qc = useQueryClient()
  const toast = useToast()
  const confirm = useConfirm()
  const [layout, setLayoutRaw] = useState<StoreLayout | null>(null)
  const [dirty, setDirty] = useState(false)
  const [sel, setSel] = useState<Sel>(null)
  const [routeFrom, setRouteFrom] = useState<string>("")
  const [tab, setTab] = useState<Tab | null>(null) // drawer contents when nothing is selected
  const [hot, setHot] = useState<string | null>(null) // section highlighted from the order list
  // collapsed: the drawer shrinks to a tab on the edge (selection kept) so it's out of the way while you move things
  const [collapsed, setCollapsedRaw] = useState(() => { try { return localStorage.getItem("cb-store-drawer") === "collapsed" } catch { return false } })
  const setCollapsed = (c: boolean) => { setCollapsedRaw(c); try { localStorage.setItem("cb-store-drawer", c ? "collapsed" : "open") } catch { /* storage unavailable */ } }
  const [dragging, setDragging] = useState(false) // a block is being dragged: fade the drawer

  useEffect(() => { if (storeQ.data && !layout) setLayoutRaw(storeQ.data) }, [storeQ.data, layout])
  const setLayout = (f: (l: StoreLayout) => StoreLayout) => { setLayoutRaw((l) => (l ? f(l) : l)); setDirty(true) }

  // autosave shortly after the last change
  const save = useMutation({
    mutationFn: (l: StoreLayout) => api.saveStore(l),
    onSuccess: (l) => {
      qc.setQueryData(["store"], l)
      setLayoutRaw((cur) => (cur ? { ...cur, updatedAt: l.updatedAt } : cur))
      qc.invalidateQueries({ queryKey: ["ingredients"] }); qc.invalidateQueries({ queryKey: ["grocery"] })
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : "Couldn't save the store"),
  })
  useEffect(() => {
    if (!dirty || !layout) return
    const t = window.setTimeout(() => { setDirty(false); save.mutate(layout) }, 700)
    return () => window.clearTimeout(t)
  }, [dirty, layout]) // eslint-disable-line react-hooks/exhaustive-deps

  const ingredients = ingQ.data ?? []
  const place = useMutation({
    mutationFn: ({ ing, sectionId }: { ing: Ingredient; sectionId: string | null }) => api.setIngredientSection(ing.id, sectionId),
    onMutate: ({ ing, sectionId }) => {
      qc.setQueryData<Ingredient[]>(["ingredients"], (xs) => xs?.map((x) => (x.id === ing.id ? { ...x, sectionId } : x)))
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["grocery"] }),
    onError: (e) => { toast.error(e instanceof ApiError ? e.message : "Couldn't place that"); qc.invalidateQueries({ queryKey: ["ingredients"] }) },
  })

  const entrances = layout?.doors.filter((d) => d.kind === "entrance") ?? []
  useEffect(() => { if (!routeFrom && entrances[0]) setRouteFrom(entrances[0].id) }, [entrances, routeFrom])
  const route = useMemo(() => (layout && routeFrom && layout.sections.length ? walkRoute(layout, layout.sections, routeFrom) : null), [layout, routeFrom])

  if (storeQ.isLoading || !layout) return <Spinner />

  const section = sel?.kind === "section" ? layout.sections.find((s) => s.id === sel.id) : undefined
  const door = sel?.kind === "door" ? layout.doors.find((d) => d.id === sel.id) : undefined
  const placedIn = (id: string) => ingredients.filter((i) => i.sectionId === id)
  const resolvesTo = (i: Ingredient) => sectionFor(layout, i.sectionId, i.category)

  const updateSection = (id: string, patch: Partial<StoreSection>) =>
    setLayout((l) => ({ ...l, sections: l.sections.map((s) => (s.id === id ? clampSection({ ...s, ...patch }, l) : s)) }))
  const updateDoor = (id: string, patch: Partial<StoreDoor>) =>
    setLayout((l) => ({ ...l, doors: l.doors.map((d) => (d.id === id ? clampDoor({ ...d, ...patch }, l) : d)) }))

  const addSection = (kind: StoreSection["kind"]) => {
    const n = layout.sections.filter((s) => s.kind === kind).length + 1
    const s = clampSection({
      id: newId("sec"), kind, categories: [],
      name: kind === "aisle" ? `Aisle ${n}` : "New section",
      ...(kind === "aisle" ? { w: 2, h: 10 } : { w: 6, h: 4 }),
      x: Math.floor(layout.width / 2) - 2, y: Math.floor(layout.height / 2) - 4,
    }, layout)
    setLayout((l) => ({ ...l, sections: [...l.sections, s] }))
    setSel({ kind: "section", id: s.id })
  }
  const addDoor = (kind: StoreDoor["kind"]) => {
    const n = layout.doors.filter((d) => d.kind === kind).length
    const d: StoreDoor = { id: newId("door"), kind, name: kind === "entrance" ? (n ? `Entrance ${n + 1}` : "Entrance") : (n ? `Checkout ${n + 1}` : "Checkout"), x: Math.floor(layout.width / 2), y: layout.height - 1 }
    setLayout((l) => ({ ...l, doors: [...l.doors, d] }))
    setSel({ kind: "door", id: d.id })
  }
  const remove = async () => {
    if (section) {
      const n = placedIn(section.id).length
      if (n && !(await confirm.ask({ title: `Remove ${section.name}?`, message: `${n} ingredient${n === 1 ? " is" : "s are"} placed here. They'll go back to being matched by category.`, confirmLabel: "Remove", danger: true }))) return
      setLayout((l) => ({ ...l, sections: l.sections.filter((s) => s.id !== section.id) }))
    } else if (door) {
      setLayout((l) => ({ ...l, doors: l.doors.filter((d) => d.id !== door.id) }))
      if (routeFrom === door.id) setRouteFrom("")
    }
    setSel(null)
  }
  const useTemplate = async () => {
    if (layout.sections.length && !(await confirm.ask({ title: "Replace your floorplan?", message: "This swaps your current store for the sample layout.", confirmLabel: "Replace", danger: true }))) return
    const t = templateStore()
    setLayout((l) => ({ ...t, updatedAt: l.updatedAt }))
    setSel(null); setRouteFrom("")
  }
  const resize = (w: number, h: number) => setLayout((l) => {
    const n = { ...l, width: Math.max(8, Math.min(80, w || l.width)), height: Math.max(8, Math.min(60, h || l.height)) }
    return { ...n, sections: n.sections.map((s) => clampSection(s, n)), doors: n.doors.map((d) => clampDoor(d, n)) }
  })

  const entrance = entranceFor(layout, routeFrom || null)
  const setOrder = (ids: string[] | null) => entrance && setLayout((l) => {
    const routes = { ...(l.routes ?? {}) }
    if (ids) routes[entrance.id] = ids
    else delete routes[entrance.id]
    return { ...l, routes }
  })
  const openTab = (t: Tab) => {
    setSel(null)
    setCollapsed(false)
    setTab((cur) => (cur === t ? null : t))
    if (t === "order" && !routeFrom && entrances[0]) setRouteFrom(entrances[0].id)
  }
  const drawerOpen = !!(section || door || tab)
  const drawerTitle = section?.name ?? door?.name ?? (tab === "order" ? "Walking order" : "Ingredients")
  const stopIds = route?.stops.map((st) => st.section.id) ?? []
  /** Put a section at stop `to` (0-based) in this entrance's walk; saves a custom order. */
  const moveStop = (id: string, to: number) => {
    const ids = stopIds.filter((x) => x !== id)
    ids.splice(Math.max(0, Math.min(ids.length, to)), 0, id)
    setOrder(ids)
  }

  const status = save.isPending ? "Saving…" : dirty ? "Unsaved changes" : layout.updatedAt ? "All changes saved" : "Not saved yet"
  const order = new Map(route?.stops.map((s, i) => [s.section.id, i + 1]) ?? [])

  return (
    <div>
      {toast.node}{confirm.node}
      <div className="page-head">
        <div>
          <div className="eyebrow">Your store</div>
          <h1>Store layout</h1>
          <p className="muted">Draw your grocery store, then put ingredients where you find them. Your list follows the route you'll walk.</p>
        </div>
        <span className="small muted" aria-live="polite">{status}</span>
      </div>

      <div className="sheet store-tools">
        <div className="row wrap" style={{ gap: 8 }}>
          <button className="btn small" onClick={() => addSection("aisle")}><Icon name="plus" size={14} />Aisle</button>
          <button className="btn small" onClick={() => addSection("area")}><Icon name="plus" size={14} />Section</button>
          <button className="btn small" onClick={() => addDoor("entrance")}><Icon name="plus" size={14} />Entrance</button>
          <button className="btn small" onClick={() => addDoor("checkout")}><Icon name="plus" size={14} />Checkout</button>
          <button className="btn small ghost" onClick={useTemplate}><Icon name="sparkle" size={14} />{layout.sections.length ? "Start over from sample" : "Start from a sample store"}</button>
        </div>
        <div className="row wrap" style={{ gap: 8 }}>
          <button className={`btn small ${tab === "order" && !sel ? "forest" : ""}`} aria-pressed={tab === "order" && !sel} onClick={() => openTab("order")}><Icon name="shuffle" size={14} />Walking order</button>
          <button className={`btn small ${tab === "ingredients" && !sel ? "forest" : ""}`} aria-pressed={tab === "ingredients" && !sel} onClick={() => openTab("ingredients")}><Icon name="leaf" size={14} />Ingredients</button>
        </div>
        <div className="row wrap" style={{ gap: 8 }}>
          <label className="row small" style={{ gap: 6 }}>Size
            <input className="input num" style={{ width: 64 }} type="number" min={8} max={80} value={layout.width} onChange={(e) => resize(+e.target.value, layout.height)} aria-label="Store width" />
            ×
            <input className="input num" style={{ width: 64 }} type="number" min={8} max={60} value={layout.height} onChange={(e) => resize(layout.width, +e.target.value)} aria-label="Store depth" />
          </label>
          {entrances.length > 0 && (
            <label className="row small" style={{ gap: 6 }}>Route from
              <select className="sel-sm" value={routeFrom} onChange={(e) => setRouteFrom(e.target.value)}>
                <option value="">— hide —</option>
                {entrances.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
              </select>
            </label>
          )}
        </div>
      </div>

      <div className="sheet store-canvas-wrap">
        <Canvas layout={layout} sel={sel} setSel={setSel} order={order} routePath={route?.path ?? []} hot={hot}
          counts={(id) => ingredients.filter((i) => resolvesTo(i)?.id === id).length}
          onMoveSection={updateSection} onMoveDoor={updateDoor} onDelete={remove} onDragging={setDragging} />
        {!layout.sections.length && (
          <div className="store-empty">
            <div className="hand" style={{ fontSize: "1.6rem", color: "var(--forest)" }}>An empty store</div>
            <div className="muted small">Add aisles and sections, or start from the sample and move things to match yours.</div>
          </div>
        )}
        <div className="small muted store-hint">Drag to move · corner handle to resize · arrow keys nudge (Shift resizes) · Delete removes · scroll or pinch to zoom · drag empty floor (or Shift + scroll) to pan</div>
      </div>

      {/* the drawer floats over the page so opening it never resizes the floorplan */}
      <AnimatePresence>
        {drawerOpen && collapsed && (
          <motion.button key="tab" type="button" className="store-drawer-tab" onClick={() => setCollapsed(false)} aria-label={`Open panel: ${drawerTitle}`}
            initial={{ x: 24, opacity: 0 }} animate={{ x: 0, opacity: dragging ? 0.35 : 1 }} exit={{ x: 24, opacity: 0 }} transition={{ type: "spring", stiffness: 420, damping: 36 }}>
            <Icon name="left" size={16} /><span>{drawerTitle}</span>
          </motion.button>
        )}
        {drawerOpen && !collapsed && (
          <motion.aside key="drawer" className={`sheet store-drawer ${dragging ? "ghosted" : ""}`} aria-label="Store details"
            initial={{ x: 32, opacity: 0 }} animate={{ x: 0, opacity: dragging ? 0.25 : 1 }} exit={{ x: 32, opacity: 0 }} transition={{ type: "spring", stiffness: 420, damping: 36 }}>
            {section ? (
              <SectionPanel key={section.id} section={section} ingredients={ingredients} placed={placedIn(section.id)} stop={order.get(section.id)}
                stops={stopIds.map((id) => layout.sections.find((x) => x.id === id)?.name ?? "")} entranceName={entrance?.name ?? null}
                custom={hasCustomOrder(layout, entrance?.id ?? null)} onMoveStop={(to) => moveStop(section.id, to)}
                onShowOrder={() => { setSel(null); setTab("order") }}
                onChange={(p) => updateSection(section.id, p)} onPlace={(ing, id) => place.mutate({ ing, sectionId: id })} onRemove={remove} onClose={() => setSel(null)} onCollapse={() => setCollapsed(true)} />
            ) : door ? (
              <DoorPanel key={door.id} door={door} onChange={(p) => updateDoor(door.id, p)} onRemove={remove} onClose={() => setSel(null)} onCollapse={() => setCollapsed(true)} />
            ) : (
              <div className="stack">
                <div className="row spread">
                  <div className="seg" role="tablist" aria-label="Drawer">
                    <button role="tab" aria-selected={tab === "order"} className={tab === "order" ? "on" : ""} onClick={() => setTab("order")}>Walking order</button>
                    <button role="tab" aria-selected={tab === "ingredients"} className={tab === "ingredients" ? "on" : ""} onClick={() => setTab("ingredients")}>Ingredients</button>
                  </div>
                  <div className="row" style={{ gap: 2 }}>
                    <button className="btn ghost small icon" onClick={() => setCollapsed(true)} aria-label="Collapse panel" title="Collapse — keeps your selection"><Icon name="right" size={16} /></button>
                    <button className="btn ghost small icon" onClick={() => setTab(null)} aria-label="Close"><Icon name="x" size={16} /></button>
                  </div>
                </div>
                {tab === "order" ? (
                  <OrderPanel layout={layout} entranceId={entrance?.id ?? null} onEntrance={setRouteFrom} stops={route?.stops.map((st) => st.section) ?? []}
                    custom={hasCustomOrder(layout, entrance?.id ?? null)} onOrder={setOrder} onHot={setHot} />
                ) : (
                  <Palette layout={layout} ingredients={ingredients} resolvesTo={resolvesTo} onPlace={(ing, id) => place.mutate({ ing, sectionId: id })} />
                )}
              </div>
            )}
          </motion.aside>
        )}
      </AnimatePresence>
    </div>
  )
}

function clampSection(s: StoreSection, l: StoreLayout): StoreSection {
  const w = Math.max(1, Math.min(l.width, Math.round(s.w))), h = Math.max(1, Math.min(l.height, Math.round(s.h)))
  return { ...s, w, h, x: Math.max(0, Math.min(l.width - w, Math.round(s.x))), y: Math.max(0, Math.min(l.height - h, Math.round(s.y))) }
}
function clampDoor(d: StoreDoor, l: StoreLayout): StoreDoor {
  return { ...d, x: Math.max(0, Math.min(l.width - 1, Math.round(d.x))), y: Math.max(0, Math.min(l.height - 1, Math.round(d.y))) }
}

function Canvas({ layout, sel, setSel, order, routePath, hot, counts, onMoveSection, onMoveDoor, onDelete, onDragging }: {
  layout: StoreLayout; sel: Sel; setSel: (s: Sel) => void; order: Map<string, number>; routePath: Pt[]; hot: string | null
  counts: (id: string) => number
  onMoveSection: (id: string, p: Partial<StoreSection>) => void; onMoveDoor: (id: string, p: Partial<StoreDoor>) => void
  onDelete: () => void; onDragging: (on: boolean) => void
}) {
  const svg = useRef<SVGSVGElement>(null)
  const drag = useRef<Drag | null>(null)
  const W = layout.width * CELL, H = layout.height * CELL

  // ---- zoom & pan: the visible window onto the floor, in floor units (same aspect as the floor) ----
  // Buttons, keys and the scroll wheel set a target the view glides to; dragging and pinching
  // move it directly (they're already continuous).
  type View = { x: number; y: number; w: number }
  const MAX_ZOOM = 6
  const clampView = (v: View): View => {
    const w = Math.max(W / MAX_ZOOM, Math.min(W, v.w)), h = (w * H) / W
    return { w, x: Math.max(0, Math.min(W - w, v.x)), y: Math.max(0, Math.min(H - h, v.y)) }
  }
  const [view, setView] = useState<View>({ x: 0, y: 0, w: W })
  const cur = useRef(view) // on screen now
  const target = useRef(view) // where it's gliding to
  const raf = useRef(0)
  const show = (v: View) => { cur.current = v; setView(v) }
  const stopGlide = () => { cancelAnimationFrame(raf.current); raf.current = 0 }
  useEffect(() => stopGlide, [])
  /** Move the view immediately. */
  const jump = (v: View) => { stopGlide(); target.current = clampView(v); show(target.current) }
  /** Glide to a view. Zoom eases in log space (in and out feel alike), and x/y follow the zoom so the anchor point holds still. */
  const glideTo = (v: View) => {
    target.current = clampView(v)
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return jump(target.current)
    if (raf.current) return
    let last = performance.now()
    const step = (now: number) => {
      const t = target.current, c = cur.current
      const a = 1 - Math.exp(-Math.max(1, now - last) / 85)
      last = now
      const w = Math.exp(Math.log(c.w) + (Math.log(t.w) - Math.log(c.w)) * a)
      const k = Math.abs(t.w - c.w) > 1e-6 ? (w - c.w) / (t.w - c.w) : a
      const next = { w, x: c.x + (t.x - c.x) * k, y: c.y + (t.y - c.y) * k }
      if (Math.abs(t.w - next.w) < 0.05 && Math.abs(t.x - next.x) < 0.05 && Math.abs(t.y - next.y) < 0.05) { raf.current = 0; show(t); return }
      show(next)
      raf.current = requestAnimationFrame(step)
    }
    raf.current = requestAnimationFrame(step)
  }
  useEffect(() => { jump({ x: 0, y: 0, w: W }) }, [W, H]) // eslint-disable-line react-hooks/exhaustive-deps -- store resized: show all of it
  const zoom = W / view.w
  const fit = () => glideTo({ x: 0, y: 0, w: W })

  /** Floor point under a screen point, if `v` were the view (the svg letterboxes to keep the floor's shape). */
  const floorAtView = (at: { clientX: number; clientY: number }, v: View) => {
    const r = svg.current!.getBoundingClientRect(), vh = (v.w * H) / W
    const sc = Math.min(r.width / v.w, r.height / vh)
    return { x: v.x + (at.clientX - r.left - (r.width - v.w * sc) / 2) / sc, y: v.y + (at.clientY - r.top - (r.height - vh * sc) / 2) / sc }
  }
  /** `v` zoomed by `factor`, keeping the floor point under `at` (default: the middle) in place. */
  const zoomFrom = (v: View, factor: number, at?: { clientX: number; clientY: number }): View => {
    const p = at ? floorAtView(at, v) : { x: v.x + v.w / 2, y: v.y + (v.w * H) / W / 2 }
    const w = Math.max(W / MAX_ZOOM, Math.min(W, v.w / factor)), k = w / v.w
    return { w, x: p.x - (p.x - v.x) * k, y: p.y - (p.y - v.y) * k }
  }
  /** Glide-zoom from wherever the view is heading, so quick repeats add up. */
  const zoomBy = (factor: number, at?: { clientX: number; clientY: number }) => glideTo(zoomFrom(target.current, factor, at))

  // scroll wheel zooms toward the cursor (trackpad pinch arrives as ctrl+wheel); Shift + scroll pans.
  // Scrolling out when the whole store is already showing scrolls the page instead.
  useEffect(() => {
    const el = svg.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      const px = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1
      if (e.shiftKey && !e.ctrlKey) {
        if (target.current.w >= W - 0.5) return
        e.preventDefault()
        const k = target.current.w / el.getBoundingClientRect().width
        jump({ ...target.current, x: target.current.x + (e.deltaX || e.deltaY) * px * k, y: target.current.y + (e.deltaX ? e.deltaY * px * k : 0) })
        return
      }
      const d = Math.max(-60, Math.min(60, e.deltaY * px))
      if (d > 0 && target.current.w >= W - 0.5 && !e.ctrlKey) return // fully out: let the page scroll
      e.preventDefault()
      zoomBy(Math.exp(-d * (e.ctrlKey ? 0.012 : 0.0025)), e)
    }
    el.addEventListener("wheel", onWheel, { passive: false })
    return () => el.removeEventListener("wheel", onWheel)
  }) // re-bind each render so the handler sees the current size

  // drag on empty floor pans; two fingers pinch-zoom
  const pointers = useRef(new Map<number, { x: number; y: number }>())
  const pan = useRef<{ x: number; y: number; view: View } | null>(null)
  const pinch = useRef<{ dist: number; mid: { clientX: number; clientY: number }; view: View } | null>(null)
  const capture = (id: number) => { try { svg.current!.setPointerCapture(id) } catch { /* pointer already gone */ } }
  const floorDown = (e: RPointerEvent) => {
    setSel(null)
    capture(e.pointerId)
    stopGlide()
    target.current = cur.current
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
    const ps = [...pointers.current.values()]
    if (ps.length === 2) {
      pan.current = null
      pinch.current = { dist: Math.hypot(ps[0].x - ps[1].x, ps[0].y - ps[1].y) || 1, mid: { clientX: (ps[0].x + ps[1].x) / 2, clientY: (ps[0].y + ps[1].y) / 2 }, view: cur.current }
    } else pan.current = { x: e.clientX, y: e.clientY, view: cur.current }
  }
  const floorMove = (e: RPointerEvent) => {
    if (!pointers.current.has(e.pointerId)) return false
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
    const ps = [...pointers.current.values()]
    if (pinch.current && ps.length >= 2) {
      const d = Math.hypot(ps[0].x - ps[1].x, ps[0].y - ps[1].y)
      jump(zoomFrom(pinch.current.view, d / pinch.current.dist, pinch.current.mid))
    } else if (pan.current) {
      const v0 = pan.current.view
      const r = svg.current!.getBoundingClientRect()
      const k = Math.max(v0.w / r.width, ((v0.w * H) / W) / r.height) // floor units per pixel
      jump({ ...v0, x: v0.x - (e.clientX - pan.current.x) * k, y: v0.y - (e.clientY - pan.current.y) * k })
    }
    return true
  }
  const floorUp = (e: RPointerEvent) => {
    pointers.current.delete(e.pointerId)
    if (pointers.current.size < 2) pinch.current = null
    if (!pointers.current.size) pan.current = null
  }

  const cellAt = (e: { clientX: number; clientY: number }): Pt => {
    const m = svg.current!.getScreenCTM()!.inverse()
    const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(m)
    return { x: p.x / CELL, y: p.y / CELL }
  }
  const begin = (e: RPointerEvent, d: Omit<Drag, "from">) => {
    e.stopPropagation()
    capture(e.pointerId)
    drag.current = { ...d, from: cellAt(e) }
    onDragging(true)
    setSel({ kind: d.target, id: d.id })
  }
  const move = (e: RPointerEvent) => {
    if (floorMove(e)) return
    const d = drag.current
    if (!d) return
    const p = cellAt(e)
    const dx = Math.round(p.x - d.from.x), dy = Math.round(p.y - d.from.y)
    if (d.target === "door") onMoveDoor(d.id, { x: d.orig.x + dx, y: d.orig.y + dy })
    else if (d.mode === "move") onMoveSection(d.id, { x: d.orig.x + dx, y: d.orig.y + dy })
    else onMoveSection(d.id, { w: Math.max(1, d.orig.w + dx), h: Math.max(1, d.orig.h + dy) })
  }
  const end = (e: RPointerEvent) => { if (drag.current) onDragging(false); drag.current = null; floorUp(e) }

  const onKey = (e: RKeyboardEvent) => {
    if (e.key === "+" || e.key === "=") { e.preventDefault(); zoomBy(1.25); return }
    if (e.key === "-" || e.key === "_") { e.preventDefault(); zoomBy(1 / 1.25); return }
    if (e.key === "0") { e.preventDefault(); fit(); return }
    if (!sel) return
    const step: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }
    if (step[e.key]) {
      e.preventDefault()
      const [dx, dy] = step[e.key]
      if (sel.kind === "door") {
        const d = layout.doors.find((x) => x.id === sel.id)
        if (d) onMoveDoor(d.id, { x: d.x + dx, y: d.y + dy })
      } else {
        const s = layout.sections.find((x) => x.id === sel.id)
        if (s) onMoveSection(s.id, e.shiftKey ? { w: Math.max(1, s.w + dx), h: Math.max(1, s.h + dy) } : { x: s.x + dx, y: s.y + dy })
      }
    } else if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); onDelete() }
    else if (e.key === "Escape") setSel(null)
  }

  const pathD = routePath.map((p, i) => `${i ? "L" : "M"}${(p.x + 0.5) * CELL},${(p.y + 0.5) * CELL}`).join(" ")

  return (
    <div className="zoom-stage">
    <svg ref={svg} className={`store-canvas ${zoom > 1.01 ? "zoomed" : ""}`} viewBox={`${view.x} ${view.y} ${view.w} ${(view.w * H) / W}`}
      tabIndex={0} role="application" aria-label="Store floorplan editor"
      onPointerMove={move} onPointerUp={end} onPointerCancel={end} onPointerDown={floorDown} onKeyDown={onKey}>
      <defs>
        <pattern id="store-grid" width={CELL} height={CELL} patternUnits="userSpaceOnUse">
          <path d={`M${CELL} 0H0V${CELL}`} fill="none" stroke="rgba(29,74,53,.09)" strokeWidth="1" />
        </pattern>
        <marker id="route-arrow" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse">
          <path d="M0 0L10 5L0 10z" fill="var(--tomato)" />
        </marker>
      </defs>
      <rect width={W} height={H} fill="#fbf8f0" />
      <rect width={W} height={H} fill="url(#store-grid)" />
      <rect x={1} y={1} width={W - 2} height={H - 2} fill="none" stroke="var(--forest)" strokeWidth="2" rx="6" />

      {layout.sections.map((s) => {
        const on = sel?.kind === "section" && sel.id === s.id
        const vertical = s.h > s.w * 1.4
        const cx = (s.x + s.w / 2) * CELL, cy = (s.y + s.h / 2) * CELL
        const n = counts(s.id)
        return (
          <g key={s.id} className={`sec ${s.kind} ${on ? "on" : ""} ${hot === s.id ? "hot" : ""}`} data-section={s.id}
            onPointerDown={(e) => begin(e, { mode: "move", target: "section", id: s.id, orig: s })}>
            <rect x={s.x * CELL + 1.5} y={s.y * CELL + 1.5} width={s.w * CELL - 3} height={s.h * CELL - 3} rx={s.kind === "aisle" ? 4 : 8} />
            <g transform={vertical ? `rotate(-90 ${cx} ${cy})` : undefined} pointerEvents="none">
              <text x={cx} y={cy - (n ? 4 : 0)} textAnchor="middle" dominantBaseline="middle" className="sec-name">{s.name}</text>
              {n > 0 && <text x={cx} y={cy + 10} textAnchor="middle" dominantBaseline="middle" className="sec-count">{n} item{n === 1 ? "" : "s"}</text>}
            </g>
            {on && (
              <rect className="handle" x={(s.x + s.w) * CELL - 11} y={(s.y + s.h) * CELL - 11} width={12} height={12} rx={3}
                onPointerDown={(e) => begin(e, { mode: "resize", target: "section", id: s.id, orig: s })} />
            )}
          </g>
        )
      })}

      {pathD && <path d={pathD} className="route" markerEnd="url(#route-arrow)" pointerEvents="none" />}

      {layout.sections.map((s) => {
        const stop = order.get(s.id)
        if (!stop) return null
        return (
          <g key={s.id} pointerEvents="none" className="stop">
            <circle cx={s.x * CELL + 11} cy={s.y * CELL + 11} r={9} />
            <text x={s.x * CELL + 11} y={s.y * CELL + 11.5} textAnchor="middle" dominantBaseline="middle">{stop}</text>
          </g>
        )
      })}

      {layout.doors.map((d) => {
        const on = sel?.kind === "door" && sel.id === d.id
        const cx = (d.x + 0.5) * CELL, cy = (d.y + 0.5) * CELL
        return (
          <g key={d.id} className={`door ${d.kind} ${on ? "on" : ""}`} onPointerDown={(e) => begin(e, { mode: "move", target: "door", id: d.id, orig: { x: d.x, y: d.y, w: 1, h: 1 } })}>
            <circle cx={cx} cy={cy} r={12} />
            <text x={cx} y={cy + 0.5} textAnchor="middle" dominantBaseline="middle">{d.kind === "entrance" ? "IN" : "$"}</text>
            <text x={cx} y={d.y > layout.height / 2 ? cy - 19 : cy + 22} textAnchor="middle" className="door-name">{d.name}</text>
          </g>
        )
      })}
    </svg>
    <div className="zoom-ctl" role="group" aria-label="Zoom">
      <button type="button" onClick={() => zoomBy(1 / 1.25)} disabled={zoom <= 1.001} aria-label="Zoom out"><Icon name="minus" size={15} /></button>
      <button type="button" className="pct" onClick={fit} title="Show the whole store (0)" aria-label="Fit the whole store">{Math.round(zoom * 100)}%</button>
      <button type="button" onClick={() => zoomBy(1.25)} disabled={zoom >= MAX_ZOOM - 0.01} aria-label="Zoom in"><Icon name="plus" size={15} /></button>
    </div>
    </div>
  )
}

function SectionPanel({ section, ingredients, placed, stop, stops, entranceName, custom, onMoveStop, onShowOrder, onChange, onPlace, onRemove, onClose, onCollapse }: {
  section: StoreSection; ingredients: Ingredient[]; placed: Ingredient[]; stop?: number
  stops: string[]; entranceName: string | null; custom: boolean; onMoveStop: (to: number) => void; onShowOrder: () => void; onCollapse: () => void
  onChange: (p: Partial<StoreSection>) => void; onPlace: (i: Ingredient, id: string | null) => void; onRemove: () => void; onClose: () => void
}) {
  const [name, setName] = useState(section.name)
  const others = ingredients.filter((i) => i.sectionId !== section.id)
  const toggleCat = (c: string) => onChange({ categories: section.categories.includes(c) ? section.categories.filter((x) => x !== c) : [...section.categories, c] })
  return (
    <div className="stack">
      <div className="row spread">
        <div className="eyebrow">{section.kind === "aisle" ? "Aisle" : "Section"}{stop ? ` · stop ${stop}` : ""}</div>
        <div className="row" style={{ gap: 2 }}>
          <button className="btn ghost small icon" onClick={onCollapse} aria-label="Collapse panel" title="Collapse — keeps your selection"><Icon name="right" size={16} /></button>
          <button className="btn ghost small icon" onClick={onClose} aria-label="Close"><Icon name="x" size={16} /></button>
        </div>
      </div>
      <div className="field"><label htmlFor="sec-name">Name</label>
        <input id="sec-name" className="input" value={name} onChange={(e) => setName(e.target.value)} onBlur={() => name.trim() && name !== section.name && onChange({ name: name.trim() })}
          onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()} />
      </div>

      <div className="field">
        <label htmlFor="sec-stop">{entranceName ? `Stop in the walk from ${entranceName}` : "Stop in the walk"}</label>
        {stop && entranceName ? (
          <>
            <div className="row" style={{ gap: 6 }}>
              <button className="btn small icon" onClick={() => onMoveStop(stop - 2)} disabled={stop === 1} aria-label="Visit earlier"><Icon name="up" size={15} /></button>
              <select id="sec-stop" className="input grow" value={stop} onChange={(e) => onMoveStop(+e.target.value - 1)}>
                {stops.map((name, i) => <option key={i} value={i + 1}>{`Stop ${i + 1} of ${stops.length}`}{i + 1 === stop ? "" : ` · now ${name}`}</option>)}
              </select>
              <button className="btn small icon" onClick={() => onMoveStop(stop)} disabled={stop === stops.length} aria-label="Visit later"><Icon name="down" size={15} /></button>
            </div>
            <div className="small muted">
              {custom ? "You've set this entrance's order yourself. " : "Worked out from the map; changing it saves your own order for this entrance. "}
              <button type="button" className="linkish" onClick={onShowOrder}>See the whole order</button>
            </div>
          </>
        ) : <div className="small muted">Add an entrance to the map to set the walking order.</div>}
      </div>

      <div className="row wrap" style={{ gap: 8 }}>
        <div className="seg" role="group" aria-label="Kind">
          <button className={section.kind === "aisle" ? "on" : ""} onClick={() => onChange({ kind: "aisle" })}>Aisle</button>
          <button className={section.kind === "area" ? "on" : ""} onClick={() => onChange({ kind: "area" })}>Open area</button>
        </div>
        <button className="btn small ghost" onClick={() => onChange({ w: section.h, h: section.w })} title="Swap width and depth"><Icon name="undo" size={14} />Rotate</button>
      </div>
      <div className="small muted">{section.kind === "aisle" ? "Shelving you walk end to end — the route goes around it, not through it." : "Open floor, a counter or a wall run — the route can walk through it."}</div>

      <div className="field">
        <label>Catches these categories</label>
        <div className="row wrap" style={{ gap: 5 }}>
          {CATEGORIES.map((c) => <button key={c} type="button" className={`chip ${section.categories.includes(c) ? "on" : "off"}`} onClick={() => toggleCat(c)}>{c}</button>)}
        </div>
        <div className="small muted">Anything in these categories lands here unless you've placed it somewhere else.</div>
      </div>

      <div className="field">
        <label>Placed here ({placed.length})</label>
        {placed.length ? (
          <div className="row wrap" style={{ gap: 5 }}>
            {placed.map((i) => <span key={i.id} className="chip">{i.name}<button type="button" className="x" aria-label={`Unplace ${i.name}`} onClick={() => onPlace(i, null)}>×</button></span>)}
          </div>
        ) : <div className="small muted">Nothing yet. Pick one below, or close this panel and drag ingredients onto the map.</div>}
        <select className="input" value="" onChange={(e) => { const i = ingredients.find((x) => x.id === e.target.value); if (i) onPlace(i, section.id) }} aria-label="Place an ingredient here">
          <option value="">＋ Place an ingredient here…</option>
          {others.map((i) => <option key={i.id} value={i.id}>{i.name}</option>)}
        </select>
      </div>
      <button className="btn small danger" style={{ alignSelf: "flex-start" }} onClick={onRemove}><Icon name="trash" size={14} />Remove {section.kind === "aisle" ? "aisle" : "section"}</button>
    </div>
  )
}

function DoorPanel({ door, onChange, onRemove, onClose, onCollapse }: { door: StoreDoor; onChange: (p: Partial<StoreDoor>) => void; onRemove: () => void; onClose: () => void; onCollapse: () => void }) {
  const [name, setName] = useState(door.name)
  return (
    <div className="stack">
      <div className="row spread">
        <div className="eyebrow">{door.kind === "entrance" ? "Entrance" : "Checkout"}</div>
        <div className="row" style={{ gap: 2 }}>
          <button className="btn ghost small icon" onClick={onCollapse} aria-label="Collapse panel" title="Collapse — keeps your selection"><Icon name="right" size={16} /></button>
          <button className="btn ghost small icon" onClick={onClose} aria-label="Close"><Icon name="x" size={16} /></button>
        </div>
      </div>
      <div className="field"><label htmlFor="door-name">Name</label>
        <input id="door-name" className="input" value={name} onChange={(e) => setName(e.target.value)} onBlur={() => name.trim() && name !== door.name && onChange({ name: name.trim() })}
          onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()} />
      </div>
      <div className="seg" role="group" aria-label="Kind" style={{ alignSelf: "flex-start" }}>
        <button className={door.kind === "entrance" ? "on" : ""} onClick={() => onChange({ kind: "entrance" })}>Entrance</button>
        <button className={door.kind === "checkout" ? "on" : ""} onClick={() => onChange({ kind: "checkout" })}>Checkout</button>
      </div>
      <div className="small muted">{door.kind === "entrance" ? "On the shopping list you pick which entrance you came in by, and the list is ordered from there." : "Routes finish at the nearest checkout."}</div>
      <button className="btn small danger" style={{ alignSelf: "flex-start" }} onClick={onRemove}><Icon name="trash" size={14} />Remove</button>
    </div>
  )
}

/** Ingredient chips you drag onto the map. */
function Palette({ layout, ingredients, resolvesTo, onPlace }: {
  layout: StoreLayout; ingredients: Ingredient[]; resolvesTo: (i: Ingredient) => StoreSection | null; onPlace: (i: Ingredient, id: string | null) => void
}) {
  const [filter, setFilter] = useState<"unplaced" | "all">("unplaced")
  const [search, setSearch] = useState("")
  const [ghost, setGhost] = useState<{ ing: Ingredient; x: number; y: number; over: string | null } | null>(null)
  const placedOk = (i: Ingredient) => !!i.sectionId && layout.sections.some((s) => s.id === i.sectionId)
  const list = ingredients
    .filter((i) => (filter === "all" ? true : !placedOk(i)))
    .filter((i) => i.name.toLowerCase().includes(search.toLowerCase()))

  const overSection = (x: number, y: number) =>
    (document.elementFromPoint(x, y)?.closest("[data-section]") as HTMLElement | null)?.dataset.section ?? null

  useEffect(() => {
    document.querySelectorAll(".sec.drop").forEach((n) => n.classList.remove("drop"))
    if (ghost?.over) document.querySelector(`[data-section="${ghost.over}"]`)?.classList.add("drop")
  }, [ghost?.over])

  const start = (e: RPointerEvent<HTMLButtonElement>, ing: Ingredient) => {
    if (e.button !== 0) return
    e.preventDefault()
    const el = e.currentTarget
    el.setPointerCapture(e.pointerId)
    setGhost({ ing, x: e.clientX, y: e.clientY, over: null })
  }
  const move = (e: RPointerEvent) => ghost && setGhost({ ...ghost, x: e.clientX, y: e.clientY, over: overSection(e.clientX, e.clientY) })
  const drop = (e: RPointerEvent) => {
    if (!ghost) return
    const id = overSection(e.clientX, e.clientY)
    if (id) onPlace(ghost.ing, id)
    setGhost(null)
  }

  return (
    <div className="stack">
      <div className="small muted">Drag an ingredient onto an aisle or section to put it there. Click a block on the map to edit it.</div>
      <div className="row wrap" style={{ gap: 8 }}>
        <div className="seg" role="group" aria-label="Show">
          <button className={filter === "unplaced" ? "on" : ""} onClick={() => setFilter("unplaced")}>Not placed</button>
          <button className={filter === "all" ? "on" : ""} onClick={() => setFilter("all")}>All</button>
        </div>
        <input className="input grow" style={{ minHeight: 34, padding: "0.3rem 0.7rem" }} placeholder="Search…" value={search} onChange={(e) => setSearch(e.target.value)} />
      </div>
      {!layout.sections.length ? <div className="small muted">Add a section first.</div> : list.length === 0 ? (
        <div className="small muted">{filter === "unplaced" ? "Everything has a spot. 🎉" : "No ingredients match."}</div>
      ) : (
        <div className="palette">
          {list.map((i) => {
            const at = resolvesTo(i)
            const explicit = placedOk(i)
            return (
              <button key={i.id} type="button" className={`ing-chip ${ghost?.ing.id === i.id ? "lifting" : ""}`}
                onPointerDown={(e) => start(e, i)} onPointerMove={move} onPointerUp={drop} onPointerCancel={() => setGhost(null)}
                title={at ? `${explicit ? "Placed in" : "By category →"} ${at.name}` : "Not on the map yet"}>
                <span>{i.name}</span>
                <span className={`where ${explicit ? "set" : at ? "cat" : "none"}`}>{at ? at.name.replace(/ ·.*/, "") : "?"}</span>
              </button>
            )
          })}
        </div>
      )}
      {list.some((i) => !resolvesTo(i)) && <div className="small muted"><b>?</b> = not on the map — it'll be listed at the end of the trip.</div>}
      {ghost && <div className="drag-ghost" style={{ left: ghost.x, top: ghost.y }}>{ghost.ing.name}{ghost.over ? " ✓" : ""}</div>}
      {layout.sections.length > 0 && (
        <div className="small muted">Grey tags are where an ingredient lands by its category; green ones you've placed yourself.</div>
      )}
    </div>
  )
}

/** The stops in walking order from one entrance; drag (or use the arrows) to set your own. */
function OrderPanel({ layout, entranceId, onEntrance, stops, custom, onOrder, onHot }: {
  layout: StoreLayout; entranceId: string | null; onEntrance: (id: string) => void; stops: StoreSection[]
  custom: boolean; onOrder: (ids: string[] | null) => void; onHot: (id: string | null) => void
}) {
  const entrances = layout.doors.filter((d) => d.kind === "entrance")
  const ids = stops.map((s) => s.id)
  const [items, setItems] = useState(ids)
  const itemsRef = useRef(items) // latest order, for the drag-end handler
  itemsRef.current = items
  const key = ids.join(",")
  useEffect(() => { setItems(ids) }, [key]) // eslint-disable-line react-hooks/exhaustive-deps
  const byId = new Map(stops.map((s) => [s.id, s]))
  const commit = (next: string[]) => { if (next.join(",") !== key) onOrder(next) }
  const move = (i: number, d: number) => {
    const j = i + d
    if (j < 0 || j >= items.length) return
    const next = [...items];[next[i], next[j]] = [next[j], next[i]]
    setItems(next); commit(next)
  }

  if (!entrances.length) return <div className="small muted">Add an entrance first — the walking order starts from where you come in.</div>
  if (!stops.length) return <div className="small muted">Add some aisles or sections to the map first.</div>
  return (
    <div className="stack">
      {entrances.length > 1 && (
        <div className="row wrap" style={{ gap: 6 }} role="group" aria-label="Entrance">
          <span className="small muted">From</span>
          {entrances.map((d) => <button key={d.id} className={`chip ${d.id === entranceId ? "on" : "off"}`} aria-pressed={d.id === entranceId} onClick={() => onEntrance(d.id)}>{d.name}</button>)}
        </div>
      )}
      <div className="small muted">
        {custom
          ? "Your own order. Your shopping list follows it; anything you add to the map later goes at the end until you move it."
          : "Worked out from the map: around the shelving, ending at a checkout. Drag a stop to set your own order."}
        {entrances.length > 1 && " Each entrance has its own order."}
      </div>
      <Reorder.Group axis="y" values={items} onReorder={setItems} className="order-list" as="ol">
        {items.map((id, i) => {
          const s = byId.get(id)
          return s ? <OrderRow key={id} id={id} n={i + 1} section={s} last={i === items.length - 1}
            onUp={() => move(i, -1)} onDown={() => move(i, 1)} onDrop={() => commit(itemsRef.current)} onHot={onHot} /> : null
        })}
      </Reorder.Group>
      {custom && <button className="btn small ghost" style={{ alignSelf: "flex-start" }} onClick={() => onOrder(null)}><Icon name="undo" size={14} />Go back to the automatic order</button>}
    </div>
  )
}

function OrderRow({ id, n, section, last, onUp, onDown, onDrop, onHot }: {
  id: string; n: number; section: StoreSection; last: boolean
  onUp: () => void; onDown: () => void; onDrop: () => void; onHot: (id: string | null) => void
}) {
  const controls = useDragControls()
  return (
    <Reorder.Item value={id} dragListener={false} dragControls={controls} className="order-row" onDragEnd={onDrop}
      onPointerEnter={() => onHot(id)} onPointerLeave={() => onHot(null)}>
      <span className="grip" onPointerDown={(e) => { e.preventDefault(); controls.start(e) }} aria-hidden="true">⋮⋮</span>
      <span className="stopno">{n}</span>
      <span className="grow order-name">{section.name}<small>{section.kind === "aisle" ? "aisle" : "section"}</small></span>
      <button className="btn ghost small icon" onClick={onUp} disabled={n === 1} aria-label={`Move ${section.name} earlier`}><Icon name="up" size={14} /></button>
      <button className="btn ghost small icon" onClick={onDown} disabled={last} aria-label={`Move ${section.name} later`}><Icon name="down" size={14} /></button>
    </Reorder.Item>
  )
}
