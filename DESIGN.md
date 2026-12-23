# FerroAPI Design System

Grounding: this document adapts the dense, quiet, dark-first product-interface patterns in
the `awesome-design-md` library (especially `design-md/linear.app/DESIGN.md` and
`design-md/opencode.ai/DESIGN.md`): near-black layered surfaces, hairline borders,
restrained typography, a single functional accent for selection/focus/primary actions,
and no decorative noise. FerroAPI's accent is warm copper rather than lavender, and the
interface is always a working developer tool, not a marketing page.

## Product principles

1. **The request is the hero.** Workspace, request editor, response and status stay legible
   at a glance; chrome is quiet.
2. **Dense, not cramped.** Compact rows and mono content are paired with clear grouping,
   deliberate whitespace and consistent 8px-based rhythm.
3. **One accent, semantic color.** Copper marks focus, selection and primary actions. HTTP
   methods, status tones and syntax colors are semantic; never the only signal.
4. **Predictable states.** Every asynchronous or empty surface has an explicit, calm empty,
   loading or error state with a recovery action.
5. **Keyboard first.** Every action reachable without a mouse, with a visible focus ring in
   every theme.

## Tokens and themes

Use semantic tokens from `src/index.css`; never hardcode hex colors or raw `rgb()` in
components. Tailwind utilities (`bg-surface-0`, `text-text-muted`, `border-border-subtle`,
`text-accent`, etc.) resolve the same CSS variables. All eight themes must define the full
token set:

`ferro-dark` (default), `ferro-light`, `dracula`, `nord`, `tokyo-night`, `github-dark`,
`github-light`, `catppuccin-mocha`.

| Token family                               | Purpose                                                               |
| ------------------------------------------ | --------------------------------------------------------------------- |
| `surface-0/1/2`                            | App canvas, panels, raised controls/hover                             |
| `border-subtle`                            | Hairline dividers, input borders                                      |
| `text-primary`, `text-muted`               | Primary content and secondary labels/placeholders                     |
| `accent`, `accent-foreground`, `selection` | Focus/selection/CTA and its text on accent                            |
| `method-*`                                 | Method labels/badges, always paired with the method text              |
| `status-*`                                 | Success/redirect/warning/danger/neutral, always paired with text/icon |
| `syntax-*`                                 | CodeMirror/JSON/text syntax highlighting                              |

Rules:

- Keep the vertical surface hierarchy: `surface-0` canvas -> `surface-1` panels ->
  `surface-2` controls/hover. Do not invert layers for decoration.
- Text contrast targets WCAG AA: 4.5:1 for normal text and 3:1 for large text, icons and
  UI boundaries. Muted text must remain readable on `surface-0/1/2` in every theme; avoid
  stacking low-opacity text (check `text-text-muted/60` placeholders and disabled states).
- Focus indicators must be visible against the adjacent surface (at least 3:1 change):
  use the accent border plus a 2px ring (`focus-visible:ring-2 focus-visible:ring-accent/30`)
  or an equivalent high-contrast outline. Never remove outlines without a replacement.
- Status and method colors are never the only indicator: include the method/status text
  (and an icon where helpful). Do not use color alone for errors, dirty state or selection.

## Typography

- UI text: `--font-sans` (`Inter`, system fallback).
- URLs, headers, query names/values, JSON, code, snippets, logs and stream data:
  `--font-mono` (`JetBrains Mono`, `Cascadia Code`, monospace).
- Existing scale is compact and should be reused: 11px uppercase panel/field labels
  (`panelHeadingClassName`, `labelClassName`), 12px (`text-xs`) controls, metadata and
  table cells, 13-14px for dialog titles or primary content, larger only for rare empty
  state headings. Do not go below 11px for essential labels.
- Uppercase micro-labels use tracking around `0.12-0.14em`; keep body/code tracking normal.
- Use `tabular-nums` for status codes, timings, sizes and counts. Prevent layout shift by
  truncating long paths/URLs with a title/accessible full value; wrap prose rather than
  clipping it.

## Layout and density

- Window defaults to 1400x900 with a 900x600 minimum; verify both sizes. Keep the layout
  usable at 900x600 without horizontal page scrolling.
- Sidebar is resizable (220-420px); request/response panels are resizable and share the
  main column. New sidebars/popovers must not cover the only way to dismiss them.
- Controls are typically 32px high (`h-8`) with 8px (`gap-2`) spacing, 1px hairline
  borders and `rounded-md` corners. Tables/lists use compact rows (minimum 32px click
  target; 28px only for non-primary icon rows) and aligned numeric columns.
- Dialogs use the shared `Modal` component, consistent header/body/footer spacing,
  scrollable body and a sticky footer for primary/cancel actions. Long content scrolls
  inside its region; the app frame itself does not scroll.
