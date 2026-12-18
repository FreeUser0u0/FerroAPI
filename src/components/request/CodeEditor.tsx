import { useEffect, useRef } from 'react'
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
import { Compartment, EditorState, type Extension } from '@codemirror/state'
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
import { useThemeStore } from '@/stores/themeStore'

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
}

export function CodeEditor({
  value,
  onChange,
  language = 'text',
  readOnly = false,
  ariaLabel = 'Code editor',
  placeholder = '',
  className = 'h-full',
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

  useEffect(() => {
    onChangeRef.current = onChange
  }, [onChange])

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

  return <div ref={hostRef} className={className} />
}
