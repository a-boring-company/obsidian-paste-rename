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

export function indexedFigures(text: string, cache: CachedMetadata | null | undefined) {
	const figures: Array<{ start: number; end: number; path: string; width: number }> = []
	for (const section of cache?.sections ?? []) {
		if (section.type !== 'html') continue
		const start = section.position.start.offset
		const html = text.slice(start, section.position.end.offset)
		// One section can hold several figures and other HTML, so each figure is matched on its own four lines,
		// outside any comment.
		for (const figure of html.matchAll(/^<figure [^\r\n]*\r?\n[^\r\n]*\r?\n[^\r\n]*\r?\n<\/figure>(?=[ \t]*(?:\r?\n|$))/gm)) {
			if (html.lastIndexOf('<!--', figure.index) > html.lastIndexOf('-->', figure.index)) continue
			const block = figure[0]
			const offset = start + figure.index
			const image = /^<figure style="text-align: center;">\r?\n<img src="([^"]+)" alt="[^"]*" style="width: ([1-9]\d?|100)%;">/.exec(block)
			if (!image) continue
			const path = decodeGeneratedFigureSource(image[1])
			if (!path || path.endsWith('/')) continue
			const width = Number(image[2])
			const lineEnding = block.includes('\r\n') ? '\r\n' : '\n'
			if (renderFigure({ src: path, stem: stemFromPath(path), width }).replace(/\n/g, lineEnding) !== block) continue
			figures.push({ start: offset, end: offset + block.length, path, width })
		}
	}
	return figures
}
