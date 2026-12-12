import { expect, test } from 'bun:test'
import { createServer } from 'vite'
import { chromium, type Page } from 'playwright-core'
import { kiln } from '../src/tooling/vite.ts'
import { findChromium } from '../src/cli/shot.ts'

// A busy renderer can spend several hundred milliseconds compiling its first frame.
// Wait for the fixture to consume the input in Fixed (keyboard) or Update (pointer).
async function advance(page: Page, clock: 'tick' | 'frame', count: number) {
  const start = await page.evaluate(key => (window as any).__kiln_app.time[key] as number, clock)
  await page.waitForFunction(({ key, end }) => (window as any).__kiln_app.time[key] >= end, { key: clock, end: start + count })
}

test(
  'keyboard reaches systems through the action map in a real browser',
  async () => {
    const server = await createServer({
      root: `${import.meta.dir}/fixtures/input`,
      configFile: false,
      plugins: [kiln()],
      logLevel: 'error',
      server: { port: 0, host: '127.0.0.1', hmr: false },
    })
    await server.listen()
    const addr = server.httpServer!.address() as { port: number }
    const browser = await chromium.launch({ executablePath: findChromium(chromium), headless: true, args: ['--use-angle=swiftshader'] })
    try {
      const page = await browser.newPage()
      const errors: string[] = []
      page.on('pageerror', (e) => errors.push(e.message))
      await page.goto(`http://127.0.0.1:${addr.port}/?debug=0`)
      await page.waitForFunction(() => (window as any).__kiln_app?.isBooted)
      const read = () =>
        page.evaluate(() => {
          const app = (window as any).__kiln_app
          const snap = app.snapshot({ precision: 3 })
          return snap.entities[0].traits
        })
      await page.keyboard.down('KeyD')
      await advance(page, 'tick', 24)
      await page.keyboard.up('KeyD')
      await page.keyboard.press('Space')
      await advance(page, 'tick', 12)
      const t = await read()
      expect(errors).toEqual([])
      expect(t.Transform.x).toBeGreaterThan(0.5)
      expect(t.Jumps.count).toBe(1)
    } finally {
      await browser.close()
      await server.close()
    }
  },
  60_000,
)

