// @vitest-environment node
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { glob, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { SourceMap } from 'node:module'
import type { SourceMapPayload } from 'node:module'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { unzipSync } from 'fflate'
import { expect, test } from 'vitest'

const root = fileURLToPath(new URL('../../', import.meta.url))
const dist = join(root, 'dist')
const viteBin = join(
  dirname(fileURLToPath(import.meta.resolve('vite/package.json'))),
  'bin',
  'vite.js',
)

interface RecordedRequest {
  method: string
  path: string
  authorization: string | undefined
}

interface AssembleRequest {
  checksum: string
  chunks: string[]
  projects: string[]
}

interface Receiver {
  url: string
  requests: RecordedRequest[]
  assembleRequests: AssembleRequest[]
  chunks: ReadonlyMap<string, Buffer>
  close: () => Promise<void>
}

/** A local Sentry receiver that answers the upload flow normally. */
async function startReceiver(): Promise<Receiver> {
  const requests: RecordedRequest[] = []
  const assembleRequests: AssembleRequest[] = []
  const chunks = new Map<string, Buffer>()
  let receiverUrl = ''

  const respond = (response: ServerResponse, body: unknown, status = 200) => {
    response.writeHead(status, { 'content-type': 'application/json' })
    response.end(JSON.stringify(body))
  }
  const route = async (
    request: IncomingMessage,
    rawBody: Buffer,
    response: ServerResponse,
  ) => {
    const method = request.method ?? 'GET'
    const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
    requests.push({
      method,
      path,
      authorization: request.headers.authorization,
    })

    if (method === 'GET' && /^\/api\/0\/organizations\/[^/]+\/$/.test(path)) {
      return respond(response, {})
    }
    if (method === 'GET' && path.endsWith('/repos/')) {
      return respond(response, [])
    }
    if (method === 'POST' && path.endsWith('/releases/')) {
      return respond(response, {})
    }
    if (method === 'PUT' && /\/releases\/[^/]+\/$/.test(path)) {
      return respond(response, {})
    }
    if (method === 'POST' && /\/releases\/[^/]+\/deploys\/$/.test(path)) {
      return respond(response, {})
    }
    if (method === 'GET' && path.endsWith('/chunk-upload/')) {
      return respond(response, {
        url: `${receiverUrl}${path}`,
        chunkSize: 8 * 1024 * 1024,
        chunksPerRequest: 64,
        maxRequestSize: 32 * 1024 * 1024,
        maxFileSize: 2 * 1024 * 1024 * 1024,
        maxWait: 60_000,
        hashAlgorithm: 'sha1',
        concurrency: 4,
        compression: [],
      })
    }
    if (method === 'POST' && path.endsWith('/chunk-upload/')) {
      const form = await new Request('http://127.0.0.1', {
        method: 'POST',
        headers: { 'content-type': request.headers['content-type'] ?? '' },
        body: new Uint8Array(rawBody),
      }).formData()
      const file = form.get('file')
      if (!(file instanceof File)) {
        throw new Error('chunk upload arrived without its file part')
      }
      chunks.set(file.name, Buffer.from(await file.arrayBuffer()))
      response.writeHead(200)
      response.end()
      return
    }
    if (method === 'POST' && path.endsWith('/artifactbundle/assemble/')) {
      const assemble = JSON.parse(rawBody.toString('utf8')) as AssembleRequest
      assembleRequests.push(assemble)
      // Ask for every chunk once, then confirm the assembled bundle.
      return respond(
        response,
        assembleRequests.length === 1
          ? { state: 'not_found', missingChunks: assemble.chunks }
          : { state: 'ok' },
      )
    }
    respond(response, { detail: 'not found' }, 404)
  }
  const handle = async (
    request: IncomingMessage,
    rawBody: Buffer,
    response: ServerResponse,
  ) => {
    try {
      await route(request, rawBody, response)
    } catch {
      if (!response.headersSent) response.writeHead(500)
      response.end()
    }
  }

  const server = createServer((request, response) => {
    const body: Buffer[] = []
    request.on('data', (chunk: Buffer) => {
      body.push(chunk)
    })
    request.on('end', () => {
      void handle(request, Buffer.concat(body), response)
    })
  })
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })
  const { port } = server.address() as AddressInfo
  receiverUrl = `http://127.0.0.1:${port}`
  return {
    url: receiverUrl,
    requests,
    assembleRequests,
    chunks,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
      }),
  }
}

