import { glob, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import MagicString from 'magic-string'
import type { Plugin } from 'vite'

// libimagequant-wasm embeds its prebuilt worker as a string that still
// carries the package author's own sourcemap reference.
const embeddedWorkerReference = /\\n\/\/# sourceMappingURL=[^\s"\\]*\.map/g

/**
 * Production source maps exist only so the Sentry plugin can upload them
 * during its writeBundle hook. Keep the published output free of them:
 * strip stray map references from transformed modules and, once every
 * plugin is done writing, remove the map files themselves — whether or
 * not an upload actually happened.
 */
export function sourcemapCleanupPlugin(): Plugin {
  let outDir: string
  return {
    name: 'toolbox-sourcemap-cleanup',
    apply: 'build',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir)
    },
    transform: {
      filter: { id: /node_modules\/libimagequant-wasm\// },
      handler(code) {
        if (!embeddedWorkerReference.test(code)) return null
        const cleaned = new MagicString(code)
        cleaned.replace(embeddedWorkerReference, '')
        return {
          code: cleaned.toString(),
          map: cleaned.generateMap({ hires: 'boundary' }),
        }
      },
    },
    async closeBundle() {
      for await (const entry of glob('**/*.map', { cwd: outDir })) {
        await rm(resolve(outDir, entry))
      }
    },
  }
}
