/**
 * Optional Web-profile routes: signed Artifact delivery plus a same-origin
 * Settings/health endpoint. The browser never receives credential values and
 * connection tests run only after an explicit POST action.
 * @module dsh-vision-toolkit/web
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from 'cordis'
import type { CredentialInfo } from '@deepseek-ai/dsh-credentials'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { SettingsConflictError, type SettingsDescriptor } from '@deepseek-ai/dsh-settings'
// Type-only import activates the optional httpServer Context declaration.
import type {} from '@deepseek-ai/dsh-host-webserver'
import { randomUUID } from 'node:crypto'
import { mkdir, readdir, realpath, stat, unlink, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { ArtifactAccessController, ARTIFACT_ROUTE_PREFIX } from './artifact-access.ts'
import { isWithin } from './paths.ts'
import {
  resolveConfig,
  VISION_TOOLKIT_SETTINGS_NAMESPACE,
  type ResolvedVisionToolkitConfig,
  type VisionToolkitConfig,
} from './config.ts'
import type { VisionToolkitHealthResult } from './runtime.ts'
import {
  VisionToolkitRuntimeManager,
  type PreparedRuntimeGeneration,
  type RuntimeManagerStatus,
} from './runtime-manager.ts'
import { PLUGIN_VERSION, UPSTREAM_COMMIT, UPSTREAM_REPOSITORY, UPSTREAM_VERSION } from './version.ts'

/** Exact route used by the browser Settings page. */
export const SETTINGS_ROUTE = '/_dsh/vision-toolkit/settings'

/** Exact route used by the browser paste-inbox bridge. */
export const INBOX_ROUTE = '/_dsh/vision-toolkit/inbox'

const INBOX_EXTENSIONS: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
}

const INBOX_MAX_JSON_BYTES = 64 * 1024 * 1024
const INBOX_RETENTION_MS = 24 * 60 * 60 * 1000

interface InboxRequest {
  /** Session workspace root reported by the browser; validated server-side. */
  cwd?: string
  mediaType: string
  /** Full `data:<media-type>;base64,...` URL produced by FileReader. */
  data: string
  name?: string
}

interface InboxValue {
  path: string
  relative: string
  name?: string
  bytes: number
  mediaType: string
}

/** Minimal workspace-registry face used to fence the inbox write directory. */
interface WorkspaceRegistryLike {
  list(): readonly { path: string }[]
}

function parseInboxRequest(value: unknown): InboxRequest {
  if (!isRecord(value)) throw new TypeError('inbox request must be an object')
  if (typeof value.mediaType !== 'string') throw new TypeError('inbox.mediaType must be a string')
  if (typeof value.data !== 'string') throw new TypeError('inbox.data must be a string')
  if (value.cwd !== undefined && typeof value.cwd !== 'string') throw new TypeError('inbox.cwd must be a string')
  if (value.name !== undefined && typeof value.name !== 'string') throw new TypeError('inbox.name must be a string')
  return {
    ...(value.cwd === undefined ? {} : { cwd: value.cwd }),
    mediaType: value.mediaType,
    data: value.data,
    ...(value.name === undefined ? {} : { name: value.name }),
  }
}

/** Minimal magic-byte admission so the inbox never stores a disguised payload. */
function looksLikeImage(bytes: Buffer, mediaType: string): boolean {
  if (mediaType === 'image/png') return bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
  if (mediaType === 'image/jpeg') return bytes.length > 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
  if (mediaType === 'image/webp') return bytes.length > 12 && bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP'
  if (mediaType === 'image/gif') return bytes.length > 6 && /^GIF8[79]a$/.test(bytes.subarray(0, 6).toString('latin1'))
  return false
}

/** Public Settings snapshot; credential values are deliberately impossible here. */
export interface VisionToolkitSettingsSnapshot {
  schemaVersion: 1
  writable: boolean
  settings: {
    value: VisionToolkitConfig
    user?: unknown
    base?: unknown
    revision: number
    applies: 'live'
  }
  credential: {
    ref: string
    configured: boolean
    source?: string
    writable: boolean
  }
  runtime: RuntimeManagerStatus
  release: {
    pluginVersion: string
    upstreamRepository: string
    upstreamVersion: string
    upstreamCommit: string
  }
  artifactRouteAvailable: boolean
}

interface SaveRequest {
  action: 'save'
  expectedRevision: number
  value: VisionToolkitConfig
}

interface HealthRequest {
  action: 'health'
  testConnection: boolean
}

type SettingsRequest = SaveRequest | HealthRequest

interface JsonError {
  ok: false
  error: { code: string; message: string }
}

