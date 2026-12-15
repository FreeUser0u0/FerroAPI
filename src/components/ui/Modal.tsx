import type { ReactNode } from 'react'

interface ModalProps {
  open: boolean
  labelledBy: string
  role?: 'dialog' | 'alertdialog'
  size?: 'md' | 'lg' | 'xl'
  onClose: () => void
  children: ReactNode
}

/**
 * Small accessible modal shell: Escape and a backdrop click close it, while
 * the dialogs that use it decide which action receives initial focus.
 */
export function Modal({
  open,
  labelledBy,
  role = 'dialog',
  size = 'md',
  onClose,
  children,
}: ModalProps) {
  if (!open) {
    return null
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-surface-0/75 p-4 backdrop-blur-sm"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose()
        }
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          onClose()
        }
      }}
    >
      <div
        role={role}
        aria-modal="true"
        aria-labelledby={labelledBy}
        className={`w-full ${
          size === 'xl' ? 'max-w-6xl' : size === 'lg' ? 'max-w-3xl' : 'max-w-md'
        } rounded-lg border border-border-subtle bg-surface-1 shadow-2xl`}
        onMouseDown={(event) => event.stopPropagation()}
      >
        {children}
      </div>
    </div>
  )
}
