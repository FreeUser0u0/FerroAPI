import type { StatusTone } from '@/lib/format'

export const statusBadgeClasses: Record<StatusTone, string> = {
  success: 'border-status-success/30 bg-status-success/10 text-status-success',
  redirect: 'border-status-redirect/30 bg-status-redirect/10 text-status-redirect',
  warning: 'border-status-warning/30 bg-status-warning/10 text-status-warning',
  danger: 'border-status-danger/30 bg-status-danger/10 text-status-danger',
  neutral: 'border-border-subtle bg-surface-2 text-text-muted',
}

export const statusDotClasses: Record<StatusTone, string> = {
  success: 'bg-status-success',
  redirect: 'bg-status-redirect',
  warning: 'bg-status-warning',
  danger: 'bg-status-danger',
  neutral: 'bg-status-neutral',
}