interface JsonSuccess<T> {
  ok: true
  value: T
}

type JsonResponse<T> = JsonSuccess<T> | JsonError

/** Minimal runtime-manager face used by the Web route and its tests. */
export interface WebRuntimeManager {
  readonly ready: boolean
  current(): ReturnType<VisionToolkitRuntimeManager['current']>
  prepareCandidate(raw: VisionToolkitConfig): Promise<PreparedRuntimeGeneration>
  activateCandidate(candidate: PreparedRuntimeGeneration): void
  recordFailure(error: unknown): void
  status(): RuntimeManagerStatus
}

/** Callback invoked when a Settings save makes the first runtime available. */
export type RuntimeActivated = () => void

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function descriptorOf(ctx: Context): SettingsDescriptor {
  const descriptor = ctx.settings.describe().find(row => row.ns === VISION_TOOLKIT_SETTINGS_NAMESPACE)
  if (descriptor === undefined) throw new Error('vision-toolkit Settings namespace is not registered')
  return descriptor
}

function responseJson<T>(res: ServerResponse, status: number, body: JsonResponse<T>): void {
  const bytes = Buffer.from(JSON.stringify(body))
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Content-Length', String(bytes.length))
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'")
  res.writeHead(status)
  res.end(bytes)
}

function requestError(res: ServerResponse, status: number, code: string, message: string): void {
  responseJson(res, status, { ok: false, error: { code, message } })
}

function sameOriginPost(req: IncomingMessage): boolean {
  const fetchSite = req.headers['sec-fetch-site']
  if (fetchSite === 'cross-site') return false
  const origin = req.headers.origin
  if (origin === undefined) return fetchSite === 'same-origin' || fetchSite === 'same-site' || fetchSite === 'none'
  const host = req.headers.host
  if (host === undefined) return false
  try {
    const parsed = new URL(origin)
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.host === host
  } catch {
    return false
  }
}

async function readJson(req: IncomingMessage, maxBytes = 64 * 1024): Promise<unknown> {
  const contentType = req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase()
  if (contentType !== 'application/json') throw new TypeError('Content-Type must be application/json')
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of req) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    bytes += part.length
    if (bytes > maxBytes) throw new RangeError(`request body exceeds ${maxBytes} bytes`)
    chunks.push(part)
  }
  if (chunks.length === 0) throw new TypeError('request body is empty')
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
}

function parseRequest(value: unknown): SettingsRequest {
  if (!isRecord(value) || typeof value.action !== 'string') throw new TypeError('request action is required')
  if (value.action === 'health') {
    if (typeof value.testConnection !== 'boolean') throw new TypeError('health.testConnection must be boolean')
    return { action: 'health', testConnection: value.testConnection }
  }
  if (value.action === 'save') {
    if (!Number.isSafeInteger(value.expectedRevision) || (value.expectedRevision as number) < 0) {
      throw new TypeError('save.expectedRevision must be a non-negative integer')
    }
    if (!isRecord(value.value)) throw new TypeError('save.value must be an object')
    return {
      action: 'save',
      expectedRevision: value.expectedRevision as number,
      value: value.value as VisionToolkitConfig,
    }
  }
  throw new TypeError(`unsupported action: ${value.action}`)
}

function publicMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/** Same-origin Settings and health handler. */
export class VisionToolkitWebBackend {
  constructor(
    private readonly ctx: Context,
    private readonly manager: WebRuntimeManager,
    private readonly artifacts: ArtifactAccessController,
    private readonly onRuntimeActivated: RuntimeActivated,
  ) {}

  private async credential(config: ResolvedVisionToolkitConfig): Promise<CredentialInfo> {
    return this.ctx.credentials.describe(credentialRef(String(config.provider.credential)))
  }

  /** Build the current settings/runtime/credential snapshot without secrets. */
  async snapshot(): Promise<VisionToolkitSettingsSnapshot> {
    const descriptor = descriptorOf(this.ctx)
    const value = descriptor.value as VisionToolkitConfig
    const resolved = resolveConfig(value)
    const credential = await this.credential(resolved)
    return {
      schemaVersion: 1,
      writable: this.ctx.settings.writable,
      settings: {
        value,
        ...(descriptor.user === undefined ? {} : { user: descriptor.user }),
        ...(descriptor.base === undefined ? {} : { base: descriptor.base }),
        revision: descriptor.revision,
        applies: 'live',
      },
      credential: {
        ref: String(resolved.provider.credential),
        configured: credential.configured,
        ...(credential.source === undefined ? {} : { source: credential.source }),
        writable: credential.writable,
      },
      runtime: this.manager.status(),
      release: {
        pluginVersion: PLUGIN_VERSION,
        upstreamRepository: UPSTREAM_REPOSITORY,
        upstreamVersion: UPSTREAM_VERSION,
        upstreamCommit: UPSTREAM_COMMIT,
      },
      artifactRouteAvailable: this.artifacts.routeAvailable,
    }
  }

