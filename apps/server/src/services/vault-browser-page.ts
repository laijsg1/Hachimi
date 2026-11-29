type LoginFields = { username: string; password: string; usernameSelector?: string; passwordSelector?: string; submitSelector?: string }
type TotpFields = { code: string; codeSelector?: string }
export type VaultBrowserFields = LoginFields | TotpFields

export function fillVaultPage(origin: string, fields: VaultBrowserFields) {
  const reply = (value: string) => 'HACHIMI_' + 'VAULT=' + value
  if (location.protocol !== 'https:' || location.origin !== origin) return reply('origin_mismatch')
  const editable = (input: Element | null): input is HTMLInputElement =>
    input instanceof HTMLInputElement && !input.readOnly && !input.matches(':disabled')
    && input.getClientRects().length > 0 && getComputedStyle(input).visibility === 'visible'
  const clickable = (el: Element | null): el is HTMLElement =>
    el instanceof HTMLElement && !el.matches(':disabled') && el.getAttribute('aria-disabled') !== 'true'
    && el.getClientRects().length > 0 && getComputedStyle(el).visibility === 'visible'

  function inputFor(
    selector: string | undefined, defaults: string[], root: Document | HTMLFormElement = document,
    extra: (input: HTMLInputElement) => boolean = () => true,
  ) {
    for (const query of selector ? [selector] : defaults) {
      const input = [...(selector ? document : root).querySelectorAll(query)].find((el): el is HTMLInputElement => editable(el) && extra(el))
      if (input) return input
    }
  }

  const originMatches = (target: string | null) => {
    if (target === null) return true
    const trimmed = target.trim()
    if (!trimmed || trimmed.startsWith('#') || /^javascript:/iu.test(trimmed)) return true
    try {
      const url = new URL(trimmed, location.href)
      return url.protocol === 'https:' && url.origin === origin
    } catch {
      return false
    }
  }
  // Use getAttribute('action') so <input name="action"> cannot clobber form.action.
  const sameOriginForm = (form: HTMLFormElement | null) => !form || originMatches(form.getAttribute('action'))
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set

  function fill(input: HTMLInputElement, value: string) {
    setValue!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
    input.dispatchEvent(new Event('change', { bubbles: true }))
  }

  if ('code' in fields) {
    const otpTypes = ['text', 'tel', 'number', 'password']
    const isOtpInput = (input: Element | null): input is HTMLInputElement => editable(input) && otpTypes.includes(input.type)
    const isSingleDigit = (input: HTMLInputElement) => input.maxLength === 1 || input.getAttribute('maxlength') === '1'
    const isOtpAuto = (input: HTMLInputElement) => (input.getAttribute('autocomplete') ?? '').split(/\s+/u).includes('one-time-code')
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
      for (let i = 0; i <= inputs.length - 6; i++) {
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
      const candidate = inputFor(undefined, ['input[autocomplete~="one-time-code"]', 'input[name*="otp" i], input[id*="otp" i], input[name*="verification" i]',
        'input[inputmode="numeric"][maxlength="6"]'], document, (el) => !isSingleDigit(el) && otpTypes.includes(el.type))
      const detectedSplit = findSplitGroup()
      if (detectedSplit && (!candidate || detectedSplit.includes(candidate))) splitBoxes = detectedSplit
      else singleInput = candidate
    }

    if (splitBoxes) {
      if (fields.code.length !== splitBoxes.length) return reply('input_missing')
      if (splitBoxes.some((box) => !sameOriginForm(box.form))) return reply('origin_mismatch')
      for (let i = 0; i < splitBoxes.length; i++) fill(splitBoxes[i]!, fields.code[i]!)
      return reply('filled')
    }
    if (!singleInput || !otpTypes.includes(singleInput.type)) return reply('input_missing')
    if (!sameOriginForm(singleInput.form)) return reply('origin_mismatch')
    fill(singleInput, fields.code)
    return reply('filled')
  }

  const password = inputFor(fields.passwordSelector, ['input[type="password"][autocomplete~="current-password"]', 'input[type="password"]:not([autocomplete~="new-password"])'])
  if (password && password.type !== 'password') return reply('input_missing')
  const username = inputFor(fields.usernameSelector, [
    'input[autocomplete~="username"]', 'input[type="email"]',
    'input[name*="email" i], input[id*="email" i]',
    'input[name*="user" i], input[name*="login" i], input[id*="user" i]',
    'input[type="text"], input:not([type])',
  ], password?.form ?? document)
  if (username && !['text', 'email', 'tel'].includes(username.type)) return reply('input_missing')
  if (!password && !username) return reply('input_missing')
  const submit = fields.submitSelector ? document.querySelector(fields.submitSelector) : null
  if (fields.submitSelector && !clickable(submit)) return reply('input_missing')
  if ((password && !sameOriginForm(password.form)) || (username && !sameOriginForm(username.form))) return reply('origin_mismatch')
  if (submit instanceof HTMLButtonElement || submit instanceof HTMLInputElement) {
    if (!sameOriginForm(submit.form) || !originMatches(submit.getAttribute('formaction'))) return reply('origin_mismatch')
  }
  if (submit instanceof HTMLAnchorElement && !originMatches(submit.getAttribute('href'))) return reply('origin_mismatch')
  if (username) fill(username, fields.username)
  if (password && !sameOriginForm(password.form)) return reply('origin_mismatch')
  if (password) fill(password, fields.password)
  // Trigger click asynchronously so synchronous navigation does not destroy Playwright's evaluate context.
  if (submit instanceof HTMLElement) setTimeout(() => submit.click(), 0)
  return reply(username && password ? 'filled' : username ? 'filled_username' : 'filled_password')
}
