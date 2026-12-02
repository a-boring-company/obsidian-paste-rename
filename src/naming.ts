import type { App, HeadingCache, TFile } from 'obsidian'
import type { PluginSettings } from './main'
import { normalizeFilenameStem } from './filename'
import { renderTemplate } from './template'
import { escapeRegExp } from './utils'

export function generateNewName(app: App, settings: PluginSettings, activeFile: TFile) {
	let imageNameKey = ''
	let firstHeading = ''
	let frontmatter
	const fileCache = app.metadataCache.getFileCache(activeFile)
	if (fileCache) {
		frontmatter = fileCache.frontmatter
		const key: unknown = frontmatter?.imageNameKey
		if (key && (typeof key === 'string' || typeof key === 'number' || typeof key === 'boolean')) imageNameKey = String(key)
		firstHeading = getFirstHeading(fileCache.headings)
	}

	const stem = normalizeFilenameStem(renderTemplate(
		settings.imageNamePattern,
		{
			imageNameKey,
			fileName: activeFile.basename,
			dirName: activeFile.parent?.name ?? '',
			firstHeading,
		},
		frontmatter))

	return {
		stem,
		isMeaningful: stem !== '',
	}
}

export function deduplicateNewName(settings: PluginSettings, stem: string, extension: string, file: TFile): string {
	const suffix = extension ? `.${extension}` : ''
	const newName = stem + suffix
	const stemEscaped = escapeRegExp(stem)
	const suffixEscaped = escapeRegExp(suffix)
	const delimiter = settings.dupNumberDelimiter
	const delimiterEscaped = escapeRegExp(delimiter)

	let dupNameRegex
	if (settings.dupNumberAtStart) {
		dupNameRegex = new RegExp(
			`^(?<number>\\d+)${delimiterEscaped}${stemEscaped}${suffixEscaped}$`, 'i')
	} else {
		dupNameRegex = new RegExp(
			`^${stemEscaped}${delimiterEscaped}(?<number>\\d+)${suffixEscaped}$`, 'i')
	}

	let lastNumber = 0
	let isNewNameExist = false
	for (const sibling of file.parent?.children ?? []) {
		if (sibling === file) continue
		if (sibling.name.toLowerCase() === newName.toLowerCase()) {
			isNewNameExist = true
			continue
		}

		const number = dupNameRegex.exec(sibling.name)?.groups?.number
		if (number !== undefined) lastNumber = Math.max(lastNumber, Number(number))
	}

	if (!isNewNameExist && !settings.dupNumberAlways) return newName
	const newNumber = lastNumber + 1
	return settings.dupNumberAtStart
		? `${newNumber}${delimiter}${stem}${suffix}`
		: `${stem}${delimiter}${newNumber}${suffix}`
}

function getFirstHeading(headings?: HeadingCache[]) {
	if (headings && headings.length > 0) {
		for (const heading of headings) {
			if (heading.level === 1) {
				return heading.heading
			}
		}
	}
	return ''
}

export function matchBatchName(file: TFile, namePattern: RegExp, extensionPattern: RegExp, replacement: string): string | null {
	if (!extensionPattern.test(file.extension)) return null
	const stem = file.basename
	namePattern.lastIndex = 0
	if (!namePattern.test(stem)) return null

	namePattern.lastIndex = 0
	return normalizeFilenameStem(replacement ? stem.replace(namePattern, replacement) : stem)
}
