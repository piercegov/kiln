import { defineConfig } from 'vite'
import { kiln } from 'kiln-ecs/vite'

export default defineConfig({
  plugins: [kiln()],
  cacheDir: process.env.KILN_TEST_CACHE_DIR,
  // Kiln imports the renderer dynamically. Discover it with the scene's
  // static imports so an initial optimisation can't invalidate the request.
  optimizeDeps: { include: ['three/webgpu'] },
})
