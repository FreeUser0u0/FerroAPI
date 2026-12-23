export interface CompletionRect {
  left: number
  right: number
  top: number
  bottom: number
}

export interface CompletionPosition {
  left: number
  top: number
  width: number
}

const VIEWPORT_MARGIN = 8
const ESTIMATED_HEIGHT = 300
const MIN_WIDTH = 280
const MAX_WIDTH = 420

/** Places a fixed completion popover next to an input or CodeMirror cursor. */
export function completionPosition(
  rect: CompletionRect,
  viewportWidth = window.innerWidth,
  viewportHeight = window.innerHeight,
): CompletionPosition {
  const width = Math.min(Math.max(rect.right - rect.left, MIN_WIDTH), MAX_WIDTH)
  const maxLeft = Math.max(VIEWPORT_MARGIN, viewportWidth - width - VIEWPORT_MARGIN)
  const left = Math.min(Math.max(rect.left, VIEWPORT_MARGIN), maxLeft)

  const below = rect.bottom + 4
  const above = rect.top - ESTIMATED_HEIGHT - 4
  const top = below + ESTIMATED_HEIGHT <= viewportHeight || above < VIEWPORT_MARGIN ? below : above

  return { left, top, width }
}