/** Run the production build with an isolated Sentry CLI state. */
async function runBuild(env: Record<string, string>): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'toolbox-build-home-'))
  try {
    const cleanEnv = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith('SENTRY_')),
    )
    return await new Promise<string>((resolve, reject) => {
      let output = ''
      const build = spawn(process.execPath, [viteBin, 'build'], {
        cwd: root,
        env: {
          ...cleanEnv,
          HOME: home,
          XDG_CONFIG_HOME: join(home, '.config'),
          SENTRY_CLI_NO_UPDATE_CHECK: '1',
          SENTRY_CLI_NO_TELEMETRY: '1',
          ...env,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      build.stdout.on('data', (data: Buffer) => {
        output += data.toString()
      })
      build.stderr.on('data', (data: Buffer) => {
        output += data.toString()
      })
      build.once('error', reject)
      build.once('exit', (code) => {
        if (code === 0) resolve(output)
        else {
          reject(
            new Error(`vite build exited with ${String(code)}:\n${output}`),
          )
        }
      })
    })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}

/** The public boundary: no standalone maps, no map addresses anywhere. */
async function expectNoPublishedMaps() {
  const maps = await Array.fromAsync(glob('**/*.map', { cwd: dist }))
  expect(maps, 'dist must not publish standalone build maps').toEqual([])
  for await (const file of glob('**/*.{html,js,css}', { cwd: dist })) {
    const content = await readFile(join(dist, file), 'utf8')
    expect(
      content.includes('sourceMappingURL'),
      `${file} must not carry a map address or an inline map`,
    ).toBe(false)
  }
}

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  )

/** Every resource the pages and the engine manifest point at must ship. */
async function expectPublishedResources() {
  const references = new Set<string>()
  for await (const page of glob('**/*.html', { cwd: dist })) {
    const html = await readFile(join(dist, page), 'utf8')
    for (const match of html.matchAll(/(?:src|href)="(\/[^"]+)"/g)) {
      references.add(match[1])
    }
  }
  const missing: string[] = []
  for (const reference of references) {
    // Route links are covered by the SEO suite; file references must exist.
    if (!reference.startsWith('/assets/') && !/\.[a-z0-9]+$/.test(reference)) {
      continue
    }
    if (!(await exists(join(dist, reference)))) missing.push(reference)
  }
  const manifest = JSON.parse(
    await readFile(join(dist, 'tool-engine-prefetch.json'), 'utf8'),
  ) as Record<string, string[]>
  for (const files of Object.values(manifest)) {
    for (const file of files) {
      if (!(await exists(join(dist, file)))) missing.push(`/${file}`)
    }
  }
  expect(missing, 'referenced resources missing from dist').toEqual([])
}

/** Locate the generated position of a string literal in an emitted chunk. */
function generatedPosition(code: string, anchor: RegExp) {
  const match = anchor.exec(code)
  expect(match, `generated code must contain ${anchor.source}`).not.toBeNull()
  if (!match) throw new Error('unreachable')
  const index = match.index + match[0].indexOf(match[1])
  const lines = code.slice(0, index).split('\n')
  return { line: lines.length - 1, column: lines[lines.length - 1].length }
}

/** Resolve a generated position through an uploaded map. */
function originalPositionFor(
  payload: unknown,
  code: string,
  anchor: RegExp,
): { originalSource: string; originalLine: number; originalColumn: number } {
  const { line, column } = generatedPosition(code, anchor)
  const entry = new SourceMap(payload as SourceMapPayload).findEntry(
    line,
    column,
  )
  expect(
    'originalSource' in entry,
    'generated position must map back to a source',
  ).toBe(true)
  if (!('originalSource' in entry)) throw new Error('unreachable')
  return entry
}

/** The repo position of a string literal, computed from the source itself. */
async function repoPosition(file: string, lineAnchor: string, literal: string) {
  const lines = (await readFile(join(root, file), 'utf8')).split('\n')
  const line = lines.findIndex((text) => text.includes(lineAnchor))
  expect(line, `${file} must contain ${lineAnchor}`).toBeGreaterThanOrEqual(0)
  return { line, column: lines[line].indexOf(literal) }
}

async function readDistAsset(pattern: string) {
  const [file] = await Array.fromAsync(glob(pattern, { cwd: dist }))
  expect(file, `${pattern} must be emitted`).toBeDefined()
  return { file, code: await readFile(join(dist, file), 'utf8') }
}

