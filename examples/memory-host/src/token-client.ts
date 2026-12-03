/**
 * The host's authorization hook, built once per engine.
 *
 * The engine calls `mintToken` once per target at start and again on every
 * reconnect. It hits the host's own endpoint; the API key never reaches this
 * code.
 *
 * Per engine, not per page (review of 2026-10-17): the pair is pinned into
 * each client secret, and a run must mint every one of its secrets against
 * the same pair. A module-level hook reading live state let a late mint from
 * a run being torn down by `restartIfRunning()` send the NEXT run's settings.
 * The closure fixes them at build time.
 *
 * The declared direction and the session details used to travel here too,
 * pinned into Gemini's prompt. The OpenAI translation model takes no prompt,
 * so they no longer leave the page.
 */

import type { MintToken, TokenGrant } from '@sqrdao/live-translate'

export interface TokenRequest {
  pair: string
}

export interface TokenClientDeps {
  fetch: (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{
    ok: boolean
    status: number
    text(): Promise<string>
    json(): Promise<unknown>
  }>
  /** The current Firebase ID token, fetched per mint (it refreshes near expiry). */
  bearer: () => Promise<string | null>
  /** Signed out elsewhere, or access withdrawn: no reconnect will succeed. */
  onUnauthorized: () => void
}

export function createMintToken(request: TokenRequest, deps: TokenClientDeps): MintToken {
  // Copied, so a caller mutating its object later cannot reach this run.
  const body = { pair: request.pair }
  return async (target): Promise<TokenGrant> => {
    const bearer = await deps.bearer()
    const response = await deps.fetch('/api/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
      // The pair travels with every mint, reconnects included: each secret
      // pins its own target, and a reconnect must open the same pair.
      body: JSON.stringify({ ...body, target }),
    })
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) deps.onUnauthorized()
      const detail = await response.text().catch(() => '')
      throw new Error(`token endpoint HTTP ${response.status} ${detail}`.trim())
    }
    const { token, sessionConfig } = (await response.json()) as TokenGrant
    if (!token) throw new Error('token endpoint returned no token')
    return { token, sessionConfig: sessionConfig ?? {} }
  }
}
