function figureBoundarySuffix(after: string, fallbackLineEnding: string, prefix: string): string {
	if (!after) return ''
	const firstLineEnding = after.match(/\r\n|\n|\r/)
	if (!firstLineEnding || firstLineEnding.index === undefined) return after.trim() ? `${fallbackLineEnding}${fallbackLineEnding}` : ''
	const lineEnding = firstLineEnding[0]
	const firstLineEnd = firstLineEnding.index + lineEnding.length
	const firstLine = after.slice(0, firstLineEnding.index)
	if (firstLine.trim()) return `${lineEnding}${lineEnding}`
	let rest = after.slice(firstLineEnd)
	if (prefix) rest = rest.replace(/^(?:> ?)*/, '')
	if (!rest.trim()) return ''
	const secondLineEnding = rest.match(/\r\n|\n|\r/)
	if (secondLineEnding && secondLineEnding.index !== undefined && !rest.slice(0, secondLineEnding.index).trim()) return ''
	return lineEnding + prefix
}

export function attachmentFigureReplacement(
	content: string,
	start: number,
	end: number,
	figure: string,
	quoted = false,
): string | null {
	const lineStart = content.lastIndexOf('\n', start - 1) + 1
	const before = content.slice(0, start)
	const after = content.slice(end)
	const prefix = content.slice(lineStart, start)
	if (quoted ? !/^(?:> ?)+$/.test(prefix) : prefix !== '') return null
	if (quoted && !/^[ \t]*(?:\r?\n|$)/.test(after)) return null
	// A cell separator on the same line means a table row without a leading pipe; a figure would split the row.
	if (/^[^\r\n]*\|/.test(after) || /[\r\n]/.test(content.slice(start, end))) return null
	const lineEndings = before.match(/\r\n|\n|\r/g)
	const fallbackLineEnding = lineEndings ? lineEndings[lineEndings.length - 1] : '\n'
	const suffix = figureBoundarySuffix(after, fallbackLineEnding, prefix)
	if (!quoted) return figure + suffix
	const lineEnding = /^[ \t]*(\r?\n)/.exec(after)?.[1] ?? fallbackLineEnding
	return figure.replace(/\n/g, lineEnding + prefix) + suffix
}
