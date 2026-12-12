import { afterEach, describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import * as THREE from 'three'
import { getStore } from 'koota'
import { nodeFrameClock, wholeUniformGroups } from '../src/plugins/render/index.ts'
import {
  App,
  Camera,
  ChildOf,
  createApp,
  CorePlugins,
  Fixed,
  Draw,
  MeshRef,
  Mut,
  Render,
  RenderPlugin,
  renderPlugin,
  RenderSync,
  Scene,
  setEuler,
  SharedMesh,
  system,
  Teleported,
  trait,
  Transform,
} from '../src/index.ts'

const Velocity = trait({ x: 0, y: 0, z: 0 })

test('only small WebGPU node groups on the opted-in renderer skip individual update ranges', () => {
  const range = () => {}
  const group = { byteLength: 2048, isNodeUniformsGroup: true, addUniformUpdateRange: range }
  const raw = { ...group, isNodeUniformsGroup: false }
  const big = { ...group, byteLength: 2064 }
  const other = { ...group }
  const backend = { created: 0, createUniformBuffer(_binding: unknown) { this.created++ } }
  const plain = { ...backend }
  wholeUniformGroups(backend)
  backend.createUniformBuffer(group)
  backend.createUniformBuffer(raw)
  backend.createUniformBuffer(big)
  plain.createUniformBuffer(other)
  expect(backend.created).toBe(3)
  expect(group.addUniformUpdateRange).not.toBe(range)
  expect(raw.addUniformUpdateRange).toBe(range)
  expect(big.addUniformUpdateRange).toBe(range)
  expect(other.addUniformUpdateRange).toBe(range)
})

const Movement = system([Mut(Transform), Velocity], ([t, v], { time }) => {
  t.x += v.x * time.step
})

const apps: App[] = []
afterEach(() => {
  for (const a of apps.splice(0)) a.dispose()
})
function mk(config = {}) {
  const a = createApp(config).use(CorePlugins)
  apps.push(a)
  return a
}
const box = () => new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial())

describe('MeshRef lifecycle', () => {
  test('adding MeshRef puts the object in the scene; despawn removes and disposes it', () => {
    const app = mk()
    const mesh = box()
    let disposed = 0
    mesh.geometry.addEventListener('dispose', () => void disposed++)
    const e = app.spawn(Transform({ x: 3 }), MeshRef(mesh))
    const scene = app.res(Scene)
    expect(mesh.parent).toBe(scene)
    expect(mesh.position.x).toBe(3)
    app.despawn(e)
    expect(mesh.parent).toBe(null)
    expect(disposed).toBe(1)
  })

  test('SharedMesh keeps geometry alive', () => {
    const app = mk()
    const mesh = box()
    let disposed = 0
    mesh.geometry.addEventListener('dispose', () => void disposed++)
    app.despawn(app.spawn(Transform, MeshRef(mesh), SharedMesh))
    expect(disposed).toBe(0)
  })

  test('retiring render objects releases each child on replacement and removal while shared assets survive', () => {
    const app = createApp().use(...CorePlugins.map(p => p === RenderPlugin ? renderPlugin({ releaseRenderObjects: true }) : p))
    apps.push(app)
    const mesh = box()
    const replacement = mesh.clone()
    const retired: THREE.Object3D[] = []
    const assets: string[] = []
    for (const obj of [mesh, replacement]) obj.addEventListener('dispose', () => retired.push(obj))
    mesh.geometry.addEventListener('dispose', () => assets.push('geometry'))
    mesh.material.addEventListener('dispose', () => assets.push('material'))
    const e = app.spawn(MeshRef(new THREE.Group().add(mesh)), SharedMesh)
    app.set(e, MeshRef, replacement)
    expect(retired).toEqual([mesh])
    app.despawn(e)
    expect(retired).toEqual([mesh, replacement])
    expect(assets).toEqual([])
  })

  test('per-object disposal is opt-in for games that keep removed meshes', () => {
    const app = mk()
    const mesh = box()
    let retired = 0
    mesh.addEventListener('dispose', () => void retired++)
    app.despawn(app.spawn(MeshRef(mesh), SharedMesh))
    expect(retired).toBe(0)
  })

  test('release waits for removal listeners and preserves a new MeshRef in a reused slot', () => {
    const app = createApp().use(...CorePlugins.map(p => p === RenderPlugin ? renderPlugin({ releaseRenderObjects: true }) : p))
    apps.push(app)
    const a = box(), b = box(), c = box()
    const e = app.spawn(MeshRef(a))
    const f = app.spawn(MeshRef(b))
    const store = getStore(app.world, MeshRef)
    const removed: unknown[] = []
    app.world.onRemove(MeshRef, entity => removed.push(entity.get(MeshRef)))
    app.despawn(e)
    f.remove(MeshRef)
    f.add(MeshRef(c))
    expect(removed).toEqual([a, b])
    app.step(1)
    expect(store[e.id()]).toBeNull()
    expect(f.get(MeshRef)).toBe(c)
    expect(c.parent).toBe(app.res(Scene))
  })

  test('commands.spawn with MeshRef works from a system', () => {
    const mesh = box()
    const Spawn = system(({ commands }) => void commands.spawn(Transform, MeshRef(mesh)))
    const app = mk().add(Fixed, Spawn)
    app.step(1)
    expect(mesh.parent).toBe(app.res(Scene))
  })
})

