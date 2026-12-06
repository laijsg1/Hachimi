import { useLayoutEffect, useRef } from 'react'
import { X } from 'lucide-react'
import { useI18n } from '../framework/i18n/index.ts'
import { Button } from '../framework/vendor/ui/button.tsx'

export function AttachmentLightbox({ url, name, onClose }: { url: string; name: string; onClose: () => void }) {
  const { t } = useI18n()
  const dialog = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const element = dialog.current
    element?.showModal()
    return () => element?.close()
  }, [])

  return <dialog ref={dialog} className="attachment-lightbox" aria-label={name} onCancel={(event) => {
    event.preventDefault()
    onClose()
  }} onClick={(event) => { if (event.target === event.currentTarget) onClose() }}>
    <img src={url} alt={name} />
    <Button type="button" variant="secondary" size="icon" aria-label={t('chat.message.closePreview')} onClick={onClose}>
      <X aria-hidden="true" />
    </Button>
  </dialog>
}
