import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { getLinkpath } from 'obsidian'
import type { App, CachedMetadata, Editor, MarkdownView, PluginManifest, TFile } from 'obsidian'

import PasteRenamePlugin, { DEFAULT_SETTINGS } from '../src/main'
import { ImageBatchRenameModal } from '../src/batch'
import { cacheEmbedOccurrences } from '../src/batch-occurrences'
import { isImageExtension } from '../src/attachment-types'
import { findReferenceOccurrences } from '../src/embeds'
import { renderFigure } from '../src/figure'
import { noticeMessages, TFile as MockTFile } from './mocks/obsidian'

function createFile(filePath: string): TFile {
	return new MockTFile(filePath) as unknown as TFile
}

function exactSnapshot(files: readonly TFile[]) {
	const content = files.map(file => `![[${file.path}]]`).join('\n')
	const embeds = cacheEmbedOccurrences(content, files.map((file, line) => {
		const original = `![[${file.path}]]`
		const offset = content.indexOf(original)
		return {
			link: file.path,
			original,
			position: {
				start: { line, col: 0, offset },
				end: { line, col: original.length, offset: offset + original.length },
			},
		}
	}))
	return { content, embeds, references: embeds }
}

function createHarness(paths: readonly string[]) {
	const sourceFile = createFile('notes/source.md')
	const files = paths.map(createFile)
	const filesByPath = new Map([sourceFile, ...files].map(file => [file.path, file]))
	const renameFile = vi.fn(async (file: TFile, newPath: string) => {
		filesByPath.delete(file.path)
		;(file as unknown as MockTFile).setPath(newPath)
		filesByPath.set(file.path, file)
	})
	const app = {
		fileManager: {
			generateMarkdownLink: (file: TFile) => `![[${file.path}]]`,
			renameFile,
		},
		metadataCache: {
			fileToLinktext: (file: TFile) => file.path,
			getFileCache: (): null => null,
			getFirstLinkpathDest: (link: string) => filesByPath.get(link) ?? null,
		},
		vault: {
			adapter: { list: vi.fn(async () => ({ files: [], folders: [] })) },
			readBinary: async () => new ArrayBuffer(0),
			getAbstractFileByPath: (filePath: string) => filesByPath.get(filePath) ?? null,
		},
		workspace: { getActiveViewOfType: (): null => null },
	} as unknown as App
	const manifest = {
		id: 'paste-rename',
		name: 'Paste Rename',
		version: '2.0.0',
		minAppVersion: '1.0.0',
		description: '',
		author: '',
		dir: '.obsidian/plugins/paste-rename',
	} as PluginManifest
	const plugin = new PasteRenamePlugin(app, manifest)
	plugin.settings = { ...DEFAULT_SETTINGS, disableRenameNotice: false }
	const editor = {} as Editor
	const view = { file: sourceFile, editor, data: '' } as MarkdownView
	const editorSession = { filePath: sourceFile.path, editor, view, baselineContent: '' }
	return { editorSession, files, plugin, renameFile, sourceFile }
}

function request(file: TFile, sourceFile: TFile) {
	return {
		file,
		sourceFile,
		autoRename: true,
	}
}

interface LiveHarnessOptions {
	sourcePath: string
	filePath: string
	generatedLink: string
	content?: string
	imageOutput?: 'html' | 'markdown'
	metadataResolve?: (link: string, filesByPath: Map<string, TFile>) => TFile | null
}

function createLiveHarness(options: LiveHarnessOptions) {
	const sourceFile = createFile(options.sourcePath)
	const file = createFile(options.filePath)
	const content = options.content ?? options.generatedLink
	let editorContent = content
	let diskContent = content
	const editor = {
		getValue: () => editorContent,
		offsetToPos: (offset: number) => {
			const lines = editorContent.slice(0, offset).split(/\r?\n/)
			return { line: lines.length - 1, ch: lines[lines.length - 1].length }
		},
		getCursor: () => ({ line: 0, ch: 0 }),
		lineCount: () => editorContent.split(/\r?\n/).length,
		getLine: (line: number) => editorContent.split(/\r?\n/)[line] ?? '',
		transaction: ({ changes }: { changes: Array<{ from: { line: number; ch: number }; to: { line: number; ch: number }; text: string }> }) => {
			const change = changes[0]
			const lines = editorContent.split('\n')
			const offset = (position: { line: number; ch: number }) => lines.slice(0, position.line).reduce((total, line) => total + line.length + 1, 0) + position.ch
			const start = offset(change.from)
			const end = offset(change.to)
			editorContent = `${editorContent.slice(0, start)}${change.text}${editorContent.slice(end)}`
		},
	} as unknown as Editor
	const view = { file: sourceFile, editor, data: content, getMode: () => 'source', save: async () => { diskContent = editorContent } } as MarkdownView
	const filesByPath = new Map([[sourceFile.path, sourceFile], [file.path, file]])
	const resolveMetadata = options.metadataResolve ?? ((link: string, availableFiles: Map<string, TFile>) => availableFiles.get(link) ?? null)
	const app = {
		fileManager: {
			generateMarkdownLink: () => options.generatedLink,
			renameFile: vi.fn(async (target: TFile, newPath: string) => {
				filesByPath.delete(target.path)
				;(target as unknown as MockTFile).setPath(newPath)
				filesByPath.set(target.path, target)
			}),
		},
		metadataCache: {
			getFirstLinkpathDest: (link: string) => resolveMetadata(link, filesByPath),
			fileToLinktext: (target: TFile) => target.path,
			getFileCache: (): null => null,
		},
		vault: {
			adapter: { list: vi.fn(async () => ({ files: [], folders: [] })) },
			readBinary: async () => new ArrayBuffer(0),
			getAbstractFileByPath: (path: string) => filesByPath.get(path) ?? null,
			read: vi.fn(async () => diskContent),
			process: vi.fn(async (_target: TFile, transform: (value: string) => string) => {
				diskContent = transform(diskContent)
				editorContent = diskContent
				return diskContent
			}),
		},
		workspace: { getActiveViewOfType: () => view, getLeavesOfType: () => [{ view }] },
	} as unknown as App
	const manifest = {
		id: 'paste-rename', name: 'Paste Rename', version: '2.0.0', minAppVersion: '1.0.0',
		description: '', author: '', dir: '.obsidian/plugins/paste-rename',
	} as PluginManifest
	const plugin = new PasteRenamePlugin(app, manifest)
	plugin.settings = { ...DEFAULT_SETTINGS, disableRenameNotice: true, imageOutput: options.imageOutput ?? 'html' }
	const editorSession = { filePath: sourceFile.path, editor, view, baselineContent: content }
	return { app, diskContent: () => diskContent, editor, editorSession, file, plugin, sourceFile }
}

interface BurstProductionHarnessOptions {
	sourcePath?: string
	filePaths: readonly string[]
	content: string
	diskContent?: string
	baselineContent?: string
	imageOutput?: 'html' | 'markdown'
	linkForPath?: (path: string) => string
	recordMetadataOnProcess?: boolean
	metadataSeedContent?: string
	manualBatch?: boolean
	deferModify?: boolean
	mode?: ReturnType<MarkdownView['getMode']>
}

function cachedMetadataFor(value: string) {
	const references = findReferenceOccurrences(value).map(reference => {
		const line = value.slice(0, reference.start).split('\n').length - 1
		const lineStart = value.lastIndexOf('\n', reference.start - 1) + 1
		return {
			link: reference.path,
			original: value.slice(reference.start, reference.end),
			position: {
				start: { line, col: reference.start - lineStart, offset: reference.start },
				end: { line, col: reference.end - lineStart, offset: reference.end },
			},
			image: reference.image,
		}
	})
	return { cache: { embeds: references.filter(reference => reference.image), links: references.filter(reference => !reference.image) } }
}

