/**
 * Cloudflare Worker that serves static assets from dist/.
 *
 * Redirect mixed-case app paths to their canonical URLs.
 * Cache Vite's fingerprinted assets for one year.
 *
 * WASM files are pre-compressed with gzip during the build step
 * (scripts/compress-wasm.mjs). This worker intercepts those requests
 * and sets the correct Content-Encoding so browsers decompress them
 * transparently. All other requests are passed through unchanged.
 *
 * Source maps are build-only artifacts: the build uploads them to Sentry
 * and never publishes them. Their URLs are rejected here as well, so a
 * stale deploy or a client holding an old ETag still cannot read them.
 */

import { categoryRedirects, toolPaths } from './lib/toolPaths.ts'

interface Env {
  ASSETS: { fetch: (request: Request) => Promise<Response> }
}

const canonicalPaths = new Map<string, string>([
  ...Object.values(toolPaths).map((path) => [path, path] as const),
  ...Object.entries(categoryRedirects),
])

// Assets can carry the content hash in their filename or enclosing directory.
const fingerprintedAssetPath = /^\/assets\/[^/]+-[\w-]{8}(?:\/|(?:\.[^/.]+)+$)/

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    const lowercasePath = url.pathname.toLowerCase()
    if (
      url.pathname !== lowercasePath &&
      (request.method === 'GET' || request.method === 'HEAD')
    ) {
      const canonical = canonicalPaths.get(lowercasePath.replace(/\/$/, ''))
      if (canonical) {
        url.pathname = canonical
        return Response.redirect(url, 301)
      }
    }

    // Source maps are uploaded to Sentry during the build and never
    // published. Deny their URLs outright — without an ETag to revalidate
    // and without caching — so old deploys cannot leak them either.
    if (url.pathname.endsWith('.map')) {
      return new Response(null, {
        status: 404,
        headers: { 'Cache-Control': 'no-store' },
      })
    }

    const response = await env.ASSETS.fetch(request)
    const cacheAsset =
      (response.status === 200 || response.status === 304) &&
      fingerprintedAssetPath.test(url.pathname)
    const serveGzippedWasm = url.pathname.endsWith('.wasm') && response.ok
    if (!cacheAsset && !serveGzippedWasm) return response

    const headers = new Headers(response.headers)
    if (cacheAsset) {
      // A 304 can refresh the policy of an already cached response.
      headers.set('Cache-Control', 'public, max-age=31536000, immutable')
    }
    if (serveGzippedWasm) {
      headers.set('Content-Encoding', 'gzip')
      headers.set('Content-Type', 'application/wasm')
    }

    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
      // @ts-expect-error — Workers uses this to avoid recompressing gzip files.
      encodeBody: serveGzippedWasm ? 'manual' : 'automatic',
    })
  },
}
