import { describe, expect, test } from 'bun:test'
import { $ } from 'bun'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveConfig } from 'vite'
import { factoryKinds, kiln, shotPage } from '../src/tooling/vite.ts'
import { shotPlan } from '../src/cli/shot.ts'
import { parseArgs } from '../src/cli/args.ts'
import { addNames } from '../src/tooling/names.ts'

// CI runners have no GPU, and WebGPU on them logs device errors; WebGL2 (SwiftShader) renders cleanly.
const gpu = process.env.CI ? ['--webgl'] : []

// Keep passing browser runs quiet, but include the CLI's error and the
// page's console output when a renderer fails to start or draw.
function shotResult(r: $.ShellOutput) {
  const stdout = r.stdout.toString().trim()
  const report = `kiln shot exited ${r.exitCode}\n${stdout}\n${r.stderr.toString()}`
  let result
  try {
    result = JSON.parse(stdout.split('\n').pop()!)
  } catch (cause) {
    throw new Error(report, { cause })
  }
  expect(result.ok, report).toBe(true)
  return result
}

describe('vite plugin', () => {
  test('factoryKinds tells system-only modules apart', () => {
    expect(factoryKinds('export const A = system(() => {})\nexport const B = system([X], f)')).toEqual(['system', 'system'])
    expect(factoryKinds('export const T = trait({ x: 0 })\nexport const H = event<{ a: 1 }>()')).toEqual(['trait', 'event'])
  })

  test('names transform wraps the whole call, at any depth', () => {
    const src = [
      'export const Hit = event<{ a: number }>()',
      'function f() {',
      '  const Movement = system([Mut(Transform), trait()], ([t]) => { t.x += ")" + `${1}` }).named("M2")',
      '}',
      'const R = /\\)/.test("x") ? 1 : 2',
    ].join('\n')
    const out = addNames(src)!
    const N = '(globalThis.__kiln_named ?? ((_n, v) => v))'
    expect(out).toContain(`export const Hit = ${N}("Hit", event<{ a: number }>())`)
    expect(out).toContain(`const Movement = ${N}("Movement", system([Mut(Transform), trait()], ([t]) => { t.x += ")" + \`\${1}\` })).named("M2")`)
    expect(out).toContain('const R = /\\)/.test')
    expect(() => new Function(out.replace(/export /g, '').replace(/<\{ a: number \}>/, ''))).not.toThrow()
  })

  test("the shot page is the game's index.html with its boot script swapped for the shot runner", () => {
    const index = `<!doctype html><html><head><style>.card{color:red}</style><script>window.x=1</script></head>
<body><div id="hud"></div><canvas id="game"></canvas>
<script type="module">
  import { boot } from 'kiln-ecs/browser'
  import main from './src/main.ts'
  boot(main)
</script><script type="module" src="/src/extra.ts"></script></body></html>`
    const page = shotPage('src/main.ts', index)
    expect(page).toContain('<style>.card{color:red}</style>')
    expect(page).toContain('<script>window.x=1</script>')
    expect(page).toContain('<div id="hud"></div><canvas id="game"></canvas>')
    expect(page).not.toContain('boot(main)')
    expect(page).not.toContain('extra.ts')
    expect(page).toContain("shot(main, document.querySelector('canvas'))")
    expect(page.indexOf('shot(main')).toBeLessThan(page.indexOf('</body>'))
    expect(shotPage('src/main.ts')).toContain('<canvas id="kiln"></canvas>')
  })

  test('dedupes three and koota, so a linked kiln shares them with the game', async () => {
    const config = await resolveConfig({ configFile: false, logLevel: 'silent', plugins: [kiln()] }, 'serve')
    expect(config.resolve.dedupe).toEqual(expect.arrayContaining(['three', 'koota']))
  })

  test('keeps kiln-ecs out of pre-bundling, so the names transform reaches its own traits', async () => {
    const config = await resolveConfig({ configFile: false, logLevel: 'silent', plugins: [kiln()] }, 'serve')
    expect(config.optimizeDeps.exclude).toContain('kiln-ecs')
  })
})

describe('kiln shot', () => {
  const scene = `${import.meta.dir}/fixtures/scene`
  // Another shot or dev server can replace Vite's prebundled Three modules
  // between requests, causing a 504. Isolate the cache and output together.
  async function render(args: string[] = []) {
    const dir = mkdtempSync(join(tmpdir(), 'kiln-shot-'))
    const out = join(dir, 'frame.png')
    try {
      const r = await $`bun src/cli/kiln.ts shot --json --steps 30 ${args} --cwd test/fixtures/scene ${out}`
        .cwd(`${import.meta.dir}/..`)
        .env({ ...process.env, KILN_TEST_CACHE_DIR: join(dir, '.vite') })
        .nothrow()
        .quiet()
      const result = shotResult(r)
      expect(existsSync(out)).toBe(true)
      expect(Bun.file(out).size).toBeGreaterThan(2000)
      return result
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  test('--setup, --input and --recording become the page plan, with errors that name the fix', () => {
    const plan = shotPlan(parseArgs(['--setup', 'shots/advance.ts', '--input', '[{"frame":1,"tap":"jump"}]']), scene)
    expect(plan.setup).toBe(`/@fs/${`${scene}/shots/advance.ts`.replace(/^\/+/, '')}`)
    expect(plan.input).toEqual([{ frame: 1, tap: 'jump' }])
    expect(() => shotPlan(parseArgs(['--setup', 'nope.ts']), scene)).toThrow('default export is (app) => void')
    expect(() => shotPlan(parseArgs(['--input', '{"frame":1}']), scene)).toThrow('a JSON array')
    expect(() => shotPlan(parseArgs(['--recording', 'kiln.config.ts']), scene)).toThrow()
    expect(() => shotPlan(parseArgs(['--recording', '{"kiln":"x"}']), scene)).toThrow('not a Kiln recording')
  })

  test(
    'renders a frame in headless Chromium',
    async () => {
      const res = await render()
      expect(res.tick).toBe(30)
      expect(['webgpu', 'webgl2']).toContain(res.backend)
    },
    90_000,
  )

  test(
    'runs a setup module and an input script before the steps',
    async () => {
      const input = '[{"frame":1,"tap":"jump"}]'
      const res = await render([...gpu, '--setup', 'shots/advance.ts', '--input', input])
      expect(res.errors).toEqual([])
      expect(res.tick).toBe(35) // 5 from the setup module, 30 from --steps
    },
    90_000,
  )
})