function createBurstProductionHarness(options: BurstProductionHarnessOptions) {
	const sourcePath = options.sourcePath ?? 'notes/source.md'
	const sourceFile = createFile(sourcePath)
	const files = options.filePaths.map(createFile)
	const filesByPath = new Map([sourceFile, ...files].map(file => [file.path, file]))
	const linkForPath = options.linkForPath ?? ((path: string) => path)
	const editorInitialContent = options.content
	let editorContent = editorInitialContent
	let diskContent = options.diskContent ?? editorInitialContent
	let plugin: PasteRenamePlugin | null = null
	const recordMetadataOnProcess = options.recordMetadataOnProcess ?? true
	const metadataResolve = (link: string): TFile | null => {
		for (const file of files) if (linkForPath(file.path) === link) return file
		return filesByPath.get(link) ?? null
	}
	const recordMetadata = (value: string) => {
		if (!plugin) return
		plugin.metadataLedger.record(sourcePath, value, cachedMetadataFor(value).cache as never)
	}
	const editor = {
		getValue: () => editorContent,
		offsetToPos: (offset: number) => {
			const lines = editorContent.slice(0, offset).split(/\r?\n/)
			return { line: lines.length - 1, ch: lines[lines.length - 1].length }
		},
		getCursor: () => ({ line: 0, ch: 0 }),
		lineCount: () => editorContent.split(/\r?\n/).length,
		getLine: (line: number) => editorContent.split(/\r?\n/)[line] ?? '',
		transaction: ({ changes }: { changes: Array<{ from: { line: number; ch: number }; to: { line: number; ch: number }; text: string }> }) => {
			const change = changes[0]
			const lines = editorContent.split(/\r?\n/)
			const offset = (position: { line: number; ch: number }) => lines.slice(0, position.line).reduce((total, line) => total + line.length + 1, 0) + position.ch
			const start = offset(change.from)
			const end = offset(change.to)
			editorContent = `${editorContent.slice(0, start)}${change.text}${editorContent.slice(end)}`
		},
	} as unknown as Editor
	const baselineContent = options.baselineContent ?? editorInitialContent
	const view = {
		file: sourceFile, editor, data: baselineContent,
		getMode: () => options.mode ?? 'source',
		save: vi.fn(async () => { diskContent = editorContent }),
	} as unknown as MarkdownView
	const modify = () => {
		if (recordMetadataOnProcess) recordMetadata(diskContent)
		if (options.manualBatch || options.mode === 'preview') return
		const refreshEditor = () => { editorContent = diskContent }
		if (options.deferModify) setTimeout(refreshEditor, 7)
		else refreshEditor()
	}
	const renameFile = vi.fn(async (target: TFile, newPath: string) => {
		const references = options.manualBatch ? [] : findReferenceOccurrences(diskContent)
			.filter(reference => metadataResolve(getLinkpath(reference.path)) === target)
		filesByPath.delete(target.path)
		;(target as unknown as MockTFile).setPath(newPath)
		filesByPath.set(target.path, target)
		if (!references.length) return
		for (const { destinationStart, destinationEnd } of references.reverse()) {
			diskContent = diskContent.slice(0, destinationStart) + linkForPath(newPath)
				+ diskContent.slice(destinationStart + getLinkpath(diskContent.slice(destinationStart, destinationEnd)).length)
		}
		modify()
	})
	const app = {
		fileManager: {
			generateMarkdownLink: (file: TFile) => `![[${linkForPath(file.path)}]]`,
			renameFile,
		},
		metadataCache: {
			fileToLinktext: (file: TFile) => linkForPath(file.path),
			getFileCache: (): null => null,
			getFirstLinkpathDest: (link: string) => metadataResolve(link),
		},
		vault: {
			adapter: { list: vi.fn(async () => ({ files: [], folders: [] })) },
			readBinary: async () => new ArrayBuffer(0),
			getAbstractFileByPath: (filePath: string) => filesByPath.get(filePath) ?? null,
			read: vi.fn(async () => diskContent),
			process: vi.fn(async (_target: TFile, transform: (value: string) => string) => {
				diskContent = transform(diskContent)
				modify()
				return diskContent
			}),
		},
		workspace: { getActiveViewOfType: () => view, getLeavesOfType: () => [{ view }] },
	} as unknown as App
	const manifest = {
		id: 'paste-rename', name: 'Paste Rename', version: '2.0.0', minAppVersion: '1.0.0',
		description: '', author: '', dir: '.obsidian/plugins/paste-rename',
	} as PluginManifest
	plugin = new PasteRenamePlugin(app, manifest)
	plugin.settings = { ...DEFAULT_SETTINGS, disableRenameNotice: true, imageOutput: options.imageOutput ?? 'html' }
	const editorSession = { filePath: sourceFile.path, editor, view, baselineContent }
	const seedContent = options.metadataSeedContent ?? editorInitialContent
	recordMetadata(seedContent)
	return {
		app,
		cacheForContent: (value: string) => cachedMetadataFor(value),
		diskContent: () => diskContent,
		editor,
		editorSession,
		files,
		plugin,
		renameFile,
		sourceFile,
	}
}

async function registerDownloadEvents(harness: ReturnType<typeof createBurstProductionHarness>, markdownFocused = true) {
	const { app, plugin, editorSession, sourceFile } = harness
	const otherView = createBurstProductionHarness({ sourcePath: 'notes/other.md', filePaths: [], content: '' }).editorSession.view
	let activeView: typeof editorSession.view | null = markdownFocused ? editorSession.view : null
	const events = new Map<string, (...args: never[]) => void>()
	const on = (name: string, callback: (...args: never[]) => void) => { events.set(name, callback) }
	Object.assign(app.vault, { on })
	Object.assign(app.metadataCache, { on })
	Object.assign(app.workspace, {
		on,
		getActiveViewOfType: () => activeView,
		getLeavesOfType: () => [{ view: editorSession.view }, { view: otherView }],
	})
	Object.assign(plugin, {
		registerEvent: (): void => undefined,
		addCommand: (): void => undefined,
		addRibbonIcon: (): void => undefined,
		addSettingTab: (): void => undefined,
	})
	vi.spyOn(plugin, 'loadSettings').mockResolvedValue()
	vi.spyOn(plugin, 'loadAttachmentTypes').mockResolvedValue()
	await plugin.onload()
	return {
		focusOtherNote: () => {
			activeView = otherView
		},
		focusNonMarkdown: () => {
			activeView = null
		},
		create: (file: TFile) => events.get('create')?.(file as never),
		layoutChange: () => events.get('layout-change')?.(),
		editorChange: () => events.get('editor-change')?.(editorSession.editor as never, editorSession.view as never),
		index: (content: string, cache: CachedMetadata = cachedMetadataFor(content).cache) => events.get('changed')?.(
			sourceFile as never, content as never, cache as never,
		),
	}
}

it.each([
	{
		filePath: 'assets/cover.png',
		content: '---\ncover: "[[assets/cover.png]]"\n---',
		cache: { frontmatterLinks: [{ key: 'cover', link: 'assets/cover.png', original: '[[assets/cover.png]]' }] },
		expected: '---\ncover: "[[assets/renamed.png]]"\n---',
	},
	{
		filePath: 'assets/report.pdf',
		content: '![[assets/report.pdf#page=3]]',
		cache: undefined,
		expected: '![[assets/renamed.pdf#page=3]]',
	},
])('wakes and renames $filePath while preserving the reference', async ({ filePath, content, cache, expected }) => {
	const harness = createBurstProductionHarness({
		filePaths: [filePath], content: '', recordMetadataOnProcess: false,
	})
	const { app, files: [file], plugin, sourceFile } = harness
	const events = await registerDownloadEvents(harness)
	plugin.settings.handleAllAttachments = true
	plugin.settings.autoRename = true
	vi.spyOn(plugin, 'generateNewName').mockReturnValue({ stem: 'renamed', isMeaningful: true })

	events.create(file)
	await app.vault.process(sourceFile, () => content)
	events.index(content, cache)

	await vi.waitFor(() => expect(harness.diskContent()).toBe(expected))
	expect(file.basename).toBe('renamed')
})

