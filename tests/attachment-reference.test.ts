import { describe, expect, it } from 'vitest'

import { batchNativeLinkSyncDecision, replaceAttachmentReferenceWithFigure } from '../src/attachment-reference'

describe('attachment reference replacement', () => {
	const original = '![[assets/old.png]]'
	const figure = '<figure>new</figure>'

	it('leaves matching references alone when the candidate position is stale', () => {
		const content = `${original}\n${original}`
		const stale = { start: 1, end: 1 + original.length, original }
		expect(replaceAttachmentReferenceWithFigure(content, stale, figure)).toBe(content)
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
		['![[assets/old.png]] | Sunset', '![[assets/old.png]] | Sunset'],
	])('preserves surrounding Markdown when converting %j', (content, expected) => {
		const start = content.indexOf(original)
		expect(replaceAttachmentReferenceWithFigure(content, { start, end: start + original.length, original }, figure)).toBe(expected)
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
