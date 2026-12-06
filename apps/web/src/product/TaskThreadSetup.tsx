import { useState } from 'react'
import { useI18n } from '../framework/i18n/index.ts'
import { desktopRuntime } from '../framework/native/desktop-runtime.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { TaskDirectoryPills } from './TaskThreadNavigation.tsx'

export function canPickLocalDirectory(isDesktop: boolean, runtimeMode: 'local' | 'remote', pickDirectory?: () => Promise<string | null>) {
  return isDesktop && runtimeMode === 'local' && Boolean(pickDirectory)
}

export function TaskDirectory({ directories, value, onChange, disabled, localMode = false }: {
  directories: readonly string[]
  value: string
  onChange: (cwd: string) => void
  disabled: boolean
  localMode?: boolean
}) {
  const { t } = useI18n()
  const [busy, setBusy] = useState(false)
  const [pickerError, setPickerError] = useState(false)
  const { isDesktop, pickDirectory } = desktopRuntime()
  const showPicker = canPickLocalDirectory(isDesktop, localMode ? 'local' : 'remote', pickDirectory)
  async function pick() {
    if (!pickDirectory) return
    setBusy(true)
    setPickerError(false)
    try {
      const path = await pickDirectory()
      if (path) onChange(path)
    } catch { setPickerError(true) }
    finally { setBusy(false) }
  }

  return <>
    <TaskDirectoryPills directories={directories} current={value} onSelect={(cwd) => {
      if (!disabled) onChange(cwd === value ? '' : cwd)
    }} />
    <div className="task-directory-entry">
      <input type="text" className="dot-field" aria-label={t('tasks.thread.directoryAria')} placeholder={t('tasks.thread.directoryPlaceholder')}
        value={value} onChange={(event) => onChange(event.currentTarget.value)} disabled={disabled || busy}
        maxLength={4096} autoCapitalize="none" spellCheck={false} />
      {showPicker && <Button type="button" variant="outline" size="sm" disabled={disabled || busy}
        onClick={() => void pick()}>{t('tasks.thread.chooseFolder')}</Button>}
    </div>
    {pickerError && <p role="alert" className="text-sm text-destructive">{t('tasks.thread.directoryPickerFailed')}</p>}
  </>
}
