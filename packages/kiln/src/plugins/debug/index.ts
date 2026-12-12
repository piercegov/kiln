import { $internal, type Entity, type Trait } from 'koota'
import type { App } from '../../core/app.ts'
import { traitName } from '../../core/names.ts'
import { plugin, type Plugin } from '../../core/plugin.ts'
import { PHASES } from '../../core/schedule.ts'
import { Renderer } from '../render/index.ts'
import { fieldShape, traitFields, type FieldTree } from './fields.ts'

export interface DebugOptions {
  /** Start with the panel open. Default true. Toggle with the ` key. */
  open?: boolean
  /** Turn the panel on outside dev builds too. Default false. */
  force?: boolean
}

const ENTITY_ID_MASK = (1 << 20) - 1

/**
 * Tweakpane inspector for dev builds: FPS, frame and tick, per-system timings, an entity
 * inspector with editable fields (an object trait's plain fields too, nested; see fields.ts),
 * resource values, pause/step and snapshot-to-console.
 * Toggle with the ` key; `?debug=0` hides it. Does nothing headless or in production.
 */
export function debugPlugin(options: DebugOptions = {}): Plugin {
  return plugin((app) => {
    app.hooks.start.push(async () => {
      if (typeof document === 'undefined') return
      if (!app.dev && !options.force) return
      const q = new URLSearchParams(location.search)
      if (q.get('debug') === '0' || location.pathname.startsWith('/__kiln/shot')) return
      app.profile = true
      const { Pane } = await import('tweakpane')
      const host = document.createElement('div')
      host.id = 'kiln-debug'
      host.style.cssText = 'position:fixed;top:8px;right:8px;width:300px;max-height:calc(100vh - 16px);overflow-y:auto;z-index:9999'
      document.body.appendChild(host)
      const ui = new DebugUI(app, new Pane({ title: 'Kiln', expanded: options.open ?? true, container: host }), host)
      app.hooks.dispose.push(() => ui.dispose())
    })
  }, 'DebugPlugin')
}

/** The debug panel. Dev builds only. */
export const DebugPlugin = debugPlugin()

class DebugUI {
  private stats = { fps: 0, ms: 0, frame: 0, tick: 0, entities: 0, backend: '-' }
  private systems: Record<string, number> = {}
  private resources = { json: '' }
  private inspect = { id: 1 }
  private timer: ReturnType<typeof setInterval>
  private graphTimer: ReturnType<typeof setInterval>
  private graph: FpsGraph
  private gFrame = 0
  private gTime = performance.now()
  private entityFolder: any
  private resFolder: any
  private resShown = 0
  private json: any
  private timingsMonitor?: IntersectionObserver
  private jsonMonitor?: IntersectionObserver
  private jsonVisible = true
  private log?: HTMLDivElement
  /** Whether each trait's folder is open, by path (`Trait`, or `Trait/key/...` inside an object trait), kept across rebuilds. */
  private expanded = new Map<string, boolean>()
  private onKey: (e: KeyboardEvent) => void
  private lastFrame = 0
  private lastTime = performance.now()

