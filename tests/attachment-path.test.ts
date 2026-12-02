import { describe, expect, it } from 'vitest'

import { renameInPlace } from '../src/attachment-path'
import { previewPath } from '../src/rename-modal'
import type { TFile } from 'obsidian'

describe('attachment paths', () => {
	it('previews a vault-root rename as the path it writes', () => {
		expect(previewPath({ parent: { path: '/' } } as TFile, 'photo.png')).toBe('photo.png')
	})

	it('renames in the existing parent directory only', () => {
		expect(renameInPlace('assets/original.png', 'renamed.png')).toBe('assets/renamed.png')
		expect(renameInPlace('/./assets/nested/../original.png', 'renamed.png')).toBe('assets/renamed.png')
		expect(renameInPlace('../original.png', 'renamed.png')).toBe('../renamed.png')
		expect(renameInPlace('original.png', 'renamed.png')).toBe('renamed.png')
	})

	it('rejects a new name that can escape the existing directory', () => {
		expect(() => renameInPlace('assets/original.png', '../renamed.png')).toThrow('filename')
		expect(() => renameInPlace('assets/original.png', 'nested/renamed.png')).toThrow('filename')
	})

})
