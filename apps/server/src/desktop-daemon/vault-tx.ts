import crypto from 'node:crypto'
import type { JSHandle } from 'playwright-core'
import { DesktopDaemonError, type DesktopScopeController } from './scope-controller.ts'

const tokenTtlMs = 15_000

export type VaultInspectToken = {
  context: JSHandle<PinnedDocument>
  timer: ReturnType<typeof setTimeout>
  tokenId: string
  scopeId: string
  grantGen: number
  targetId: string
  frameId: string
  loaderId: string
  docContextId: string
  docEpoch: number
  exactOrigin: string
  documentBaseUri: string
  scopeIncarnation: number
  scopeTakeoverGen: number
  browserRestartGen: number
  takeoverGen: number
  laneRevision: number
  expiresAtMs: number
}

type PinnedDocument = {
  root: Element
  inputs: WeakSet<HTMLInputElement>
  forms: HTMLFormElement[]
  url: string
  origin: string
  protocol: string
  baseURI: string
}

export type VaultFillFields =
  | { username: string; password: string; usernameSelector?: string; passwordSelector?: string; submitSelector?: string }
  | { code: string; codeSelector?: string }

export type VaultFillOutcome = {
  status: 'filled' | 'filled_username' | 'filled_password' | 'origin_mismatch' | 'input_missing' | 'stale_context' | 'unknown_outcome'
  submitted: boolean
  reason?: string
}

type BrowserFillResult = {
  status: 'filled' | 'filled_username' | 'filled_password' | 'origin_mismatch' | 'input_missing' | 'stale_context'
  submitted: boolean
}

export class DesktopVaultTransactionManager {
  private readonly controller: DesktopScopeController
  private readonly tokens = new Map<string, VaultInspectToken>()

  constructor(controller: DesktopScopeController) {
    this.controller = controller
  }

  private dispose(token: VaultInspectToken) {
    this.tokens.delete(token.tokenId)
    clearTimeout(token.timer)
    void token.context.dispose().catch(() => undefined)
  }

  async inspect(params: {
    scopeId: string
    grantGen: number
    signal: AbortSignal
  }): Promise<{
    tokenId: string
    url: string
    origin: string
    protocol: string
    documentBaseUri: string
    targetId: string
    expiresAtMs: number
  }> {
    return this.controller.runInScope(params.scopeId, params.grantGen, params.signal, async (scope) => {
      const target = await this.controller.ensureWorkerWindow(scope)
      await this.controller.verifyTargetWindow(scope, target, params.grantGen)
      const context = await target.page.evaluateHandle(() => ({
        root: document.documentElement, forms: [...document.forms], inputs: new WeakSet(document.querySelectorAll('input')),
        url: location.href,
        origin: location.origin,
        protocol: location.protocol,
        baseURI: document.baseURI,
      }))
      const info = await context.evaluate(({ url, origin, protocol, baseURI }) => ({ url, origin, protocol, baseURI }))
      const tokenId = crypto.randomUUID()
      const expiresAtMs = Date.now() + tokenTtlMs
      const takeover = this.controller.getTakeoverState(scope.scopeId)
      const token: VaultInspectToken = {
        context, timer: setTimeout(() => this.dispose(token), tokenTtlMs).unref(),
        tokenId,
        scopeId: scope.scopeId,
        grantGen: params.grantGen,
        targetId: target.targetId,
        frameId: target.mainFrameId,
        loaderId: target.loaderId,
        docContextId: target.docContextId,
        docEpoch: target.docEpoch,
        exactOrigin: info.origin,
        documentBaseUri: info.baseURI,
        scopeIncarnation: scope.incarnation,
        scopeTakeoverGen: takeover.scopeTakeoverGen,
        browserRestartGen: takeover.browserRestartGen,
        takeoverGen: takeover.globalTakeoverGen,
        laneRevision: scope.laneRevision,
        expiresAtMs,
      }
      this.tokens.set(tokenId, token)
      return {
        tokenId,
        url: info.url,
        origin: info.origin,
        protocol: info.protocol,
        documentBaseUri: info.baseURI,
        targetId: target.targetId,
        expiresAtMs,
      }
    })
  }

  private isTakeoverStale(scopeId: string, token: VaultInspectToken): boolean {
    const state = this.controller.getTakeoverState(scopeId)
    return state.scopeTakeoverGen !== token.scopeTakeoverGen
      || state.browserRestartGen !== token.browserRestartGen
      || state.globalTakeoverGen !== token.takeoverGen
  }

