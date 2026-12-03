/**
 * Client secret exchange. Node only: key in, secret out, never the key.
 *
 * This is the whole of the server surface. Who may mint, what lease they
 * hold and what is audited are the host's decisions; the host calls this once it has made them.
 */

import { randomUUID } from 'node:crypto'

import { assertModelConfigured, buildLiveSessionConfig, type LiveSessionConfigInput } from '../openai/config.js'
import type { TokenGrant } from '../sink.js'

/**
 * Client secrets for translation sessions have their own endpoint, separate
 * from `/v1/realtime/client_secrets` (which mints `realtime` and
 * `transcription` sessions only).
 */
export const CLIENT_SECRETS_ENDPOINT = 'https://api.openai.com/v1/realtime/translations/client_secrets'

export type FetchLike = (input: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{
  ok: boolean
  status: number
  text(): Promise<string>
  json(): Promise<unknown>
}>

export interface MintEphemeralTokenInput {
  apiKey: string
  /** The exact session the secret pins; see `buildLiveSessionConfig`. */
  sessionConfig: Record<string, unknown>
  /** Defaults to the real `fetch`; injected by the suite. */
  fetch?: FetchLike
}

export interface MintedToken {
  token: string
  /** ISO instant, when the response states one. */
  expiresAt?: string
}

/**
 * The secret in a client-secret response.
 *
 * The generic endpoint answers `{ value, expires_at, session }`; the
 * translation cookbook's browser code reads `client_secret` instead. Neither
 * shape is in the translation reference, so both are read (ADR-001: probe it
 * once per deployment and delete the branch that never fires).
 */
function readSecret(body: Record<string, unknown>): { token?: string; expiresAt?: string } {
  const nested = body.client_secret as { value?: unknown; expires_at?: unknown } | string | undefined
  const token =
    (typeof body.value === 'string' && body.value) ||
    (typeof nested === 'string' && nested) ||
    (typeof nested === 'object' && typeof nested?.value === 'string' && nested.value) ||
    undefined
  const unix =
    typeof body.expires_at === 'number' ? body.expires_at : typeof nested === 'object' ? nested?.expires_at : undefined
  const expiresAt = typeof unix === 'number' && Number.isFinite(unix) ? new Date(unix * 1000).toISOString() : undefined
  return { ...(token ? { token } : {}), ...(expiresAt ? { expiresAt } : {}) }
}

/**
 * Exchanges the server-held API key for a short-lived client secret whose
 * session config is pinned.
 *
 * No `expires_after` is sent: the field is documented for the generic
 * endpoint, not the translation one, and a strict parser refusing it would
 * stop every mint. The default lifetime (10 minutes on the generic endpoint)
 * only bounds the connect, and the engine re-mints on every reconnect anyway.
 *
 * The response, the error and the returned object never carry the key. An
 * upstream error body may echo request details; it is truncated into the
 * error message for the host's log and must not be forwarded to a browser.
 */
export async function mintEphemeralToken(input: MintEphemeralTokenInput): Promise<MintedToken> {
  if (!input.apiKey) throw new Error('mintEphemeralToken: apiKey is required')
  const doFetch: FetchLike = input.fetch ?? (globalThis.fetch as unknown as FetchLike)

  const response = await doFetch(CLIENT_SECRETS_ENDPOINT, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${input.apiKey}`,
    },
    body: JSON.stringify({ session: input.sessionConfig }),
  })

  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new Error(`client secret request failed: ${response.status} ${detail.slice(0, 300)}`)
  }

  const body = (await response.json()) as Record<string, unknown>
  // TEMPORARY (ADR-001 probe): the response shape, never the values.
  const shape = (value: unknown, path: string, out: string[]): string[] => {
    if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) shape(v, path ? `${path}.${k}` : k, out)
    else out.push(`${path}=${typeof value === 'string' ? `${value.slice(0, 5)}…(${value.length})` : JSON.stringify(value)}`)
    return out
  }
  console.log('[token] client secret response shape:', shape(body, '', []).join(' '))
  const { token, expiresAt } = readSecret(body ?? {})
  if (!token) throw new Error('client secret response contained no secret')
  if (token === input.apiKey) throw new Error('client secret response echoed the API key; refusing to return it')
  return { token, ...(expiresAt ? { expiresAt } : {}) }
}

export type MintSessionTokenInput = Omit<LiveSessionConfigInput, 'model'> & {
  apiKey: string
  /** From host configuration, never hard-coded. */
  model: string | undefined
  fetch?: FetchLike
}

/** A grant as the engine's `mintToken` port returns it, plus its expiry. */
export interface SessionTokenGrant extends TokenGrant {
  expiresAt?: string
  model: string
}

/**
 * Builds the pinned session config for one target and mints a client secret
 * against it: the two engine-owned steps of a host's mint endpoint.
 */
export async function mintSessionToken(input: MintSessionTokenInput): Promise<SessionTokenGrant> {
  const { apiKey, model, fetch, ...config } = input
  assertModelConfigured(model)
  const trimmed = model.trim()
  const sessionConfig = buildLiveSessionConfig({ ...config, model: trimmed })
  const minted = await mintEphemeralToken({ apiKey, sessionConfig, ...(fetch ? { fetch } : {}) })
  return {
    token: minted.token,
    sessionConfig,
    model: trimmed,
    ...(minted.expiresAt ? { expiresAt: minted.expiresAt } : {}),
  }
}

/**
 * The localhost raw-key fallback that must be impossible outside development.
 *
 * Gated on BOTH an explicit development-environment flag AND a loopback
 * request hostname, and even then it never returns a key: it returns a stub
 * token so a UI can be developed without OpenAI credentials. A stub opens
 * nothing — the socket will be refused — which is the point.
 */
export function devStubTokenAllowed(input: {
  /** `true` only when the host's environment is explicitly development. */
  developmentEnvironment: boolean
  requestHost: string | null | undefined
}): boolean {
  if (!input.developmentEnvironment) return false
  return isLoopbackHost(input.requestHost)
}

export function isLoopbackHost(requestHost: string | null | undefined): boolean {
  if (!requestHost) return false
  const host = requestHost.trim().toLowerCase()
  // Bracketed IPv6, with or without a port: `[::1]` / `[::1]:3001`.
  const bracketed = /^\[([^\]]+)\]/.exec(host)
  if (bracketed) return bracketed[1] === '::1'
  // Bare IPv6 loopback (no port can be appended unambiguously).
  if (host === '::1') return true
  const hostname = host.split(':')[0] ?? ''
  return hostname === 'localhost' || hostname === '127.0.0.1'
}

/** Development stub. Not a credential: it opens nothing. */
export function createDevStubToken(): string {
  return `dev-local-${randomUUID()}`
}
