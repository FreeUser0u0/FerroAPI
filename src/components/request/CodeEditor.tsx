import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { html } from '@codemirror/lang-html'
import { javascript } from '@codemirror/lang-javascript'
import { json } from '@codemirror/lang-json'
import { python } from '@codemirror/lang-python'
import { xml } from '@codemirror/lang-xml'
import {
  HighlightStyle,
  StreamLanguage,
  bracketMatching,
  indentOnInput,
  syntaxHighlighting,
  type StringStream,
} from '@codemirror/language'
import { shell } from '@codemirror/legacy-modes/mode/shell'
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search'
import { Compartment, EditorState, Prec, type Extension } from '@codemirror/state'
import {
  EditorView,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  placeholder as placeholderExtension,
} from '@codemirror/view'
import { tags } from '@lezer/highlight'
import { useTemplateVariables } from '@/hooks/useTemplateVariables'
import {
  completionPosition,
  type CompletionPosition,
  type CompletionRect,
} from '@/lib/completionPosition'
import {
  filterTemplateVariables,
  findTemplateTrigger,
  templateToken,
} from '@/lib/templateCompletion'
import { useThemeStore } from '@/stores/themeStore'
import { useUiStore } from '@/stores/uiStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { VariableCompletionList } from './VariableCompletionList'

export type CodeLanguage =
  'json' | 'html' | 'xml' | 'python' | 'javascript' | 'shell' | 'graphql' | 'text'

// Colors resolve CSS variables so open editors follow theme changes without remounting.
const highlightStyle = HighlightStyle.define([
  { tag: [tags.propertyName, tags.attributeName], color: 'var(--color-syntax-property)' },
  {
    tag: [tags.string, tags.attributeValue, tags.special(tags.string)],
    color: 'var(--color-syntax-string)',
  },
  {
    tag: [tags.number, tags.bool, tags.null, tags.regexp, tags.atom],
    color: 'var(--color-syntax-number)',
  },
  { tag: [tags.keyword, tags.operator], color: 'var(--color-syntax-keyword)' },
  { tag: [tags.tagName], color: 'var(--color-syntax-tag)' },
  {
    tag: [tags.function(tags.variableName), tags.function(tags.propertyName)],
    color: 'var(--color-syntax-function)',
  },
  { tag: [tags.className, tags.typeName], color: 'var(--color-syntax-type)' },
  {
    tag: [tags.comment, tags.meta, tags.annotation],
    color: 'var(--color-syntax-comment)',
    fontStyle: 'italic',
  },
  { tag: [tags.punctuation, tags.bracket], color: 'var(--color-syntax-punctuation)' },
])