describe('RenderSync', () => {
  test('a recycled entity never interpolates from the old occupant while fixed steps are paused', async () => {
    const app = mk({ fixedHz: 10 })
    const old = app.spawn(Transform({ x: -42, sx: 2, qy: 1, qw: 0 }))
    await app.start(undefined, { loop: false })
    app.tick(0.15)
    app.time.paused = true
    app.despawn(old)
    const mesh = box()
    const fresh = app.spawn(Transform({ x: 70 }), MeshRef(mesh))
    expect(fresh.id()).toBe(old.id())
    app.tick(0.05)
    expect(mesh.position.x).toBe(70)
    expect(mesh.scale.x).toBe(1)
    expect(mesh.quaternion.w).toBe(1)
  })

  test('interpolates between the last two fixed steps by alpha', async () => {
    const app = mk({ fixedHz: 10 }).add(Fixed, Movement)
    const mesh = box()
    app.spawn(Transform, Velocity({ x: 10 }), MeshRef(mesh)) // 1 unit per step
    await app.start(undefined, { loop: false })
    app.tick(0.1) // one step: x 0 → 1, alpha ≈ 0
    expect(app.time.tick).toBe(1)
    expect(mesh.position.x).toBeCloseTo(0, 5)
    app.tick(0.05) // no step, alpha 0.5
    expect(mesh.position.x).toBeCloseTo(0.5, 5)
    app.tick(0.03)
    expect(mesh.position.x).toBeCloseTo(0.8, 5)
  })

  test('Render-phase systems ordered between RenderSync and Draw see interpolated objects', async () => {
    const app = mk({ fixedHz: 10 }).add(Fixed, Movement)
    const mesh = box()
    app.spawn(Transform, Velocity({ x: 10 }), MeshRef(mesh))
    const seen: number[] = []
    const Follow = system(() => void seen.push(mesh.position.x), { name: 'Follow' })
    app.add(Render, Follow.after(RenderSync).before(Draw))
    await app.start(undefined, { loop: false })
    app.tick(0.1)
    app.tick(0.05)
    expect(seen.at(-1)).toBeCloseTo(0.5, 5)
    const order = app.systemsIn(Render).map((s) => s.name)
    expect(order.indexOf('Follow')).toBeGreaterThan(order.indexOf('RenderSync'))
    expect(order.indexOf('Follow')).toBeLessThan(order.indexOf('Draw'))
  })

  test('Teleported snaps instead of interpolating', async () => {
    const app = mk({ fixedHz: 10 })
    const mesh = box()
    const e = app.spawn(Transform, MeshRef(mesh))
    await app.start(undefined, { loop: false })
    app.tick(0.1)
    app.set(e, Transform, { x: 50 })
    e.add(Teleported)
    app.tick(0.15) // one step + half
    expect(mesh.position.x).toBeCloseTo(50, 5)
  })

  test('ChildOf composes world matrices', async () => {
    const app = mk()
    const parentMesh = box()
    const childMesh = box()
    const parent = app.spawn(Transform({ x: 2 }), MeshRef(parentMesh))
    const pt = { qx: 0, qy: 0, qz: 0, qw: 1 }
    setEuler(pt, 0, Math.PI / 2, 0)
    app.set(parent, Transform, pt)
    app.spawn(Transform({ x: 1 }), MeshRef(childMesh), ChildOf(parent))
    await app.start(undefined, { loop: false })
    app.render()
    expect(childMesh.position.x).toBeCloseTo(2, 5)
    expect(childMesh.position.z).toBeCloseTo(-1, 5)
  })

  test('siblings reuse ancestors only within one render, even when the frame counter is unchanged', async () => {
    const app = mk()
    const root = app.spawn(Transform({ x: 10 }))
    const parent = app.spawn(Transform({ x: 2 }), ChildOf(root))
    const a = box()
    const b = box()
    app.spawn(Transform({ x: 1 }), MeshRef(a), ChildOf(parent))
    // Put the second child beyond the original interpolation and slot buffers.
    for (let i = 0; i < 1024; i++) app.spawn(Velocity)
    app.spawn(Transform({ x: 3 }), MeshRef(b), ChildOf(parent))
    await app.start(undefined, { loop: false })
    app.render()
    expect([a.position.x, b.position.x]).toEqual([13, 15])
    app.set(root, Transform, { x: 20 })
    app.render()
    expect([a.position.x, b.position.x]).toEqual([23, 25])
  })

  test('2D mode uses an orthographic camera and Z-only rotation', async () => {
    const app = mk({ mode: '2d' })
    expect((app.res(Camera) as THREE.OrthographicCamera).isOrthographicCamera).toBe(true)
    const mesh = box()
    const e = app.spawn(Transform, MeshRef(mesh))
    const t = { qx: 0, qy: 0, qz: 0, qw: 1 }
    setEuler(t, 0.5, 0.3, 1)
    app.set(e, Transform, t)
    await app.start(undefined, { loop: false })
    app.render()
    expect(mesh.quaternion.x).toBe(0)
    expect(mesh.quaternion.y).toBe(0)
  })
})

