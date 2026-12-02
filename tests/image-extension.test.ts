import { describe, expect, it } from 'vitest'

import { sniffImageExtension } from '../src/image-extension'

describe('image signatures', () => {
	it.each([
		['PNG', '\x89PNG\r\n\x1a\n', 'png'],
		['JPEG', '\xff\xd8\xff', 'jpeg'],
		['GIF87a', 'GIF87a', 'gif'],
		['GIF89a', 'GIF89a', 'gif'],
		['WebP', 'RIFF\x00\x00\x00\x00WEBP', 'webp'],
		['AVIF major brand', '\x00\x00\x00\x10ftypavif\x00\x00\x00\x00', 'avif'],
		['AVIF compatible brand', '\x00\x00\x00\x18ftypmif1\x00\x00\x00\x00miafavis', 'avif'],
		['AVIF box extending to EOF', '\x00\x00\x00\x00ftypavis\x00\x00\x00\x00', 'avif'],
		['HEIC with AVIF outside ftyp', '\x00\x00\x00\x10ftypheic\x00\x00\x00\x00avif', null],
		['WAVE', 'RIFF\x00\x00\x00\x00WAVE', null],
		['short', '\xff\xd8', null],
		['empty', '', null],
		['unknown', 'ordinary text', null],
	])('detects %s', (_label, header, expected) => {
		const bytes = Uint8Array.from(header, character => character.charCodeAt(0))
		expect(sniffImageExtension(bytes.buffer)).toBe(expected)
	})
})
