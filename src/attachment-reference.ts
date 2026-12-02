import { advanceMarkdownDocumentContext, emptyMarkdownDocumentContext } from './markdown-context'
import type { CachedEmbedOccurrence } from './batch-occurrences'

export type AttachmentReferenceState = 'old' | 'current' | 'none'
type NativeLinkSyncDecision = 'proceed' | 'wait' | 'abort'

export function batchNativeLinkSyncDecision(
	diskState: AttachmentReferenceState | null,
	editorState: AttachmentReferenceState,
	nativeSyncSettled = false,
): NativeLinkSyncDecision {
	if (editorState === 'none') return 'abort'
	if (diskState === null) return 'abort'
	if (diskState === 'current') {
		if (editorState === 'current') return 'proceed'
		return nativeSyncSettled && editorState === 'old' ? 'proceed' : 'wait'
	}
	return 'proceed'
}

function isInsideExcludedContext(content: string, position: number): boolean {
	const lines = content.slice(0, position).split(/\r?\n/)
	let context = emptyMarkdownDocumentContext()
	for (const line of lines) context = advanceMarkdownDocumentContext(context, line)
	return context.fence !== null || context.frontmatter || context.comment
}

function figureBoundarySuffix(after: string, fallbackLineEnding: string): string {
	if (!after) return ''
	const firstLineEnding = after.match(/\r\n|\n|\r/)
	if (!firstLineEnding || firstLineEnding.index === undefined) return after.trim() ? `${fallbackLineEnding}${fallbackLineEnding}` : ''
	const lineEnding = firstLineEnding[0]
	const firstLineEnd = firstLineEnding.index + lineEnding.length
	const firstLine = after.slice(0, firstLineEnding.index)
	if (firstLine.trim()) return `${lineEnding}${lineEnding}`
	const rest = after.slice(firstLineEnd)
	if (!rest.trim()) return ''
	const secondLineEnding = rest.match(/\r\n|\n|\r/)
	if (secondLineEnding && secondLineEnding.index !== undefined && !rest.slice(0, secondLineEnding.index).trim()) return ''
	return lineEnding
}

export function replaceAttachmentReferenceWithFigure(
	content: string,
	candidate: Pick<CachedEmbedOccurrence, 'start' | 'end' | 'original'>,
	figure: string,
): string {
	const { start, end, original } = candidate
	if (content.slice(start, end) !== original) return content
	const lineStart = content.lastIndexOf('\n', start - 1) + 1
	const before = content.slice(0, start)
	const after = content.slice(end)
	// A cell separator on the same line means a table row without a leading pipe; a figure would split the row.
	if (start !== lineStart || /^[^\r\n]*\|/.test(after) || isInsideExcludedContext(content, start)) return content
	const lineEndings = before.match(/\r\n|\n|\r/g)
	const fallbackLineEnding = lineEndings ? lineEndings[lineEndings.length - 1] : '\n'
	return `${before}${figure}${figureBoundarySuffix(after, fallbackLineEnding)}${after}`
}