const editorTheme = EditorView.theme({
  '&': {
    height: '100%',
    backgroundColor: 'var(--color-surface-0)',
    color: 'var(--color-text-primary)',
    fontSize: '12.5px',
  },
  '&.cm-focused': {
    outline: 'none',
  },
  // `&.cm-editor` raises specificity above CodeMirror's base light/dark rules.
  '&.cm-editor .cm-scroller': {
    fontFamily: 'var(--font-mono)',
    lineHeight: '1.65',
    overflow: 'auto',
  },
  '&.cm-editor .cm-content': {
    padding: '10px 0',
    caretColor: 'var(--color-accent)',
  },
  '&.cm-editor .cm-cursor, &.cm-editor .cm-dropCursor': {
    borderLeftColor: 'var(--color-accent)',
  },
  '&.cm-editor.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, &.cm-editor .cm-selectionBackground, &.cm-editor .cm-content ::selection':
    {
      backgroundColor: 'var(--color-selection)',
    },
  '&.cm-editor .cm-selectionMatch': {
    backgroundColor: 'var(--color-selection)',
    borderRadius: '2px',
  },
  '&.cm-editor.cm-focused .cm-matchingBracket': {
    backgroundColor: 'color-mix(in oklab, var(--color-accent) 22%, transparent)',
    outline: '1px solid color-mix(in oklab, var(--color-accent) 55%, transparent)',
  },
  '&.cm-editor.cm-focused .cm-nonmatchingBracket': {
    backgroundColor: 'color-mix(in oklab, var(--color-status-danger) 25%, transparent)',
  },
  '&.cm-editor .cm-searchMatch': {
    backgroundColor: 'color-mix(in oklab, var(--color-status-warning) 28%, transparent)',
  },
  '&.cm-editor .cm-searchMatch.cm-searchMatch-selected': {
    backgroundColor: 'color-mix(in oklab, var(--color-accent) 35%, transparent)',
  },
  '&.cm-editor .cm-gutters': {
    backgroundColor: 'var(--color-surface-1)',
    color: 'var(--color-text-muted)',
    border: 'none',
    borderRight: '1px solid var(--color-border-subtle)',
  },
  '&.cm-editor .cm-lineNumbers .cm-gutterElement': {
    minWidth: '34px',
    padding: '0 10px 0 12px',
  },
  '&.cm-editor .cm-activeLine': {
    backgroundColor: 'var(--color-active-line)',
  },
  '&.cm-editor .cm-activeLineGutter': {
    backgroundColor: 'var(--color-active-line-gutter)',
    color: 'var(--color-text-primary)',
  },
  '&.cm-editor .cm-placeholder': {
    color: 'var(--color-text-muted)',
    opacity: '0.6',
  },
  '&.cm-editor .cm-panels': {
    backgroundColor: 'var(--color-surface-1)',
    color: 'var(--color-text-primary)',
  },
  '&.cm-editor .cm-panels-top': {
    borderBottom: '1px solid var(--color-border-subtle)',
  },
  '&.cm-editor .cm-panels-bottom': {
    borderTop: '1px solid var(--color-border-subtle)',
  },
  '&.cm-editor .cm-textfield': {
    backgroundColor: 'var(--color-surface-0)',
    color: 'var(--color-text-primary)',
    border: '1px solid var(--color-border-subtle)',
    borderRadius: '4px',
  },
  '&.cm-editor .cm-button': {
    backgroundColor: 'var(--color-surface-2)',
    backgroundImage: 'none',
    color: 'var(--color-text-primary)',
    border: '1px solid var(--color-border-subtle)',
    borderRadius: '4px',
    '&:active': {
      backgroundColor: 'var(--color-surface-2)',
      backgroundImage: 'none',
    },
  },
  '&.cm-editor .cm-tooltip': {
    backgroundColor: 'var(--color-surface-2)',
    border: '1px solid var(--color-border-subtle)',
  },
})

interface GraphqlState {
  blockString: boolean
}

const GRAPHQL_KEYWORDS = new Set(['query', 'mutation', 'subscription', 'fragment', 'on'])
const GRAPHQL_LITERALS = new Set(['true', 'false', 'null'])
const GRAPHQL_NAME = /^[_A-Za-z][_0-9A-Za-z]*/
const GRAPHQL_VARIABLE_NAME = /^[_0-9A-Za-z]+/
const GRAPHQL_NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/

