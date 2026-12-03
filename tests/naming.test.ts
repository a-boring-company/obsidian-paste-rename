import { afterEach, expect, it, vi } from 'vitest'
import type { App, CachedMetadata, TFile } from 'obsidian'
import { DEFAULT_SETTINGS } from '../src/main'
import { deduplicateNewName, duplicateDelimiter, generateNewName, matchBatchName } from '../src/naming'
import { TFile as MockTFile } from './mocks/obsidian'

afterEach(() => vi.unstubAllGlobals())

it.each([
	[42, '42'],
	[true, 'true'],
	['Cover', 'Cover'],
	[['Cover'], 'Cover'],
	[{ label: 'ignored' }, ''],
])('generates a filename from template fields with imageNameKey %j', (imageNameKey, expected) => {
	vi.stubGlobal('window', { moment: () => ({ format: () => '20261203' }) })
	const file = new MockTFile('notes/Topic.md') as unknown as TFile
	const cache = {
		frontmatter: { imageNameKey, series: 'Review' },
		headings: [{ level: 2, heading: 'Aside' }, { level: 1, heading: 'First heading' }],
	} as unknown as CachedMetadata
	const app = { metadataCache: { getFileCache: () => cache } } as unknown as App
	const settings = { ...DEFAULT_SETTINGS, imageNamePattern: '{{dirName}}-{{imageNameKey}}-{{fileName}}-{{firstHeading}}-{{frontmatter:series}}-{{DATE:YYYYMMDD}}' }

	expect(generateNewName(app, settings, file)).toEqual({
		stem: expected ? `notes-${expected}-Topic-First_heading-Review-20261203` : 'notes_Topic-First_heading-Review-20261203',
		isMeaningful: true,
	})
})

it('keeps the note name available without cached metadata or a parent folder', () => {
	vi.stubGlobal('window', { moment: () => ({}) })
	const file = { basename: 'Topic', parent: null } as TFile
	const app = { metadataCache: { getFileCache: () => null } } as unknown as App

	expect(generateNewName(app, DEFAULT_SETTINGS, file)).toEqual({ stem: 'Topic', isMeaningful: true })
})

it('increments the case-insensitive series for each final extension', () => {
	const file = new MockTFile('assets/incoming.png')
	file.parent.children = ['PHOTO.PNG', 'PHOTO-3.PNG', 'photo.webp', 'photo-9.webp'].map(name => new MockTFile(`assets/${name}`))
	const attachment = file as unknown as TFile

	expect(deduplicateNewName(DEFAULT_SETTINGS, 'photo', 'png', attachment)).toBe('photo-4.png')
	expect(deduplicateNewName(DEFAULT_SETTINGS, 'photo', 'webp', attachment)).toBe('photo-10.webp')
	expect(deduplicateNewName(DEFAULT_SETTINGS, 'photo', 'jpg', attachment)).toBe('photo.jpg')
})

it('keeps a numbered name that already belongs to the target series', () => {
	const children = ['photo.webp', 'photo-1.webp', 'photo-2.webp', 'photo-1.png'].map(name => new MockTFile(`assets/${name}`))
	for (const child of children) child.parent.children = children
	const [, first, second, png] = children as unknown as TFile[]

	expect(deduplicateNewName(DEFAULT_SETTINGS, 'photo', 'webp', first)).toBe('photo-1.webp')
	expect(deduplicateNewName(DEFAULT_SETTINGS, 'photo', 'webp', second)).toBe('photo-2.webp')
	expect(deduplicateNewName(DEFAULT_SETTINGS, 'photo', 'webp', png)).toBe('photo-3.webp')
	expect(deduplicateNewName({ ...DEFAULT_SETTINGS, dupNumberAlways: true }, 'photo', 'webp', first)).toBe('photo-1.webp')
	expect(deduplicateNewName({ ...DEFAULT_SETTINGS, dupNumberAlways: true }, 'photo-1', 'webp', first)).toBe('photo-1.webp')
})

it('keeps only duplicate delimiters that file name cleaning keeps', () => {
	expect(['-', '_', '.', ' _ ', '+', ' ', '__', '~', '', undefined].map(duplicateDelimiter))
		.toEqual(['-', '_', '.', '_', '-', '-', '-', '-', '-', '-'])
})

it('prefixes the next number for extensionless attachments when numbering is mandatory', () => {
	const file = new MockTFile('assets/incoming')
	file.parent.children = [new MockTFile('5-Photo'), new MockTFile('9-Photo.png')]
	const settings = { ...DEFAULT_SETTINGS, dupNumberAtStart: true, dupNumberAlways: true }
	expect(deduplicateNewName(settings, 'photo', '', file as unknown as TFile)).toBe('6-photo')
	expect(deduplicateNewName(settings, 'photo', '', { parent: null } as TFile)).toBe('1-photo')
})

it('filters batch preview names by extension and reuses a capture pattern across files', () => {
	const namePattern = /^Photo (\d+)$/g
	const extensionPattern = /^png$/
	const preview = (path: string) => matchBatchName(
		new MockTFile(path) as unknown as TFile, namePattern, extensionPattern, 'Image $1',
	)

	expect(['Photo 1.jpg', 'Poster.png', 'Photo 1.png', 'Photo 2.png'].map(preview))
		.toEqual([null, null, 'Image_1', 'Image_2'])
})
