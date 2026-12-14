import { useEffect, useRef } from 'react'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { html } from '@codemirror/lang-html'
import { json } from '@codemirror/lang-json'
import { xml } from '@codemirror/lang-xml'
import {
  HighlightStyle,
  bracketMatching,
  indentOnInput,
  syntaxHighlighting,
} from '@codemirror/language'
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

export type CodeLanguage = 'json' | 'html' | 'xml' | 'text'

const highlightStyle = HighlightStyle.define([
  { tag: [tags.propertyName, tags.attributeName], color: '#7dd3fc' },
  { tag: [tags.string, tags.attributeValue], color: '#a7f3d0' },
  { tag: [tags.number, tags.bool, tags.null], color: '#fbbf24' },
  { tag: [tags.keyword, tags.operator], color: '#c4b5fd' },
  { tag: [tags.tagName], color: '#fda4af' },
  { tag: [tags.comment], color: '#94a3b8', fontStyle: 'italic' },
  { tag: [tags.punctuation, tags.bracket], color: '#94a3b8' },
])

const editorTheme = EditorView.theme(
  {
    '&': {
      height: '100%',
      backgroundColor: 'var(--color-surface-0)',
      color: 'var(--color-text-primary)',
      fontSize: '12.5px',
    },
    '&.cm-focused': {
      outline: 'none',
    },
    '.cm-scroller': {
      fontFamily: 'var(--font-mono)',
      lineHeight: '1.65',
      overflow: 'auto',
    },
    '.cm-content': {
      padding: '10px 0',
      caretColor: 'var(--color-accent)',
    },
    '.cm-cursor, .cm-dropCursor': {
      borderLeftColor: 'var(--color-accent)',
    },
    '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
      backgroundColor: 'oklch(0.74 0.14 55 / 0.28)',
    },
    '.cm-gutters': {
      backgroundColor: 'var(--color-surface-1)',
      color: 'var(--color-text-muted)',
      border: 'none',
      borderRight: '1px solid var(--color-border-subtle)',
    },
    '.cm-lineNumbers .cm-gutterElement': {
      minWidth: '34px',
      padding: '0 10px 0 12px',
    },
    '.cm-activeLine': {
      backgroundColor: 'oklch(1 0 0 / 0.03)',
    },
    '.cm-activeLineGutter': {
      backgroundColor: 'oklch(1 0 0 / 0.04)',
      color: 'var(--color-text-primary)',
    },
    '.cm-placeholder': {
      color: 'var(--color-text-muted)',
      opacity: '0.6',
    },
    '.cm-panels': {
      backgroundColor: 'var(--color-surface-1)',
      color: 'var(--color-text-primary)',
    },
    '.cm-tooltip': {
      backgroundColor: 'var(--color-surface-2)',
      border: '1px solid var(--color-border-subtle)',
    },
  },
  { dark: true },
)

function languageExtension(language: CodeLanguage): Extension {
  switch (language) {
    case 'json':
      return json()
    case 'html':
      return html()
    case 'xml':
      return xml()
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
  const applyingValueRef = useRef(false)
  const initialPropsRef = useRef({ value, language, readOnly, ariaLabel, placeholder })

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