it('leaves an attachment linked only by a reference-style definition alone, because the native rename would not update it', async () => {
	const harness = createBurstProductionHarness({ filePaths: ['assets/manual.pdf'], content: '', recordMetadataOnProcess: false })
	const { app, files: [file], plugin, sourceFile } = harness
	const events = await registerDownloadEvents(harness)
	plugin.settings.handleAllAttachments = true
	plugin.settings.autoRename = true
	vi.spyOn(plugin, 'generateNewName').mockReturnValue({ stem: 'renamed', isMeaningful: true })
	const content = '[Manual][doc]\n\n[doc]: assets/manual.pdf'
	const position = { start: { line: 2, col: 0, offset: 15 }, end: { line: 2, col: 24, offset: 39 } }

	events.create(file)
	await app.vault.process(sourceFile, () => content)
	events.index(content, { referenceLinks: [{ id: 'doc', link: 'assets/manual.pdf', position }] })
	await new Promise<void>(resolve => setImmediate(resolve))

	expect(file.path).toBe('assets/manual.pdf')
	expect(harness.diskContent()).toBe(content)
})

it('renames every property-only download when the note is not reindexed between renames', async () => {
	const filePaths = ['assets/cover.png', 'assets/banner.png']
	const harness = createBurstProductionHarness({ filePaths, content: '', recordMetadataOnProcess: false })
	const { app, files, plugin, sourceFile } = harness
	const events = await registerDownloadEvents(harness)
	plugin.settings.autoRename = true
	vi.spyOn(plugin, 'generateNewName').mockReturnValue({ stem: 'renamed', isMeaningful: true })
	vi.mocked(app.vault.adapter.list).mockImplementation(async () => ({ files: files.map(file => file.path), folders: [] }))
	const content = '---\ncover: "[[assets/cover.png]]"\nbanner: "[[assets/banner.png]]"\n---'
	const frontmatterLinks = [
		{ key: 'cover', link: filePaths[0], original: `[[${filePaths[0]}]]` },
		{ key: 'banner', link: filePaths[1], original: `[[${filePaths[1]}]]` },
	]

	for (const file of files) events.create(file)
	await app.vault.process(sourceFile, () => content)
	events.index(content, { frontmatterLinks } as CachedMetadata)

	await vi.waitFor(() => expect(files.map(file => file.path)).toEqual(['assets/renamed.png', 'assets/renamed-1.png']))
	expect(harness.diskContent()).toBe('---\ncover: "[[assets/renamed.png]]"\nbanner: "[[assets/renamed-1.png]]"\n---')
})

it('wakes a paste from the Source pane when a Reading pane of the same note is listed first', async () => {
	const harness = createBurstProductionHarness({ filePaths: ['assets/pasted.png'], content: '' })
	const { app, editor, editorSession, files: [file], plugin, sourceFile } = harness
	const events = await registerDownloadEvents(harness)
	const readingView = { file: sourceFile, editor: { getValue: () => '' }, getMode: () => 'preview', save: vi.fn() }
	Object.assign(app.workspace, { getLeavesOfType: () => [{ view: readingView }, { view: editorSession.view }] })
	plugin.settings.autoRename = true
	vi.spyOn(plugin, 'generateNewName').mockReturnValue({ stem: 'renamed', isMeaningful: true })

	events.create(file)
	const start = { line: 0, ch: 0 }
	editor.transaction({ changes: [{ from: start, to: start, text: '![[assets/pasted.png]]' }] })
	events.editorChange()

	await vi.waitFor(() => expect(file.basename).toBe('renamed'))
	expect(readingView.save).not.toHaveBeenCalled()
})

it.each([
	{ timing: 'during download', linked: false, diskFirst: false, preview: false },
	{ timing: 'after rewrite', linked: false, diskFirst: true, preview: false },
	{ timing: 'automatic', linked: false, diskFirst: false, preview: false },
	{ timing: 'after rewrite', linked: true, diskFirst: true, preview: false },
	{ timing: 'after rewrite', linked: false, diskFirst: true, preview: true },
])('renames all eight downloads with $timing decisions (linked: $linked, preview: $preview)', async ({ timing, linked, diskFirst, preview }) => {
	vi.useFakeTimers()
	vi.stubGlobal('window', globalThis)
	try {
		const paths = Array.from({ length: 8 }, (_, i) => `assets/download-${i}.png`)
		const note = (embeds: string[]) => embeds.map((embed, i) => `Paragraph ${i + 1}.\n\n${embed}`).join('\n\n') + '\n\nClosing paragraph.\n'
		const image = (destination: string, i: number) => linked
			? `[![](${destination})](https://example.invalid/full/${paths[i]})`
			: `![](${destination})`
		const remote = note(paths.map((path, i) => image(`https://example.invalid/${path}`, i)))
		const local = note(paths.map(image))
		// Linked images must still be found after the first rename makes the index stale.
		const harness = createBurstProductionHarness({
			filePaths: paths, content: remote, deferModify: true, recordMetadataOnProcess: !linked,
			mode: preview ? 'preview' : 'source',
		})
		const { app, editor, files, plugin, sourceFile } = harness
		const events = await registerDownloadEvents(harness)
		plugin.settings.autoRename = timing === 'automatic'
		vi.spyOn(app.vault, 'readBinary').mockResolvedValue(new TextEncoder().encode('RIFF\0\0\0\0WEBP').buffer)
		vi.spyOn(plugin, 'generateNewName').mockImplementation((file, baseSource?: TFile) => {
			const stem = (baseSource ?? file).basename
			return { stem, newName: `${stem}.png`, isMeaningful: true }
		})
		vi.mocked(app.vault.adapter.list).mockImplementation(async () => ({ files: files.map(file => file.path), folders: [] }))
		let confirm: () => void
		const confirmation = new Promise<void>(resolve => { confirm = resolve })
		const dialogText: string[] = []
		vi.spyOn(plugin, 'openRenameModal').mockImplementation(async () => {
			dialogText.push(editor.getValue())
			await confirmation
			return { action: 'rename', applyToRemaining: false }
		})
		if (timing === 'during download') confirm()
		let elapsed = 0
		for (const [index, at] of [1000, 2400, 3200, 4100, 5300, 6300, 7400, 7800].entries()) {
			await vi.advanceTimersByTimeAsync(at - elapsed)
			files[index].stat.ctime = Date.now()
			if (index === 4) {
				events.focusNonMarkdown()
				events.layoutChange()
			}
			events.create(files[index])
			if (index === 4) events.focusOtherNote()
			elapsed = at
		}
		await vi.advanceTimersByTimeAsync(18)
		expect(dialogText).toHaveLength(0)
		expect(files.map(file => file.path)).toEqual(paths)
		if (!diskFirst) {
			editor.transaction({ changes: [{ from: { line: 0, ch: 0 }, to: editor.offsetToPos(remote.length), text: local }] })
		}
		await app.vault.process(sourceFile, () => local)
		events.index(local)
		await vi.advanceTimersByTimeAsync(0)
		if (diskFirst && !preview) {
			expect(harness.diskContent()).toBe(local)
			expect(editor.getValue()).toBe(remote)
			expect(dialogText).toHaveLength(0)
			await vi.advanceTimersByTimeAsync(7)
			expect(editor.getValue()).toBe(local)
			events.editorChange()
			await vi.advanceTimersByTimeAsync(0)
			expect(dialogText).toEqual([local])
		}
		confirm()
		await vi.runAllTimersAsync()
		const renamed = paths.map((_, i) => `assets/source${i ? `-${i}` : ''}.webp`)
		expect(files.map(file => file.path)).toEqual(renamed)
		const expected = note(renamed.map((path, i) =>
			renderFigure({ src: path, stem: i ? `source-${i}` : 'source', width: 80 }),
		))
		expect(harness.diskContent()).toBe(expected)
		expect(editor.getValue()).toBe(preview ? remote : expected)
		if (preview) expect(harness.editorSession.view.save).not.toHaveBeenCalled()
		expect(dialogText).toHaveLength(timing === 'automatic' ? 0 : 8)
		expect(dialogText.every(text => preview ? text === remote : !text.includes('![](https://'))).toBe(true)
		expect(noticeMessages).toEqual([])
	} finally {
		vi.useRealTimers()
		vi.unstubAllGlobals()
	}
})

