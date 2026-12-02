import { extractReferencePath } from './embeds'

export function extractGeneratedDestination(link: string): string | null {
	const variants = [link, link.startsWith('!') ? link : `!${link}`, `![[${link}]]`]
	for (const variant of variants) {
		const extracted = extractReferencePath(variant)
		if (extracted) return extracted.path
	}
	return null
}