  constructor(
    private app: App,
    private pane: any,
    private host: HTMLElement,
  ) {
    const f = pane.addFolder({ title: 'Stats' })
    this.graph = new FpsGraph()
    const content = (f.element as HTMLElement).querySelector('.tp-fldv_c') ?? f.element
    content.prepend(this.graph.el)
    f.addBinding(this.stats, 'fps', { readonly: true, interval: 0, format: (v: number) => v.toFixed(0) })
    f.addBinding(this.stats, 'ms', { readonly: true, interval: 0, label: 'frame ms', format: (v: number) => v.toFixed(2) })
    for (const k of ['frame', 'tick', 'entities'] as const) f.addBinding(this.stats, k, { readonly: true, interval: 0, format: (v: number) => v.toFixed(0) })
    f.addBinding(this.stats, 'backend', { readonly: true, interval: 0 })

    const ctl = pane.addFolder({ title: 'Control' })
    const pauseBtn = ctl.addButton({ title: 'Pause' })
    pauseBtn.on('click', () => {
      app.paused = !app.paused
      pauseBtn.title = app.paused ? 'Resume' : 'Pause'
    })
    ctl.addButton({ title: 'Step 1 frame' }).on('click', () => {
      app.paused = true
      pauseBtn.title = 'Resume'
      app.step(1)
      app.render()
    })
    ctl.addButton({ title: 'Snapshot → console' }).on('click', () => {
      const snap = app.snapshot({ resources: true, precision: 4 })
      console.log('[kiln] snapshot', snap)
      void navigator.clipboard?.writeText(JSON.stringify(snap, null, 2)).catch(() => {})
    })

    // Frame pacing, remembered per browser.
    try {
      const saved = JSON.parse(localStorage.getItem('kiln.frameRate') ?? 'null')
      if (saved && typeof saved.vsync === 'boolean') Object.assign(app.frameRate, { vsync: saved.vsync, maxFps: Number(saved.maxFps) || 0 })
    } catch {}
    const save = () => {
      try {
        localStorage.setItem('kiln.frameRate', JSON.stringify(app.frameRate))
      } catch {}
    }
    ctl.addBinding(app.frameRate, 'vsync').on('change', save)
    ctl
      .addBinding(app.frameRate, 'maxFps', {
        label: 'fps cap',
        options: { off: 0, '30': 30, '60': 60, '120': 120, '144': 144, '240': 240, '500': 500 },
      })
      .on('change', save)

    const sys = pane.addFolder({ title: 'Systems (ms)', expanded: false })
    // Tweakpane refreshes every binding in a folder, including hundreds of
    // offscreen input elements. Sample the timings as usual but only update
    // the DOM for rows in or about to enter the scrollable panel.
    type Monitor = { element: HTMLElement; refresh(): void }
    const rows = new WeakMap<Element, Monitor>()
    const visible = new Set<Monitor>()
    if (typeof IntersectionObserver !== 'undefined') {
      this.timingsMonitor = new IntersectionObserver((entries) => {
        for (const entry of entries) {
          const row = rows.get(entry.target)!
          if (entry.isIntersecting) {
            visible.add(row)
            if (sys.expanded && pane.expanded) row.refresh()
          } else visible.delete(row)
        }
      }, { root: host, rootMargin: '48px 0px' })
    }
    for (const p of PHASES) {
      for (const cs of app.systemsIn(p)) {
        const key = `${p.name}/${cs.name}`
        this.systems[key] = 0
        const row: Monitor = sys.addBinding(this.systems, key, { readonly: true, interval: 0, format: (v: number) => v.toFixed(3) })
        if (this.timingsMonitor) {
          rows.set(row.element, row)
          this.timingsMonitor.observe(row.element)
        } else visible.add(row)
      }
    }

    const ent = pane.addFolder({ title: 'Entity', expanded: false })
    ent.addBinding(this.inspect, 'id', { step: 1, min: 0 }).on('change', () => this.buildEntity())
    this.entityFolder = ent.addFolder({ title: 'traits' })
    this.buildEntity()

    // Plain resources get editable fields (toggle a debug flag, tune a value), above the JSON of everything.
    this.resFolder = pane.addFolder({ title: 'Resources', expanded: false })
    this.json = this.resFolder.addBinding(this.resources, 'json', { readonly: true, interval: 0, multiline: true, rows: 10 })
    this.buildResources()
    // A single snapshot can be hundreds of kilobytes. Updating Tweakpane's
    // multiline monitor also forces text layout. It's below all the editable
    // resource folders and usually well outside the scrollable panel.
    if (typeof IntersectionObserver !== 'undefined') {
      this.jsonVisible = false
      this.jsonMonitor = new IntersectionObserver((entries) => {
        this.jsonVisible = entries[entries.length - 1]!.isIntersecting
        if (this.jsonVisible && this.resFolder.expanded) this.refreshResources()
      })
      this.jsonMonitor.observe(this.json.element)
    }

    // One timer for the visible monitors. Tweakpane would otherwise start
    // a 200 ms interval per binding, even for hundreds of hidden systems.
    const refreshVisible = () => {
      if (host.style.display === 'none' || !pane.expanded) return
      if (f.expanded) {
        this.stats.entities = app.world.query().length
        this.stats.backend = app.hasResource(Renderer) ? (app.resource(Renderer).backend ?? '-') : '-'
        f.refresh()
      }
      if (ctl.expanded) ctl.refresh()
      if (sys.expanded) {
        for (const p of PHASES) for (const cs of app.systemsIn(p)) this.systems[`${p.name}/${cs.name}`] = cs.timing.avg
        for (const row of visible) row.refresh()
      }
      if (ent.expanded) {
        this.syncEntity()
        ent.refresh()
      }
      if (this.resFolder.expanded) this.refreshResources()
    }
    for (const section of [pane, f, ctl, sys, ent, this.resFolder]) {
      section.on('fold', ({ expanded }: { expanded: boolean }) => {
        if (expanded) refreshVisible()
      })
    }
    this.onKey = (e: KeyboardEvent) => {
      if (e.code !== 'Backquote') return
      host.style.display = host.style.display === 'none' ? '' : 'none'
      refreshVisible()
    }
    window.addEventListener('keydown', this.onKey)
    this.timer = setInterval(() => {
      this.sample()
      refreshVisible()
    }, 250)
    this.graphTimer = setInterval(() => {
      const now = performance.now()
      const frames = app.time.frame - this.gFrame
      if (now > this.gTime) this.graph.push((frames * 1000) / (now - this.gTime), host.style.display !== 'none' && pane.expanded && f.expanded)
      this.gFrame = app.time.frame
      this.gTime = now
    }, 100)
  }

