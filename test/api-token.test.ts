import { describe, expect, it } from 'vitest'

import handlerModule, { handleTokenRequest } from '../api/token'
import type { MintSessionTokenInput, SessionTokenGrant } from '../src/server/token'

/** Records what the endpoint asked the engine to mint; never hits a network. */
function stubMint(grant?: Partial<SessionTokenGrant>) {
  const calls: MintSessionTokenInput[] = []
  const mint = async (input: MintSessionTokenInput): Promise<SessionTokenGrant> => {
    calls.push(input)
    return {
      token: grant?.token ?? 'ek_abc',
      sessionConfig: grant?.sessionConfig ?? { model: 'm' },
      model: grant?.model ?? 'm',
    }
  }
  return { mint, calls }
}

const ok = {
  method: 'POST',
  apiKey: 'secret-key',
  model: 'gpt-realtime-translate',
  authorization: { ok: true, email: 'ana@example.com' },
} as const

describe('api/token — the deployed mint endpoint', () => {
  it('returns the token and the pinned sessionConfig the engine expects', async () => {
    const { mint, calls } = stubMint()
    const result = await handleTokenRequest({ ...ok, body: { target: 'vi' }, mint })

    expect(result.status).toBe(200)
    // The `TokenGrant` shape the browser's `mintToken` port destructures.
    expect(result.body).toEqual({ token: 'ek_abc', sessionConfig: { model: 'm' } })
    expect(calls[0]!.target).toBe('vi')
    expect(calls[0]!.model).toBe('gpt-realtime-translate')
  })

  it('accepts a raw JSON string body as well as a parsed one', async () => {
    const { mint, calls } = stubMint()
    const result = await handleTokenRequest({ ...ok, body: JSON.stringify({ target: 'en' }), mint })

    expect(result.status).toBe(200)
    expect(calls[0]!.target).toBe('en')
  })

  it('rejects anything but POST', async () => {
    const { mint, calls } = stubMint()
    const result = await handleTokenRequest({ ...ok, method: 'GET', body: { target: 'en' }, mint })

    expect(result.status).toBe(405)
    expect(calls).toHaveLength(0)
  })

  it('rejects a target outside the pair', async () => {
    const { mint, calls } = stubMint()
    for (const body of [{ target: 'fr' }, { target: undefined }, null, 'not json']) {
      expect((await handleTokenRequest({ ...ok, body, mint })).status).toBe(400)
    }
    expect(calls).toHaveLength(0)
  })

  it('mints nothing for a caller who is not signed in or not approved', async () => {
    const { mint, calls } = stubMint()
    const anonymous = await handleTokenRequest({
      ...ok,
      authorization: { ok: false, status: 401, error: 'sign in required' },
      body: { target: 'en' },
      mint,
    })
    const removed = await handleTokenRequest({
      ...ok,
      authorization: { ok: false, status: 403, error: 'not approved' },
      body: { target: 'en' },
      mint,
    })

    expect(anonymous).toEqual({ status: 401, body: { error: 'sign in required' } })
    expect(removed).toEqual({ status: 403, body: { error: 'not approved' } })
    expect(calls).toHaveLength(0)
  })

  it('reports a missing key and a missing model as distinct misconfigurations', async () => {
    const { mint, calls } = stubMint()
    const noKey = await handleTokenRequest({ ...ok, apiKey: undefined, body: { target: 'en' }, mint })
    const noModel = await handleTokenRequest({ ...ok, model: '  ', body: { target: 'en' }, mint })

    expect(noKey.status).toBe(500)
    expect(noKey.body['error']).toMatch(/OPENAI_API_KEY/)
    expect(noModel.status).toBe(500)
    expect(noModel.body['error']).toMatch(/OPENAI_TRANSLATE_MODEL/)
    // Neither reached the engine: no token was minted for a broken deployment.
    expect(calls).toHaveLength(0)
  })

  it('never forwards an upstream failure body to the browser', async () => {
    const mint = async (): Promise<SessionTokenGrant> => {
      throw new Error('client secret request failed: 429 {"key":"secret-key"}')
    }
    const result = await handleTokenRequest({ ...ok, body: { target: 'en' }, mint })

    expect(result.status).toBe(500)
    expect(result.body).toEqual({ error: 'failed to mint client secret' })
    expect(JSON.stringify(result.body)).not.toContain('secret-key')
  })

  it('writes the result through the serverless response object', async () => {
    const written: Array<{ status: number; body: unknown }> = []
    let status = 0
    const res = {
      status(code: number) {
        status = code
        return res
      },
      json(body: unknown) {
        written.push({ status, body })
        return body
      },
    }
    await handlerModule({ method: 'GET', body: {} }, res)

    expect(written).toEqual([{ status: 405, body: { error: 'method not allowed' } }])
  })
})

/**
 * The declared direction and the programme context used to be pinned into
 * Gemini's prompt. The OpenAI translation model takes no prompt, so the
 * endpoint no longer reads them; a page still sending them (a cached build)
 * is served, and nothing of them reaches the mint.
 */
describe('api/token — fields that no longer reach the model', () => {
  it('ignores speakerLang and context, valid or not', async () => {
    const { mint, calls } = stubMint()
    for (const extra of [
      { speakerLang: 'en' },
      { speakerLang: 'fr' },
      { context: { glossary: ['sqrDAO'] } },
      { context: 'not an object' },
    ]) {
      expect((await handleTokenRequest({ ...ok, body: { target: 'vi', ...extra }, mint })).status).toBe(200)
    }
    for (const call of calls) {
      expect(call).not.toHaveProperty('speakerLang')
      expect(call).not.toHaveProperty('context')
    }
  })
})

/**
 * The pair is pinned into the client secret, so the endpoint
 * must mint against the pack the page asked for — and a page that sends no
 * pair, as every page did before Chinese, must keep getting EN/VI.
 */
describe('api/token — the language pair', () => {
  it('defaults to EN/VI when no pair is sent', async () => {
    const { mint, calls } = stubMint()
    expect((await handleTokenRequest({ ...ok, body: { target: 'vi' }, mint })).status).toBe(200)
    expect(calls[0]!.languages.pair).toEqual(['en', 'vi'])
  })

  it('mints against the requested Chinese pair', async () => {
    const { mint, calls } = stubMint()
    for (const [pair, target] of [['en-zh', 'zh'], ['vi-zh', 'vi']] as const) {
      const result = await handleTokenRequest({ ...ok, body: { pair, target }, mint })
      expect(result.status).toBe(200)
    }
    expect(calls.map((call) => [call.languages.pair, call.target])).toEqual([
      [['en', 'zh'], 'zh'],
      [['vi', 'zh'], 'vi'],
    ])
  })

  it('refuses an unknown pair, and a target outside the chosen pair', async () => {
    const { mint, calls } = stubMint()
    for (const body of [
      { pair: 'en-fr', target: 'en' },
      { pair: 'toString', target: 'en' },
      { pair: 'en-zh', target: 'vi' },
    ]) {
      expect((await handleTokenRequest({ ...ok, body, mint })).status).toBe(400)
    }
    expect(calls).toHaveLength(0)
  })
})
