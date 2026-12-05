import { useState } from 'react'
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
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const { isDesktop, pickDirectory } = desktopRuntime()
  const showPicker = canPickLocalDirectory(isDesktop, localMode ? 'local' : 'remote', pickDirectory)
  async function pick() {
    if (!pickDirectory) return
    setBusy(true)
    setError('')
    try {
      const path = await pickDirectory()
      if (path) onChange(path)
    } catch { setError('无法打开目录选择器') }
    finally { setBusy(false) }
  }

  return <>
    <TaskDirectoryPills directories={directories} current={value} onSelect={(cwd) => {
      if (!disabled) onChange(cwd === value ? '' : cwd)
    }} />
    <div className="task-directory-entry">
      <input type="text" className="dot-field" aria-label="项目目录" placeholder="项目目录（可选）"
        value={value} onChange={(event) => onChange(event.currentTarget.value)} disabled={disabled || busy}
        maxLength={4096} autoCapitalize="none" spellCheck={false} />
      {showPicker && <Button type="button" variant="outline" size="sm" disabled={disabled || busy}
        onClick={() => void pick()}>选择文件夹</Button>}
    </div>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
  </>
}