  private async save(request: SaveRequest): Promise<VisionToolkitSettingsSnapshot> {
    if (!this.ctx.settings.writable) throw new Error('settings provider is read-only')
    let candidate: PreparedRuntimeGeneration
    try {
      candidate = await this.manager.prepareCandidate(request.value)
    } catch (error) {
      this.manager.recordFailure(error)
      throw error
    }
    await this.ctx.settings.replace(
      VISION_TOOLKIT_SETTINGS_NAMESPACE,
      request.value as object,
      request.expectedRevision,
    )
    this.manager.activateCandidate(candidate)
    this.onRuntimeActivated()
    return this.snapshot()
  }

  private async health(request: HealthRequest, req: IncomingMessage): Promise<VisionToolkitHealthResult> {
    if (!this.manager.ready) throw new Error('runtime is not ready; fix Settings and save a valid configuration first')
    const controller = new AbortController()
    const abort = (): void => { controller.abort() }
    req.once('aborted', abort)
    req.socket.once('close', abort)
    try {
      return await this.manager.current().health(request.testConnection, {
        signal: controller.signal,
        workspace: process.cwd(),
        sessionId: 'vision-toolkit-settings',
      })
    } finally {
      req.off('aborted', abort)
      req.socket.off('close', abort)
    }
  }

