import { defineConfig } from 'vite'
import { relative, resolve } from 'node:path'
import { tanstackRouter } from '@tanstack/router-plugin/vite'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { sentryVitePlugin } from '@sentry/vite-plugin'
import { ffmpegCorePlugin } from './vite-plugin-ffmpeg-core.ts'
import { pandocWasmPlugin } from './vite-plugin-pandoc-wasm.ts'
import { wasmPreviewPlugin } from './vite-plugin-wasm-preview.ts'
import { seoPagesPlugin } from './vite-plugin-seo-pages.ts'
import { pdfAssetsPlugin } from './vite-plugin-pdf-assets.ts'
import { sourcemapCleanupPlugin } from './vite-plugin-sourcemap-cleanup.ts'
import { toolPrefetchPlugin } from './vite-plugin-tool-prefetch.ts'

const appShellChunk = 'app-shell'

export default defineConfig({
  build: {
    target: ['chrome135', 'safari26', 'firefox140'],
    // Maps stay build-only: Sentry receives them during the build and the
    // cleanup plugin keeps them out of the published output. 'hidden' keeps
    // map references out of the shipped JavaScript and CSS.
    sourcemap: 'hidden',
    modulePreload: { polyfill: false },
    rolldownOptions: {
      output: {
        codeSplitting: {
          // Pack the static startup graph together. Routes and engines reached
          // through dynamic imports still get their own chunks.
          groups: [{ name: appShellChunk, tags: ['$initial'] }],
        },
      },
    },
  },
  optimizeDeps: {
    include: ['@pdf-lib/fontkit', 'qrcode'],
    exclude: [
      '@ffmpeg/core-mt',
      '@ffmpeg/ffmpeg',
      '@ffmpeg/util',
      '7z-wasm',
      '@imagemagick/magick-wasm',
      'libimagequant-wasm',
      'pdfjs-dist',
      'tesseract.js',
      'tesseract.js-core',
      'onnxruntime-web/wasm',
      '@uswriting/exiftool',
      'hash-wasm',
      'pandoc-wasm',
      '@myriaddreamin/typst.ts',
      '@myriaddreamin/typst-ts-web-compiler',
    ],
  },
  resolve: {
    tsconfigPaths: true,
  },
  plugins: [
    ffmpegCorePlugin(),
    pandocWasmPlugin(),
    pdfAssetsPlugin(),
    toolPrefetchPlugin(appShellChunk),
    wasmPreviewPlugin(),
    tailwindcss(),
    tanstackRouter({ target: 'react', autoCodeSplitting: true }),
    react(),
    seoPagesPlugin(),
    sentryVitePlugin({
      authToken: process.env.SENTRY_AUTH_TOKEN,
      org: 'happy-human',
      project: 'toolbox-react',
      telemetry: false,
      sourcemaps: {
        // Vite writes sources relative to each map; Sentry expects paths
        // relative to the repository root so events resolve to repo files.
        rewriteSources: (source, _map, context) =>
          relative(
            process.cwd(),
            resolve(context?.mapDir ?? process.cwd(), source),
          ),
      },
    }),
    sourcemapCleanupPlugin(),
  ],
  server: {
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
  },
  assetsInclude: ['**/*.wasm'],
  worker: {
    format: 'es',
  },
})
