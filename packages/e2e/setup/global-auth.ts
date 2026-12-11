/**
 * Authenticates once before the remote Playwright project starts.
 *
 * Auth artifacts are stored in a stable `global-auth/` dir. Workers copy
 * the session files into their own isolated XDG dirs.
 */

import {isVisibleWithin} from './browser.js'
import {executables, globalLog, installedCliBin} from './env.js'
import {authStatePaths} from './auth-state.js'
import {
  AuthSetupError,
  failureDetails,
  failureWithLandingPage,
  isExpectedAuthDestination,
  readAuthConfig,
  readAuthRetryOptions,
  requireExpectedAuthDestination,
  requireSuccessfulNavigation,
  retryAuthOperation,
  runAuthStages,
  type AuthConfig,
  type AuthRetryOptions,
} from './auth-diagnostics.js'
import {CLI_TIMEOUT, BROWSER_TIMEOUT} from './constants.js'
import {disableInstalledCliAutoUpgrade} from './installed-cli.js'
import {
  fetchTestAccountSession,
  fetchTestAccountTokenSet,
  merchantEssentialBrowserCookie,
  readTestAccountConfig,
  type TestAccountConfig,
  type TestAccountSession,
  type TestAccountTokenSet,
} from './test-account.js'
import {stripAnsi} from '../helpers/strip-ansi.js'
import {waitForText} from '../helpers/wait-for-text.js'
import {completeLogin} from '../helpers/browser-login.js'
import {addLoadtestHeader} from '../helpers/loadtest-header.js'
import {execa} from 'execa'
import {chromium, type Browser, type BrowserContext, type Page} from '@playwright/test'
import * as fs from 'fs'
import type {IPty} from 'node-pty'

function isAccountsShopifyUrl(rawUrl: string): boolean {
  try {
    return new URL(rawUrl).hostname === 'accounts.shopify.com'
    // eslint-disable-next-line no-catch-all/no-catch-all
  } catch {
    return false
  }
}

interface AuthenticatedBrowserSession {
  browser: Browser
  context: BrowserContext
  page: Page
}

/** The account the suite logs in as: the shared account through the browser, or an Identity test account. */
type LoginAccount =
  | {kind: 'shared-account'; authConfig: AuthConfig}
  | {kind: 'test-account'; tokenSet: TestAccountTokenSet; session: TestAccountSession; orgId: string}

function logAuthRetry(failure: AuthSetupError, nextAttempt: number): void {
  process.stdout.write(
    `[e2e][auth] retry stage=${failure.stage} reason=${failure.reason}${failureDetails(failure)} next_attempt=${nextAttempt}\n`,
  )
}

async function readLoginAccount(retryOptions: AuthRetryOptions): Promise<LoginAccount> {
  const testAccountConfig = readTestAccountConfig()
  if (!testAccountConfig) return {kind: 'shared-account', authConfig: readAuthConfig()}
  return fetchTestAccountLogin(testAccountConfig, retryOptions)
}

async function fetchTestAccountLogin(config: TestAccountConfig, retryOptions: AuthRetryOptions): Promise<LoginAccount> {
  const options = {...retryOptions, onRetry: logAuthRetry}
  const tokenSet = await retryAuthOperation(() => fetchTestAccountTokenSet(config), options)
  const session = await retryAuthOperation(() => fetchTestAccountSession(config), options)
  return {kind: 'test-account', tokenSet, session, orgId: config.orgId}
}