it('leaves an unlinked attachment alone and drops a pending attachment when every note open at its creation closes', async () => {
	const paths = ['assets/unlinked.png', 'assets/closed.png']
	const harness = createBurstProductionHarness({ filePaths: paths, content: '' })
	const { app, editor, editorSession, files, plugin } = harness
	const events = await registerDownloadEvents(harness)
	vi.spyOn(plugin, 'generateNewName').mockReturnValue({ stem: 'Note', isMeaningful: true })
	plugin.settings.autoRename = true

	events.create(files[0])
	events.focusNonMarkdown()
	events.create(files[1])
	await new Promise<void>(resolve => setImmediate(resolve))
	expect(files.map(file => file.path)).toEqual(paths)

	const sourceLeaves = [{ view: editorSession.view }]
	const noLeaves: typeof sourceLeaves = []
	Object.assign(app.workspace, { getLeavesOfType: () => noLeaves })
	events.layoutChange()
	Object.assign(app.workspace, { getLeavesOfType: () => sourceLeaves })
	const local = `![](${paths[1]})`
	editor.transaction({ changes: [{ from: { line: 0, ch: 0 }, to: { line: 0, ch: 0 }, text: local }] })
	events.index(local)
	await new Promise<void>(resolve => setImmediate(resolve))

	expect(files.map(file => file.path)).toEqual(paths)
	expect(editor.getValue()).toBe(local)
	expect(noticeMessages).toEqual([])
})

it('keeps a pending download when another note focused at its creation closes', async () => {
	const harness = createBurstProductionHarness({ filePaths: ['assets/download.png'], content: '' })
	const { app, editor, editorSession, files: [file], plugin } = harness
	const events = await registerDownloadEvents(harness)
	plugin.settings.autoRename = true
	vi.spyOn(plugin, 'generateNewName').mockReturnValue({ stem: 'renamed', isMeaningful: true })

	events.focusOtherNote()
	events.create(file)
	Object.assign(app.workspace, { getLeavesOfType: () => [{ view: editorSession.view }] })
	events.layoutChange()
	const local = '![](assets/download.png)'
	editor.transaction({ changes: [{ from: { line: 0, ch: 0 }, to: { line: 0, ch: 0 }, text: local }] })
	events.index(local)

	await vi.waitFor(() => expect(file.path).toBe('assets/renamed.png'))
})

it('drops a pending file once each note open at its creation has closed, even if one reopens', async () => {
	const harness = createBurstProductionHarness({ filePaths: ['assets/download.png'], content: '' })
	const { app, editor, editorSession, files: [file], plugin } = harness
	const events = await registerDownloadEvents(harness)
	plugin.settings.autoRename = true
	vi.spyOn(plugin, 'generateNewName').mockReturnValue({ stem: 'renamed', isMeaningful: true })
	const [sourceLeaf, otherLeaf] = app.workspace.getLeavesOfType('markdown')
	const showLeaves = (...leaves: typeof sourceLeaf[]) => {
		Object.assign(app.workspace, { getLeavesOfType: () => leaves })
		events.layoutChange()
	}

	events.create(file)
	showLeaves(otherLeaf)
	showLeaves(sourceLeaf, otherLeaf)
	showLeaves(sourceLeaf)
	const local = '![](assets/download.png)'
	editor.transaction({ changes: [{ from: { line: 0, ch: 0 }, to: { line: 0, ch: 0 }, text: local }] })
	events.index(local)
	await new Promise<void>(resolve => setImmediate(resolve))

	expect(file.path).toBe('assets/download.png')
	expect(editorSession.view.save).not.toHaveBeenCalled()
})

it('ignores a deferred tab without a file when recording open notes', async () => {
	const harness = createBurstProductionHarness({ filePaths: ['assets/pasted.png'], content: '' })
	const { app, editor, editorSession, files: [file], plugin } = harness
	const events = await registerDownloadEvents(harness)
	const deferredLeaf = { view: {} }
	Object.assign(app.workspace, { getLeavesOfType: () => [deferredLeaf, { view: editorSession.view }] })
	plugin.settings.autoRename = true
	vi.spyOn(plugin, 'generateNewName').mockReturnValue({ stem: 'renamed', isMeaningful: true })

	events.create(file)
	editor.transaction({ changes: [{ from: { line: 0, ch: 0 }, to: { line: 0, ch: 0 }, text: '![[assets/pasted.png]]' }] })
	events.editorChange()

	await vi.waitFor(() => expect(file.path).toBe('assets/renamed.png'))
})

it('opens the rename dialog for an encoded paste before indexing', async () => {
	const initial = 'Opening paragraph.\n\n'
	const harness = createBurstProductionHarness({
		filePaths: ['assets/Pasted image 20261203010202.png'],
		content: initial,
	})
	const { editor, files: [file], plugin } = harness
	const events = await registerDownloadEvents(harness)
	vi.spyOn(plugin, 'generateNewName').mockReturnValue({ stem: 'Note', isMeaningful: false })
	const dialog = vi.spyOn(plugin, 'openRenameModal').mockResolvedValue({ action: 'cancel', applyToRemaining: false })

	events.create(file)
	await Promise.resolve()
	const end = { line: 2, ch: 0 }
	editor.transaction({ changes: [{ from: end, to: end, text: '![](assets/Pasted%20image%2020261203010202.png)' }] })
	expect(harness.diskContent()).toBe(initial)
	events.editorChange()
	await new Promise<void>(resolve => setImmediate(resolve))

	expect(dialog).toHaveBeenCalledTimes(1)
})

it('renames a live ordinary attachment link before indexing', async () => {
	const oldPath = 'assets/report.zip'
	const harness = createBurstProductionHarness({ filePaths: [oldPath], content: '' })
	const { editor, files: [file], plugin } = harness
	const events = await registerDownloadEvents(harness)
	vi.spyOn(plugin, 'generateNewName').mockReturnValue({ stem: 'source', isMeaningful: true })
	plugin.settings.autoRename = true
	const indent = `    [Report](${oldPath})`
	const start = { line: 0, ch: 0 }

	events.create(file)
	editor.transaction({ changes: [{ from: start, to: start, text: indent }] })
	events.editorChange()
	await new Promise<void>(resolve => setImmediate(resolve))
	expect(file.path).toBe(oldPath)

	editor.transaction({ changes: [{ from: start, to: { line: 0, ch: 4 }, text: '' }] })
	events.editorChange()
	await new Promise<void>(resolve => setImmediate(resolve))

	expect(file.path).toBe('assets/source.zip')
	expect(editor.getValue()).toBe('[Report](assets/source.zip)')
})

