import {
  CLI_DEFAULT_SCOPES,
  TEST_ACCOUNT_CLIENT,
  credentialFailureReason,
  fetchTestAccountSession,
  fetchTestAccountTokenSet,
  isTestAccountMode,
  merchantEssentialBrowserCookie,
  parseTestAccountSession,
  parseTestAccountTokenSet,
  readTestAccountConfig,
} from '../setup/test-account.js'
import {AuthSetupError} from '../setup/auth-diagnostics.js'
import {expect, test} from '@playwright/test'

const configurationId = '0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0'
const readerSecret = 'reader-secret-value'
const tokenSecret = 'token-secret-value'
const tokenSetBody = {
  access_token: 'access-token-value',
  token_type: 'bearer',
  expires_in: 7200,
  refresh_token: 'refresh-token-value',
  id_token: 'id-token-value',
  scope: CLI_DEFAULT_SCOPES.join(' '),
}
const credentialsBody = {
  email: 'shopify-cli+e2e-a8z3@testaccount.shopify.com',
  password: `test:${configurationId}`,
  test_account_uuid: '11111111-2222-4333-8444-555555555555',
  merchant_essential_cookie: 'merchant-essential-cookie-value',
}
const testAccountEnvironment = {
  E2E_TEST_ACCOUNT_ID: configurationId,
  E2E_TEST_ACCOUNT_READER_SECRET: readerSecret,
  E2E_TEST_ACCOUNT_TOKEN_SECRET: tokenSecret,
  E2E_ORG_ID: '12345',
  E2E_LOADTEST_HEADER: 'X-Shopify-Loadtest-12345678-1234-1234-1234-123456789abc',
}
const secretValues = [
  configurationId,
  readerSecret,
  tokenSecret,
  tokenSetBody.access_token,
  tokenSetBody.refresh_token,
  credentialsBody.email,
  credentialsBody.password,
  credentialsBody.merchant_essential_cookie,
]

function fakeFetch(respond: (url: string) => Response) {
  const calls: {url: string; init?: RequestInit}[] = []
  const fetchCredentials = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    calls.push({url, init})
    return respond(url)
  }) as typeof globalThis.fetch
  return {calls, fetchCredentials}
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {status, headers: {'Content-Type': 'application/json'}})
}

function basicHeader(secret: string): string {
  return `Basic ${Buffer.from(`${TEST_ACCOUNT_CLIENT}:${secret}`).toString('base64')}`
}

async function captureError(operation: () => unknown): Promise<Error> {
  try {
    await operation()
    // eslint-disable-next-line no-catch-all/no-catch-all
  } catch (error) {
    return error as Error
  }
  throw new Error('expected the operation to fail')
}

function expectNoSecrets(error: Error) {
  for (const secret of secretValues) {
    expect(error.message).not.toContain(secret)
  }
  expect(error.message).not.toContain('test-account-credentials/')
}

