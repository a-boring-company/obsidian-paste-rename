import type { Pos } from 'obsidian'
import { findReferenceOccurrences } from './embeds'
import { isPlainQuote, isStandaloneQuote } from './figure-document'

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

export function attachmentFigureReplacement(
	content: string,
	start: number,
	end: number,
	figure: string,
	quote?: Pos,
): string | null {
	const lineStart = content.lastIndexOf('\n', start - 1) + 1
	const before = content.slice(0, start)
	const after = content.slice(end)
	const prefix = content.slice(lineStart, start)
	// Only a one-level quote converts; a nested quote may be a callout, where Live Preview hides a figure.
	if (quote ? !/^> ?$/.test(prefix) || !isPlainQuote(content.slice(quote.start.offset, quote.end.offset)) : prefix !== '') return null
	const lineTail = after.split(/[\r\n]/, 1)[0]
	// A cell separator on the same line means a table row without a leading pipe; a figure would split the row.
	if (lineTail.includes('|') || /[\r\n]/.test(content.slice(start, end))) return null
	if (findReferenceOccurrences(lineTail).some(reference => reference.image)) return null
	if (quote && !isStandaloneQuote(content.slice(quote.start.offset, lineStart), content.slice(end, quote.end.offset), prefix)) return null
	const lineEndings = before.match(/\r\n|\n|\r/g)
	const fallbackLineEnding = lineEndings ? lineEndings[lineEndings.length - 1] : '\n'
	if (!quote) return figure + figureBoundarySuffix(after, fallbackLineEnding)
	const lineEnding = /^[ \t]*(\r?\n)/.exec(after)?.[1] ?? fallbackLineEnding
	return figure.replace(/\n/g, lineEnding + prefix)
}