it.each([
	['extra label text', '[![](assets/photo.png) caption](https://example.invalid/full)'],
	['a multiline label', '[\n![](assets/photo.png)](https://example.invalid/full)'],
	['a multiline destination', '[![](assets/photo.png)](\nhttps://example.invalid/full)'],
	['indentation', ' [![](assets/photo.png)](https://example.invalid/full)'],
	['a table cell', 'Photo | Caption\n--- | ---\n[![](assets/photo.png)](https://example.invalid/full) | Sunset'],
])('keeps a linked image in Markdown when it has %s', async (_context, content) => {
	const filePath = 'assets/photo.png'
	const { diskContent, files: [file], plugin, sourceFile } = createBurstProductionHarness({ filePaths: [filePath], content })
	vi.spyOn(plugin, 'generateNewName').mockReturnValue({ stem: 'photo', isMeaningful: false })
	vi.spyOn(plugin, 'openRenameModal').mockResolvedValue({ action: 'rename', name: 'renamed', applyToRemaining: false })

	await plugin.processRenameBurst([{ ...request(file, sourceFile), autoRename: false }], 0)

	expect(file.path).toBe('assets/renamed.png')
	expect(diskContent()).toBe(content.replace(filePath, file.path))
})

it.each([
	['tilde fence', '~~~\n![[assets/photo.png]]\n~~~'],
	['frontmatter', '---\ntitle: "![[assets/photo.png]]"\n---'],
	['multiline comment', '<!--\n![[assets/photo.png]]\n-->'],
	['single-line comment', '<!-- ![[assets/photo.png]] -->'],
])('converts an embed after %s', async (_context, excluded) => {
	const filePath = 'assets/photo.png'
	const embed = `![[${filePath}]]`
	const content = [excluded, embed].join('\n\n')
	const { diskContent, files: [file], plugin, sourceFile } = createBurstProductionHarness({ filePaths: [filePath], content })
	vi.spyOn(plugin, 'generateNewName').mockReturnValue({ stem: 'photo', isMeaningful: false })
	vi.spyOn(plugin, 'openRenameModal').mockResolvedValue({ action: 'cancel', applyToRemaining: false })

	expect(plugin.createReferences(content, null).map(reference => reference.start)).toEqual([excluded.length + 2])
	await plugin.processRenameBurst([request(file, sourceFile)], 0)

	const figure = renderFigure({ src: filePath, stem: 'photo', width: plugin.settings.imageWidth })
	expect(diskContent()).toBe([excluded, figure].join('\n\n'))
})

it.each([
	['wiki', 'assets/photo.png', '![[assets/photo.png|unfinished caption\n\nKeep this paragraph.\n\n', '![[assets/photo.png]]'],
	['Markdown', 'photo.png', '![Draft\n\nKeep this paragraph.\n\n](photo.png)\n\n', '![](photo.png)'],
])('preserves multiline %s text when converting a single-line embed after cancel', async (_kind, filePath, prefix, embed) => {
	const content = prefix + embed
	const { diskContent, files: [file], plugin, sourceFile } = createBurstProductionHarness({ filePaths: [filePath], content })
	vi.spyOn(plugin, 'generateNewName').mockReturnValue({ stem: 'photo', isMeaningful: false })
	vi.spyOn(plugin, 'openRenameModal').mockResolvedValue({ action: 'cancel', applyToRemaining: false })

	await plugin.processRenameBurst([{ ...request(file, sourceFile), autoRename: false }], 0)

	expect(diskContent()).toBe(prefix + renderFigure({ src: filePath, stem: 'photo', width: 80 }))
})

it('finishes a pending rename when one of two source panes closes during the binary read', async () => {
	const oldPath = 'assets/photo.png'
	const { app, diskContent, editorSession, files: [file], plugin, sourceFile } = createBurstProductionHarness({
		filePaths: [oldPath], content: `![[${oldPath}]]`, imageOutput: 'markdown',
	})
	const otherView = { ...editorSession.view }
	let panes = [{ view: editorSession.view }, { view: otherView }]
	Object.assign(app.workspace, { getLeavesOfType: () => panes })
	vi.spyOn(app.vault, 'readBinary').mockImplementation(async () => {
		panes = [{ view: otherView }]
		return new ArrayBuffer(0)
	})
	vi.spyOn(plugin, 'generateNewName').mockReturnValue({ stem: 'photo', isMeaningful: false })
	vi.spyOn(plugin, 'openRenameModal').mockResolvedValue({ action: 'rename', name: 'renamed', applyToRemaining: false })

	await plugin.processRenameBurst([{ ...request(file, sourceFile), autoRename: false }], 0)

	expect(file.path).toBe('assets/renamed.png')
	expect(diskContent()).toBe('![[assets/renamed.png]]')
})

it('converts an escaped destination after cancelling rename with non-Markdown focus', async () => {
	const filePath = 'assets/photo(1).png'
	const harness = createBurstProductionHarness({ filePaths: [filePath], content: '' })
	const { editor, files: [file], plugin } = harness
	const events = await registerDownloadEvents(harness, false)
	vi.spyOn(plugin, 'generateNewName').mockReturnValue({ stem: 'photo', isMeaningful: false })
	vi.spyOn(plugin, 'openRenameModal').mockResolvedValue({ action: 'cancel', applyToRemaining: false })

	events.create(file)
	const start = { line: 0, ch: 0 }
	editor.transaction({ changes: [{ from: start, to: start, text: String.raw`![](assets/photo\(1\).png)` }] })
	events.editorChange()
	await new Promise<void>(resolve => setImmediate(resolve))

	expect(harness.diskContent()).toBe(renderFigure({ src: filePath, stem: file.basename, width: 80 }))
})

it('keeps escaped reserved characters of a downloaded file name when resolving a live link', async () => {
	const filePath = 'assets/https%3A%2F%2Fs3%2Fphoto.png'
	const harness = createBurstProductionHarness({ filePaths: [filePath], content: '' })
	const { editor, files: [file], plugin } = harness
	const events = await registerDownloadEvents(harness, false)
	vi.spyOn(plugin, 'generateNewName').mockReturnValue({ stem: 'photo', isMeaningful: false })
	vi.spyOn(plugin, 'openRenameModal').mockResolvedValue({ action: 'cancel', applyToRemaining: false })

	events.create(file)
	const start = { line: 0, ch: 0 }
	editor.transaction({ changes: [{ from: start, to: start, text: `![](${filePath})` }] })
	events.editorChange()
	await new Promise<void>(resolve => setImmediate(resolve))

	expect(harness.diskContent()).toBe(renderFigure({ src: filePath, stem: file.basename, width: 80 }))
})

it.each([
	['png', 'RIFF\x00\x00\x00\x00WEBP', 'webp'],
	['jpeg', 'RIFF\x00\x00\x00\x00WEBP', 'webp'],
	['jpg', '\xff\xd8\xff', 'jpg'],
])('renames a pasted .%s using the final extension before indexing', async (original, header, extension) => {
	const oldPath = `assets/pasted.${original}`
	const harness = createBurstProductionHarness({
		filePaths: [oldPath, `assets/Note.${extension}`, 'assets/Note-9.png'],
		content: '',
	})
	const { app, editor, files, plugin } = harness
	const events = await registerDownloadEvents(harness)
	const [file] = files
	const expectedPath = `assets/Note-1.${extension}`
	vi.mocked(app.vault.adapter.list).mockImplementation(async () => ({ files: files.map(file => file.path), folders: [] }))
	vi.spyOn(app.vault, 'readBinary').mockResolvedValue(Uint8Array.from(header, character => character.charCodeAt(0)).buffer)
	vi.spyOn(plugin, 'generateNewName').mockReturnValue({ stem: 'Note', isMeaningful: true })
	plugin.settings.autoRename = true

	events.create(file)
	editor.transaction({ changes: [{ from: { line: 0, ch: 0 }, to: { line: 0, ch: 0 }, text: `![](${oldPath})` }] })
	events.editorChange()
	await new Promise<void>(resolve => setImmediate(resolve))

	expect(file.path).toBe(expectedPath)
	const expected = renderFigure({ src: expectedPath, stem: 'Note-1', width: 80 })
	expect(harness.diskContent()).toBe(expected)
	expect(editor.getValue()).toBe(expected)
	expect(noticeMessages).toEqual([])
})

