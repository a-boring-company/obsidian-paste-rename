import type { App, TFile } from 'obsidian'
import type { PluginSettings } from './main'
import { normalizeFilenameStem } from './filename'
import { frontmatterText, renderTemplate } from './template'
import { escapeRegExp } from './utils'

export function generateNewName(app: App, settings: PluginSettings, activeFile: TFile) {
	const fileCache = app.metadataCache.getFileCache(activeFile)
	const frontmatter = fileCache?.frontmatter

	const stem = normalizeFilenameStem(renderTemplate(
		settings.imageNamePattern,
		{
			imageNameKey: frontmatterText(frontmatter?.imageNameKey),
			fileName: activeFile.basename,
			dirName: activeFile.parent?.name ?? '',
			firstHeading: fileCache?.headings?.find(heading => heading.level === 1)?.heading ?? '',
		},
		frontmatter))

	return {
		stem,
		isMeaningful: stem !== '',
	}
}

// A numbered name must survive file name cleaning, so the delimiter is one of the characters it keeps.
export function duplicateDelimiter(value: unknown): string {
	const delimiter = typeof value === 'string' ? value.trim() : ''
	return delimiter === '_' || delimiter === '.' ? delimiter : '-'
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

	// A file already named in this series keeps its name, so a repeated batch run changes nothing.
	if (file.name === newName || (!isNewNameExist && !settings.dupNumberAlways)) return newName
	if (dupNameRegex.test(file.name)) return file.name
	const newNumber = lastNumber + 1
	return settings.dupNumberAtStart
		? `${newNumber}${delimiter}${stem}${suffix}`
		: `${stem}${delimiter}${newNumber}${suffix}`
}

export function matchBatchName(file: TFile, namePattern: RegExp, extensionPattern: RegExp, replacement: string): string | null {
	if (!extensionPattern.test(file.extension)) return null
	const stem = file.basename
	namePattern.lastIndex = 0
	if (!namePattern.test(stem)) return null

	namePattern.lastIndex = 0
	return normalizeFilenameStem(replacement ? stem.replace(namePattern, replacement) : stem)
}