test(
  'pointer lock: Input.pointerLock takes the mouse on a click and movement reaches dx while locked',
  async () => {
    const server = await createServer({
      root: `${import.meta.dir}/fixtures/input`,
      configFile: false,
      plugins: [kiln()],
      logLevel: 'error',
      server: { port: 0, host: '127.0.0.1', hmr: false },
    })
    await server.listen()
    const addr = server.httpServer!.address() as { port: number }
    const browser = await chromium.launch({ executablePath: findChromium(chromium), headless: true, args: ['--use-angle=swiftshader'] })
    try {
      const page = await browser.newPage({ viewport: { width: 400, height: 300 } })
      const errors: string[] = []
      page.on('pageerror', (e) => errors.push(e.message))
      await page.goto(`http://127.0.0.1:${addr.port}/?debug=0`)
      await page.waitForFunction(() => (window as any).__kiln_app?.isBooted)
      const look = () => page.evaluate(() => (window as any).__kiln_app.snapshot({ precision: 3 }).entities[0].traits.Look)
      const setLock = (on: boolean) =>
        page.evaluate((on) => {
          const app = (window as any).__kiln_app
          app.resource(app.resourceList().find((r: { name: string }) => r.name === 'Input')).pointerLock = on
        }, on)
      await setLock(true)
      await page.mouse.click(200, 150)
      await page.waitForFunction(() => document.pointerLockElement?.tagName === 'CANVAS')
      await advance(page, 'frame', 2)
      expect((await look()).locked).toBe(true)
      const before = (await look()).yaw
      // Headless Chromium re-centres a locked synthetic mouse (movement nets to 0), so send the
      // locked movement a real mouse produces: frozen clientX, motion in movementX, button -1 (a
      // plain move, no button change).
      await page.evaluate(() => {
        const c = document.querySelector('canvas')!
        for (let i = 0; i < 3; i++) c.dispatchEvent(new PointerEvent('pointermove', { movementX: 20, clientX: 5, button: -1, bubbles: true }))
      })
      await advance(page, 'frame', 2)
      expect((await look()).yaw).toBeCloseTo(before + 0.6, 3)
      // A second button pressed and released while one is held arrives as pointermoves with
      // `button` set, and Chrome gives those a bogus movement (a real session recorded 113, -45 on
      // every one). They must not turn the view.
      await page.evaluate(() => {
        const c = document.querySelector('canvas')!
        const chord = (buttons: number) => new PointerEvent('pointermove', { movementX: 113, movementY: -45, clientX: 5, button: 0, buttons, bubbles: true })
        c.dispatchEvent(new PointerEvent('pointerdown', { clientX: 5, button: 2, buttons: 2, bubbles: true }))
        c.dispatchEvent(chord(3))
        c.dispatchEvent(chord(2))
        c.dispatchEvent(new PointerEvent('pointerup', { clientX: 5, button: 2, buttons: 0, bubbles: true }))
      })
      await advance(page, 'frame', 2)
      expect((await look()).yaw).toBeCloseTo(before + 0.6, 3)
      await setLock(false)
      await page.waitForFunction(() => document.pointerLockElement === null)
      await advance(page, 'frame', 2)
      expect((await look()).locked).toBe(false)

      // In an opted-in game a script or an automatic map transition can't be
      // the first thing to grab the mouse, even with browser user activation.
      await page.addInitScript(() => {
        const request = Element.prototype.requestPointerLock
        ;(window as any).requests = 0
        Element.prototype.requestPointerLock = function (...args) {
          ;(window as any).requests++
          return request.apply(this, args)
        }
      })
      const requests = () => page.evaluate(() => (window as any).requests)
      const load = async (query: string) => {
        await page.goto(`http://127.0.0.1:${addr.port}/?debug=0${query}`)
        await page.waitForFunction(() => (window as any).__kiln_app?.isBooted)
      }
      await load('&waitForInput')
      await setLock(true)
      await advance(page, 'frame', 2)
      await setLock(false)
      await advance(page, 'frame', 2)
      await page.evaluate(() => document.querySelector('canvas')!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })))
      await setLock(true)
      await advance(page, 'frame', 2)
      expect(await requests()).toBe(0)
      await page.mouse.click(200, 150)
      await page.waitForFunction(() => !!document.pointerLockElement)
      await setLock(false)
      await page.waitForFunction(() => !document.pointerLockElement)
      await advance(page, 'frame', 2)
      await setLock(true)
      await page.waitForFunction(() => !!document.pointerLockElement)
      expect(await requests()).toBe(2)

      await load('&waitForInput')
      await page.keyboard.press('Enter')
      await setLock(true)
      await page.waitForFunction(() => !!document.pointerLockElement)
      expect(await requests()).toBe(1)

      // Existing games request on the rising edge even before an input event.
      await load('')
      await setLock(true)
      await advance(page, 'frame', 2)
      expect(await requests()).toBe(1)
      expect(errors).toEqual([])
    } finally {
      await browser.close()
      await server.close()
    }
  },
  60_000,
)

test(
  'a second mouse button pressed and released while another is held still reaches its action',
  async () => {
    const server = await createServer({
      root: `${import.meta.dir}/fixtures/input`,
      configFile: false,
      plugins: [kiln()],
      logLevel: 'error',
      server: { port: 0, host: '127.0.0.1', hmr: false },
    })
    await server.listen()
    const addr = server.httpServer!.address() as { port: number }
    const browser = await chromium.launch({ executablePath: findChromium(chromium), headless: true, args: ['--use-angle=swiftshader'] })
    try {
      const page = await browser.newPage({ viewport: { width: 400, height: 300 } })
      const errors: string[] = []
      page.on('pageerror', (e) => errors.push(e.message))
      await page.goto(`http://127.0.0.1:${addr.port}/?debug=0`)
      await page.waitForFunction(() => (window as any).__kiln_app?.isBooted)
      const down = () =>
        page.evaluate(() => {
          const app = (window as any).__kiln_app
          const input = app.resource(app.resourceList().find((r: { name: string }) => r.name === 'Input'))
          return { fire: input.down('fire'), alt: input.down('alt') }
        })
      const settle = () => advance(page, 'frame', 2)
      await page.mouse.move(200, 150)
      // The browser sends the left press and the right release below as pointermoves, not pointerdown/up.
      await page.mouse.down({ button: 'right' })
      await page.mouse.down({ button: 'left' })
      await settle()
      expect(await down()).toEqual({ fire: true, alt: true })
      await page.mouse.up({ button: 'right' })
      await settle()
      expect(await down()).toEqual({ fire: true, alt: false })
      await page.mouse.up({ button: 'left' })
      await settle()
      expect(await down()).toEqual({ fire: false, alt: false })
      // And the other way round: the left release is the pointermove.
      await page.mouse.down({ button: 'right' })
      await page.mouse.down({ button: 'left' })
      await page.mouse.up({ button: 'left' })
      await settle()
      expect(await down()).toEqual({ fire: false, alt: true })
      await page.mouse.up({ button: 'right' })
      await settle()
      expect(await down()).toEqual({ fire: false, alt: false })
      expect(errors).toEqual([])
    } finally {
      await browser.close()
      await server.close()
    }
  },
  60_000,
)