const debugIdOf = (code: string) => {
  const match = /sentry-dbid-([0-9a-f-]{36})/.exec(code)
  expect(match, 'emitted chunk must carry its debug id').not.toBeNull()
  return match?.[1] ?? ''
}

test('publishes the site without maps or upload requests when upload is not configured', async () => {
  const receiver = await startReceiver()
  try {
    // The destination is known but no credentials are configured.
    await runBuild({ SENTRY_URL: receiver.url })
    expect(receiver.requests).toEqual([])
    await expectNoPublishedMaps()
    await expectPublishedResources()
  } finally {
    await receiver.close()
  }
}, 120_000)

test('uploads maps to the configured receiver while keeping them out of the site', async () => {
  const receiver = await startReceiver()
  try {
    await runBuild({
      SENTRY_AUTH_TOKEN: 'test-token',
      SENTRY_URL: receiver.url,
    })

    expect(receiver.requests.length).toBeGreaterThan(0)
    for (const request of receiver.requests) {
      expect(request.authorization).toBe('Bearer test-token')
    }
    const endpoints = receiver.requests.map(
      (request) => `${request.method} ${request.path}`,
    )
    expect(
      endpoints.some(
        (endpoint) =>
          endpoint.startsWith('POST') &&
          endpoint.endsWith('/artifactbundle/assemble/'),
      ),
      'the receiver must get the artifact bundle',
    ).toBe(true)

    // Reassemble the uploaded artifact bundle from its chunks.
    const [assemble] = receiver.assembleRequests
    expect(assemble, 'the receiver must get an assemble request').toBeDefined()
    expect(assemble.projects).toEqual(['toolbox-react'])
    const parts: Buffer[] = []
    for (const sha1 of assemble.chunks) {
      const chunk = receiver.chunks.get(sha1)
      expect(chunk, `chunk ${sha1} must be uploaded`).toBeDefined()
      if (chunk) parts.push(chunk)
    }
    const bundle = Buffer.concat(parts)
    expect(createHash('sha1').update(bundle).digest('hex')).toBe(
      assemble.checksum,
    )
    const entries = unzipSync(bundle)
    const manifest = JSON.parse(
      new TextDecoder().decode(entries['manifest.json']),
    ) as { org: string; project: string }
    expect(manifest).toMatchObject({
      org: 'happy-human',
      project: 'toolbox-react',
    })

    // The public output still satisfies the boundary.
    await expectNoPublishedMaps()
    await expectPublishedResources()

    const uploadedMap = (debugId: string) => {
      const name = Object.keys(entries).find(
        (entry) =>
          entry.startsWith(`_/_/${debugId}-`) && entry.endsWith('.js.map'),
      )
      expect(name, `the receiver must get the map for ${debugId}`).toBeDefined()
      return JSON.parse(
        new TextDecoder().decode(entries[name ?? '']),
      ) as unknown
    }

    // The homepage script: one generated position back to its repo source.
    const appShell = await readDistAsset('assets/app-shell-*.js')
    const homePosition = originalPositionFor(
      uploadedMap(debugIdOf(appShell.code)),
      appShell.code,
      /id:(["'`])tool-search\1/,
    )
    const homeExpected = await repoPosition(
      'src/routes/index.tsx',
      'id="tool-search"',
      '"tool-search"',
    )
    expect(homePosition.originalSource).toBe('src/routes/index.tsx')
    expect(homePosition.originalLine).toBe(homeExpected.line)
    expect(homePosition.originalColumn).toBe(homeExpected.column)

    // An on-demand tool script: one generated position back to its source.
    const qrTool = await readDistAsset('assets/utilities.qr-*.js')
    const toolPosition = originalPositionFor(
      uploadedMap(debugIdOf(qrTool.code)),
      qrTool.code,
      /security:(["'`])WPA\1/,
    )
    const toolExpected = await repoPosition(
      'src/routes/utilities.qr.tsx',
      "security: 'WPA'",
      "'WPA'",
    )
    expect(toolPosition.originalSource.split('?')[0]).toBe(
      'src/routes/utilities.qr.tsx',
    )
    expect(toolPosition.originalLine).toBe(toolExpected.line)
    expect(toolPosition.originalColumn).toBe(toolExpected.column)
  } finally {
    await receiver.close()
  }
}, 120_000)