  private entityById(id: number): Entity | undefined {
    for (const e of this.app.world.query()) if (((e as number) & ENTITY_ID_MASK) === id) return e
    return undefined
  }

  private shownEntity: Entity | undefined

  /** Adds a folder per new plain-object resource, binding its number, boolean and string fields to the live value. */
  private buildResources(): void {
    const list = this.app.resourceList()
    for (; this.resShown < list.length; this.resShown++) {
      const r = list[this.resShown]!
      if (r.opaque || r.name === 'Time') continue
      const v = this.app.resource(r) as Record<string, unknown>
      const proto = Object.getPrototypeOf(v)
      if (proto !== Object.prototype && proto !== null) continue
      const keys = Object.keys(v).filter((k) => ['number', 'boolean', 'string'].includes(typeof v[k]))
      if (keys.length === 0) continue
      const folder = this.resFolder.addFolder({ title: r.name, expanded: false, index: this.resFolder.children.length - 1 })
      for (const k of keys) folder.addBinding(v, k)
      folder.on('fold', ({ expanded }: { expanded: boolean }) => {
        if (expanded) folder.refresh()
      })
    }
  }

  private buildEntity(): void {
    for (const c of [...this.entityFolder.children]) this.entityFolder.remove(c)
    const e = this.entityById(this.inspect.id)
    this.shownEntity = e
    if (e === undefined) {
      this.entityFolder.title = 'no such entity'
      return
    }
    this.entityFolder.title = `entity ${this.inspect.id}`
    const traits = this.app.world[$internal].entityTraits.get(e) as Set<Trait> | undefined
    for (const t of traits ?? []) this.addTrait(e, t)
  }

  /** The blade or folder for trait `t` of `e`, at `index` among the entity's (the end by default). */
  private addTrait(e: Entity, t: Trait, index?: number): void {
    const name = traitName(t)
    const type = (t[$internal] as any).type
    if (type === 'aos') {
      // An object trait's plain fields are bound to the live object, so edits apply at once and
      // refreshing the folder shows the game's changes. Class instances (meshes, bodies) aren't opened up.
      const value = e.get(t)
      const tree = traitFields(value)
      if (tree) {
        const shape = fieldShape(tree)
        const folder = this.addFields(this.entityFolder, name, value as Record<string, unknown>, tree, name, index)
        ;(folder as any).__sync = () => {
          if (!this.app.world.has(e)) return
          const now = e.get(t)
          if (now === value && fieldShape(traitFields(now)) === shape) return
          // Its layout changed (a map gained an entry, a field went from null to a value): rebuild
          // only this trait's folder, in place. Rebuilding the whole entity costs a frame on a big one.
          const at = this.entityFolder.children.indexOf(folder)
          this.entityFolder.remove(folder)
          this.addTrait(e, t, at)
        }
        return
      }
    }
    if (type !== 'soa') {
      this.entityFolder.addBlade({ view: 'text', label: name, parse: (v: string) => v, value: type === 'tag' ? 'tag' : 'object', index })
      return
    }
    const rec = { ...(e.get(t) as Record<string, unknown>) }
    const folder = this.entityFolder.addFolder({ title: name, expanded: this.expanded.get(name) ?? true, index })
    folder.on('fold', (ev: { expanded: boolean }) => this.expanded.set(name, ev.expanded))
    for (const [k, v] of Object.entries(rec)) {
      if (typeof v !== 'number' && typeof v !== 'boolean' && typeof v !== 'string') continue
      folder.addBinding(rec, k).on('change', (ev: { value: unknown }) => {
        if (this.app.world.has(e)) e.set(t, { [k]: ev.value } as never)
      })
    }
    ;(folder as any).__sync = () => {
      if (!this.app.world.has(e)) return
      Object.assign(rec, e.get(t))
    }
  }

