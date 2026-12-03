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

export function isFigureSection(type: string) {
	return type === 'html' || type === 'blockquote'
}

// The index sees a quote as one block, so only a quote with no code fence or HTML comment is read for figures.
export function isPlainQuote(quote: string) {
	return !/<!--|^> ?[ \t]*(?:```|~~~)/m.test(quote)
}

export function isStandaloneQuote(before: string, after: string, prefix: string) {
	const blank = [...prefix.replace(/ /g, '')].join(' ?') + ' *'
	const startsParagraph = !before || new RegExp(`(?:^|\\n)${blank}\\r?\\n$`).test(before)
	const endsParagraph = /^[ \t]*(?:\r?\n)?$/.test(after) || new RegExp(`^[ \\t]*\\r?\\n${blank}(?:\\r?\\n|$)`).test(after)
	return startsParagraph && endsParagraph
}

export function indexedFigures(text: string, cache: CachedMetadata | null | undefined) {
	const figures: Array<{ start: number; end: number; path: string; width: number; separator: string }> = []
	for (const section of cache?.sections ?? []) {
		if (!isFigureSection(section.type)) continue
		const start = section.position.start.offset
		const html = text.slice(start, section.position.end.offset)
		if (section.type === 'blockquote' && !isPlainQuote(html)) continue
		// The captured separator repeats the first line's exact quote prefix on the other three lines.
		const pattern = /^((?:> ?)?)<figure [^\r\n]*(\r?\n\1)<img src="([^"\r\n]+)" alt="[^"\r\n]*" style="width: ([1-9]\d?|100)%;">\2[^\r\n]*\2<\/figure>(?=[ \t]*(?:\r?\n|$))/gm
		for (const figure of html.matchAll(pattern)) {
			const [block, prefix, separator, source, percent] = figure
			if (Boolean(prefix) !== (section.type === 'blockquote')) continue
			if (prefix) {
				if (!isStandaloneQuote(html.slice(0, figure.index), html.slice(figure.index + block.length), prefix)) continue
			} else if (html.lastIndexOf('<!--', figure.index) > html.lastIndexOf('-->', figure.index)) continue
			const path = decodeGeneratedFigureSource(source)
			if (!path || path.endsWith('/')) continue
			const width = Number(percent)
			if (prefix + renderFigure({ src: path, stem: stemFromPath(path), width }).replace(/\n/g, separator) !== block) continue
			const offset = start + figure.index
			figures.push({ start: offset + prefix.length, end: offset + block.length, path, width, separator })
		}
	}
	return figures
}
