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
): string | null {
	const lineStart = content.lastIndexOf('\n', start - 1) + 1
	const before = content.slice(0, start)
	const after = content.slice(end)
	// A cell separator on the same line means a table row without a leading pipe; a figure would split the row.
	if (start !== lineStart || /^[^\r\n]*\|/.test(after) || /[\r\n]/.test(content.slice(start, end))) return null
	const lineEndings = before.match(/\r\n|\n|\r/g)
	const fallbackLineEnding = lineEndings ? lineEndings[lineEndings.length - 1] : '\n'
	return `${figure}${figureBoundarySuffix(after, fallbackLineEnding)}`
}