it('repairs a mismatched extension in the instant batch command', async () => {
	const oldPath = 'assets/old.jpeg'
	const content = `![[${oldPath}]]`
	const { app, diskContent, files: [file], plugin } = createBurstProductionHarness({ filePaths: [oldPath], content, manualBatch: true })
	vi.spyOn(app.vault, 'readBinary').mockResolvedValue(Uint8Array.from('RIFF\x00\x00\x00\x00WEBP', character => character.charCodeAt(0)).buffer)
	vi.spyOn(plugin, 'generateNewName').mockReturnValue({ stem: 'Note', isMeaningful: true })

	await plugin.batchRenameAllImages()

	expect(file.path).toBe('assets/Note.webp')
	expect(diskContent()).toBe('![[assets/Note.webp]]')
})

it.each([
	['', 'My_Photo'],
	['New Photo', 'New_Photo'],
])('previews and applies the corrected extension with Name replace %j', async (replacement, stem) => {
	const oldPath = 'assets/My Photo.png'
	const content = `![[${oldPath}]]`
	const { app, diskContent, files: [file], plugin } = createBurstProductionHarness({ filePaths: [oldPath], content, manualBatch: true })
	vi.spyOn(app.vault, 'readBinary').mockResolvedValue(Uint8Array.from('RIFF\x00\x00\x00\x00WEBP', character => character.charCodeAt(0)).buffer)
	plugin.openBatchRenameModal()
	const modal = plugin.modals[0] as ImageBatchRenameModal
	const rendered: string[] = []
	const table = {
		empty: () => { rendered.length = 0 },
		createEl: (_tag: string, options: { text?: string }) => {
			if (options.text) rendered.push(options.text)
			return table
		},
	}
	modal.invalidateBatchInput('namePattern', '^My Photo$')
	modal.invalidateBatchInput('nameReplace', replacement)
	await modal.matchImageNames(table as unknown as HTMLElement)
	expect(rendered).toContain(`${stem}.webp`)
	expect(rendered).toContain(`assets/${stem}.webp`)

	await modal.renameAll()

	expect(file.path).toBe(`assets/${stem}.webp`)
	expect(diskContent()).toBe(`![[assets/${stem}.webp]]`)
})

beforeEach(() => { noticeMessages.length = 0 })
afterEach(() => { vi.restoreAllMocks() })

