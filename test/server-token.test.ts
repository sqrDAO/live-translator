import { describe, expect, it, vi } from 'vitest'

import { enVi } from '../src/lang/en-vi'
import {
  CLIENT_SECRETS_ENDPOINT,
  createDevStubToken,
  devStubTokenAllowed,
  isLoopbackHost,
  mintEphemeralToken,
  mintSessionToken,
  type FetchLike,
} from '../src/server/token'

/** An injected fetch: no network, records what it was called with. */
function stubFetch(response: { ok?: boolean; status?: number; body?: unknown; text?: string }) {
  const calls: Array<{ url: string; init: Parameters<FetchLike>[1] }> = []
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, init })
    return {
      ok: response.ok ?? true,
      status: response.status ?? 200,
      text: async () => response.text ?? '',
      json: async () => response.body ?? {},
    }
  }
  return { fetch, calls }
}

describe('mintEphemeralToken — key in, client secret out, never the key', () => {
  it('posts the pinned session to the translation client_secrets endpoint with a bearer key', async () => {
    const { fetch, calls } = stubFetch({ body: { value: 'ek_abc', expires_at: 1_790_000_000 } })
    const minted = await mintEphemeralToken({ apiKey: 'secret-key', sessionConfig: { model: 'm', foo: 1 }, fetch })

    expect(minted.token).toBe('ek_abc')
    expect(minted.expiresAt).toBe(new Date(1_790_000_000 * 1000).toISOString())
    expect(calls[0]!.url).toBe(CLIENT_SECRETS_ENDPOINT)
    expect(CLIENT_SECRETS_ENDPOINT).toBe('https://api.openai.com/v1/realtime/translations/client_secrets')
    expect(calls[0]!.init.headers.authorization).toBe('Bearer secret-key')
    expect(JSON.parse(calls[0]!.init.body)).toEqual({ session: { model: 'm', foo: 1 } })
  })

  it('reads the secret from a client_secret object or string too', async () => {
    const nested = stubFetch({ body: { client_secret: { value: 'ek_nested', expires_at: 1_790_000_000 } } })
    expect((await mintEphemeralToken({ apiKey: 'k', sessionConfig: {}, fetch: nested.fetch })).token).toBe('ek_nested')
    const flat = stubFetch({ body: { client_secret: 'ek_flat' } })
    const minted = await mintEphemeralToken({ apiKey: 'k', sessionConfig: {}, fetch: flat.fetch })
    expect(minted).toEqual({ token: 'ek_flat' })
  })

  it('refuses a response with no secret', async () => {
    const { fetch } = stubFetch({ body: { session: {} } })
    await expect(mintEphemeralToken({ apiKey: 'k', sessionConfig: {}, fetch })).rejects.toThrow(/no secret/)
  })

  it('never returns the API key, even if the upstream echoes it', async () => {
    const { fetch } = stubFetch({ body: { value: 'secret-key' } })
    await expect(
      mintEphemeralToken({ apiKey: 'secret-key', sessionConfig: {}, fetch }),
    ).rejects.toThrow(/echoed the API key/)
  })

  it('surfaces an upstream failure without forwarding the whole body', async () => {
    const { fetch } = stubFetch({ ok: false, status: 429, text: 'x'.repeat(1000) })
    const failure = mintEphemeralToken({ apiKey: 'k', sessionConfig: {}, fetch })
    await expect(failure).rejects.toThrow(/429/)
    await expect(mintEphemeralToken({ apiKey: 'k', sessionConfig: {}, fetch })).rejects.toSatisfy(
      (error: Error) => error.message.length < 400,
    )
  })
})

describe('mintSessionToken — the two engine-owned steps of a host mint endpoint', () => {
  it('builds the pinned session and mints against it, returning the grant shape', async () => {
    const { fetch, calls } = stubFetch({ body: { value: 'ek_vi' } })
    const grant = await mintSessionToken({ apiKey: 'k', model: ' gpt-realtime-translate ', languages: enVi, target: 'vi', fetch })
    expect(grant.token).toBe('ek_vi')
    expect(grant.model).toBe('gpt-realtime-translate')
    expect(grant.sessionConfig.model).toBe('gpt-realtime-translate')
    const sent = JSON.parse(calls[0]!.init.body)
    expect(sent.session).toEqual(grant.sessionConfig)
    expect(sent.session.audio.output.language).toBe('vi')
  })

  it('refuses when the model is not configured', async () => {
    const { fetch } = stubFetch({ body: { value: 'x' } })
    await expect(
      mintSessionToken({ apiKey: 'k', model: undefined, languages: enVi, target: 'vi', fetch }),
    ).rejects.toThrow(/model is not configured/)
  })
})

describe('the localhost dev stub', () => {
  it('is allowed only under a development flag AND a loopback host, and is never a key', () => {
    expect(devStubTokenAllowed({ developmentEnvironment: true, requestHost: 'localhost:5173' })).toBe(true)
    expect(devStubTokenAllowed({ developmentEnvironment: true, requestHost: '127.0.0.1' })).toBe(true)
    expect(devStubTokenAllowed({ developmentEnvironment: false, requestHost: 'localhost' })).toBe(false)
    expect(devStubTokenAllowed({ developmentEnvironment: true, requestHost: 'example.com' })).toBe(false)
    expect(devStubTokenAllowed({ developmentEnvironment: true, requestHost: null })).toBe(false)
  })

  it('classifies loopback hosts', () => {
    expect(isLoopbackHost('localhost:3001')).toBe(true)
    expect(isLoopbackHost('[::1]:3001')).toBe(true)
    expect(isLoopbackHost('translate.example.com')).toBe(false)
  })

  it('produces a stub that opens nothing', () => {
    const stub = createDevStubToken()
    expect(stub.startsWith('dev-local-')).toBe(true)
  })
})

// Guard: nothing in the module reaches the real network at import time.
it('does not call fetch when only building constraints', () => {
  const spy = vi.fn()
  vi.stubGlobal('fetch', spy)
  createDevStubToken()
  expect(spy).not.toHaveBeenCalled()
  vi.unstubAllGlobals()
})
