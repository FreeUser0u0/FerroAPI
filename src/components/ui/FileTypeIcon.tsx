import { memo, type ComponentPropsWithoutRef, type ReactNode } from 'react'
import type { FileIconId } from '@/lib/fileIcons'

export interface FileTypeIconProps extends Omit<
  ComponentPropsWithoutRef<'svg'>,
  'children' | 'width' | 'height' | 'viewBox' | 'title'
> {
  icon: FileIconId
  /** Rendered width and height in pixels. */
  size?: number
  /** Accessible name. When omitted the icon stays decorative and hidden from assistive tech. */
  title?: string
  'aria-label'?: string
}

const WHITE = '#fff'
const INK = 'oklch(0.25 0.02 265)'
const FOLD_SHADOW = '#000'

const PAGE_PATH =
  'M4.61 1.5h4.3L13 5.59V13a1.5 1.5 0 0 1-1.5 1.5h-6.9A1.5 1.5 0 0 1 3.1 13V3a1.5 1.5 0 0 1 1.51-1.5Z'
const FOLD_PATH = 'M8.91 1.5 13 5.59h-2.99a1.1 1.1 0 0 1-1.1-1.1V1.5Z'

const FOLDER_BACK_PATH =
  'M1.75 4.3A1.8 1.8 0 0 1 3.55 2.5h2.75c.5 0 .98.21 1.31.59l.84 1.01c.22.27.55.42.89.42h3.11A1.8 1.8 0 0 1 14.25 6.32v5.78a1.8 1.8 0 0 1-1.8 1.8H3.55a1.8 1.8 0 0 1-1.8-1.8V4.3Z'

const COLORS = {
  folderBack: 'oklch(0.6 0.1 240)',
  folderFront: 'oklch(0.72 0.1 238)',
  request: 'oklch(0.74 0.16 55)',
  workspace: 'oklch(0.64 0.15 292)',
  environment: 'oklch(0.67 0.13 162)',
  secret: 'oklch(0.62 0.19 22)',
  json: 'oklch(0.72 0.13 82)',
  yaml: 'oklch(0.65 0.16 325)',
  xml: 'oklch(0.66 0.12 215)',
  html: 'oklch(0.67 0.17 40)',
  css: 'oklch(0.62 0.16 268)',
  javascript: 'oklch(0.81 0.15 98)',
  typescript: 'oklch(0.63 0.15 255)',
  markdown: 'oklch(0.64 0.07 245)',
  text: 'oklch(0.6 0.015 265)',
  csv: 'oklch(0.67 0.13 140)',
  image: 'oklch(0.64 0.17 305)',
  media: 'oklch(0.64 0.18 350)',
  archive: 'oklch(0.66 0.09 70)',
  binary: 'oklch(0.58 0.04 255)',
  graphql: 'oklch(0.65 0.17 318)',
  form: 'oklch(0.67 0.11 195)',
  multipart: 'oklch(0.64 0.14 225)',
  file: 'oklch(0.63 0.02 265)',
} as const

function page(color: string, glyph?: ReactNode): ReactNode {
  return (
    <>
      <path d={PAGE_PATH} fill={color} />
      <path d={FOLD_PATH} fill={FOLD_SHADOW} fillOpacity={0.22} />
      {glyph}
    </>
  )
}

function lineGroup(children: ReactNode, color = WHITE, width = 1.15): ReactNode {
  return (
    <g fill="none" stroke={color} strokeWidth={width} strokeLinecap="round" strokeLinejoin="round">
      {children}
    </g>
  )
}

const S_LETTER =
  'M11.15 7.6c-.32-.55-.82-.85-1.42-.85-.86 0-1.42.45-1.42 1.05 0 .56.4.86 1.26 1.1.96.26 1.52.6 1.52 1.3 0 .76-.66 1.22-1.52 1.22-.76 0-1.31-.3-1.64-.86'