describe('PasteRenamePlugin burst notification boundaries', () => {
	it('rolls back a manual batch preflight when the active editor changes during cache polling', async () => {
		const paths = ['assets/first.png', 'assets/second.png']
		const content = paths.map(path => `![[${path}]]`).join('\n')
		const originalDisk = 'note text before the burst'
		const { diskContent, editor, editorSession, plugin, sourceFile } = createBurstProductionHarness({
			filePaths: paths,
			content,
			diskContent: originalDisk,
			baselineContent: originalDisk,
			metadataSeedContent: originalDisk,
			manualBatch: true,
		})
		const exact = plugin.metadataLedger.exact.bind(plugin.metadataLedger)
		let changed = false
		vi.spyOn(plugin.metadataLedger, 'exact').mockImplementation((path, snapshot) => {
			const result = exact(path, snapshot)
			if (!changed) {
				changed = true
				editor.transaction({ changes: [{ from: { line: 1, ch: content.split('\n')[1].length }, to: { line: 1, ch: content.split('\n')[1].length }, text: ' user edit' }] })
			}
			return result
		})

		const prepared = await plugin.prepareBatchSourceExact(sourceFile, editorSession, 0)
		expect(prepared).toEqual({ snapshot: null, failure: 'cancelled' })

		expect(editor.getValue()).toContain('user edit')
		expect(diskContent()).toBe(originalDisk)
	})

	it('does not roll back a note snapshot that Obsidian autosaved before the exact preflight write', async () => {
		const paths = ['assets/first.png', 'assets/second.png']
		const content = paths.map(path => `![[${path}]]`).join('\n')
		const originalDisk = 'note text before autosave'
		const { app, diskContent, editorSession, plugin, sourceFile } = createBurstProductionHarness({
			filePaths: paths,
			content,
			diskContent: originalDisk,
			baselineContent: originalDisk,
			metadataSeedContent: originalDisk,
			manualBatch: true,
			recordMetadataOnProcess: false,
		})
		const vault = app.vault as unknown as { process: (file: TFile, transform: (value: string) => string) => Promise<string> }
		const originalProcess = vi.mocked(vault.process).getMockImplementation()!
		let autosaveBeforeWrite = true
		vi.spyOn(vault, 'process').mockImplementation(async (file, transform) => {
			if (autosaveBeforeWrite) {
				autosaveBeforeWrite = false
				await originalProcess(file, () => content)
			}
			return originalProcess(file, transform)
		})
		vi.stubGlobal('window', { setTimeout: (callback: () => void) => { callback(); return 0 } })
		let prepared
		try {
			prepared = await plugin.prepareBatchSourceExact(sourceFile, editorSession, 0)
		} finally {
			vi.unstubAllGlobals()
		}

		expect(prepared).toEqual({ snapshot: null, failure: 'synchronize' })
		expect(diskContent()).toBe(content)
	})

	it.each([
		['shortest Wikilink', 'notes/topic.md', '![[image.png]]', 'image.png'],
		['relative Markdown with encoded spaces', 'notes/deep/topic.md', '![image](../../assets/photo%20space.png)', '../../assets/photo space.png'],
		['angle-bracket Markdown with encoded spaces', 'notes/topic.md', '![image](<assets/photo%20space.png>)', 'assets/photo space.png'],
		['absolute Wikilink', 'notes/topic.md', '![[/assets/image.png]]', '/assets/image.png'],
	] as const)('converts a cancelled %s embed only at the top level', async (_label, sourcePath, generatedLink, destination) => {
		const filePath = `assets/${destination.split('/').pop()}`
		const excluded = [
			`- ${generatedLink}`, `> ${generatedLink}`, '',
			`    ${generatedLink}`, '', '```md', generatedLink, '```', '',
		].join('\n')
		const content = `${excluded}\n${generatedLink}`
		const { cacheForContent, diskContent, files: [file], plugin, sourceFile } = createBurstProductionHarness({
			sourcePath,
			filePaths: [filePath],
			content,
			linkForPath: () => destination,
		})
		const { cache } = cacheForContent(content)
		for (const embed of cache.embeds) embed.link = destination
		plugin.metadataLedger.record(sourcePath, content, cache as never)
		vi.spyOn(plugin, 'generateNewName').mockReturnValue({ stem: 'rename', isMeaningful: false })
		vi.spyOn(plugin, 'openRenameModal').mockResolvedValue({ action: 'cancel', applyToRemaining: false })

		await plugin.processRenameBurst([{ ...request(file, sourceFile), autoRename: false }], 0)

		expect(file.path).toBe(filePath)
		const figure = renderFigure({ src: filePath, stem: file.basename, width: plugin.settings.imageWidth })
		expect(diskContent()).toBe(`${excluded}\n${figure}`)
	})

	it.each([
		['Wikilink', '[[assets/linked.png]]'],
		['Markdown link', '[Image](assets/linked.png)'],
	] as const)('treats cancel as successful for an ordinary image %s', async (_label, ordinaryLink) => {
		const paths = ['assets/linked.png', 'assets/embedded.png']
		const content = `${ordinaryLink}\n![[${paths[1]}]]`
		const { editor, files, plugin, sourceFile } = createBurstProductionHarness({ filePaths: paths, content, imageOutput: 'html' })
		const metadata = plugin.metadataLedger.exact(sourceFile.path, content)
		if (metadata) {
			const link = {
				link: paths[0], original: ordinaryLink,
				position: {
					start: { line: 0, col: 0, offset: 0 },
					end: { line: 0, col: ordinaryLink.length, offset: ordinaryLink.length },
				},
			}
			plugin.metadataLedger.record(sourceFile.path, content, { ...metadata, links: [link] } as never)
		}
		vi.spyOn(plugin, 'generateNewName').mockReturnValue({ stem: 'rename', isMeaningful: false })
		vi.spyOn(plugin, 'openRenameModal').mockResolvedValue({ action: 'cancel', applyToRemaining: true })

		await plugin.processRenameBurst(files.map(file => ({ ...request(file, sourceFile), autoRename: false })), 0)

		expect(editor.getValue()).toContain(ordinaryLink)
		expect(editor.getValue().match(/<figure style="text-align: center;">/g)).toHaveLength(1)
		expect(noticeMessages).toEqual([])
	})

	it('revalidates and renames exact non-image cache.links attachments', async () => {
		const paths = ['assets/report.pdf', 'assets/second.png']
		const content = `[Report](${paths[0]})\n![[${paths[1]}]]`
		const { editor, files, plugin, sourceFile } = createBurstProductionHarness({ filePaths: paths, content, imageOutput: 'markdown' })
		const metadata = plugin.metadataLedger.exact(sourceFile.path, content)
		if (metadata) {
			const link = { link: paths[0], original: `[Report](${paths[0]})`, position: { start: { line: 0, col: 0, offset: 0 }, end: { line: 0, col: `[Report](${paths[0]})`.length, offset: `[Report](${paths[0]})`.length } } }
			plugin.metadataLedger.record(sourceFile.path, content, { ...metadata, links: [link] } as never)
		}
		vi.spyOn(plugin, 'generateNewName').mockReturnValue({ stem: 'rename', isMeaningful: false })
		vi.spyOn(plugin, 'openRenameModal').mockResolvedValue({ action: 'rename', name: 'report-renamed', applyToRemaining: false })

		await plugin.processRenameBurst(files.map(file => ({ ...request(file, sourceFile), autoRename: false })), 0)

		expect(files[0].path).toBe('assets/report-renamed.pdf')
		expect(editor.getValue()).toContain('[Report](assets/report-renamed.pdf)')
	})

	it('retargets an exact image link without converting it to a figure', async () => {
		const oldPath = 'assets/linked.png'
		const content = `[Image](${oldPath})`
		const { editor, files: [file], plugin, sourceFile } = createBurstProductionHarness({
			filePaths: [oldPath], content, imageOutput: 'html',
		})
		const metadata = plugin.metadataLedger.exact(sourceFile.path, content)
		if (metadata) {
			const link = {
				link: oldPath,
				original: content,
				position: { start: { line: 0, col: 0, offset: 0 }, end: { line: 0, col: content.length, offset: content.length } },
			}
			plugin.metadataLedger.record(sourceFile.path, content, { ...metadata, links: [link] } as never)
		}

		vi.spyOn(plugin, 'generateNewName').mockReturnValue({ stem: 'renamed', isMeaningful: true })
		await plugin.processRenameBurst([request(file, sourceFile)], 0)

		expect(file.path).toBe('assets/renamed.png')
		expect(editor.getValue()).toBe('[Image](assets/renamed.png)')
	})

	it('renames every exact task in order when one modal choice applies to all remaining files', async () => {
		const paths = ['assets/first.png', 'assets/second.png', 'assets/third.png']
		const content = paths.map(path => `![[${path}]]`).join('\n')
		const { editor, files, plugin, sourceFile } = createBurstProductionHarness({ filePaths: paths, content, imageOutput: 'markdown' })
		const proposals = files.map(file => `${file.basename}-default`)
		vi.spyOn(plugin, 'generateNewName').mockImplementation(() => ({
			stem: proposals.shift()!,
			isMeaningful: false,
		}))
		const modal = vi.spyOn(plugin, 'openRenameModal').mockResolvedValue({
			action: 'rename', name: 'first-confirmed', applyToRemaining: true,
		})

		await plugin.processRenameBurst(files.map(file => ({ ...request(file, sourceFile), autoRename: false })), 0)

		expect(modal).toHaveBeenCalledOnce()
		expect(files.map(file => file.path)).toEqual([
			'assets/first-confirmed.png',
			'assets/second-default.png',
			'assets/third-default.png',
		])
		const expectedContent = '![[assets/first-confirmed.png]]\n![[assets/second-default.png]]\n![[assets/third-default.png]]'
		expect(editor.getValue()).toBe(expectedContent)
		expect(noticeMessages).toEqual([])
	})

	it('converts every exact renamed image into a canonical figure in HTML output', async () => {
		const paths = ['assets/first.png', 'assets/second.png', 'assets/third.png']
		const content = paths.map(path => `![[${path}]]`).join('\n')
		const { editor, files, plugin, sourceFile } = createBurstProductionHarness({ filePaths: paths, content, imageOutput: 'html' })
		const proposals = files.map(file => `${file.basename}-default`)
		vi.spyOn(plugin, 'generateNewName').mockImplementation(() => ({
			stem: proposals.shift()!,
			isMeaningful: false,
		}))
		vi.spyOn(plugin, 'openRenameModal').mockResolvedValue({
			action: 'rename', name: 'first-confirmed', applyToRemaining: true,
		})

		await plugin.processRenameBurst(files.map(file => ({ ...request(file, sourceFile), autoRename: false })), 0)

		const expectedPaths = ['assets/first-confirmed.png', 'assets/second-default.png', 'assets/third-default.png']
		const expectedContent = expectedPaths.map(path => renderFigure({
			src: path,
			stem: path.slice(path.lastIndexOf('/') + 1, path.lastIndexOf('.')),
			width: plugin.settings.imageWidth,
		})).join('\n\n')
		expect(editor.getValue()).toBe(expectedContent)
	})

	it('restores editor and disk when a live exact rename commit rejects after transforming', async () => {
		const oldPath = 'assets/old.png'
		const content = `![[${oldPath}]]`
		const { app, diskContent, editor, editorSession, files: [file], plugin, sourceFile } = createBurstProductionHarness({
			filePaths: [oldPath], content, imageOutput: 'html', manualBatch: true,
		})
		const vault = app.vault as unknown as { process: (file: TFile, transform: (value: string) => string) => Promise<string> }
		const originalProcess = vi.mocked(vault.process).getMockImplementation()!
		let rejectNext = true
		vi.spyOn(vault, 'process').mockImplementation(async (target, transform) => {
			const result = await originalProcess(target, transform)
			if (rejectNext && result.includes('assets/new.png')) {
				rejectNext = false
				throw new Error('rejected after transforming the exact rename')
			}
			return result
		})

		const outcome = await plugin.renameBatchAttachmentOutcome(file, 'new', sourceFile, editorSession, 0)

		expect(outcome).toBe('renamed-but-unsynchronized')
		expect(file.path).toBe('assets/new.png')
		expect(editor.getValue()).toBe(content)
		expect(diskContent()).toBe(content)
	})

	it('rebases repeated exact occurrences while preserving container links in the live editor', async () => {
		const paths = ['assets/a.png', 'assets/b.png']
		const content = `![[${paths[0]}]]\n- ![[${paths[0]}]]\n![[${paths[1]}]]`
		const { editor, files, plugin, sourceFile } = createBurstProductionHarness({ filePaths: paths, content, imageOutput: 'html' })
		const proposals = files.map(file => `${file.basename}-default`)
		vi.spyOn(plugin, 'generateNewName').mockImplementation(() => ({
			stem: proposals.shift()!,
			isMeaningful: false,
		}))
		vi.spyOn(plugin, 'openRenameModal').mockResolvedValue({
			action: 'rename', name: 'a-much-longer-confirmed', applyToRemaining: true,
		})

		await plugin.processRenameBurst(files.map(file => ({ ...request(file, sourceFile), autoRename: false })), 0)

		const firstPath = 'assets/a-much-longer-confirmed.png'
		const secondPath = 'assets/b-default.png'
		const expectedContent = [
			renderFigure({ src: firstPath, stem: 'a-much-longer-confirmed', width: plugin.settings.imageWidth }),
			'',
			`- ![[${firstPath}]]`,
			renderFigure({ src: secondPath, stem: 'b-default', width: plugin.settings.imageWidth }),
		].join('\n')
		expect(editor.getValue()).toBe(expectedContent)
	})

	it('converts an encoded cached reference to a canonical figure in an actual burst', async () => {
		const rawPath = 'assets/raw%20 folder/Đọc image%.png'
		const encodedPath = rawPath.split('/').map(segment => encodeURIComponent(segment)).join('/')
		const secondPath = 'assets/second.png'
		const linkForPath = (path: string) => path.split('/').map(segment => encodeURIComponent(segment)).join('/')
		const content = `![[${encodedPath}]]\n![[${linkForPath(secondPath)}]]`
		const { editor, files, plugin, sourceFile } = createBurstProductionHarness({
			filePaths: [rawPath, secondPath],
			content,
			linkForPath,
			imageOutput: 'html',
		})
		vi.spyOn(plugin, 'generateNewName').mockReturnValue({ stem: 'rename', isMeaningful: false })
		vi.spyOn(plugin, 'openRenameModal').mockResolvedValue({ action: 'cancel', applyToRemaining: true })

		await plugin.processRenameBurst(files.map(file => ({ ...request(file, sourceFile), autoRename: false })), 0)

		expect(editor.getValue()).toContain(`<img src="${encodedPath}"`)
		expect(editor.getValue()).not.toContain('<img src="../')
		expect(editor.getValue()).toContain('raw%2520%20folder')
		expect(editor.getValue()).toContain('%C4%90%E1%BB%8Dc')
		expect(editor.getValue()).toContain('image%25.png')
	})

	it('processes GIF, SVG, PNG, and JPEG in one exact burst in task order', async () => {
		const paths = ['assets/animated.gif', 'assets/diagram.svg', 'assets/hero.png', 'assets/photo.jpeg']
		const content = paths.map(path => `![[${path}]]`).join('\n')
		const { editor, files, plugin, sourceFile } = createBurstProductionHarness({ filePaths: paths, content, imageOutput: 'html' })
		vi.spyOn(plugin, 'generateNewName').mockReturnValue({ stem: 'rename', isMeaningful: false })
		vi.spyOn(plugin, 'openRenameModal').mockResolvedValue({ action: 'cancel', applyToRemaining: true })

		await plugin.processRenameBurst(files.map(file => ({ ...request(file, sourceFile), autoRename: false })), 0)

		expect(files.map(file => file.extension)).toEqual(['gif', 'svg', 'png', 'jpeg'])
		expect(files.every(file => isImageExtension(file.extension, plugin.attachmentTypes))).toBe(true)
		expect(editor.getValue().match(/<figure style="text-align: center;">/g)).toHaveLength(paths.length)
	})

	it('uses canonical old and new paths for manual batch figure rename', async () => {
		const oldFigure = renderFigure({ src: 'assets/old.png', stem: 'old' })
		const { editor, editorSession, file, plugin, sourceFile } = createLiveHarness({
			sourcePath: 'notes/deep/source.md', filePath: 'assets/old.png', generatedLink: '![[assets/old.png]]', content: oldFigure,
		})
		vi.spyOn(plugin, 'prepareBatchSource').mockResolvedValue({ content: oldFigure, embeds: [], references: [] })
		vi.spyOn(plugin, 'waitForBatchEditorContent').mockResolvedValue({ ready: true })
		vi.spyOn(plugin, 'renameFile').mockImplementation(async target => {
			(target as unknown as MockTFile).setPath('assets/new.png')
			return true
		})

		const result = await plugin.renameBatchAttachmentOutcome(file, 'new', sourceFile, editorSession, 0)

		expect(result).toBe('success')
		expect(editor.getValue()).toContain('<img src="assets/new.png"')
		expect(editor.getValue()).not.toContain('<img src="../assets/new.png"')
	})

	it.each([
		['vault root PNG', 'note.md', 'image.png'],
		['fixed root folder PNG', 'notes/topic.md', 'assets/image.png'],
		['current-note folder SVG', 'notes/topic.md', 'notes/image.svg'],
		['current-note subfolder GIF', 'notes/topic.md', 'notes/current/image.gif'],
		['literal percent JPEG', 'notes/topic.md', 'assets/raw%20folder/photo%.jpeg'],
		['space PNG', 'notes/topic.md', 'assets/photo space.png'],
		['Unicode PNG', 'notes/topic.md', 'assets/Đọc image.png'],
	] as const)('renders the canonical raw TFile.path exactly once for %s', async (_label, sourcePath, filePath) => {
		const { editor, file, plugin, sourceFile } = createLiveHarness({
			sourcePath,
			filePath,
			generatedLink: `![[${filePath}]]`,
		})

		vi.spyOn(plugin, 'generateNewName').mockReturnValue({ stem: file.basename, isMeaningful: false })
		vi.spyOn(plugin, 'openRenameModal').mockResolvedValue({ action: 'cancel', applyToRemaining: false })
		await plugin.processRenameBurst([{ ...request(file, sourceFile), autoRename: false }], 0)
		const encodedPath = filePath.split('/').map(segment => encodeURIComponent(segment)).join('/')

		expect(editor.getValue()).toContain(`<img src="${encodedPath}"`)
	})

	it.each([
		['shortest Wikilink', 'notes/topic.md', '![[image.png]]'],
		['relative Markdown', 'notes/deep/topic.md', '![image](../../assets/image.png)'],
		['absolute Wikilink', 'notes/topic.md', '![[/assets/image.png]]'],
	] as const)('keeps generated %s destinations in container references', async (_label, sourcePath, generatedLink) => {
		const content = `- ${generatedLink}`
		const { editor, file, plugin, sourceFile } = createLiveHarness({
			sourcePath,
			filePath: 'assets/image.png',
			generatedLink,
			content,
		})

		vi.spyOn(plugin, 'generateNewName').mockReturnValue({ stem: file.basename, isMeaningful: false })
		vi.spyOn(plugin, 'openRenameModal').mockResolvedValue({ action: 'cancel', applyToRemaining: false })
		await plugin.processRenameBurst([{ ...request(file, sourceFile), autoRename: false }], 0)

		expect(editor.getValue()).toBe(content)
	})

	it('resolves generated figures through exact vault paths when metadata best match is a decoy', async () => {
		const decoy = createFile('notes/deep/assets/image.png')
		const content = renderFigure({ src: 'assets/image.png', stem: 'image' })
		const { editorSession, file, plugin, sourceFile } = createLiveHarness({
			sourcePath: 'notes/deep/source.md',
			filePath: 'assets/image.png',
			generatedLink: '![[assets/image.png]]',
			content,
			metadataResolve: () => decoy,
		})
		vi.spyOn(plugin, 'prepareBatchSource').mockResolvedValue({ content, embeds: [], references: [] })
		const groups = await plugin.scanBatchAttachments(sourceFile, editorSession, 0)
		expect(groups?.map(group => group.file.path)).toEqual(['assets/image.png'])

		const outcome = await plugin.renameBatchAttachmentOutcome(file, 'image', sourceFile, editorSession, 0)

		expect(outcome).toBe('success')
	})

	it('keeps manual batch rename notices enabled through the structured outcome', async () => {
		const { editorSession, files: [file], plugin, sourceFile } = createHarness(['assets/manual.png'])
		vi.spyOn(plugin, 'prepareBatchSource').mockResolvedValue(exactSnapshot([file]))

		expect(await plugin.renameBatchAttachment(file, '', sourceFile, editorSession)).toBe(false)

		expect(noticeMessages).toEqual(['Failed to rename attachment: new name is empty'])
	})
})
