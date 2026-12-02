import { describe, expect, it } from 'vitest'

import { batchNativeLinkSyncDecision, replaceCachedAttachmentReferences } from '../src/attachment-reference'
import type { CachedEmbedOccurrence } from '../src/batch-occurrences'

describe('attachment reference replacement', () => {
	const occurrence = (content: string, original: string, link = 'assets/old.png'): CachedEmbedOccurrence => {
		const start = content.indexOf(original)
		return {
			link,
			original,
			start,
			end: start + original.length,
			destinationStart: start + original.indexOf(link),
			destinationEnd: start + original.indexOf(link) + link.length,
		}
	}

	it('leaves matching references alone when cached provenance is missing or stale', () => {
		const content = '![[assets/old.png]]\n![[assets/old.png]]'
		const stale = { ...occurrence(content, '![[assets/old.png]]'), start: 1, end: 1 + '![[assets/old.png]]'.length }
		const replacement = {
			content,
			replacement: '<figure>new</figure>', replacementPath: 'assets/new.png', image: true, asFigure: true,
		}
		expect(replaceCachedAttachmentReferences(replacement, [])).toBeNull()
		expect(replaceCachedAttachmentReferences(replacement, [stale])).toBeNull()
	})

	it('converts multiple exact top-level references without changing unrelated duplicates', () => {
		const content = [
			'![[assets/old.png]]',
			'![[assets/other.png]]',
			'![[assets/old.png]]',
		].join('\n')
		const first = occurrence(content, '![[assets/old.png]]')
		const secondStart = content.lastIndexOf('![[assets/old.png]]')
		const second = { ...first, start: secondStart, end: secondStart + first.original.length, destinationStart: secondStart + first.destinationStart - first.start, destinationEnd: secondStart + first.destinationEnd - first.start }
		const result = replaceCachedAttachmentReferences({
			content,
			replacement: '<figure>new</figure>', replacementPath: 'assets/new.png', image: true, asFigure: true,
		}, [first, second])
		expect(result?.text).toContain('<figure>new</figure>')
		expect(result?.text.match(/<figure>new<\/figure>/g)).toHaveLength(2)
		expect(result?.text).toContain('![[assets/other.png]]')
	})

	it.each([
		['![[assets/old.png]] trailing\nnext', '<figure>new</figure>\n\n trailing\nnext'],
		['![[assets/old.png]] trailing text', '<figure>new</figure>\n\n trailing text'],
		['![[assets/old.png]]\r\n\r\nnext', '<figure>new</figure>\r\n\r\nnext'],
		['![[assets/old.png]]\n  ', '<figure>new</figure>\n  '],
		['![[assets/old.png]]\ntext\nnext', '<figure>new</figure>\n\ntext\nnext'],
		['![[assets/old.png]]\ntext', '<figure>new</figure>\n\ntext'],
		['prior\r\n![[assets/old.png]] trailing text', 'prior\r\n<figure>new</figure>\r\n\r\n trailing text'],
		['prior\n![[assets/old.png]]   ', 'prior\n<figure>new</figure>   '],
	])('preserves surrounding Markdown when converting %j', (content, expected) => {
		expect(replaceCachedAttachmentReferences({
			content, replacement: '<figure>new</figure>', image: true, asFigure: true,
		}, [occurrence(content, '![[assets/old.png]]')])?.text).toBe(expected)
	})

	it('uses the generated destination when no explicit replacement path is supplied', () => {
		const content = '![[assets/old.png]]'
		const cached = occurrence(content, '![[assets/old.png]]')
		expect(replaceCachedAttachmentReferences({
			content, replacement: '![[assets/new.png]]', image: true, asFigure: false,
		}, [cached])?.text).toBe('![[assets/new.png]]')
		expect(replaceCachedAttachmentReferences({
			content, replacement: '', image: true, asFigure: false,
		}, [cached])?.text).toBe('![[]]')
	})

	it('recognizes an exact no-op and rejects overlapping cached provenance', () => {
		const content = '![[assets/old.png]]'
		const cached = occurrence(content, '![[assets/old.png]]')
		expect(replaceCachedAttachmentReferences({
			content, replacement: '![[assets/old.png]]', replacementPath: 'assets/old.png', image: true, asFigure: false,
		}, [cached])).toMatchObject({ text: content, matched: true })
		expect(replaceCachedAttachmentReferences({
			content, replacement: '![[assets/new.png]]', replacementPath: 'assets/new.png', image: true, asFigure: false,
		}, [cached, cached])).toBeNull()
	})

	it('rejects malformed, offset-stale, and non-image cached references', () => {
		expect(replaceCachedAttachmentReferences({ content: 'plain text', replacement: 'new', image: true, asFigure: false }, [{
			link: 'plain text', original: 'plain text', start: 0, end: 10, destinationStart: 0, destinationEnd: 10,
		}])).toBeNull()
		const content = '![[assets/old.png]]'
		const cached = occurrence(content, '![[assets/old.png]]')
		expect(replaceCachedAttachmentReferences({ content, replacement: 'new', image: true, asFigure: false }, [{
			...cached, destinationStart: cached.destinationStart + 1,
		}])).toBeNull()
		const nonImage = occurrence('[[assets/old.png]]', '[[assets/old.png]]')
		expect(replaceCachedAttachmentReferences({ content: '[[assets/old.png]]', replacement: 'new', image: true, asFigure: false }, [nonImage])).toBeNull()
	})
	it.each([
		['current', 'old', undefined, 'wait'],
		['current', 'old', false, 'wait'],
		['current', 'old', true, 'proceed'],
		['current', 'current', undefined, 'proceed'],
		['current', 'none', undefined, 'abort'],
		['none', 'none', undefined, 'abort'],
		[null, 'old', undefined, 'abort'],
		['old', 'old', undefined, 'proceed'],
	] as const)('resolves disk=%s editor=%s final=%s as %s', (disk, editor, finalAttempt, expected) => {
		expect(batchNativeLinkSyncDecision(disk, editor, finalAttempt)).toBe(expected)
	})
})
