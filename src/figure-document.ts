import { renderFigure } from './figure'
import type { CachedMetadata } from 'obsidian'

function decodeGeneratedFigureSource(value: string): string | null {
	try {
		return decodeURIComponent(value.replace(/&#39;/g, "'"))
	} catch {
		return null
	}
}

function stemFromPath(path: string): string {
	const basename = path.slice(path.lastIndexOf('/') + 1)
	const extensionStart = basename.lastIndexOf('.')
	return extensionStart > 0 ? basename.slice(0, extensionStart) : basename
}

export function indexedFigures(text: string, cache: CachedMetadata | null | undefined, currentText = text) {
	const figures: Array<{ start: number; end: number; path: string; width: number }> = []
	const blocks: Array<{ start: number; block: string }> = []
	for (const section of cache?.sections ?? []) {
		if (section.type !== 'html') continue
		let start = section.position.start.offset
		const html = text.slice(start, section.position.end.offset).replace(/[\r\n]+$/, '')
		// Figures one line apart share a section, and a comment can span several of them.
		let inComment = false
		for (const part of html.split(/(?=\r?\n<figure[\s>])/)) {
			const lineBreak = /^\r?\n/.exec(part)?.[0].length ?? 0
			if (!inComment) blocks.push({ start: start + lineBreak, block: part.slice(lineBreak) })
			const token = Math.max(part.lastIndexOf('<!--'), part.lastIndexOf('-->'))
			if (token >= 0) inComment = part.startsWith('<!--', token)
			start += part.length
		}
	}
	for (const { start, block } of blocks) {
		const image = /^<figure style="text-align: center;">\r?\n<img src="([^"]+)" alt="[^"]*" style="width: ([1-9]\d?|100)%;">/.exec(block)
		if (!image) continue
		const path = decodeGeneratedFigureSource(image[1])
		if (!path || path.endsWith('/')) continue
		const width = Number(image[2])
		const lineEnding = block.includes('\r\n') ? '\r\n' : '\n'
		if (renderFigure({ src: path, stem: stemFromPath(path), width }).replace(/\n/g, lineEnding) !== block) continue
		// After cancellation, a figure can still be located in the unchanged prefix or suffix.
		const end = start + block.length
		if (currentText === text || currentText.startsWith(text.slice(0, end))) {
			figures.push({ start, end, path, width })
		} else if (currentText.endsWith(text.slice(start))) {
			const shift = currentText.length - text.length
			figures.push({ start: start + shift, end: end + shift, path, width })
		} else {
			// Native link rewrites on both sides leave the HTML and its line boundaries intact.
			const anchorStart = Math.max(0, start - 1)
			const anchor = text.slice(anchorStart, end + 1)
			const offset = currentText.indexOf(anchor)
			if (offset < 0 || offset !== currentText.lastIndexOf(anchor)
				|| text.indexOf(anchor) !== text.lastIndexOf(anchor)) continue
			const relocated = offset + start - anchorStart
			figures.push({ start: relocated, end: relocated + block.length, path, width })
		}
	}
	return figures
}
