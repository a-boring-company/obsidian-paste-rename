import type { ReferenceCache } from 'obsidian'
import { extractReferencePath, type ReferencePath } from './embeds'

export interface CachedEmbedOccurrence {
	link: string
	original: string
	outerLink?: ReferencePath['outerLink']
	start: number
	end: number
	destinationStart: number
	destinationEnd: number
}

type CachedReference = Pick<ReferenceCache, 'link' | 'original' | 'position'>
export function cacheReferenceOccurrences(
	content: string,
	references: readonly CachedReference[],
): CachedEmbedOccurrence[] {
	const occurrences: CachedEmbedOccurrence[] = []
	const seen = new Set<string>()
	for (const embed of references) {
		const start = embed.position.start.offset
		if (content.slice(start, start + embed.original.length) !== embed.original) continue
		const parsed = extractReferencePath(embed.original)
		if (!parsed) continue
		const key = `${start}:${start + embed.original.length}:${embed.original}`
		if (seen.has(key)) continue
		seen.add(key)
		occurrences.push({
			link: embed.link,
			original: embed.original,
			start,
			end: start + embed.original.length,
			destinationStart: start + parsed.destinationStart,
			destinationEnd: start + parsed.destinationEnd,
		})
	}
	return occurrences
}
