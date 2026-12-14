import { useCallback, useState } from 'react'
import { save as saveDialog } from '@tauri-apps/plugin-dialog'
import { toast } from 'sonner'
import type { HttpResponseMeta } from '@/types'
import { fileExtensionForContentType, formatBytes } from '@/lib/format'
import { IpcError } from '@/lib/tauri/client'
import { saveResponse } from '@/lib/tauri/http'

export interface SaveResponseController {
  saving: boolean
  save: (meta: HttpResponseMeta) => Promise<void>
}

export function useSaveResponse(): SaveResponseController {
  const [saving, setSaving] = useState(false)

  const save = useCallback(
    async (meta: HttpResponseMeta) => {
      if (saving) {
        return
      }

      setSaving(true)

      try {
        const extension = fileExtensionForContentType(meta.contentType)
        const path = await saveDialog({
          title: 'Save response body',
          defaultPath: `response.${extension}`,
          filters: [{ name: 'Response body', extensions: [extension] }],
        })

        if (!path) {
          return
        }

        const saved = await saveResponse(meta.requestId, path)
        toast.success(`Saved response to ${saved.path}`, {
          description: formatBytes(saved.bytes),
        })
      } catch (error) {
        if (error instanceof IpcError) {
          toast.error(`${error.code}: ${error.message}`)
        } else {
          toast.error('Could not save the response body')
        }
      } finally {
        setSaving(false)
      }
    },
    [saving],
  )

  return { saving, save }
}