// Lightweight stream tokenizer so GraphQL queries highlight without adding a parser dependency.
const graphqlLanguage = StreamLanguage.define<GraphqlState>({
  name: 'graphql',
  startState: () => ({ blockString: false }),
  copyState: (state) => ({ ...state }),
  token(stream: StringStream, state: GraphqlState): string | null {
    if (state.blockString) {
      const close = stream.string.indexOf('"""', stream.pos)
      if (close === -1) {
        stream.skipToEnd()
        return 'string'
      }
      stream.pos = close + 3
      state.blockString = false
      return 'string'
    }

    if (stream.eatSpace()) {
      return null
    }

    const next = stream.peek()
    if (next === '#') {
      stream.skipToEnd()
      return 'comment'
    }
    if (stream.match('"""')) {
      state.blockString = true
      return 'string'
    }
    if (next === '"') {
      stream.next()
      while (!stream.eol()) {
        const char = stream.next()
        if (char === '\\') {
          stream.next()
        } else if (char === '"') {
          break
        }
      }
      return 'string'
    }
    if (next === '$') {
      stream.next()
      return stream.match(GRAPHQL_VARIABLE_NAME) ? 'variable' : 'punctuation'
    }
    if (stream.match(GRAPHQL_NAME)) {
      const word = stream.current()
      if (GRAPHQL_KEYWORDS.has(word)) {
        return 'keyword'
      }
      if (GRAPHQL_LITERALS.has(word)) {
        return 'atom'
      }
      return /^[A-Z]/.test(word) ? 'type' : 'property'
    }
    if (stream.match(GRAPHQL_NUMBER)) {
      return 'number'
    }
    if (stream.match('...')) {
      return 'punctuation'
    }
    if (next && '{}()[]'.includes(next)) {
      stream.next()
      return 'punctuation'
    }
    if (next && '!:@=|&'.includes(next)) {
      stream.next()
      return 'operator'
    }
    stream.next()
    return null
  },
})

function languageExtension(language: CodeLanguage): Extension {
  switch (language) {
    case 'json':
      return json()
    case 'html':
      return html()
    case 'xml':
      return xml()
    case 'python':
      return python()
    case 'javascript':
      return javascript()
    case 'shell':
      return StreamLanguage.define(shell)
    case 'graphql':
      return graphqlLanguage
    default:
      return []
  }
}

function readOnlyExtension(readOnly: boolean): Extension {
  return [EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)]
}

export interface CodeEditorProps {
  value: string
  onChange?: (value: string) => void
  language?: CodeLanguage
  readOnly?: boolean
  ariaLabel?: string
  placeholder?: string
  className?: string
  /** Offer `{{` environment-variable completion while editing. */
  completion?: boolean
}

interface EditorCompletion {
  from: number
  query: string
  cursor: number
  position: CompletionPosition
}

