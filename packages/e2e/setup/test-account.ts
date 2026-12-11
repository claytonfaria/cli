/* eslint-disable no-restricted-globals -- the harness calls Core directly; the cli-kit fetch wrapper
   (and its proxy support) is for the CLI under test */
import {AuthSetupError} from './auth-diagnostics.js'
import type {BrowserContext} from '@playwright/test'

/**
 * Identity test accounts skip Identity's bot throttle and captcha, which shared CI runners trip.
 * The configuration ID works as a password (a test account's password is derived from it), and the
 * token set and cookie are live sessions, so none of them may reach a log, a trace or an error.
 */

/** The Core client that reads test-account credentials. Each endpoint has its own secret for it. */
export const TEST_ACCOUNT_CLIENT = 'shopify_cli_e2e'

/**
 * The scopes `shopify auth login` requests: cli-kit's `allDefaultScopes()`, in its order. Without an
 * explicit scope Identity mints every scope of the CLI's app, which can include `employee`, a scope
 * cli-kit rejects. `tests/cli-scopes.spec.ts` fails when this list drifts from cli-kit's.
 */
export const CLI_DEFAULT_SCOPES = [
  'openid',
  'https://api.shopify.com/auth/shop.admin.graphql',
  'https://api.shopify.com/auth/shop.admin.themes',
  'https://api.shopify.com/auth/partners.collaborator-relationships.readonly',
  'https://api.shopify.com/auth/shop.storefront-renderer.devtools',
  'https://api.shopify.com/auth/partners.app.cli.access',
  'https://api.shopify.com/auth/destinations.readonly',
  'https://api.shopify.com/auth/organization.store-management',
  'https://api.shopify.com/auth/organization.on-demand-user-access',
  'https://api.shopify.com/auth/organization.apps.manage',
]

const CREDENTIALS_ENDPOINT = 'https://shopify.com/services/test-account-credentials'
const UUID_PATTERN = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i

const TEST_ACCOUNT_VARIABLES = [
  'E2E_TEST_ACCOUNT_ID',
  'E2E_TEST_ACCOUNT_READER_SECRET',
  'E2E_TEST_ACCOUNT_TOKEN_SECRET',
] as const

export interface TestAccountConfig {
  configurationId: string
  /** The client's secret for the credentials endpoint, which returns the `_merchant_essential` cookie. */
  readerSecret: string
  /** The client's secret for the token-set endpoint. */
  tokenSecret: string
  orgId: string
}

/** The test account's browser session: its current email and `_merchant_essential` cookie. */
export interface TestAccountSession {
  email: string
  merchantEssentialCookie: string
}

/** An Identity token set for the CLI's OAuth app, in the shape `auth login` reads from its environment. */
export interface TestAccountTokenSet {
  accessToken: string
  refreshToken: string
}

type BrowserCookie = Parameters<BrowserContext['addCookies']>[0][number]

/** Test-account mode is on when E2E_TEST_ACCOUNT_ID and both client secrets are set. */
export function isTestAccountMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return TEST_ACCOUNT_VARIABLES.every((name) => Boolean(env[name]?.trim()))
}

/**
 * The test-account configuration, or undefined when no test-account variable is set. Setting only
 * some of them is a configuration error rather than a silent fallback to the shared account.
 * Errors name the variables, never their values.
 */
export function readTestAccountConfig(env: NodeJS.ProcessEnv = process.env): TestAccountConfig | undefined {
  if (!TEST_ACCOUNT_VARIABLES.some((name) => env[name]?.trim())) return undefined

  const requiredVariables = [...TEST_ACCOUNT_VARIABLES, 'E2E_ORG_ID', 'E2E_LOADTEST_HEADER']
  const missingVariables = requiredVariables.filter((name) => !env[name]?.trim())
  if (missingVariables.length > 0) {
    throw new AuthSetupError('configuration', `missing-${missingVariables.join(',')}`)
  }

  const configurationId = env.E2E_TEST_ACCOUNT_ID!.trim()
  if (!UUID_PATTERN.test(configurationId)) {
    throw new AuthSetupError('configuration', 'invalid-E2E_TEST_ACCOUNT_ID')
  }

  return {
    configurationId,
    readerSecret: env.E2E_TEST_ACCOUNT_READER_SECRET!.trim(),
    tokenSecret: env.E2E_TEST_ACCOUNT_TOKEN_SECRET!.trim(),
    orgId: env.E2E_ORG_ID!.trim(),
  }
}

/**
 * The failure reason for a credentials response status. Core answers 404 while a rotation is in
 * flight and 502 or 503 while Identity is unavailable; both are worth retrying shortly.
 */
