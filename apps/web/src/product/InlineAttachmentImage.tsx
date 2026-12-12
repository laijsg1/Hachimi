import { Download } from 'lucide-react'
import { memo, useState } from 'react'
import type { AttachmentV2 } from '@hachimi/protocol'
import { useI18n } from '../framework/i18n/index.ts'
import { useAttachmentPreview } from '../framework/sync/use-attachments.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import '../rich-reply.css'
import { AttachmentLightbox } from './AttachmentLightbox.tsx'

export interface InlineAttachmentImageProps {
  attachment: AttachmentV2
  alt?: string
  version: number
  onDownload?: (attachment: AttachmentV2) => Promise<void>
}

const maxInlineWidth = 560
const maxInlineHeight = 420

function computeFrameStyle(width?: number | null, height?: number | null) {
  if (!width || !height || width <= 0 || height <= 0) return undefined
  const ratio = width / height
  const targetWidth = Math.max(1, Math.min(width, maxInlineWidth, Math.round(maxInlineHeight * ratio)))
  return {
    aspectRatio: `${width} / ${height}`,
    width: `min(100%, ${targetWidth}px)`,
  }
}

export const InlineAttachmentImage = memo(function InlineAttachmentImage({
  attachment,
  alt,
  version,
  onDownload,
}: InlineAttachmentImageProps) {
  const { t } = useI18n()
  const [zoom, setZoom] = useState(false)
  const { host, url, loading, failed } = useAttachmentPreview(version, attachment, zoom)
  const label = alt?.trim() || attachment.name
  const frameStyle = computeFrameStyle(attachment.width, attachment.height)

  return (
    <div
      ref={host}
      className="inline-attachment-image"
      data-attachment-id={attachment.id}
      aria-label={t('chat.image.inlineAria', { name: label })}
    >
      <div className="inline-image-frame" style={frameStyle}>
        {url ? (
          <>
            <button
              type="button"
              className="inline-image-trigger"
              aria-label={t('chat.message.zoom', { name: label })}
              onClick={() => setZoom(true)}
            >
              <img
                src={url}
                alt={label}
                width={attachment.width ?? undefined}
                height={attachment.height ?? undefined}
                decoding="async"
                className="inline-image-img"
              />
            </button>
            {onDownload && (
              <div className="inline-image-toolbar">
                <button
                  type="button"
                  className="inline-image-download-btn"
                  aria-label={t('chat.message.download', { name: attachment.name })}
                  title={t('chat.message.download', { name: attachment.name })}
                  onClick={() => void onDownload(attachment)}
                >
                  <Download aria-hidden="true" className="size-3.5" />
                </button>
              </div>
            )}
          </>
        ) : failed ? (
          <div
            role="status"
            aria-label={t('chat.image.openFailed', { name: label })}
            className="inline-image-placeholder"
          >
            <span>{label}</span>
            {onDownload && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => void onDownload(attachment)}
                aria-label={t('chat.message.download', { name: attachment.name })}
              >
                <Download aria-hidden="true" className="size-3.5" />
                <span>{attachment.name}</span>
              </Button>
            )}
          </div>
        ) : (
          <div
            role={loading ? 'status' : undefined}
            aria-label={loading ? t('chat.message.loadingPreview', { name: label }) : undefined}
            className="inline-image-placeholder"
          >
            <span>{loading ? t('chat.message.loadingImage') : label}</span>
          </div>
        )}
      </div>
      {alt?.trim() && alt.trim() !== attachment.name && (
        <span className="inline-image-caption">{alt.trim()}</span>
      )}
      {zoom && url && (
        <AttachmentLightbox url={url} name={label} onClose={() => setZoom(false)} />
      )}
    </div>
  )
})
