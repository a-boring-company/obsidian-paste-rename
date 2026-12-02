export function sniffImageExtension(buffer: ArrayBuffer): string | null {
	const bytes = new Uint8Array(buffer)
	const matches = (offset: number, signature: string) =>
		Array.from(signature).every((character, index) => bytes[offset + index] === character.charCodeAt(0))

	if (matches(0, '\x89PNG\r\n\x1a\n')) return 'png'
	if (matches(0, '\xff\xd8\xff')) return 'jpeg'
	if (matches(0, 'GIF87a') || matches(0, 'GIF89a')) return 'gif'
	if (matches(0, 'RIFF') && matches(8, 'WEBP')) return 'webp'
	if (bytes.length >= 16 && matches(4, 'ftyp')) {
		const size = new DataView(buffer).getUint32(0)
		const end = Math.min(size || bytes.length, bytes.length)
		for (let offset = 8; offset + 4 <= end; offset += offset === 8 ? 8 : 4) {
			if (matches(offset, 'avif') || matches(offset, 'avis')) return 'avif'
		}
	}
	return null
}
