import { t } from '../i18n/index.ts'

export async function copyText(text: string) {
  try {
    if (navigator.clipboard) {
      await navigator.clipboard.writeText(text)
      return
    }
  } catch {
    if (!document.queryCommandSupported('copy')) throw new Error(t('errors.clipboardUnavailable'))
  }
  const focus = document.activeElement
  const field = document.createElement('textarea')
  field.value = text
  field.readOnly = true
  field.className = 'fixed -start-full'
  document.body.append(field)
  try {
    field.select()
    if (!document.execCommand('copy')) throw new Error(t('errors.clipboardUnavailable'))
  } finally {
    field.remove()
    if (focus instanceof HTMLElement) focus.focus({ preventScroll: true })
  }
}
