import { toast } from 'sonner'

async function copyWithClipboardApi(text: string): Promise<boolean> {
  if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
    return false
  }

  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}

function copyWithFallback(text: string): boolean {
  if (typeof document === 'undefined') {
    return false
  }

  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.setAttribute('readonly', '')
  textarea.style.position = 'fixed'
  textarea.style.opacity = '0'
  textarea.style.pointerEvents = 'none'

  document.body.append(textarea)
  textarea.select()

  try {
    return document.execCommand('copy')
  } catch {
    return false
  } finally {
    textarea.remove()
  }
}

export async function copyText(text: string): Promise<boolean> {
  if (await copyWithClipboardApi(text)) {
    return true
  }

  return copyWithFallback(text)
}

/** Copies text and reports success or failure with a toast. */
export async function copyToClipboard(text: string, successMessage: string): Promise<void> {
  const copied = await copyText(text)

  if (copied) {
    toast.success(successMessage)
  } else {
    toast.error('Could not copy to the clipboard')
  }
}
