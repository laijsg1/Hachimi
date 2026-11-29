type LoginFields = { username: string; password: string; usernameSelector?: string; passwordSelector?: string; submitSelector?: string }
type TotpFields = { code: string; codeSelector?: string }
export type VaultBrowserFields = LoginFields | TotpFields

export function fillVaultPage(origin: string, fields: VaultBrowserFields) {
  const reply = (value: string) => 'HACHIMI_' + 'VAULT=' + value
  if (location.protocol !== 'https:' || location.origin !== origin) return reply('origin_mismatch')
  const editable = (input: Element | null): input is HTMLInputElement =>
    input instanceof HTMLInputElement && !input.readOnly && !input.matches(':disabled')
    && input.getClientRects().length > 0 && getComputedStyle(input).visibility === 'visible'

  function inputFor(selector: string | undefined, defaults: string[], root: Document | HTMLFormElement = document) {
    for (const query of selector ? [selector] : defaults) {
      const input = [...(selector ? document : root).querySelectorAll(query)].find(editable)
      if (input) return input
    }
  }

  const sameOriginForm = (form: HTMLFormElement | null) => !form || new URL(form.action).origin === origin
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set

  function fill(input: HTMLInputElement, value: string) {
    setValue!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
    input.dispatchEvent(new Event('change', { bubbles: true }))
  }

  if ('code' in fields) {
    const input = inputFor(fields.codeSelector, ['input[autocomplete~="one-time-code"]', 'input[name*="otp" i], input[id*="otp" i], input[name*="verification" i]',
      'input[inputmode="numeric"][maxlength="6"]'])
    if (!input || !['text', 'tel', 'number', 'password'].includes(input.type)) return reply('input_missing')
    if (!sameOriginForm(input.form)) return reply('origin_mismatch')
    fill(input, fields.code)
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
  if (fields.submitSelector && (!(submit instanceof HTMLElement) || submit.matches(':disabled'))) return reply('input_missing')
  if ((password && !sameOriginForm(password.form)) || (username && !sameOriginForm(username.form))) return reply('origin_mismatch')
  if (submit instanceof HTMLButtonElement || submit instanceof HTMLInputElement) {
    const action = submit.getAttribute('formaction')
    if (!sameOriginForm(submit.form) || (action && new URL(action, location.href).origin !== origin)) return reply('origin_mismatch')
  }
  if (submit instanceof HTMLAnchorElement && new URL(submit.href).origin !== origin) return reply('origin_mismatch')
  if (username) fill(username, fields.username)
  if (password && !sameOriginForm(password.form)) return reply('origin_mismatch')
  if (password) fill(password, fields.password)
  if (submit instanceof HTMLElement) submit.click()
  return reply(username && password ? 'filled' : username ? 'filled_username' : 'filled_password')
}