export function CodeEditor({
  value,
  onChange,
  language = 'text',
  readOnly = false,
  ariaLabel = 'Code editor',
  placeholder = '',
  className = 'h-full',
  completion = true,
}: CodeEditorProps) {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const viewRef = useRef<EditorView | null>(null)
  const onChangeRef = useRef(onChange)
  const languageCompartment = useRef(new Compartment())
  const readOnlyCompartment = useRef(new Compartment())
  const modeCompartment = useRef(new Compartment())
  const applyingValueRef = useRef(false)
  const initialPropsRef = useRef({ value, language, readOnly, ariaLabel, placeholder })
  const mode = useThemeStore((state) => state.mode)

  const listId = useId()
  const completionEnabled = completion && !readOnly
  const workspaceOpen = useWorkspaceStore((state) => state.info !== null)
  const { variables, loading, error, ensure } = useTemplateVariables()
  const [completionState, setCompletionState] = useState<EditorCompletion | null>(null)
  const [activeIndex, setActiveIndex] = useState(0)
  const filtered = useMemo(
    () => filterTemplateVariables(variables, completionState?.query ?? ''),
    [completionState?.query, variables],
  )
  const safeActiveIndex = filtered.length === 0 ? 0 : Math.min(activeIndex, filtered.length - 1)
  const completionOpen = completionState !== null
  const openManagerOnEnter =
    completionOpen && variables.length === 0 && !loading && !error && workspaceOpen

  const liveRef = useRef({
    completion: completionState,
    filtered,
    activeIndex: safeActiveIndex,
    open: completionOpen,
    openManagerOnEnter,
  })

  useEffect(() => {
    onChangeRef.current = onChange
  }, [onChange])

  useEffect(() => {
    if (!completionOpen) {
      return
    }

    const close = (): void => setCompletionState(null)
    window.addEventListener('resize', close)
    window.addEventListener('scroll', close, true)
    return () => {
      window.removeEventListener('resize', close)
      window.removeEventListener('scroll', close, true)
    }
  }, [completionOpen])

  useLayoutEffect(() => {
    const content = viewRef.current?.contentDOM
    if (!content) {
      return
    }

    if (!completionOpen) {
      content.removeAttribute('aria-autocomplete')
      content.removeAttribute('aria-haspopup')
      content.removeAttribute('aria-expanded')
      content.removeAttribute('aria-controls')
      content.removeAttribute('aria-activedescendant')
      return
    }

    content.setAttribute('aria-autocomplete', 'list')
    content.setAttribute('aria-haspopup', 'listbox')
    content.setAttribute('aria-expanded', 'true')

    if (filtered.length > 0) {
      content.setAttribute('aria-controls', listId)
      content.setAttribute('aria-activedescendant', `${listId}-option-${safeActiveIndex}`)
    } else {
      content.removeAttribute('aria-controls')
      content.removeAttribute('aria-activedescendant')
    }
  }, [completionOpen, filtered.length, listId, safeActiveIndex])

  function refreshCompletion(view: EditorView): void {
    if (!completionEnabled || !view.hasFocus) {
      setCompletionState(null)
      return
    }

    const head = view.state.selection.main.head
    const text = view.state.sliceDoc(0, Math.min(view.state.doc.length, head + 2))
    const trigger = findTemplateTrigger(text, head)
    if (!trigger) {
      setCompletionState(null)
      return
    }

    const previous = liveRef.current.completion
    if (!previous || previous.from !== trigger.start || previous.query !== trigger.query) {
      setActiveIndex(0)
    }

    let coords: CompletionRect | null = null
    try {
      coords = view.coordsAtPos(head)
    } catch {
      // Layout APIs may be unavailable (for example in tests); fall back to the editor box.
      coords = null
    }
    setCompletionState({
      from: trigger.start,
      query: trigger.query,
      cursor: head,
      position: completionPosition(coords ?? view.dom.getBoundingClientRect()),
    })
    ensure()
  }

  const refreshCompletionRef = useRef(refreshCompletion)

  function acceptCompletion(name: string): void {
    const view = viewRef.current
    const current = liveRef.current.completion
    const token = templateToken(name)
    if (!view || !current || !token) {
      return
    }

    view.dispatch({
      changes: { from: current.from, to: current.cursor, insert: token },
      selection: { anchor: current.from + token.length },
      scrollIntoView: true,
    })
    setCompletionState(null)
    view.focus()
  }

  function moveCompletion(delta: number): boolean {
    const live = liveRef.current
    if (!live.open || live.filtered.length === 0) {
      return false
    }

    const length = live.filtered.length
    setActiveIndex((current) => {
      const base = Math.min(current, length - 1)
      return (base + delta + length) % length
    })
    return true
  }

  function acceptActiveCompletion(openManagerWhenEmpty = false): boolean {
    const live = liveRef.current
    if (!live.open) {
      return false
    }

    const selected = live.filtered[live.activeIndex]
    if (!selected) {
      setCompletionState(null)
      if (openManagerWhenEmpty && live.openManagerOnEnter) {
        useUiStore.getState().openEnvironmentManager()
        return true
      }
      return false
    }

    acceptCompletion(selected.name)
    return true
  }

  function dismissCompletion(): boolean {
    if (!liveRef.current.open) {
      return false
    }

    setCompletionState(null)
    return true
  }

  const completionActionsRef = useRef({
    move: moveCompletion,
    acceptActive: acceptActiveCompletion,
    dismiss: dismissCompletion,
  })

  // Keep CodeMirror callbacks pointed at the latest render's state after commit.
  useLayoutEffect(() => {
    liveRef.current = {
      completion: completionState,
      filtered,
      activeIndex: safeActiveIndex,
      open: completionOpen,
      openManagerOnEnter,
    }
    refreshCompletionRef.current = refreshCompletion
    completionActionsRef.current = {
      move: moveCompletion,
      acceptActive: acceptActiveCompletion,
      dismiss: dismissCompletion,
    }
  })

  useEffect(() => {
    const host = hostRef.current
    if (!host) {
      return
    }

    const initial = initialPropsRef.current
    const view = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: initial.value,
        extensions: [
          lineNumbers(),
          highlightActiveLineGutter(),
          highlightSpecialChars(),
          history(),
          drawSelection(),
          indentOnInput(),
          bracketMatching(),
          highlightActiveLine(),
          highlightSelectionMatches(),
          Prec.highest(
            keymap.of([
              {
                key: 'ArrowDown',
                run: () => completionActionsRef.current.move(1),
              },
              {
                key: 'ArrowUp',
                run: () => completionActionsRef.current.move(-1),
              },
              {
                key: 'Enter',
                run: () => completionActionsRef.current.acceptActive(true),
              },
              {
                key: 'Tab',
                run: () => completionActionsRef.current.acceptActive(false),
              },
              {
                key: 'Escape',
                run: () => completionActionsRef.current.dismiss(),
              },
            ]),
          ),
          keymap.of([
            // Claim Mod-Enter so the app-level send hotkey wins over CodeMirror's insertBlankLine.
            { key: 'Mod-Enter', run: () => true },
            ...defaultKeymap,
            ...historyKeymap,
            ...searchKeymap,
            indentWithTab,
          ]),
          EditorView.lineWrapping,
          syntaxHighlighting(highlightStyle),
          modeCompartment.current.of(
            EditorView.darkTheme.of(useThemeStore.getState().mode === 'dark'),
          ),
          languageCompartment.current.of(languageExtension(initial.language)),
          readOnlyCompartment.current.of(readOnlyExtension(initial.readOnly)),
          EditorView.contentAttributes.of({
            'aria-label': initial.ariaLabel,
            autocapitalize: 'off',
            autocomplete: 'off',
            spellcheck: 'false',
          }),
          placeholderExtension(initial.placeholder),
          editorTheme,
          EditorView.updateListener.of((update) => {
            if (update.docChanged && !applyingValueRef.current) {
              onChangeRef.current?.(update.state.doc.toString())
            }

            if ((update.docChanged || update.selectionSet) && !applyingValueRef.current) {
              refreshCompletionRef.current(update.view)
            }
          }),
        ],
      }),
    })

    viewRef.current = view

    return () => {
      view.destroy()
      viewRef.current = null
    }
    // The view is created once; prop updates are applied through the effects below.
  }, [])

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: modeCompartment.current.reconfigure(EditorView.darkTheme.of(mode === 'dark')),
    })
  }, [mode])

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: languageCompartment.current.reconfigure(languageExtension(language)),
    })
  }, [language])

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: readOnlyCompartment.current.reconfigure(readOnlyExtension(readOnly)),
    })
  }, [readOnly])

  useEffect(() => {
    const view = viewRef.current
    if (!view) {
      return
    }

    const current = view.state.doc.toString()
    if (current === value) {
      return
    }

    applyingValueRef.current = true
    try {
      view.dispatch({
        changes: { from: 0, to: current.length, insert: value },
      })
    } finally {
      applyingValueRef.current = false
    }
  }, [value])

  return (
    <>
      <div ref={hostRef} className={className} />

      {completionOpen &&
        completionState &&
        createPortal(
          <div
            className="fixed z-[60]"
            style={{
              left: completionState.position.left,
              top: completionState.position.top,
              width: completionState.position.width,
            }}
            onMouseDown={(event) => event.preventDefault()}
          >
            <VariableCompletionList
              listId={listId}
              variables={filtered}
              hasVariables={variables.length > 0}
              query={completionState.query}
              activeIndex={safeActiveIndex}
              loading={loading}
              error={error}
              onSelect={acceptCompletion}
              onActiveIndexChange={setActiveIndex}
              onDismiss={() => setCompletionState(null)}
            />
          </div>,
          document.body,
        )}
    </>
  )
}
