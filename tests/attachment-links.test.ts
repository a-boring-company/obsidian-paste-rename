import { describe, expect, it } from 'vitest'

import { extractGeneratedDestination } from '../src/attachment-links'

describe('generated attachment links', () => {
	it('extracts destinations from wikilinks and non-embed generated links', () => {
		expect(extractGeneratedDestination('![[old.png]]')).toBe('old.png')
		expect(extractGeneratedDestination('[[old.png]]')).toBe('old.png')
		expect(extractGeneratedDestination('[old.png](old.png)')).toBe('old.png')
		expect(extractGeneratedDestination('old.png')).toBe('old.png')
		expect(extractGeneratedDestination('')).toBeNull()
	})
})
