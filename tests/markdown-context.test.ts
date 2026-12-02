import { describe, expect, it } from 'vitest'

import { advanceMarkdownDocumentContext, emptyMarkdownDocumentContext } from '../src/markdown-context'

describe('bounded Markdown document context', () => {
	it('tracks document-start frontmatter without reopening it later', () => {
		const initial = emptyMarkdownDocumentContext()
		expect(initial.atDocumentStart).toBe(true)
		const started = advanceMarkdownDocumentContext(initial, '---')
		const open = advanceMarkdownDocumentContext(started, 'title: note')
		expect(open.frontmatter).toBe(true)
		const closed = advanceMarkdownDocumentContext(open, '---')
		expect(closed.frontmatter).toBe(false)
		expect(advanceMarkdownDocumentContext(closed, '---').frontmatter).toBe(false)
	})

	it('tracks multiline comments and neutral top-level lines', () => {
		const started = advanceMarkdownDocumentContext(emptyMarkdownDocumentContext(), '<!--')
		const open = advanceMarkdownDocumentContext(started, 'comment')
		expect(open.comment).toBe(true)
		const closed = advanceMarkdownDocumentContext(open, '-->')
		expect(closed.comment).toBe(false)
		expect(advanceMarkdownDocumentContext(open, '--> <!-- reopened').comment).toBe(true)
		const reopened = advanceMarkdownDocumentContext(closed, '<!-- one --> <!-- two')
		expect(reopened.comment).toBe(true)
		expect(advanceMarkdownDocumentContext(reopened, '-->').comment).toBe(false)
		expect(advanceMarkdownDocumentContext(closed, '<!-- same line -->').comment).toBe(false)
	})

	it('opens a fence before scanning comment-looking info strings', () => {
		const open = advanceMarkdownDocumentContext(emptyMarkdownDocumentContext(), '```html <!-- -->')
		expect(open.comment).toBe(false)
		expect(advanceMarkdownDocumentContext(open, 'figure').fence).toEqual({ marker: '`', length: 3 })
	})
})
