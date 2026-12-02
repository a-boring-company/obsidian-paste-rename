import { extractGeneratedDestination } from './attachment-links'
import { extractReferencePath, ReferencePath } from './embeds'
import { advanceMarkdownDocumentContext, emptyMarkdownDocumentContext, MarkdownDocumentContext } from './markdown-context'
import type { CachedEmbedOccurrence } from './batch-occurrences'

interface LineReplacement {
	text: string
	start: number
	end: number
	matched?: boolean
	replacementText?: string
}

export type AttachmentReferenceState = 'old' | 'current' | 'none'
type NativeLinkSyncDecision = 'proceed' | 'wait' | 'abort'
type ReferenceRange = Pick<LineReplacement, 'start' | 'end'>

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

export function isInsideExcludedContext(
	content: string,
	position: number,
	initialContext: MarkdownDocumentContext | null = null,
): boolean {
	const lines = content.slice(0, position).split(/\r?\n/)
	let context = initialContext ?? emptyMarkdownDocumentContext()
	for (const line of lines) context = advanceMarkdownDocumentContext(context, line)
	return context.fence !== null || context.frontmatter || context.comment
}

function canRenderTopLevelFigure(content: string, candidate: ReferenceRange, initialContext: MarkdownDocumentContext | null): boolean {
	const lineStart = content.lastIndexOf('\n', candidate.start - 1) + 1
	return candidate.start === lineStart && !isInsideExcludedContext(content, candidate.start, initialContext)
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

function replaceCandidate(content: string, candidate: ReferenceRange, replacement: string): LineReplacement {
	const before = content.slice(0, candidate.start)
	const after = content.slice(candidate.end)
	const lineEndings = before.match(/\r\n|\n|\r/g)
	const fallbackLineEnding = lineEndings ? lineEndings[lineEndings.length - 1] : '\n'
	const suffix = figureBoundarySuffix(after, fallbackLineEnding)
	const replacementText = `${replacement}${suffix}`
	return {
		text: `${before}${replacementText}${after}`,
		start: candidate.start,
		end: candidate.end,
		replacementText,
	}
}

interface CachedAttachmentReferenceInput {
	content: string
	replacement: string
	replacementPath?: string
	image?: boolean
	asFigure?: boolean
	initialContext?: MarkdownDocumentContext | null
}

type CachedReferenceCandidate = ReferenceRange & { reference: ReferencePath }

function cachedCandidate(content: string, occurrence: CachedEmbedOccurrence): CachedReferenceCandidate | null {
	if (occurrence.start < 0 || occurrence.end < occurrence.start || content.slice(occurrence.start, occurrence.end) !== occurrence.original) return null
	const parsed = extractReferencePath(occurrence.original)
	if (!parsed || parsed.start !== 0 || parsed.end !== occurrence.original.length) return null
	if (occurrence.destinationStart !== occurrence.start + parsed.destinationStart
		|| occurrence.destinationEnd !== occurrence.start + parsed.destinationEnd) return null
	const reference: ReferencePath = {
		...parsed,
		start: occurrence.start,
		end: occurrence.end,
		destinationStart: occurrence.start + parsed.destinationStart,
		destinationEnd: occurrence.start + parsed.destinationEnd,
	}
	return {
		start: occurrence.start,
		end: occurrence.end,
		reference,
	}
}

function exactRangesOverlap(start: number, end: number, otherStart: number, otherEnd: number): boolean {
	return start < otherEnd && otherStart < end
}

export function replaceCachedAttachmentReferences(
	input: CachedAttachmentReferenceInput,
	occurrences: readonly CachedEmbedOccurrence[],
): LineReplacement | null {
	if (!occurrences.length) return null
	const candidates: CachedReferenceCandidate[] = []
	for (const occurrence of occurrences) {
		const candidate = cachedCandidate(input.content, occurrence)
		if (!candidate) return null
		if (!input.image || candidate.reference?.image) candidates.push(candidate)
	}
	if (!candidates.length) return null
	const replacements = candidates.map(candidate => {
		const reference = candidate.reference
		if (input.asFigure && reference.image && canRenderTopLevelFigure(input.content, candidate, input.initialContext ?? null)) {
			const figure = replaceCandidate(input.content, candidate, input.replacement)
			return { start: candidate.start, end: candidate.end, text: figure.replacementText as string }
		}
		const replacementPath = input.asFigure
			? reference.path
			: input.replacementPath ?? extractGeneratedDestination(input.replacement) ?? input.replacement
		return { start: reference.destinationStart, end: reference.destinationEnd, text: replacementPath }
	}).sort((left, right) => left.start - right.start)
	for (let index = 1; index < replacements.length; index++) {
		if (exactRangesOverlap(replacements[index - 1].start, replacements[index - 1].end, replacements[index].start, replacements[index].end)) return null
	}
	let text = input.content
	for (const replacement of replacements.reverse()) text = `${text.slice(0, replacement.start)}${replacement.text}${text.slice(replacement.end)}`
	if (text === input.content) return { text, start: 0, end: input.content.length, matched: true }
	const firstReplacement = replacements[replacements.length - 1]
	const lastReplacement = replacements[0]
	return {
		text,
		start: firstReplacement.start,
		end: lastReplacement.end,
		replacementText: text,
	}
}