  /** A folder for `obj` under `parent` (at `index` among its children, the end by default): a binding for each of `tree`'s fields, a folder for each plain object under it, opened as it was last left (closed at first). */
  private addFields(parent: any, title: string, obj: Record<string, unknown>, tree: FieldTree, path: string, index?: number): any {
    const folder = parent.addFolder({ title, expanded: this.expanded.get(path) ?? false, index })
    folder.on('fold', (ev: { expanded: boolean }) => this.expanded.set(path, ev.expanded))
    for (const k of tree.leaves) folder.addBinding(obj, k)
    for (const [k, child] of tree.children) this.addFields(folder, k, obj[k] as Record<string, unknown>, child, `${path}/${k}`)
    if (tree.more) folder.addBlade({ view: 'text', label: '…', parse: (v: string) => v, value: `${tree.more} more` })
    if (!tree.leaves.length && !tree.children.length && !tree.more) folder.addBlade({ view: 'text', label: '', parse: (v: string) => v, value: 'empty' })
    return folder
  }

  private sample(): void {
    const app = this.app
    const now = performance.now()
    const frames = app.time.frame - this.lastFrame
    this.stats.fps = (frames * 1000) / Math.max(1, now - this.lastTime)
    this.stats.ms = frames > 0 ? Math.min(50, (now - this.lastTime) / frames) : 50
    this.lastFrame = app.time.frame
    this.lastTime = now
    this.stats.frame = app.time.frame
    this.stats.tick = app.time.tick
  }

  private refreshResources(): void {
    this.buildResources()
    if (this.jsonVisible) {
      try {
        const text = JSON.stringify(this.app.snapshot({ traits: [], resources: true, precision: 3 }).resources, null, 1)
        if (!this.log && text.length > 16_384) {
          const textarea = this.json.element.querySelector('textarea')
          if (textarea) this.log = largeLog(textarea)
        }
        if (this.log) updateLog(this.log, text)
        else {
          this.resources.json = text
          this.json.refresh()
        }
      } catch {}
    }
    for (const folder of this.resFolder.children) if (folder.expanded) folder.refresh()
  }

  private syncEntity(): void {
    // Entities come and go (startup, despawns): rebuild when the shown one changed.
    const e = this.entityById(this.inspect.id)
    if (e !== this.shownEntity) this.buildEntity()
    else for (const c of [...this.entityFolder.children]) (c as any).__sync?.()
  }

  dispose(): void {
    clearInterval(this.timer)
    clearInterval(this.graphTimer)
    window.removeEventListener('keydown', this.onKey)
    this.timingsMonitor?.disconnect()
    this.jsonMonitor?.disconnect()
    this.pane.dispose()
    this.host.remove()
  }
}

// Textareas lay out every line even with only ten visible. A large snapshot
// (20,000 lines) can cost 90 ms on each refresh. Keep the same scroll box
// and selectable text, letting the browser skip layout for offscreen blocks.
function largeLog(textarea: HTMLTextAreaElement): HTMLDivElement {
  const log = document.createElement('div')
  log.className = textarea.className
  log.style.cssText = textarea.style.cssText
  Object.assign(log.style, { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', overflow: 'auto', userSelect: 'text', cursor: 'text' })
  log.tabIndex = 0
  log.setAttribute('role', 'textbox')
  log.setAttribute('aria-readonly', 'true')
  log.setAttribute('aria-multiline', 'true')
  log.setAttribute('aria-label', 'Resources as JSON')
  log.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
      e.preventDefault()
      document.getSelection()?.selectAllChildren(log)
    }
  })
  textarea.replaceWith(log)
  return log
}