const ICON_GLYPHS: Record<FileIconId, ReactNode> = {
  folder: (
    <>
      <path d={FOLDER_BACK_PATH} fill={COLORS.folderBack} />
      <rect x="1.75" y="5.95" width="12.5" height="7.95" rx="1.8" fill={COLORS.folderFront} />
    </>
  ),
  'folder-open': (
    <>
      <path d={FOLDER_BACK_PATH} fill={COLORS.folderBack} />
      <path
        d="M4.55 6.55c-.7 0-1.33.5-1.5 1.18L1.7 12.7c-.2.75.36 1.4 1.13 1.4h10.34c.77 0 1.33-.65 1.13-1.4l-1.35-4.97c-.17-.68-.8-1.18-1.5-1.18H4.55Z"
        fill={COLORS.folderFront}
      />
    </>
  ),
  request: page(
    COLORS.request,
    <path d="M8.95 5.85 5.75 10h1.95l-.65 3.65L10.2 9.3H8.3l.65-3.45Z" fill={WHITE} />,
  ),
  workspace: page(
    COLORS.workspace,
    <g fill={WHITE}>
      <rect x="5.35" y="7.05" width="2.25" height="2.25" rx=".55" />
      <rect x="8.5" y="7.05" width="2.25" height="2.25" rx=".55" />
      <rect x="5.35" y="10.2" width="2.25" height="2.25" rx=".55" />
      <rect x="8.5" y="10.2" width="2.25" height="2.25" rx=".55" />
    </g>,
  ),
  environment: page(
    COLORS.environment,
    <>
      {lineGroup(
        <>
          <path d="M5.1 8.15h5.9" />
          <path d="M5.1 11.15h5.9" />
        </>,
        WHITE,
        1.1,
      )}
      <circle cx="6.85" cy="8.15" r="1.35" fill={WHITE} />
      <circle cx="6.85" cy="8.15" r=".5" fill={COLORS.environment} />
      <circle cx="9.25" cy="11.15" r="1.35" fill={WHITE} />
      <circle cx="9.25" cy="11.15" r=".5" fill={COLORS.environment} />
    </>,
  ),
  secret: page(
    COLORS.secret,
    <>
      <path
        d="M6.55 8.65V7.35a1.5 1.5 0 0 1 3 0v1.3"
        fill="none"
        stroke={WHITE}
        strokeWidth="1.15"
        strokeLinecap="round"
      />
      <rect x="5.2" y="8.55" width="5.7" height="4.2" rx="1.15" fill={WHITE} />
      <circle cx="8.05" cy="10.45" r=".72" fill={COLORS.secret} />
      <path d="M8.05 10.6v1.05" stroke={COLORS.secret} strokeWidth=".9" strokeLinecap="round" />
    </>,
  ),
  json: page(
    COLORS.json,
    <>
      {lineGroup(
        <>
          <path d="M7.35 6.1c-.95 0-1.35.5-1.35 1.35v.95c0 .55-.3.9-.85 1.05.55.15.85.5.85 1.05v.95c0 .85.4 1.35 1.35 1.35" />
          <path d="M8.75 6.1c.95 0 1.35.5 1.35 1.35v.95c0 .55.3.9.85 1.05-.55.15-.85.5-.85 1.05v.95c0 .85-.4 1.35-1.35 1.35" />
        </>,
        INK,
      )}
      <circle cx="8.05" cy="9.45" r=".7" fill={INK} />
    </>,
  ),
  yaml: page(
    COLORS.yaml,
    <>
      {lineGroup(
        <>
          <path d="M8.05 6.35v3.05" />
          <path d="M8.05 8.55c-1.3 0-1.85.5-1.85 1.85v.75" />
          <path d="M8.05 8.55c1.3 0 1.85.5 1.85 1.85v.65" />
        </>,
        WHITE,
        1.1,
      )}
      <circle cx="8.05" cy="6.1" r="1" fill={WHITE} />
      <circle cx="6.2" cy="11.7" r=".95" fill={WHITE} />
      <circle cx="9.9" cy="11.5" r=".95" fill={WHITE} />
    </>,
  ),
  xml: page(
    COLORS.xml,
    lineGroup(
      <>
        <path d="M6.65 7.05 4.75 9.45l1.9 2.4" />
        <path d="M9.45 7.05l1.9 2.4-1.9 2.4" />
        <path d="M8.65 6.35 7.45 12.55" />
      </>,
    ),
  ),
  html: page(
    COLORS.html,
    lineGroup(
      <>
        <path d="M6.85 7.05 4.65 9.45l2.2 2.4" />
        <path d="M9.25 7.05l2.2 2.4-2.2 2.4" />
      </>,
      WHITE,
      1.2,
    ),
  ),
  css: page(
    COLORS.css,
    lineGroup(
      <>
        <path d="M7.7 6.2 6.6 12.7" />
        <path d="M9.5 6.2 8.4 12.7" />
        <path d="M5.05 8.25h6" />
        <path d="M5.05 10.65h6" />
      </>,
    ),
  ),
  javascript: page(
    COLORS.javascript,
    lineGroup(
      <>
        <path d="M7.55 6.7v3.3c0 .95-.55 1.5-1.35 1.5-.62 0-1.07-.3-1.3-.82" />
        <path d={S_LETTER} />
      </>,
      INK,
    ),
  ),
  typescript: page(
    COLORS.typescript,
    lineGroup(
      <>
        <path d="M5.1 6.85h3.1" />
        <path d="M6.65 6.85v5.05" />
        <path d={S_LETTER} />
      </>,
    ),
  ),
  markdown: page(
    COLORS.markdown,
    lineGroup(
      <>
        <path d="M4.9 11.75V7.15l1.55 2.05 1.6-2.05v4.6" />
        <path d="M10.4 6.85v4.75m0 0-1.3-1.35m1.3 1.35 1.3-1.35" />
      </>,
    ),
  ),
  text: page(
    COLORS.text,
    lineGroup(
      <>
        <path d="M5.35 7.35h5.4" />
        <path d="M5.35 9.5h5.4" />
        <path d="M5.35 11.65h3.6" />
      </>,
    ),
  ),
  csv: page(
    COLORS.csv,
    lineGroup(
      <>
        <rect x="5" y="6.85" width="6.1" height="5.2" rx="1" />
        <path d="M5 9.45h6.1" />
        <path d="M8.05 6.85v5.2" />
      </>,
      WHITE,
      1.1,
    ),
  ),
  image: page(
    COLORS.image,
    <>
      <circle cx="9.85" cy="7.75" r=".8" fill={WHITE} />
      <path d="M5.05 11.95 7.15 9.15l1.55 1.95 1.15-1.35 1.6 2.2Z" fill={WHITE} />
    </>,
  ),
  media: page(
    COLORS.media,
    <path
      d="M6.65 6.7 10.75 9.45 6.65 12.2Z"
      fill={WHITE}
      stroke={WHITE}
      strokeWidth=".8"
      strokeLinejoin="round"
    />,
  ),
  archive: page(
    COLORS.archive,
    <>
      {lineGroup(
        <>
          <rect x="5.15" y="7.2" width="5.8" height="4.95" rx=".95" />
          <path d="M5.15 9.15h5.8" />
        </>,
        WHITE,
        1.1,
      )}
      <rect x="7.25" y="8.05" width="1.6" height=".95" rx=".4" fill={WHITE} />
    </>,
  ),
  binary: page(
    COLORS.binary,
    lineGroup(
      <>
        <ellipse cx="6.9" cy="9.5" rx="1.25" ry="2.35" />
        <path d="M9.55 8 10.4 7.2v4.85" />
      </>,
    ),
  ),
  graphql: page(
    COLORS.graphql,
    <>
      {lineGroup(<path d="M8.05 6.35 10.8 7.9v3.1L8.05 12.6 5.3 11V7.9L8.05 6.35Z" />, WHITE, 1.1)}
      <g fill={WHITE}>
        <circle cx="8.05" cy="6.35" r=".75" />
        <circle cx="10.8" cy="7.9" r=".75" />
        <circle cx="10.8" cy="11" r=".75" />
        <circle cx="8.05" cy="12.6" r=".75" />
        <circle cx="5.3" cy="11" r=".75" />
        <circle cx="5.3" cy="7.9" r=".75" />
      </g>
    </>,
  ),
  form: page(
    COLORS.form,
    lineGroup(
      <>
        <path d="M5.25 8.2h5.6" />
        <path d="M5.25 10.75h5.6" />
      </>,
      WHITE,
      1.35,
    ),
  ),
  multipart: page(
    COLORS.multipart,
    <g fill={WHITE}>
      <rect x="5.35" y="6.8" width="5.4" height="1.65" rx=".8" />
      <rect x="4.65" y="9.1" width="5.5" height="1.65" rx=".8" />
      <rect x="6" y="11.4" width="5.3" height="1.65" rx=".8" />
    </g>,
  ),
  none: (
    <>
      <circle cx="8" cy="8" r="5.4" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <path
        d="M4.2 11.8 11.8 4.2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </>
  ),
  file: page(COLORS.file),
}

/** Crisp file, folder and data-type icon drawn on a 16px grid. */
export const FileTypeIcon = memo(function FileTypeIcon({
  icon,
  size = 16,
  className,
  title,
  'aria-label': ariaLabel,
  ...rest
}: FileTypeIconProps) {
  const accessibleName = ariaLabel ?? title

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 16 16"
      width={size}
      height={size}
      data-icon={icon}
      className={className}
      role={accessibleName ? 'img' : undefined}
      aria-label={accessibleName}
      aria-hidden={accessibleName ? undefined : true}
      focusable="false"
      {...rest}
    >
      {title ? <title>{title}</title> : null}
      {ICON_GLYPHS[icon]}
    </svg>
  )
})
