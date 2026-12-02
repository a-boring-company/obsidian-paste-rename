import { describe, expect, it } from 'vitest'

import { findReferenceOccurrences } from '../src/embeds'

describe('CommonMark attachment reference parsing', () => {
	it('extracts wiki and Markdown references with logical destinations', () => {
		expect(findReferenceOccurrences('![[folder/image.png|300]]')[0]).toMatchObject({ kind: 'wiki', image: true, path: 'folder/image.png' })
		expect(findReferenceOccurrences('[Report](<folder/file.pdf> "Title")')[0]).toMatchObject({ kind: 'markdown', image: false, path: 'folder/file.pdf' })
		expect(findReferenceOccurrences('![alt](folder/my%20image.png "title")')[0]).toMatchObject({ kind: 'markdown', image: true, path: 'folder/my%20image.png' })
		expect(findReferenceOccurrences('![a\\]lt](folder/my\\(image\\).png)')[0]).toMatchObject({ path: 'folder/my\\(image\\).png' })
		expect(findReferenceOccurrences('![alt](<folder/my\\>image.png>)')[0]).toMatchObject({ path: 'folder/my\\>image.png' })
		expect(findReferenceOccurrences('![alt](folder/image_(1).png)')[0]).toMatchObject({ path: 'folder/image_(1).png' })
		expect(findReferenceOccurrences('![outer [inner] alt](folder/image.png)')[0]).toMatchObject({ path: 'folder/image.png' })
		expect(findReferenceOccurrences('![alt](folder/file\\name.png)')[0]).toMatchObject({ path: 'folder/file\\name.png' })
	})

	it('accepts nonblank whitespace before destinations and within titles', () => {
		expect(findReferenceOccurrences('![alt](\nimage.png)')[0]).toMatchObject({ path: 'image.png' })
		expect(findReferenceOccurrences('![alt](image.png\n"title")')[0]).toMatchObject({ path: 'image.png' })
		expect(findReferenceOccurrences('![alt](<image.png>\n"title")')[0]).toMatchObject({ path: 'image.png' })
		expect(findReferenceOccurrences('![alt](image.png "title\nmore")')[0]).toMatchObject({ path: 'image.png' })
	})

	it('rejects blank lines before a destination', () => {
		expect(findReferenceOccurrences('![alt](\n\nimage.png)')).toEqual([])
		expect(findReferenceOccurrences('![alt]( \t\n \n image.png)')).toEqual([])
	})

	it('rejects nested or malformed parenthesized titles and blank-line tails', () => {
		for (const input of [
			'![alt]()',
			'![alt](image.png nope)',
			'![alt](image.png "unterminated)',
			'![alt](<>)',
			'![alt](<image.png)',
			'![[unclosed',
			'![alt(x.png)',
			'![alt](image.png (title (nested)))',
			'![alt](image.png "title\n\nmore")',
			'![alt](image.png\n\n"title")',
			'![alt](<image.png>"title")',
			'![alt](<folder/<image.png>)',
			'![alt](<image.png\n>)',
		]) expect(findReferenceOccurrences(input)).toEqual([])
		expect(findReferenceOccurrences('![alt](image.png (title\\) still))')[0]).toMatchObject({ path: 'image.png' })
		expect(findReferenceOccurrences('![alt](image.png (title\\(escaped\\)))')[0]).toMatchObject({ path: 'image.png' })
		expect(findReferenceOccurrences('![alt](image.png   )')[0]).toMatchObject({ path: 'image.png' })
		expect(findReferenceOccurrences('![alt](image.png "title\\"more")')[0]).toMatchObject({ path: 'image.png' })
	})

	it('finds only complete production references and preserves occurrence spans', () => {
		const value = 'before ![[one.png]] and [two](two.pdf) after ![three](three.png)'
		const occurrences = findReferenceOccurrences(value)
		expect(occurrences.map(reference => reference.path)).toEqual(['one.png', 'two.pdf', 'three.png'])
		expect(value.slice(occurrences[1].start, occurrences[1].end)).toBe('[two](two.pdf)')
		expect(findReferenceOccurrences('![bad](image.png (nested (title)))')).toEqual([])
	})

	it('preserves the link and image spans for a linked image', () => {
		expect(findReferenceOccurrences('[![](a.png)](https://x)')).toEqual([
			{ kind: 'markdown', image: false, path: 'https://x', start: 0, end: 23 },
			{ kind: 'markdown', image: true, path: 'a.png', start: 1, end: 11, outerLink: { start: 0, end: 23, labelEnd: 11, path: 'https://x' } },
		])
	})

	it('finds images in link text while skipping escaped markers, invalid images, and the outer title', () => {
		const value = '[See \\![](escaped.png), ![], ![](folder/), ![](a.png) and ![](b.png)](https://x/ "title ![](hidden.png)")'
		expect(findReferenceOccurrences(`![](folder/) ${value}`).map(reference => reference.path)).toEqual(['a.png', 'b.png'])
	})
})

it('ignores a wiki embed with no destination', () => {
	expect(findReferenceOccurrences('![[ |640]]')).toEqual([])
})
