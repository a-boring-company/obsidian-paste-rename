import { expect, it } from 'vitest'
import type { CachedMetadata } from 'obsidian'

import { indexedFigures } from '../src/figure-document'
import { renderFigure } from '../src/figure'

it.each([
	'assets/raw folder/image.png',
	'assets/raw%20folder/image.png',
	'assets/Đọc & 100%.png',
	"assets/reader's.png",
	'assets/%bad.png',
	'assets/README',
	'assets/!!!.png',
])('identifies the exact vault path and width of an indexed canonical figure for %s', path => {
	const stem = path.slice(path.lastIndexOf('/') + 1).replace(/\.[^.]+$/, '')
	const body = renderFigure({ src: path, stem, width: 50 }).replace(/\n/g, '\r\n')
	const prefix = '`<!--`\r\n\r\n'
	const text = prefix + body + '\r\n'
	const offset = prefix.length
	const cache = section('html', offset, text.length)
	expect(indexedFigures(text, cache)).toEqual([{ start: offset, end: offset + body.length, path, width: 50, separator: '\r\n' }])
})

it.each([
	['\n', '\n'],
	['\r\n', '\r\n'],
	['\n', '\n<hr>\n'],
	// A conversion keeps trailing spaces after the figure.
	['\n', '   \n<hr>\n'],
])('identifies each of two figures one line apart in one HTML section (line ending %j, between %j)', (lineEnding, between) => {
	const first = renderFigure({ src: 'assets/old.png', stem: 'old', width: 40 }).replace(/\n/g, lineEnding)
	const second = renderFigure({ src: 'assets/old.png', stem: 'old', width: 90 }).replace(/\n/g, lineEnding)
	const text = first + between + second
	expect(indexedFigures(text, section('html', 0, text.length))).toEqual([
		{ start: 0, end: first.length, path: 'assets/old.png', width: 40, separator: lineEnding },
		{ start: text.length - second.length, end: text.length, path: 'assets/old.png', width: 90, separator: lineEnding },
	])
})

it.each([
	['a plain opening tag', (figure: string) => figure.replace('<figure style="text-align: center;">', '<figure>')],
	['a comment in its caption', (figure: string) => figure.replace('</figcaption>', ' <!-- credit --></figcaption>')],
])('identifies a canonical figure next to one with %s in the same HTML section', (_label, change) => {
	const first = renderFigure({ src: 'assets/old.png', stem: 'old', width: 40 })
	const text = first + '\n' + change(renderFigure({ src: 'assets/old.png', stem: 'old', width: 90 }))
	expect(indexedFigures(text, section('html', 0, text.length))).toEqual([{ start: 0, end: first.length, path: 'assets/old.png', width: 40, separator: '\n' }])
})

it.each(['code', 'yaml', 'list', 'blockquote'])('ignores canonical-looking figures when indexed in a %s section', type => {
	const figure = renderFigure({ src: 'assets/image.png', stem: 'image' })
	expect(indexedFigures(figure, section(type, 0, figure.length))).toEqual([])
})

it.each([
	['a different alt', (figure: string) => figure.replace('alt="old"', 'alt="Manual label"')],
	['a different caption', (figure: string) => figure.replace('Figure</b>. old.', 'Figure</b>. Manual label.')],
	['a malformed source', (figure: string) => figure.replace('assets/old.png', 'assets/%bad.png')],
	['a directory source', (figure: string) => figure.replace('assets/old.png', 'assets/')],
	['an unsupported width', (figure: string) => figure.replace('width: 80%;', 'width: 0%;')],
	['an HTML comment', (figure: string) => '<!--\n' + figure + '\n-->'],
	['an HTML comment around three figures', (figure: string) => `<!--\n${figure}\n${figure}\n${figure}\n-->`],
	['an HTML comment opened before it', (figure: string) => `<!-- note -->\n<figure>\n<!--\n${figure}\n-->`],
])('leaves an HTML section unowned when it has %s', (_label, change) => {
	const text = change(renderFigure({ src: 'assets/old.png', stem: 'old', width: 80 }))
	expect(indexedFigures(text, section('html', 0, text.length))).toEqual([])
})

function section(type: string, start: number, end: number): CachedMetadata {
	return { sections: [{ type, position: { start: { line: 0, col: 0, offset: start }, end: { line: 0, col: 0, offset: end } } }] }
}