test.describe('test-account mode', () => {
  test('is on only when all three test-account variables are set', () => {
    expect(isTestAccountMode({})).toBe(false)
    expect(isTestAccountMode({...testAccountEnvironment, E2E_TEST_ACCOUNT_TOKEN_SECRET: undefined})).toBe(false)
    expect(isTestAccountMode({...testAccountEnvironment, E2E_TEST_ACCOUNT_READER_SECRET: ' '})).toBe(false)
    expect(isTestAccountMode({...testAccountEnvironment, E2E_TEST_ACCOUNT_ID: ''})).toBe(false)
    expect(isTestAccountMode(testAccountEnvironment)).toBe(true)
  })

  test('leaves the shared-account login in place when no test-account variable is set', () => {
    expect(readTestAccountConfig({E2E_ORG_ID: '12345', E2E_TEST_ACCOUNT_ID: ' '})).toBeUndefined()
  })

  test('reads the test-account configuration', () => {
    expect(readTestAccountConfig({...testAccountEnvironment, E2E_TEST_ACCOUNT_ID: ` ${configurationId}\n`})).toEqual({
      configurationId,
      readerSecret,
      tokenSecret,
      orgId: '12345',
    })
  })

  test('reports a partial configuration by variable name, not by value', async () => {
    const error = await captureError(() =>
      readTestAccountConfig({E2E_TEST_ACCOUNT_ID: configurationId, E2E_TEST_ACCOUNT_TOKEN_SECRET: tokenSecret}),
    )

    expect(error).toBeInstanceOf(AuthSetupError)
    expect(error.message).toContain(
      'stage=configuration reason=missing-E2E_TEST_ACCOUNT_READER_SECRET,E2E_ORG_ID,E2E_LOADTEST_HEADER',
    )
    expectNoSecrets(error)

    const tokenSecretError = await captureError(() =>
      readTestAccountConfig({...testAccountEnvironment, E2E_TEST_ACCOUNT_TOKEN_SECRET: ' '}),
    )
    expect(tokenSecretError.message).toContain('stage=configuration reason=missing-E2E_TEST_ACCOUNT_TOKEN_SECRET')
    expectNoSecrets(tokenSecretError)
  })

  test('rejects a configuration ID that is not a UUID without echoing it', async () => {
    const error = await captureError(() =>
      readTestAccountConfig({...testAccountEnvironment, E2E_TEST_ACCOUNT_ID: '../not-a-uuid'}),
    )

    expect(error.message).toContain('stage=configuration reason=invalid-E2E_TEST_ACCOUNT_ID')
    expect(error.message).not.toContain('not-a-uuid')
  })
})

test.describe('test-account token set', () => {
  test('requests the CLI default scopes with the token client secret', async () => {
    const {calls, fetchCredentials} = fakeFetch(() => jsonResponse(tokenSetBody))

    const tokenSet = await fetchTestAccountTokenSet({configurationId, tokenSecret}, fetchCredentials)

    expect(tokenSet).toEqual({accessToken: tokenSetBody.access_token, refreshToken: tokenSetBody.refresh_token})
    expect(calls).toHaveLength(1)
    const url = new URL(calls[0]!.url)
    expect(`${url.origin}${url.pathname}`).toBe(
      `https://shopify.com/services/test-account-credentials/${configurationId}/oauth-tokens`,
    )
    expect([...url.searchParams.entries()]).toEqual([['scope', CLI_DEFAULT_SCOPES.join(' ')]])
    expect(calls[0]!.url).toContain('?scope=openid+https%3A%2F%2Fapi.shopify.com%2Fauth%2Fshop.admin.graphql+')
    const headers = calls[0]!.init?.headers as {[name: string]: string}
    expect(headers.Authorization).toBe(basicHeader(tokenSecret))
    expect(TEST_ACCOUNT_CLIENT).toBe('shopify_cli_e2e')
  })

  test('maps each failure status to a reason and retries only transient ones', async () => {
    const expectations = [
      {status: 400, reason: 'invalid-scope', retryable: false},
      {status: 401, reason: 'unauthorized', retryable: false},
      {status: 404, reason: 'not-ready', retryable: true},
      {status: 429, reason: 'throttled', retryable: false},
      {status: 502, reason: 'unavailable', retryable: true},
      {status: 503, reason: 'unavailable', retryable: true},
      {status: 500, reason: 'http-error', retryable: false},
    ]

    for (const {status, reason, retryable} of expectations) {
      const {fetchCredentials} = fakeFetch(() => jsonResponse({error: tokenSetBody.refresh_token}, status))
      // eslint-disable-next-line no-await-in-loop
      const error = await captureError(() => fetchTestAccountTokenSet({configurationId, tokenSecret}, fetchCredentials))

      expect(credentialFailureReason(status)).toBe(reason)
      expect(error.message).toBe(`[e2e][auth] failed stage=test-account-credentials reason=${reason} status=${status}`)
      expect((error as AuthSetupError).retryable).toBe(retryable)
      expectNoSecrets(error)
    }
  })

  test('reports a failed request without its URL or cause', async () => {
    const {fetchCredentials} = fakeFetch((url) => {
      throw new Error(`getaddrinfo ENOTFOUND ${url} ${tokenSecret}`)
    })

    const error = await captureError(() => fetchTestAccountTokenSet({configurationId, tokenSecret}, fetchCredentials))

    expect(error.message).toBe('[e2e][auth] failed stage=test-account-credentials reason=request-failed')
    expectNoSecrets(error)
  })

  test('reports a body that is not JSON without echoing it', async () => {
    const {fetchCredentials} = fakeFetch(() => new Response(`not json ${tokenSetBody.access_token}`, {status: 200}))

    const error = await captureError(() => fetchTestAccountTokenSet({configurationId, tokenSecret}, fetchCredentials))

    expect(error.message).toBe('[e2e][auth] failed stage=test-account-credentials reason=invalid-json')
    expectNoSecrets(error)
  })

  test('names missing tokens and tokens of the wrong type, not their values', async () => {
    const missingError = await captureError(() => parseTestAccountTokenSet({...tokenSetBody, refresh_token: undefined}))
    expect(missingError.message).toContain('reason=invalid-response-refresh_token')
    expectNoSecrets(missingError)

    const wrongTypeError = await captureError(() =>
      parseTestAccountTokenSet({...tokenSetBody, access_token: 42, refresh_token: ''}),
    )
    expect(wrongTypeError.message).toContain('reason=invalid-response-access_token,refresh_token')

    for (const body of [null, 'text', [tokenSetBody]]) {
      // eslint-disable-next-line no-await-in-loop
      const error = await captureError(() => parseTestAccountTokenSet(body))
      expect(error.message).toContain('reason=invalid-response-access_token,refresh_token')
    }
  })
})