test(
  'debug resource monitor snapshots only on demand and keeps large dumps selectable',
  async () => {
    const server = await createServer({
      root: `${import.meta.dir}/fixtures/input`,
      configFile: false,
      plugins: [kiln()],
      logLevel: 'error',
      server: { port: 0, host: '127.0.0.1', hmr: false },
    })
    await server.listen()
    const addr = server.httpServer!.address() as { port: number }
    const browser = await chromium.launch({ executablePath: findChromium(chromium), headless: true, args: ['--use-angle=swiftshader'] })
    try {
      const page = await browser.newPage()
      const errors: string[] = []
      page.on('pageerror', (e) => errors.push(e.message))
      await page.goto(`http://127.0.0.1:${addr.port}/?debug=1`)
      await page.waitForFunction(() => (window as any).__kiln_app?.isBooted)
      const count = () => page.evaluate(() => (window as any).snapshots)
      await page.evaluate(() => {
        const w = window as any
        w.snapshots = 0
        w.rows = Array.from({ length: 3000 }, (_, i) => i)
        w.__kiln_app.snapshot = () => ({ resources: { rows: w.rows, revision: ++w.snapshots } })
      })
      // Reopening the inspector forces a refresh. Resources are still collapsed.
      await page.keyboard.press('Backquote')
      await page.keyboard.press('Backquote')
      expect(await count()).toBe(0)
      const folder = page.locator('#kiln-debug button').filter({ hasText: /^Resources$/ })
      await folder.click()
      const log = page.getByRole('textbox', { name: 'Resources as JSON' })
      await log.focus()
      await page.keyboard.press('Control+a')
      const data = await page.evaluate(() => JSON.parse(document.getSelection()!.toString()))
      expect(data.rows).toHaveLength(3000)
      expect(data.rows[2999]).toBe(2999)
      await page.evaluate(() => {
        ;(window as any).rows = [42]
        document.getSelection()!.removeAllRanges()
      })
      await page.waitForFunction(() => document.querySelector('[aria-label="Resources as JSON"]')?.childElementCount === 1)
      expect(JSON.parse((await log.textContent())!).rows).toEqual([42])

      // Scroll a short viewport between two timing rows. Give the monitor a
      // deterministic value so the test doesn't depend on how fast a system ran.
      await page.setViewportSize({ width: 480, height: 200 })
      const systems = page.locator('#kiln-debug button').filter({ hasText: /^Systems \(ms\)$/ })
      const inputs = systems.locator('..').locator('input')
      await page.evaluate(() => {
        const app = (window as any).__kiln_app
        const list = app.systemsIn.bind(app)
        app.sampleMs = 1.25
        app.systemsIn = (phase: unknown) => list(phase).map((s: any) => ({ name: s.name, timing: { avg: app.sampleMs } }))
      })
      await systems.click()
      const see = async (index: number, value: string) => {
        const input = inputs.nth(index)
        await input.evaluate(el => el.scrollIntoView({ block: 'center' }))
        await page.waitForFunction(([el, expected]) => (el as HTMLInputElement).value === expected, [await input.elementHandle(), value])
      }
      await see(0, '1.250')
      await see(-1, '1.250')
      await advance(page, 'frame', 3)
      await page.evaluate(() => { (window as any).__kiln_app.sampleMs = 2.5 })
      await see(-1, '2.500')
      // No DOM writes while scrolled away. The new value appears on return.
      expect(await inputs.first().inputValue()).toBe('1.250')
      await see(0, '2.500')
      expect(errors).toEqual([])
    } finally {
      await browser.close()
      await server.close()
    }
  },
  60_000,
)