  /** Handle the browser paste-inbox upload route. */
  async handleInbox(req: IncomingMessage, res: ServerResponse, workspaceRegistry?: WorkspaceRegistryLike): Promise<void> {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST')
      requestError(res, 405, 'method-not-allowed', 'Use POST')
      return
    }
    if (!sameOriginPost(req)) {
      requestError(res, 403, 'origin-rejected', 'The request must originate from this DSH Web application')
      return
    }
    let parsed: InboxRequest
    try {
      parsed = parseInboxRequest(await readJson(req, INBOX_MAX_JSON_BYTES))
    } catch (error) {
      requestError(res, error instanceof RangeError ? 413 : 400, 'invalid-request', publicMessage(error))
      return
    }
    try {
      const resolved = resolveConfig(descriptorOf(this.ctx).value as VisionToolkitConfig)
      const match = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([a-z0-9+/=\r\n]+)$/i.exec(parsed.data)
      if (match === null || match[1] === undefined || match[2] === undefined) {
        throw new TypeError('inbox.data must be a base64 image data URL')
      }
      const mediaType = match[1] === 'image/jpg' ? 'image/jpeg' : match[1]
      if (parsed.mediaType !== 'image/jpg' && parsed.mediaType !== mediaType) {
        throw new TypeError(`inbox.mediaType ${parsed.mediaType} does not match the uploaded bytes`)
      }
      const bytes = Buffer.from(match[2], 'base64')
      if (bytes.length === 0 || bytes.length > resolved.maxImageBytes) {
        throw new RangeError(`image bytes must be between 1 and ${resolved.maxImageBytes}`)
      }
      if (!looksLikeImage(bytes, mediaType)) throw new TypeError('uploaded bytes are not a valid PNG/JPEG/WebP/GIF image')
      const allowedRoots: string[] = []
      for (const workspace of workspaceRegistry?.list() ?? []) {
        try {
          allowedRoots.push(await realpath(workspace.path))
        } catch {
          // A registered workspace may have disappeared; it simply cannot host the inbox.
        }
      }
      for (const extra of resolved.allowedDirs) {
        try {
          allowedRoots.push(await realpath(extra))
        } catch {
          // Ignore inaccessible allowedDirs entries.
        }
      }
      let root: string
      if (typeof parsed.cwd === 'string' && isAbsolute(parsed.cwd)) {
        let real: string
        try {
          real = await realpath(parsed.cwd)
        } catch {
          throw new TypeError('cwd is not an accessible directory')
        }
        const fenced = allowedRoots.find(candidate => isWithin(candidate, real))
        if (fenced === undefined) throw new TypeError('cwd is outside the registered workspaces and allowedDirs')
        root = real
      } else if (allowedRoots.length > 0) {
        const first = allowedRoots[0]
        if (first === undefined) throw new TypeError('no registered workspace is available for the paste inbox')
        root = first
      } else {
        throw new TypeError('no registered workspace is available for the paste inbox')
      }
      if (!(await stat(root)).isDirectory()) throw new TypeError('inbox root is not a directory')
      const dir = join(root, '.dsh-vision-toolkit', 'inbox')
      await mkdir(dir, { recursive: true })
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      const filename = `paste-${stamp}-${randomUUID().slice(0, 8)}${INBOX_EXTENSIONS[mediaType] ?? '.png'}`
      const path = join(dir, filename)
      await writeFile(path, bytes, { flag: 'wx' })
      // Best-effort garbage collection: pastes older than one day are temporary by contract.
      try {
        for (const entry of await readdir(dir)) {
          if (!entry.startsWith('paste-')) continue
          const candidate = join(dir, entry)
          try {
            const info = await stat(candidate)
            if (info.isFile() && Date.now() - info.mtimeMs > INBOX_RETENTION_MS) await unlink(candidate)
          } catch {
            // Another writer or a transient fs error: leave the file for the next round.
          }
        }
      } catch {
        // Pruning is best-effort; a failed sweep must not fail the upload.
      }
      const value: InboxValue = {
        path,
        relative: `.dsh-vision-toolkit/inbox/${filename}`,
        ...(parsed.name === undefined ? {} : { name: parsed.name }),
        bytes: bytes.length,
        mediaType,
      }
      responseJson(res, 200, { ok: true, value })
    } catch (error) {
      this.ctx.logger.warn('dsh-vision-toolkit inbox upload failed: %s', publicMessage(error))
      requestError(res, 503, 'inbox-write-failed', publicMessage(error))
    }
  }

  /** Handle the exact Settings route. */
  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method === 'GET') {
      try {
        responseJson(res, 200, { ok: true, value: await this.snapshot() })
      } catch (error) {
        this.ctx.logger.warn('dsh-vision-toolkit Settings snapshot failed: %s', publicMessage(error))
        requestError(res, 503, 'settings-unavailable', 'Vision Toolkit Settings are unavailable')
      }
      return
    }
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'GET, POST')
      requestError(res, 405, 'method-not-allowed', 'Use GET or POST')
      return
    }
    if (!sameOriginPost(req)) {
      requestError(res, 403, 'origin-rejected', 'The request must originate from this DSH Web application')
      return
    }
    let parsed: SettingsRequest
    try {
      parsed = parseRequest(await readJson(req))
    } catch (error) {
      requestError(res, error instanceof RangeError ? 413 : 400, 'invalid-request', publicMessage(error))
      return
    }
    try {
      if (parsed.action === 'health') {
        responseJson(res, 200, { ok: true, value: await this.health(parsed, req) })
      } else {
        responseJson(res, 200, { ok: true, value: await this.save(parsed) })
      }
    } catch (error) {
      const conflict = error instanceof SettingsConflictError
      const code = conflict ? 'settings-conflict' : parsed.action === 'health' ? 'health-failed' : 'settings-rejected'
      const status = conflict ? 409 : parsed.action === 'health' ? 503 : 400
      this.ctx.logger.warn('dsh-vision-toolkit Web action=%s failed: %s', parsed.action, publicMessage(error))
      requestError(res, status, code, publicMessage(error))
    }
  }
}

/**
 * Attach optional Web routes whenever a webServer service is present.
 * @param ctx - plugin context owning route effects.
 * @param backend - Settings handler.
 * @param artifacts - signed Artifact handler.
 */
export function installVisionToolkitWeb(
  ctx: Context,
  backend: VisionToolkitWebBackend,
  artifacts: ArtifactAccessController,
): void {
  ctx.inject(['webServer', 'workspaceRegistry'], (webCtx) => {
    webCtx.effect(() => {
      const workspaceRegistry = (webCtx as Context & { get(name: string): unknown }).get('workspaceRegistry') as WorkspaceRegistryLike | undefined
      const detach = artifacts.attachRoute()
      const disposeArtifact = webCtx.webServer.register({
        kind: 'prefix',
        path: ARTIFACT_ROUTE_PREFIX,
        handler: (req, res) => artifacts.handle(req, res),
      })
      const disposeSettings = webCtx.webServer.register({
        kind: 'exact',
        path: SETTINGS_ROUTE,
        handler: (req, res) => backend.handle(req, res),
      })
      const disposeInbox = webCtx.webServer.register({
        kind: 'exact',
        path: INBOX_ROUTE,
        handler: (req, res) => backend.handleInbox(req, res, workspaceRegistry),
      })
      return () => {
        disposeInbox()
        disposeSettings()
        disposeArtifact()
        detach()
      }
    }, 'dsh-vision-toolkit: Web routes')
  })
}