test.describe('test-account browser session', () => {
  test('fetches the email and cookie with the reader client secret', async () => {
    const {calls, fetchCredentials} = fakeFetch(() => jsonResponse(credentialsBody))

    const session = await fetchTestAccountSession({configurationId, readerSecret}, fetchCredentials)

    expect(session).toEqual({
      email: credentialsBody.email,
      merchantEssentialCookie: credentialsBody.merchant_essential_cookie,
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe(`https://shopify.com/services/test-account-credentials/${configurationId}`)
    const headers = calls[0]!.init?.headers as {[name: string]: string}
    expect(headers.Authorization).toBe(basicHeader(readerSecret))
  })

  test('reports a failed response by its status only', async () => {
    const {fetchCredentials} = fakeFetch(() => jsonResponse(credentialsBody, 404))

    const error = await captureError(() => fetchTestAccountSession({configurationId, readerSecret}, fetchCredentials))

    expect(error.message).toBe('[e2e][auth] failed stage=test-account-credentials reason=not-ready status=404')
    expectNoSecrets(error)
  })

  test('names a missing or mistyped email or cookie, not the values', async () => {
    const missingError = await captureError(() =>
      parseTestAccountSession({email: credentialsBody.email, password: credentialsBody.password}),
    )
    expect(missingError.message).toContain('reason=invalid-response-merchant_essential_cookie')
    expectNoSecrets(missingError)

    const wrongTypeError = await captureError(() =>
      parseTestAccountSession({...credentialsBody, email: 7, merchant_essential_cookie: {value: 'x'}}),
    )
    expect(wrongTypeError.message).toContain('reason=invalid-response-email,merchant_essential_cookie')
    expectNoSecrets(wrongTypeError)
  })

  test('builds the _merchant_essential cookie for every shopify.com host', () => {
    expect(merchantEssentialBrowserCookie(credentialsBody.merchant_essential_cookie)).toEqual({
      name: '_merchant_essential',
      value: credentialsBody.merchant_essential_cookie,
      domain: '.shopify.com',
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'Lax',
    })
  })
})
