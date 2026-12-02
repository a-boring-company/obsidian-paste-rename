import { describe, expect, it } from 'vitest'
import { cacheReferenceOccurrences } from '../src/batch-occurrences'

function embed(link: string, original: string, start: number, line = 0) {
	return {
		link,
		original,
		position: {
			start: { line, col: start, offset: start },
			end: { line, col: start + original.length, offset: start + original.length },
		},
	}
}

describe('cached embedded attachment occurrences', () => {
	it('drops stale cache entries whose exact original no longer matches', () => {
		const stale = embed('old.png', '![[old.png]]', 0)
		expect(cacheReferenceOccurrences('![[new.png]]', [stale])).toEqual([])
		const invalid = embed('not-a-reference', 'not a reference', 0)
		expect(cacheReferenceOccurrences('not a reference', [invalid])).toEqual([])
	})

	it('maps cached positions on later lines and rejects positions past the document', () => {
		const content = 'prefix\n![[old.png]]'
		const later = embed('old.png', '![[old.png]]', 0)
		later.position.start.line = 1
		later.position.start.col = 0
		later.position.start.offset = content.indexOf('!')
		later.position.end.line = 1
		later.position.end.col = later.original.length
		later.position.end.offset = content.length
		expect(cacheReferenceOccurrences(content, [later, later]).map(reference => reference.start)).toEqual([content.indexOf('!')])
		const missing = embed('old.png', '![[old.png]]', 0)
		missing.position.start.line = 2
		missing.position.start.col = 0
		missing.position.start.offset = content.length + 1
		expect(cacheReferenceOccurrences(content, [missing])).toEqual([])
	})

})