  async fill(params: {
    tokenId: string
    scopeId: string
    grantGen: number
    expectedOrigin: string
    fields: VaultFillFields
    signal: AbortSignal
  }): Promise<VaultFillOutcome> {
    // Single-use token: burn immediately on first fill attempt regardless of outcome.
    const token = this.tokens.get(params.tokenId)
    this.tokens.delete(params.tokenId)
    if (!token) {
      return { status: 'stale_context', submitted: false, reason: 'token_missing_or_expired' }
    }
    if (token.expiresAtMs <= Date.now()) {
      this.dispose(token)
      return { status: 'stale_context', submitted: false, reason: 'token_expired' }
    }
    if (token.scopeId !== params.scopeId || token.grantGen !== params.grantGen) {
      this.dispose(token)
      return { status: 'stale_context', submitted: false, reason: 'scope_or_grant_mismatch' }
    }
    if (token.exactOrigin !== params.expectedOrigin) {
      this.dispose(token)
      return { status: 'origin_mismatch', submitted: false, reason: 'expected_origin_mismatch' }
    }

    let dispatchedSubmit = false
    try {
      return await this.controller.runInScope(params.scopeId, params.grantGen, params.signal, async (scope) => {
        if (this.isTakeoverStale(scope.scopeId, token)) {
          return { status: 'stale_context', submitted: false, reason: 'takeover_occurred' }
        }
        if (scope.incarnation !== token.scopeIncarnation || scope.laneRevision !== token.laneRevision) {
          return { status: 'stale_context', submitted: false, reason: 'lane_changed' }
        }
        const target = this.controller.getTarget(token.targetId)
        if (!target || target.page.isClosed() || target.scopeId !== params.scopeId) {
          return { status: 'stale_context', submitted: false, reason: 'target_moved_or_closed' }
        }
        if (
          target.mainFrameId !== token.frameId
          || target.loaderId !== token.loaderId
          || target.docContextId !== token.docContextId
          || target.docEpoch !== token.docEpoch
        ) {
          return { status: 'stale_context', submitted: false, reason: 'document_navigated' }
        }

        await this.controller.verifyTargetWindow(scope, target, params.grantGen)
        if (scope.grantGen !== token.grantGen ||
            scope.activeTargetId !== token.targetId || this.isTakeoverStale(scope.scopeId, token) ||
            scope.laneRevision !== token.laneRevision || token.expiresAtMs <= Date.now()) {
          return { status: 'stale_context', submitted: false }
        }
        this.controller.assertScopeGrant(params.scopeId, params.grantGen)
        params.signal.throwIfAborted()
        const hasSubmit = !('code' in params.fields) && Boolean(params.fields.submitSelector)
        if (hasSubmit) dispatchedSubmit = true

        const evalResult = await token.context.evaluate(
          (pinned, { origin, expectedBaseUri, fields }: {
            origin: string
            expectedBaseUri: string
            fields: VaultFillFields
          }): BrowserFillResult => {
            if (location.protocol !== 'https:' || location.origin !== origin) {
              return { status: 'origin_mismatch', submitted: false }
            }
            const sameDocument = () => pinned.root === document.documentElement && document.baseURI === expectedBaseUri
              && document.forms.length === pinned.forms.length && pinned.forms.every(form => form.isConnected && form.ownerDocument === document)
            if (!sameDocument()) {
              return { status: 'stale_context', submitted: false }
            }

            const editable = (input: Element | null): input is HTMLInputElement =>
              input instanceof HTMLInputElement && pinned.inputs.has(input) && !input.readOnly && !input.matches(':disabled')
              && input.isConnected && input.ownerDocument === document
              && input.getClientRects().length > 0 && getComputedStyle(input).visibility === 'visible'

            const clickable = (el: Element | null): el is HTMLElement =>
              el instanceof HTMLElement && !el.matches(':disabled') && el.getAttribute('aria-disabled') !== 'true'
              && el.isConnected && el.ownerDocument === document
              && el.getClientRects().length > 0 && getComputedStyle(el).visibility === 'visible'

            const originMatches = (rawTarget: string | null) => {
              if (rawTarget === null) return true
              const trimmed = rawTarget.trim()
              if (!trimmed) return true
              try {
                const resolved = new URL(trimmed, document.baseURI)
                return resolved.protocol === 'https:' && resolved.origin === origin
              } catch {
                return false
              }
            }

            const sameOriginForm = (form: HTMLFormElement | null) =>
              !form || (form.isConnected && form.ownerDocument === document && originMatches(form.getAttribute('action')))

            const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
            const fillInput = (input: HTMLInputElement, value: string) => {
              setValue?.call(input, value)
              input.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
              input.dispatchEvent(new Event('change', { bubbles: true }))
            }

            const inputFor = (
              selector: string | undefined,
              defaults: string[],
              root: Document | HTMLFormElement = document,
              extra: (input: HTMLInputElement) => boolean = () => true,
            ) => {
              for (const query of selector ? [selector] : defaults) {
                const found = [...(selector ? document : root).querySelectorAll(query)]
                  .find((el): el is HTMLInputElement => editable(el) && extra(el))
                if (found) return found
              }
              return undefined
            }

            if ('code' in fields) {
              const otpTypes = ['text', 'tel', 'number', 'password']
              const isOtpInput = (input: Element | null): input is HTMLInputElement =>
                editable(input) && otpTypes.includes(input.type)
              const isSingleDigit = (input: HTMLInputElement) =>
                input.maxLength === 1 || input.getAttribute('maxlength') === '1'
              const isOtpAuto = (input: HTMLInputElement) =>
                (input.getAttribute('autocomplete') ?? '').split(/\s+/u).includes('one-time-code')
              const sameContainer = (boxes: HTMLInputElement[]) => {
                const first = boxes[0]
                if (!first || !boxes.every((box) => box.form === first.form)) return false
                if (boxes.every((box) => box.parentElement && box.parentElement === first.parentElement)) return true
                for (let cur = first.parentElement; cur && cur !== document.body && cur !== document.documentElement; cur = cur.parentElement) {
                  if (boxes.every((box) => cur!.contains(box))) return true
                }
                return Boolean(first.form && boxes.every((box) => box.form === first.form))
              }
              const findSplitGroup = (root: ParentNode = document, required?: HTMLInputElement) => {
                const inputs = [...root.querySelectorAll('input')].filter(isOtpInput)
                for (let i = 0; i <= inputs.length - 6; i += 1) {
                  const slice = inputs.slice(i, i + 6)
                  if (required && !slice.includes(required)) continue
                  if ((slice.every(isSingleDigit) || slice.every(isOtpAuto)) && sameContainer(slice)) return slice
                }
                return null
              }

              let splitBoxes: HTMLInputElement[] | null = null
              let singleInput: HTMLInputElement | undefined
              if (fields.codeSelector) {
                const matched = [...document.querySelectorAll(fields.codeSelector)]
                const explicitBoxes = matched.filter(isOtpInput)
                if (explicitBoxes.length === 6 && sameContainer(explicitBoxes)) splitBoxes = explicitBoxes
                else if (explicitBoxes.length === 1 && isSingleDigit(explicitBoxes[0]!)) splitBoxes = findSplitGroup(document, explicitBoxes[0])
                else if (explicitBoxes.length > 0) singleInput = explicitBoxes[0]
                else if (matched[0] && !(matched[0] instanceof HTMLInputElement)) splitBoxes = findSplitGroup(matched[0])
              } else {
                const candidate = inputFor(
                  undefined,
                  [
                    'input[autocomplete~="one-time-code"]',
                    'input[name*="otp" i], input[id*="otp" i], input[name*="verification" i]',
                    'input[inputmode="numeric"][maxlength="6"]',
                  ],
                  document,
                  (el) => !isSingleDigit(el) && otpTypes.includes(el.type),
                )
                const detectedSplit = findSplitGroup()
                if (detectedSplit && (!candidate || detectedSplit.includes(candidate))) splitBoxes = detectedSplit
                else singleInput = candidate
              }

              if (splitBoxes) {
                if (fields.code.length !== splitBoxes.length) return { status: 'input_missing', submitted: false }
                if (splitBoxes.some((box) => !sameOriginForm(box.form))) return { status: 'origin_mismatch', submitted: false }
                const form = splitBoxes[0]!.form
                for (const [i, box] of splitBoxes.entries()) {
                  if (!sameDocument() || !editable(box) || box.form !== form) return { status: 'stale_context', submitted: false }
                  if (!sameOriginForm(form)) return { status: 'origin_mismatch', submitted: false }
                  fillInput(box, fields.code[i]!)
                }
                return { status: 'filled', submitted: false }
              }
              if (!singleInput || !otpTypes.includes(singleInput.type)) return { status: 'input_missing', submitted: false }
              if (!sameOriginForm(singleInput.form)) return { status: 'origin_mismatch', submitted: false }
              fillInput(singleInput, fields.code)
              return { status: 'filled', submitted: false }
            }

            const password = inputFor(fields.passwordSelector, [
              'input[type="password"][autocomplete~="current-password"]',
              'input[type="password"]:not([autocomplete~="new-password"])',
            ])
            if (password && password.type !== 'password') return { status: 'input_missing', submitted: false }
            const username = inputFor(
              fields.usernameSelector,
              [
                'input[autocomplete~="username"]',
                'input[type="email"]',
                'input[name*="email" i], input[id*="email" i]',
                'input[name*="user" i], input[name*="login" i], input[id*="user" i]',
                'input[type="text"], input:not([type])',
              ],
              password?.form ?? document,
            )
            if (username && !['text', 'email', 'tel'].includes(username.type)) return { status: 'input_missing', submitted: false }
            if (!password && !username) return { status: 'input_missing', submitted: false }

            const submit = fields.submitSelector ? document.querySelector(fields.submitSelector) : null
            if (fields.submitSelector && !clickable(submit)) return { status: 'input_missing', submitted: false }
            if ((password && !sameOriginForm(password.form)) || (username && !sameOriginForm(username.form))) {
              return { status: 'origin_mismatch', submitted: false }
            }

            const verifySubmitDestination = (el: HTMLElement): boolean => {
              if (!el.isConnected || el.ownerDocument !== document) return false
              if (location.protocol !== 'https:' || location.origin !== origin) return false
              if (!sameDocument()) return false
              const submitter = el.closest('button,input,a[href]')
              if (submitter && submitter !== el) return verifySubmitDestination(submitter as HTMLElement)
              if (el instanceof HTMLButtonElement || el instanceof HTMLInputElement) {
                return sameOriginForm(el.form) && originMatches(el.getAttribute('formaction'))
              }
              if (el instanceof HTMLAnchorElement) {
                return originMatches(el.getAttribute('href'))
              }
              return true
            }

            if (submit instanceof HTMLElement && !verifySubmitDestination(submit)) {
              return { status: 'origin_mismatch', submitted: false }
            }

            const passwordForm = password?.form
            const usernameForm = username?.form
            const fieldsStillBound = () => sameDocument() && (!password || (editable(password) && password.form === passwordForm))
              && (!username || (editable(username) && username.form === usernameForm))
            if (username) fillInput(username, fields.username)
            if (!fieldsStillBound()) return { status: 'stale_context', submitted: false }
            if (password && !sameOriginForm(password.form)) return { status: 'origin_mismatch', submitted: false }
            if (password) fillInput(password, fields.password)

            let submitted = false
            if (submit instanceof HTMLElement) {
              // Re-check effective submit destination right before clicking!
              if (!fieldsStillBound()) return { status: 'stale_context', submitted: false }
              if (!verifySubmitDestination(submit)) {
                return { status: 'origin_mismatch', submitted: false }
              }
              submitted = true
              submit.click()
            }
            const status = username && password ? 'filled' : username ? 'filled_username' : 'filled_password'
            return { status, submitted }
          },
          {
            origin: params.expectedOrigin,
            expectedBaseUri: token.documentBaseUri,
            fields: params.fields,
          },
        )
        return evalResult
      })
    } catch (error) {
      if (error instanceof DesktopDaemonError && error.code === 'cdp_disconnected' && dispatchedSubmit) {
        return { status: 'unknown_outcome', submitted: false, reason: 'cdp_disconnected_during_submit' }
      }
      if (dispatchedSubmit) {
        return { status: 'unknown_outcome', submitted: false, reason: 'submit_response_lost' }
      }
      if (error instanceof DesktopDaemonError && ['scope_grant_revoked', 'scope_grant_mismatch', 'unknown_scope', 'target_owner_mismatch', 'target_window_closed', 'stale_ref'].includes(error.code)) {
        return { status: 'stale_context', submitted: false }
      }
      if (error instanceof DesktopDaemonError) throw error
      throw new DesktopDaemonError('vault_fill_failed', 502)
    } finally {
      this.dispose(token)
    }
  }
}