test('core never imports Three.js', () => {
  const dir = `${import.meta.dir}/../src/core`
  for (const f of readdirSync(dir)) {
    const src = readFileSync(`${dir}/${f}`, 'utf8')
    expect({ f, three: /from ['"]three/.test(src.replace(/import type[^\n]*/g, '')) }).toEqual({ f, three: false })
  }
})

describe('instancing', () => {
  test('a warm draw uses the real buffers, expires next render and never displaces live instances', async () => {
    const { defineInstanced, InstanceSync, Instanced, InstanceColor, warmInstances } = await import('../src/index.ts')
    const key = defineInstanced('test-warm', { geometry: new THREE.BoxGeometry(), material: new THREE.MeshBasicMaterial(), capacity: 2 })
    let warming = true
    const warm = system(({ res }) => { if (warming) warmInstances(res, key, true) })
    const app = mk().add(Render, warm.after(InstanceSync).before(Draw))
    await app.start(undefined, { loop: false })
    app.render()
    const scene = app.res(Scene)
    const mesh = scene.getObjectByName('instanced:test-warm') as THREE.InstancedMesh
    const color = mesh.instanceColor!
    expect([mesh.visible, mesh.count, color.count]).toEqual([true, 1, 2])
    expect(app.query(Instanced)).toHaveLength(0)
    warming = false
    app.render()
    expect([mesh.visible, mesh.count]).toEqual([false, 0])
    warming = true
    app.spawn(Transform, Instanced(key), InstanceColor({ r: 0.5, g: 1, b: 0 }))
    app.spawn(Transform, Instanced(key))
    app.render()
    expect(scene.getObjectByName(mesh.name)).toBe(mesh)
    expect([mesh.visible, mesh.count]).toEqual([true, 2])
    expect(mesh.instanceColor).toBe(color)
    expect([...color.array]).toEqual([0.5, 1, 0, 1, 1, 1])
    warming = false
    app.spawn(Transform, Instanced(key))
    app.render()
    const grown = scene.getObjectByName(mesh.name) as THREE.InstancedMesh
    expect(grown.count).toBe(3)
    for (const e of [...app.query(Instanced)]) app.despawn(e)
    app.render()
    expect([grown.visible, grown.count]).toEqual([false, 0])
  })

  test('Instanced entities share one InstancedMesh per key, interpolated and coloured', async () => {
    const { defineInstanced, Instanced, InstanceColor } = await import('../src/index.ts')
    defineInstanced('test-bullet', { geometry: new THREE.SphereGeometry(0.1), material: new THREE.MeshBasicMaterial(), capacity: 2 })
    defineInstanced('test-tree', { geometry: new THREE.ConeGeometry(), material: new THREE.MeshBasicMaterial() })
    const app = mk()
    for (let i = 0; i < 5; i++) app.spawn(Transform({ x: i }), Instanced('test-bullet'), InstanceColor({ r: 1, g: 0, b: 0 }))
    app.spawn(Transform({ z: 3 }), Instanced('test-tree'))
    await app.start(undefined, { loop: false })
    app.render()
    const scene = app.res(Scene)
    const bullets = scene.getObjectByName('instanced:test-bullet') as THREE.InstancedMesh
    const trees = scene.getObjectByName('instanced:test-tree') as THREE.InstancedMesh
    expect(bullets.count).toBe(5)
    expect(bullets.instanceMatrix.count).toBe(8) // grew from 2 by doubling
    expect(trees.count).toBe(1)
    const m = new THREE.Matrix4()
    bullets.getMatrixAt(4, m)
    expect(new THREE.Vector3().setFromMatrixPosition(m).x).toBe(4)
    const c = new THREE.Color()
    bullets.getColorAt(0, c)
    expect([c.r, c.g, c.b]).toEqual([1, 0, 0])
    app.despawn(app.query(Instanced)[0]!)
    app.render()
    expect(bullets.count + trees.count).toBe(5)
  })

  test('unknown instanced keys name the fix', async () => {
    const { Instanced } = await import('../src/index.ts')
    const app = mk()
    app.spawn(Transform, Instanced('nope'))
    await app.start(undefined, { loop: false })
    expect(() => app.render()).toThrow("Call defineInstanced('nope', { geometry, material })")
  })
})

test('passes get a new Three node frame between display refreshes, never a double step', () => {
  const nodeFrame = { frameId: 2, update() { this.frameId++ } }
  const info = { autoReset: true, frame: 2, resets: 0, reset() { this.resets++ } }
  const begin = nodeFrameClock({ _nodes: { nodeFrame }, info })
  begin()
  expect(info.frame).toBe(2)
  begin()
  expect(info.frame).toBe(3)
  expect(info.resets).toBe(1)
  // Three has already advanced the clock on a display tick.
  info.frame = ++nodeFrame.frameId
  begin()
  expect(nodeFrame.frameId).toBe(4)
  expect(info.resets).toBe(1)
  info.autoReset = false
  begin()
  expect(info.frame).toBe(5)
  expect(info.resets).toBe(1)
})