export function credentialFailureReason(status: number): string {
  switch (status) {
    case 400:
      return 'invalid-scope'
    case 401:
      return 'unauthorized'
    case 404:
      return 'not-ready'
    case 429:
      return 'throttled'
    case 502:
    case 503:
      return 'unavailable'
    default:
      return 'http-error'
  }
}

/**
 * Requests a credentials endpoint as the test-account client. Errors carry the HTTP status only:
 * the response body holds credentials and the URL holds the configuration ID.
 */
async function requestCredentials(url: string, clientSecret: string, fetchCredentials: typeof fetch): Promise<unknown> {
  const basicCredentials = Buffer.from(`${TEST_ACCOUNT_CLIENT}:${clientSecret}`).toString('base64')

  let response: Response
  try {
    response = await fetchCredentials(url, {
      headers: {Authorization: `Basic ${basicCredentials}`, Accept: 'application/json'},
    })
  } catch (_error) {
    throw new AuthSetupError('test-account-credentials', 'request-failed')
  }

  if (!response.ok) {
    throw new AuthSetupError('test-account-credentials', credentialFailureReason(response.status), response.status)
  }

  try {
    return await response.json()
  } catch (_error) {
    throw new AuthSetupError('test-account-credentials', 'invalid-json')
  }
}

/** The string fields of a response body, after checking that each is a non-empty string. */
function readStringFields<TField extends string>(body: unknown, fieldNames: TField[]): {[field in TField]: string} {
  const fields = typeof body === 'object' && body !== null ? (body as {[field: string]: unknown}) : {}
  const invalidFields = fieldNames.filter((name) => {
    const value = fields[name]
    return typeof value !== 'string' || value.trim() === ''
  })
  if (invalidFields.length > 0) {
    throw new AuthSetupError('test-account-credentials', `invalid-response-${invalidFields.join(',')}`)
  }
  return Object.fromEntries(fieldNames.map((name) => [name, fields[name]])) as {[field in TField]: string}
}

/** Validates Core's token-set body, `{access_token, token_type, expires_in, refresh_token, id_token, scope}`. */
export function parseTestAccountTokenSet(body: unknown): TestAccountTokenSet {
  const fields = readStringFields(body, ['access_token', 'refresh_token'])
  return {accessToken: fields.access_token, refreshToken: fields.refresh_token}
}

/** Validates Core's credentials body, `{email, password, test_account_uuid, merchant_essential_cookie}`. */
export function parseTestAccountSession(body: unknown): TestAccountSession {
  const fields = readStringFields(body, ['email', 'merchant_essential_cookie'])
  return {email: fields.email, merchantEssentialCookie: fields.merchant_essential_cookie}
}

/**
 * Has Identity mint a token set for the test account, bound to the configuration's owner app, the
 * CLI's. Each call starts a new session, so call it once per run.
 */
export async function fetchTestAccountTokenSet(
  config: Pick<TestAccountConfig, 'configurationId' | 'tokenSecret'>,
  fetchCredentials: typeof fetch = fetch,
): Promise<TestAccountTokenSet> {
  const url = new URL(`${CREDENTIALS_ENDPOINT}/${encodeURIComponent(config.configurationId)}/oauth-tokens`)
  url.search = new URLSearchParams({scope: CLI_DEFAULT_SCOPES.join(' ')}).toString()
  return parseTestAccountTokenSet(await requestCredentials(url.toString(), config.tokenSecret, fetchCredentials))
}

/** Fetches the test account's current email and cookie. Accounts rotate about every 12 hours. */
export async function fetchTestAccountSession(
  config: Pick<TestAccountConfig, 'configurationId' | 'readerSecret'>,
  fetchCredentials: typeof fetch = fetch,
): Promise<TestAccountSession> {
  const url = `${CREDENTIALS_ENDPOINT}/${encodeURIComponent(config.configurationId)}`
  return parseTestAccountSession(await requestCredentials(url, config.readerSecret, fetchCredentials))
}

/**
 * The browser cookie that signs a context in as the test account (Identity's "Pattern A"), in place
 * of an Identity login through each app's own OAuth client, which a test account can't use. The
 * attributes match the `_merchant_essential` cookie Identity itself sets.
 */
export function merchantEssentialBrowserCookie(value: string): BrowserCookie {
  return {
    name: '_merchant_essential',
    value,
    domain: '.shopify.com',
    path: '/',
    secure: true,
    httpOnly: true,
    sameSite: 'Lax',
  }
}

/** Fetches the test account's cookie and signs `context` in with it. */
export async function addTestAccountSessionCookie(
  context: BrowserContext,
  config: TestAccountConfig,
  fetchCredentials: typeof fetch = fetch,
): Promise<void> {
  const {merchantEssentialCookie} = await fetchTestAccountSession(config, fetchCredentials)
  await context.addCookies([merchantEssentialBrowserCookie(merchantEssentialCookie)])
}