export async function prepareGlobalAuth() {
  const {authDir, storageStatePath, autoUpgradeRestorePath, xdgEnv} = authStatePaths()
  const cliBin = installedCliBin()
  const retryOptions = readAuthRetryOptions()
  const loginAccount = await readLoginAccount(retryOptions)
  globalLog('auth', loginAccount.kind === 'test-account' ? 'starting with a test account' : 'starting')

  const processEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...xdgEnv,
    SHOPIFY_RUN_AS_USER: '0',
    SHOPIFY_CLI_NO_ANALYTICS: '1',
    NODE_OPTIONS: '',
    CI: '1',
    SHOPIFY_FLAG_CLIENT_ID: undefined,
  }

  try {
    await runAuthStages({
      authenticate: async () => {
        resetAuthDirectories(authDir, xdgEnv)
        // Before either login, because workers reuse this run's CLI config.
        if (cliBin) await disableInstalledCliAutoUpgrade({cliBin, processEnv, restorePath: autoUpgradeRestorePath})
        return loginAccount.kind === 'test-account'
          ? authenticateWithTokenSet({tokenSet: loginAccount.tokenSet, processEnv})
          : authenticateOnce({authConfig: loginAccount.authConfig, processEnv})
      },
      prewarm: async ({page, context}) => {
        if (loginAccount.kind === 'test-account') {
          await addMerchantEssentialCookie(context, loginAccount.session.merchantEssentialCookie)
          await prewarmBrowserSession(page, {email: loginAccount.session.email, orgId: loginAccount.orgId})
        } else {
          await prewarmBrowserSession(page, loginAccount.authConfig)
        }
      },
      complete: async ({context}) => {
        try {
          await context.storageState({path: storageStatePath})
        } catch (_error) {
          throw new AuthSetupError('session-prewarm', 'storage-state-write')
        }
      },
      dispose: async ({browser}) => browser.close(),
      onRetry: logAuthRetry,
      ...retryOptions,
    })
  } catch (error) {
    const failure = error instanceof AuthSetupError ? error : new AuthSetupError('browser-login', 'unexpected-error')
    process.stderr.write(
      `[e2e][auth] failed stage=${failure.stage} reason=${failure.reason}${failureDetails(failure)}\n`,
    )
    throw failure
  }

  globalLog('auth', 'complete')
}

function resetAuthDirectories(authDir: string, xdgEnv: Record<string, string>): void {
  fs.rmSync(authDir, {recursive: true, force: true})
  fs.mkdirSync(authDir, {recursive: true})
  for (const directory of Object.values(xdgEnv)) {
    fs.mkdirSync(directory, {recursive: true})
  }
}

/**
 * Logs the CLI in with the test account's token set, which `auth login` reads from its environment
 * instead of starting a device login. Only that process gets the tokens: tests use the session it
 * stores. The browser needs no login, only the cookie the prewarm stage adds before its visits.
 */
async function authenticateWithTokenSet({
  tokenSet,
  processEnv,
}: {
  tokenSet: TestAccountTokenSet
  processEnv: NodeJS.ProcessEnv
}): Promise<AuthenticatedBrowserSession> {
  await execa('node', [executables.cli, 'auth', 'logout'], {env: processEnv, reject: false})

  try {
    await execa('node', [executables.cli, 'auth', 'login'], {
      env: {
        ...processEnv,
        SHOPIFY_CLI_IDENTITY_TOKEN: tokenSet.accessToken,
        SHOPIFY_CLI_REFRESH_TOKEN: tokenSet.refreshToken,
      },
    })
  } catch (_error) {
    throw new AuthSetupError('test-account-login', 'auth-login-failed')
  }

  let browser: Browser
  try {
    browser = await chromium.launch({headless: !process.env.E2E_HEADED})
  } catch (_error) {
    throw new AuthSetupError('browser-login', 'browser-startup')
  }

  try {
    const context = await browser.newContext()
    await addLoadtestHeader(context)
    context.setDefaultTimeout(BROWSER_TIMEOUT.max)
    context.setDefaultNavigationTimeout(BROWSER_TIMEOUT.max)
    const page = await context.newPage()
    return {browser, context, page}
  } catch (error) {
    await browser.close()
    throw error
  }
}