function updateLog(log: HTMLDivElement, text: string): void {
  const selection = document.getSelection()
  if (selection && !selection.isCollapsed && log.contains(selection.anchorNode)) return
  const pinned = log.scrollTop + log.clientHeight >= log.scrollHeight - 1
  const lines = text.split('\n')
  const size = 64
  for (let i = 0; i < lines.length; i += size) {
    let block = log.children[i / size]
    if (!block) {
      const div = document.createElement('div')
      div.style.contentVisibility = 'auto'
      div.style.containIntrinsicBlockSize = `auto ${size}lh`
      block = log.appendChild(div)
    }
    const chunk = lines.slice(i, i + size).join('\n')
    if (block.textContent !== chunk) block.textContent = chunk
  }
  while (log.children.length > Math.ceil(lines.length / size)) log.lastElementChild!.remove()
  if (pinned) log.scrollTop = log.scrollHeight
}

/**
 * FPS over the last 12 seconds. The y range follows the window: top is the max +10%, bottom the
 * min −10%, both labelled, so small swings are visible at 30 fps and at 1000+ fps alike.
 */
class FpsGraph {
  readonly el: HTMLDivElement
  private canvas: HTMLCanvasElement
  private samples: number[] = []
  private readonly size = 120

  constructor() {
    this.el = document.createElement('div')
    this.el.style.cssText = 'padding:4px 4px 2px'
    this.canvas = document.createElement('canvas')
    this.canvas.style.cssText = 'display:block;width:100%;height:72px;border-radius:2px;background:rgba(0,0,0,.25)'
    this.el.appendChild(this.canvas)
  }

  push(fps: number, visible: boolean): void {
    this.samples.push(fps)
    if (this.samples.length > this.size) this.samples.shift()
    if (visible) this.draw()
  }

  private draw(): void {
    const c = this.canvas
    const dpr = window.devicePixelRatio || 1
    const w = Math.max(1, Math.round(c.clientWidth * dpr))
    const h = Math.max(1, Math.round(c.clientHeight * dpr))
    if (c.width !== w || c.height !== h) {
      c.width = w
      c.height = h
    }
    const g = c.getContext('2d')
    if (!g || this.samples.length === 0) return
    let lo = Math.min(...this.samples)
    let hi = Math.max(...this.samples)
    lo *= 0.9
    hi *= 1.1
    if (hi - lo < 1) {
      lo -= 0.5
      hi += 0.5
    }
    g.clearRect(0, 0, w, h)
    const labelW = 34 * dpr
    const plotW = w - labelW
    const y = (v: number) => h - ((v - lo) / (hi - lo)) * h
    // Line, newest on the right.
    g.strokeStyle = '#7ee787'
    g.lineWidth = 1.5 * dpr
    g.beginPath()
    const n = this.samples.length
    this.samples.forEach((v, i) => {
      const x = labelW + plotW * ((this.size - n + i) / (this.size - 1))
      if (i === 0) g.moveTo(x, y(v))
      else g.lineTo(x, y(v))
    })
    g.stroke()
    // Bound labels and guide lines.
    g.fillStyle = 'rgba(200,205,215,.85)'
    g.font = `${10 * dpr}px ui-monospace, monospace`
    g.textBaseline = 'top'
    g.fillText(hi.toFixed(0), 2 * dpr, 2 * dpr)
    g.textBaseline = 'bottom'
    g.fillText(lo.toFixed(0), 2 * dpr, h - 2 * dpr)
    g.strokeStyle = 'rgba(255,255,255,.08)'
    g.lineWidth = 1
    g.beginPath()
    g.moveTo(labelW, 0.5)
    g.lineTo(w, 0.5)
    g.moveTo(labelW, h - 0.5)
    g.lineTo(w, h - 0.5)
    g.stroke()
  }
}
