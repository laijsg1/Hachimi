export async function copyText(text: string) {
  try {
    if (navigator.clipboard) {
      await navigator.clipboard.writeText(text)
      return
    }
  } catch {
    if (!document.queryCommandSupported('copy')) throw new Error('无法访问剪贴板')
  }
  const focus = document.activeElement
  const field = document.createElement('textarea')
  field.value = text
  field.readOnly = true
  field.className = 'fixed -start-full'
  document.body.append(field)
  try {
    field.select()
    if (!document.execCommand('copy')) throw new Error('无法访问剪贴板')
  } finally {
    field.remove()
    if (focus instanceof HTMLElement) focus.focus({ preventScroll: true })
  }
}