async function authenticateOnce({
  authConfig,
  processEnv,
}: {
  authConfig: AuthConfig
  processEnv: NodeJS.ProcessEnv
}): Promise<AuthenticatedBrowserSession> {
  const {email, password} = authConfig

  await execa('node', [executables.cli, 'auth', 'logout'], {
    env: processEnv,
    reject: false,
  })

  const spawnEnv: {[key: string]: string} = {}
  for (const [key, value] of Object.entries(processEnv)) {
    if (value !== undefined) spawnEnv[key] = value
  }
  spawnEnv.CI = ''
  spawnEnv.CODESPACES = 'true'

  let ptyProcess: IPty
  try {
    const nodePty = await import('node-pty')
    ptyProcess = nodePty.spawn(executables.node, [executables.cli, 'auth', 'login'], {
      name: 'xterm-color',
      cols: 120,
      rows: 30,
      env: spawnEnv,
    })
  } catch (_error) {
    throw new AuthSetupError('pty-startup', 'spawn-failed')
  }

  let output = ''
  ptyProcess.onData((data: string) => {
    output += data
  })

  try {
    try {
      await waitForText(() => output, 'link to start the auth process', CLI_TIMEOUT.short)
    } catch (_error) {
      throw new AuthSetupError('device-code-generation', 'timeout')
    }

    const stripped = stripAnsi(output)
    const urlMatch = stripped.match(/https:\/\/accounts\.shopify\.com\S+/)
    if (!urlMatch) {
      throw new AuthSetupError('device-code-generation', 'login-url-missing')
    }

    let browser: Browser
    try {
      browser = await chromium.launch({headless: !process.env.E2E_HEADED})
    } catch (_error) {
      throw new AuthSetupError('browser-login', 'browser-startup')
    }

    try {
      const context = await browser.newContext()
      await addLoadtestHeader(context)
      context.setDefaultTimeout(BROWSER_TIMEOUT.max)
      context.setDefaultNavigationTimeout(BROWSER_TIMEOUT.max)
      const page = await context.newPage()

      await completeLogin(page, urlMatch[0], email, password)

      try {
        await waitForText(() => output, 'Logged in', BROWSER_TIMEOUT.max)
      } catch (error) {
        throw failureWithLandingPage(error, page.url(), 'browser-login', 'cli-confirmation-timeout')
      }

      return {browser, context, page}
    } catch (error) {
      await browser.close()
      throw error
    }
  } finally {
    try {
      ptyProcess.kill()
      // eslint-disable-next-line no-catch-all/no-catch-all
    } catch (_error) {
      // Process may already be dead
    }
  }
}

/**
 * Signs the browser in to admin and the Dev Dashboard as the test account. A test account can't
 * pass through those apps' own Identity logins, so the prewarm visits that follow check that both
 * apps accept the cookie.
 */
async function addMerchantEssentialCookie(context: BrowserContext, cookieValue: string): Promise<void> {
  try {
    await context.addCookies([merchantEssentialBrowserCookie(cookieValue)])
  } catch (_error) {
    throw new AuthSetupError('session-prewarm', 'merchant-essential-cookie')
  }
  globalLog('auth', 'test account session cookie added')
}

async function prewarmBrowserSession(page: Page, {email, orgId}: Pick<AuthConfig, 'email' | 'orgId'>): Promise<void> {
  const destinations = [
    {url: 'https://admin.shopify.com/', label: 'admin', hostname: 'admin.shopify.com'},
    {
      url: `https://dev.shopify.com/dashboard/${orgId}/apps`,
      label: 'dev-dashboard',
      hostname: 'dev.shopify.com',
      pathnamePrefix: `/dashboard/${orgId}/apps`,
    },
  ]

  for (const destination of destinations) {
    try {
      // eslint-disable-next-line no-await-in-loop
      await visitAndHandleAccountPicker(page, destination, email)
    } catch (error) {
      throw failureWithLandingPage(error, page.url(), 'session-prewarm', `${destination.label}-unexpected-error`)
    }
  }

  globalLog('auth', 'session prewarm complete')
}

async function visitAndHandleAccountPicker(
  page: Page,
  destination: {url: string; label: string; hostname: string; pathnamePrefix?: string},
  email: string,
) {
  const {url, label, hostname, pathnamePrefix} = destination
  await requireSuccessfulNavigation(
    () => page.goto(url, {waitUntil: 'domcontentloaded'}),
    'session-prewarm',
    `${label}-page-load`,
  )

  await page.waitForTimeout(BROWSER_TIMEOUT.medium)
  if (isAccountsShopifyUrl(page.url())) {
    const accountButton = page.locator(`text=${email}`).first()
    if (await isVisibleWithin(accountButton, BROWSER_TIMEOUT.long)) {
      try {
        await Promise.all([
          page.waitForURL((currentUrl) => isExpectedAuthDestination(currentUrl.href, hostname, pathnamePrefix), {
            timeout: BROWSER_TIMEOUT.max,
          }),
          accountButton.click(),
        ])
      } catch (_error) {
        throw new AuthSetupError('session-prewarm', `${label}-account-picker`)
      }
    }
  }

  await requireExpectedAuthDestination(page, hostname, pathnamePrefix, BROWSER_TIMEOUT.max, `${label}-unexpected-url`)
}