- Motion is functional (state transitions, spinners, 150-200ms color/opacity). Respect
  `prefers-reduced-motion` and avoid looping/decorative animation beyond progress spinners.

## Keyboard, focus and accessibility

- All buttons, inputs, tabs, tree items, rows and menu/popover actions are reachable by
  Tab and operable by Enter/Space/arrow keys as appropriate; no positive `tabIndex`.
- Give every icon-only button an accessible name (`aria-label` or visible text plus
  `title`). Decorative icons are `aria-hidden="true"`. Inputs have labels or
  `aria-label`; error text is linked with `aria-describedby` where possible.
- Dialogs: `role="dialog"`, `aria-modal="true"`, labelled title/description, initial focus
  inside, Tab trapped, Escape closes when safe, focus returns to the trigger. The existing
  modal guard must keep request hotkeys disabled behind dialogs.
- Global hotkeys (`Ctrl+S` save, `Ctrl+Enter` send, `Escape` cancel) never fire while focus
  is in an input, textarea, select, contenteditable or CodeMirror unless explicitly scoped
  to that editor. Completion popovers use Arrow keys, Enter/Tab to accept, Escape to
  dismiss, and must not steal focus from typing.
- Tabs/panels/tree use correct roles and `aria-selected`/`aria-expanded`; announce async
  status changes (`role="status"`/`aria-live="polite"`) and errors (`role="alert"`).
- Do not rely on hover alone: tooltips supplement visible labels or accessible names.

## Shared state patterns

### Empty states

- Explain what is missing and the next useful action; one short action button when
  possible. Keep it left-aligned in the panel with the muted text style, not a large
  marketing hero. Examples: "No history yet. Sent requests will appear here." with a
  close/clear action; "No variables available. Add one in the Environment manager."
- Preserve panel headers and layout so the empty state does not jump when data arrives.
- Do not show a spinner forever for empty data; loading and empty are separate states.

### Loading states

- Show immediate feedback on triggers (spinner + label/aria-busy on the button, disabled
  while pending). Preserve previous content while refreshing where possible and mark it
  busy rather than blanking the screen.
- Use skeletons only for list/table first loads; text status/spinner is enough for short
  actions. Announce completion via status/toast without blocking focus.

### Error states

- Plain, actionable message plus retry/recovery when available; no raw stack traces or
  secret values. Errors are `role="alert"` or inline beneath the field.
- Keep the user's input intact. Distinguish setup errors (workspace, environment,
  import) from request failures (HTTP status/transport) as the contracts do.
- Never silently truncate an error: show the code/meaning and a bounded detail view. Copy
  actions must copy the redacted display value.

### Secret and destructive actions

- Secrets display masked (`********` / `<REDACTED>`) in previews, history, cookies and
  toasts; never put secret values in `title`, aria-label or logs.
- Destructive actions (delete, clear history/cookies, overwrite) require confirmation
  naming the target and stating whether it affects Git-tracked files; danger styling uses
  `status-danger` plus an explicit label.

## Feature-specific UX requirements

- **History controls:** an always-discoverable entry point in the request/response toolbar
  and sidebar-compatible panel; newest first; show method, redacted URL, status, time and
  timestamp; selecting an entry restores a safe view/open request; clear has confirmation;
  empty/loading/error states; full keyboard and focus support. Do not log secrets,
  headers, bodies or auth values.
- **Variable completion:** trigger on `{{` in URL and template-aware simple fields/editors
  (at minimum URL, headers, query, raw body and auth token-like fields where practical);
  list variables from the active environment plus tracked workspace/default environment,
  clearly marking secret values as masked and never showing their values; searchable,
  keyboard navigable, inserts `{{name}}` without reimplementing resolution; empty state
  points to Environment manager.
- **Cookie jar controls:** discoverable entry point in the main app chrome; list domain,
  name, path, expiry/secure flags and source/redacted value (or masked), allow refresh and
  clear/delete; explain when empty; never send cookies outside user-configured requests or
  leak them in logs/history; default to loopback-friendly behavior and meet contrast and
  keyboard requirements.

## Verification checklist for UI changes

Run `pnpm test:run`, `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `pnpm build`, then
use the assigned browser/QA harness to check:

- 1400x900 and 900x600; sidebar and request/response resizing still usable.
- Every new control has visible focus, accessible name, keyboard operation and a working
  dismissal path; Escape/backdrop behavior matches `Modal`.
- Empty, loading and error states are reachable and readable.
- Ferro Dark/Light plus at least one third-party theme (e.g. Dracula, GitHub Light) keep
  text, borders, focus and status colors readable; no hardcoded colors.
- Secret values are masked and absent from DOM text, titles, logs/toasts and copied output.
