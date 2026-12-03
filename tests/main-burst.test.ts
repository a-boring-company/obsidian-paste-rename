import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { getLinkpath } from 'obsidian'
import type { App, ButtonComponent, CachedMetadata, Editor, MarkdownView, PluginManifest, TFile } from 'obsidian'

import PasteRenamePlugin, { DEFAULT_SETTINGS } from '../src/main'
import type { ModalChoice } from '../src/rename-modal'
import { ImageBatchRenameModal } from '../src/batch'
import { DEFAULT_ATTACHMENT_TYPE_CONFIG } from '../src/attachment-types'
import { renderFigure } from '../src/figure'
import { MarkdownView as MockMarkdownView, noticeMessages, TFile as MockTFile, TAbstractFile as MockTAbstractFile } from './mocks/obsidian'

function createFile(filePath: string): TFile {
	return new MockTFile(filePath) as unknown as TFile
}

let dialogDecision: (modal: { hasRemaining: boolean }) => ModalChoice | Promise<ModalChoice>

function chooseRename(choice: ModalChoice) {
	dialogDecision = () => choice
}

vi.mock('../src/rename-modal', async importOriginal => {
	const original = await importOriginal<typeof import('../src/rename-modal')>()
	return {
		...original,
		ImageRenameModal: class extends original.ImageRenameModal {
			open() {
				void Promise.resolve(dialogDecision(this)).then(choice => {
					this.finish(choice)
					this.onCloseExtra()
				})
			}
		},
	}
})

interface BurstProductionHarnessOptions {
	sourcePath?: string
	filePaths: readonly string[]
	content: string
	diskContent?: string
	imageOutput?: 'html' | 'markdown'
	linkForPath?: (path: string) => string
	deferModify?: boolean
	metadataResolve?: (link: string) => TFile | null
	mode?: ReturnType<MarkdownView['getMode']>
	manualIndex?: boolean
	deferRenameIndex?: boolean
}

function positionIn(text: string, start: number, end: number) {
	const location = (offset: number) => ({
		offset, line: text.slice(0, offset).split('\n').length - 1,
		col: offset - text.slice(0, offset).lastIndexOf('\n') - 1,
	})
	return { start: location(start), end: location(end) }
}

// The default cache covers the simple notes in this harness. Supply explicit
// index entries for tests whose outcome depends on Obsidian's parsing.
function cachedMetadataFor(text: string): { cache: CachedMetadata } {
	const embeds: NonNullable<CachedMetadata['embeds']> = []
	const frontmatterLinks: NonNullable<CachedMetadata['frontmatterLinks']> = []
	const links: NonNullable<CachedMetadata['links']> = []
	const sections: NonNullable<CachedMetadata['sections']> = []
	const blocks = /<!--[^]*?-->|<figure [^]*?<\/figure>|^(?: {0,3}```| {0,3}~~~)[^]*?^(?: {0,3}```| {0,3}~~~)[^\n]*|^---\r?\n[^]*?^---$|^>[^\n]*(?:\n>[^\n]*)*|[^\n]+/gm
	for (const block of text.matchAll(blocks)) {
		const value = block[0]
		const type = /^(?:<!--|<figure )/.test(value) ? 'html'
			: /^(?: {4}|\t|```|~~~)/.test(value) ? 'code'
			: value.startsWith('---\n') ? 'yaml'
			: /^> \[!\w+\]/.test(value) ? 'callout'
			: /^- /.test(value) ? 'list' : /^>/.test(value) ? 'blockquote' : 'paragraph'
		const position = positionIn(text, block.index, block.index + value.length)
		sections.push({ type, position })
		if (type === 'yaml') {
			for (const [, key, original, link] of value.matchAll(/^(\w+): "(\[\[([^\]]+)\]\])"$/gm)) {
				frontmatterLinks.push({ key, original, link })
			}
		}
		if (type === 'code' || type === 'html' || type === 'yaml') continue
		const tokens = /`+[^`]*`+|(!?(?:\[\[([^\]|]+)(?:\|[^\]]*)?\]\]|\[[^[\]]*\]\((<[^>]*>|(?:\\.|[^\s()\\]|\([^()]*\))+)\)))/g
		for (const token of value.matchAll(tokens)) {
			const [original, reference, wiki, destination] = token
			if (!reference) continue
			const raw = wiki ?? destination.replace(/^<|>$/g, '')
			let link = raw
			if (!wiki) {
				try { link = decodeURI(raw) } catch { /* The index leaves malformed escapes alone. */ }
				link = link.replace(/\\([^\w\s])/g, '$1')
			}
			if (/^https?:\/\//.test(link)) continue
			let offset = block.index + token.index
			const image = reference.startsWith('!') && text[offset - 1] !== '\\'
			if (!image && reference.startsWith('!')) offset++
			const indexed = { link, original: text.slice(offset, block.index + token.index + original.length),
				position: positionIn(text, offset, block.index + token.index + original.length) }
			;(image ? embeds : links).push(indexed)
		}
	}
	return { cache: { embeds, links, sections, frontmatterLinks } }
}

function createBurstProductionHarness(options: BurstProductionHarnessOptions) {
	const sourcePath = options.sourcePath ?? 'notes/source.md'
	const sourceFile = createFile(sourcePath)
	const files = options.filePaths.map(createFile)
	const filesByPath = new Map([sourceFile, ...files].map(file => [file.path, file]))
	const mockFiles = [sourceFile, ...files].filter(file => file instanceof MockTFile)
	for (const file of mockFiles) {
		file.parent.children = mockFiles.filter(sibling => sibling.parent.path === file.parent.path)
	}
	const linkForPath = options.linkForPath ?? ((path: string) => path)
	const editorInitialContent = options.content
	let editorContent = editorInitialContent
	let diskContent = options.diskContent ?? editorInitialContent
	let viewData = diskContent
	let indexedText = diskContent
	let indexedCache = cachedMetadataFor(diskContent).cache
	let change: (data: string, cache: CachedMetadata) => void = () => {}
	let modified: () => void = () => {}
	let renamed: (file: TFile, oldPath: string) => void = () => {}
	const index = (data: string, cache = cachedMetadataFor(data).cache) => {
		indexedText = data
		indexedCache = cache
		change(data, cache)
	}
	const indexWrite = () => {
		modified()
		if (!options.manualIndex) index(diskContent)
	}
	const metadataResolve = (link: string): TFile | null => {
		if (options.metadataResolve) return options.metadataResolve(link)
		for (const file of files) if (linkForPath(file.path) === link) return file
		return filesByPath.get(link) ?? null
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
	const view = Object.assign(new MockMarkdownView(), {
		file: sourceFile, editor,
		getMode: () => options.mode ?? 'source',
		getViewData: () => diskContent,
		// Like Obsidian, a save writes only edits made since the view last loaded or saved the file.
		save: vi.fn(async () => {
			if (editorContent !== viewData) {
				diskContent = viewData = editorContent
				indexWrite()
			}
		}),
	}) as unknown as MarkdownView
	Object.defineProperty(view, 'data', { get: () => viewData })
	const modify = () => {
		if (options.mode === 'preview') return
		const refreshEditor = () => { editorContent = viewData = diskContent }
		if (options.deferModify) setTimeout(refreshEditor, 7)
		else refreshEditor()
	}
	const renameFile = async (target: TFile, newPath: string) => {
		if (indexedText !== diskContent) index(diskContent)
		const references = [...indexedCache.embeds ?? [], ...indexedCache.links ?? [], ...indexedCache.frontmatterLinks ?? []]
			.filter(reference => metadataResolve(getLinkpath(reference.link)) === target)
			.map(reference => {
				const start = 'position' in reference ? reference.position.start.offset : diskContent.indexOf(reference.original)
				const destination = /\[\[\s*|\]\(<?/.exec(reference.original)
				const offset = destination ? destination.index + destination[0].length : 0
				const oldLink = reference.original.slice(offset).split(/\||\]\]|\)>?|>/)[0]
				const rawPath = getLinkpath(oldLink)
				return { start: start + offset, end: start + offset + rawPath.length }
			}).sort((a, b) => b.start - a.start)
		const oldPath = target.path
		filesByPath.delete(oldPath)
		if (target instanceof MockTFile) target.path = newPath
		filesByPath.set(target.path, target)
		renamed(target, oldPath)
		if (!references.length) return
		for (const { start, end } of references) {
			diskContent = diskContent.slice(0, start) + linkForPath(newPath) + diskContent.slice(end)
		}
		modify()
		modified()
		if (!options.deferRenameIndex) index(diskContent)
	}
	const app = {
		fileManager: {
			generateMarkdownLink: (file: TFile) => `![[${linkForPath(file.path)}]]`,
			renameFile,
		},
		metadataCache: {
			fileToLinktext: (file: TFile) => linkForPath(file.path),
			getFileCache: () => indexedCache,
			getFirstLinkpathDest: (link: string) => metadataResolve(link),
		},
		vault: {
			adapter: { exists: async () => true, read: async () => JSON.stringify(DEFAULT_ATTACHMENT_TYPE_CONFIG) },
			readBinary: async () => new ArrayBuffer(0),
			getMarkdownFiles: () => [sourceFile],
			getAbstractFileByPath: (filePath: string) => filesByPath.get(filePath) ?? null,
			read: vi.fn(async () => diskContent),
				process: async (_target: TFile, transform: (value: string) => string) => {
				const result = transform(diskContent)
				if (result !== diskContent) {
					diskContent = result
					modify()
					indexWrite()
				}
				return diskContent
			},
		},
		workspace: { getActiveViewOfType: () => view, getLeavesOfType: () => [{ view }] },
	} as unknown as App
	const manifest = {
		id: 'paste-rename', name: 'Paste Rename', version: '2.0.0', minAppVersion: '1.0.0',
		description: '', author: '', dir: '.obsidian/plugins/paste-rename',
	} as PluginManifest
	const plugin = new PasteRenamePlugin(app, manifest)
	plugin.settings = { ...DEFAULT_SETTINGS, disableRenameNotice: true, imageOutput: options.imageOutput ?? 'html' }
	return {
		app,
		connectEvents: (onChange: typeof change, onModify: typeof modified, onRename: typeof renamed) => {
			change = onChange; modified = onModify; renamed = onRename
		},
		index,
		deleteFile: (file: TFile) => filesByPath.delete(file.path),
		diskContent: () => diskContent,
		editor,
		view,
		files,
		plugin,
		sourceFile,
	}
}

async function registerDownloadEvents(harness: ReturnType<typeof createBurstProductionHarness>, markdownFocused = true, configure?: () => void) {
	const { app, plugin, view, sourceFile } = harness
	const otherView = createBurstProductionHarness({ sourcePath: 'notes/other.md', filePaths: [], content: '' }).view
	let activeView: MarkdownView | null = markdownFocused ? view : null
	const events = new Map<string, (...args: never[]) => void>()
	const commands = new Map<string, () => void>()
	const cleanup: Array<() => void> = []
	const on = (name: string, callback: (...args: never[]) => void) => { events.set(name, callback); return name }
	const offref = (name: string) => events.delete(name)
	Object.assign(app.vault, { on, offref })
	Object.assign(app.metadataCache, { on, offref })
	Object.assign(app.workspace, {
		on,
		getActiveViewOfType: () => activeView,
		getLeavesOfType: () => [{ view: view }, { view: otherView }],
	})
	Object.assign(plugin, {
		registerEvent: (name: string) => cleanup.push(() => offref(name)),
		addCommand: ({ id, callback }: { id: string; callback: () => void }) => commands.set(id, callback),
		addRibbonIcon: (): void => undefined,
		addSettingTab: (): void => undefined,
	})
	Object.assign(plugin, { loadData: async () => ({ ...plugin.settings }) })
	harness.connectEvents(
		(content, cache) => events.get('changed')?.(sourceFile as never, content as never, cache as never),
		() => events.get('modify')?.(sourceFile as never),
		(file, oldPath) => events.get('rename')?.(file as never, oldPath as never),
	)
	const unload = plugin.onunload.bind(plugin)
	plugin.onunload = () => { cleanup.splice(0).reverse().forEach(dispose => dispose()); unload() }
	configure?.()
	await plugin.onload()
	return {
		runCommand: (id: string) => commands.get(id)?.(),
		focusOtherNote: () => {
			activeView = otherView
		},
		focusNonMarkdown: () => {
			activeView = null
		},
		create: (file: TFile | MockTAbstractFile) => events.get('create')?.(file as never),
		layoutChange: () => events.get('layout-change')?.(),
		fileOpen: () => events.get('file-open')?.(),
		modify: (file: TFile) => events.get('modify')?.(file as never),
		changed: (file: TFile, text: string) => events.get('changed')?.(file as never, text as never, cachedMetadataFor(text).cache as never),
		rename: (file: MockTAbstractFile, oldPath: string) => events.get('rename')?.(file as never, oldPath as never),
		emptyEditorChange: () => events.get('editor-change')?.(view.editor as never, {} as never),
		editorChange: () => events.get('editor-change')?.(view.editor as never, view as never),
		index: harness.index,
		delete: (file: TFile) => { harness.deleteFile(file); events.get('deleted')?.(file as never) },
	}
}

async function runCreateBurst(harness: ReturnType<typeof createBurstProductionHarness>, files: readonly TFile[], autoRename: boolean) {
	const getLeavesOfType = harness.app.workspace.getLeavesOfType.bind(harness.app.workspace)
	const events = await registerDownloadEvents(harness)
	Object.assign(harness.app.workspace, { getLeavesOfType })
	harness.plugin.settings.autoRename = autoRename
	for (const file of files) events.create(file)
	events.index(harness.diskContent())
	await new Promise<void>(resolve => setImmediate(resolve))
	return events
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
		filePaths: [filePath], content: '',
	})
	const { app, files: [file], plugin, sourceFile } = harness
	const events = await registerDownloadEvents(harness)
	plugin.settings.handleAllAttachments = true
	plugin.settings.autoRename = true
	plugin.settings.imageNamePattern = 'renamed'

	events.create(file)
	await app.vault.process(sourceFile, () => content)
	events.index(content, cache)

	await vi.waitFor(() => expect(harness.diskContent()).toBe(expected))
	expect(file.basename).toBe('renamed')
})

it('leaves an attachment linked only by a reference-style definition alone, because the native rename would not update it', async () => {
	const harness = createBurstProductionHarness({ filePaths: ['assets/manual.pdf'], content: '' })
	const { app, files: [file], plugin, sourceFile } = harness
	const events = await registerDownloadEvents(harness)
	plugin.settings.handleAllAttachments = true
	plugin.settings.autoRename = true
	plugin.settings.imageNamePattern = 'renamed'
	const content = '[Manual][doc]\n\n[doc]: assets/manual.pdf'
	const position = { start: { line: 2, col: 0, offset: 15 }, end: { line: 2, col: 24, offset: 39 } }

	events.create(file)
	await app.vault.process(sourceFile, () => content)
	events.index(content, { referenceLinks: [{ id: 'doc', link: 'assets/manual.pdf', position }] })
	await new Promise<void>(resolve => setImmediate(resolve))

	expect(file.path).toBe('assets/manual.pdf')
	expect(harness.diskContent()).toBe(content)
})

it('renames every property-only download in a burst', async () => {
	const filePaths = ['assets/cover.png', 'assets/banner.png']
	const harness = createBurstProductionHarness({ filePaths, content: '' })
	const { app, files, plugin, sourceFile } = harness
	const events = await registerDownloadEvents(harness)
	plugin.settings.autoRename = true
	plugin.settings.imageNamePattern = 'renamed'
	const content = '---\ncover: "[[assets/cover.png]]"\nbanner: "[[assets/banner.png]]"\n---'
	const frontmatterLinks = [
		{ key: 'cover', link: filePaths[0], original: `[[${filePaths[0]}]]` },
		{ key: 'banner', link: filePaths[1], original: `[[${filePaths[1]}]]` },
	]

	for (const file of files) events.create(file)
	await app.vault.process(sourceFile, () => content)
	events.index(content, { frontmatterLinks })

	await vi.waitFor(() => expect(files.map(file => file.path)).toEqual(['assets/renamed.png', 'assets/renamed-1.png']))
	expect(harness.diskContent()).toBe('---\ncover: "[[assets/renamed.png]]"\nbanner: "[[assets/renamed-1.png]]"\n---')
})

it('renames a property-only attachment created after its link was indexed', async () => {
	const filePath = 'assets/cover.png'
	const content = `---\ncover: "[[${filePath}]]"\n---`
	const harness = createBurstProductionHarness({ filePaths: [filePath], content })
	const { files: [file], plugin } = harness
	harness.index(content, { frontmatterLinks: [{ key: 'cover', link: filePath, original: `[[${filePath}]]` }] })
	const events = await registerDownloadEvents(harness)
	plugin.settings.autoRename = true
	plugin.settings.imageNamePattern = 'renamed'

	events.create(file)

	await vi.waitFor(() => expect(file.path).toBe('assets/renamed.png'))
})

it('waits for a link when the indexed property was removed from the open note', async () => {
	const filePath = 'assets/cover.png'
	const harness = createBurstProductionHarness({ filePaths: [filePath], content: '---\ntitle: Note\n---' })
	const { app, files: [file], plugin, sourceFile } = harness
	plugin.settings.autoRename = true
	plugin.settings.imageNamePattern = 'renamed'
	const content = `---\ncover: "[[${filePath}]]"\n---`
	const frontmatterLinks = [{ key: 'cover', link: filePath, original: `[[${filePath}]]` }]
	harness.index(content, { frontmatterLinks })
	const events = await registerDownloadEvents(harness)

	events.create(file)
	await new Promise<void>(resolve => setImmediate(resolve))
	expect(file.path).toBe(filePath)

	await app.vault.process(sourceFile, () => content)
	events.index(content, { frontmatterLinks })

	await vi.waitFor(() => expect(file.path).toBe('assets/renamed.png'))
})

it('leaves a file alone in Reading view when the note only shows link-like text the index does not list', async () => {
	const filePath = 'assets/manual.pdf'
	const harness = createBurstProductionHarness({ filePaths: [filePath], content: `\\[Manual](${filePath})`, mode: 'preview' })
	const { files: [file], plugin } = harness
	const events = await registerDownloadEvents(harness)
	plugin.settings.handleAllAttachments = true
	plugin.settings.autoRename = true
	harness.index(harness.diskContent(), {})

	events.create(file)
	await new Promise<void>(resolve => setImmediate(resolve))

	expect(file.path).toBe(filePath)
})

it('renames an attachment in Reading view when its link was indexed before the file arrived', async () => {
	const filePath = 'assets/photo.png'
	const content = `![[${filePath}]]`
	const harness = createBurstProductionHarness({ filePaths: [filePath], content, mode: 'preview' })
	const { files: [file], plugin } = harness
	const events = await registerDownloadEvents(harness)
	plugin.settings.autoRename = true
	plugin.settings.imageNamePattern = 'renamed'

	events.create(file)

	await vi.waitFor(() => expect(file.path).toBe('assets/renamed.png'))
})

it('wakes a paste from the Source pane when a Reading pane of the same note is listed first', async () => {
	const harness = createBurstProductionHarness({ filePaths: ['assets/pasted.png'], content: '' })
	const { app, editor, view, files: [file], plugin, sourceFile } = harness
	const events = await registerDownloadEvents(harness)
	const readingView = Object.assign(new MockMarkdownView(), { file: sourceFile, editor: { getValue: () => '' }, getMode: () => 'preview', save: vi.fn() })
	Object.assign(app.workspace, { getLeavesOfType: () => [{ view: readingView }, { view: view }] })
	plugin.settings.autoRename = true
	plugin.settings.imageNamePattern = 'renamed'

	events.create(file)
	const start = { line: 0, ch: 0 }
	editor.transaction({ changes: [{ from: start, to: start, text: '![[assets/pasted.png]]' }] })
	events.editorChange()

	await vi.waitFor(() => expect(file.basename).toBe('renamed'))
})

it.each([
	{ timing: 'during download', linked: false, diskFirst: false, preview: false },
	{ timing: 'after rewrite', linked: false, diskFirst: true, preview: false },
	{ timing: 'automatic', linked: false, diskFirst: false, preview: false },
	{ timing: 'after rewrite', linked: true, diskFirst: true, preview: false },
	{ timing: 'after rewrite', linked: false, diskFirst: true, preview: true },
])('renames all eight downloads with $timing decisions (linked: $linked, preview: $preview)', async ({ timing, linked, diskFirst, preview }) => {
	vi.useFakeTimers()
	vi.stubGlobal('window', { moment: () => ({}) })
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
			filePaths: paths, content: remote, deferModify: true,
			mode: preview ? 'preview' : 'source',
		})
		const { app, editor, files, plugin, sourceFile } = harness
		const events = await registerDownloadEvents(harness)
		plugin.settings.autoRename = timing === 'automatic'
		vi.spyOn(app.vault, 'readBinary').mockResolvedValue(new TextEncoder().encode('RIFF\0\0\0\0WEBP').buffer)
		let confirm: () => void = () => undefined
		const confirmation = new Promise<void>(resolve => { confirm = resolve })
		const dialogText: string[] = []
		dialogDecision = async () => {
			dialogText.push(harness.diskContent())
			await confirmation
			return { action: 'rename', name: 'source', applyToRemaining: false }
		}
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
		expect(dialogText.every(text => !text.includes('![](https://'))).toBe(true)
		expect(noticeMessages).toEqual([])
	} finally {
		vi.useRealTimers()
		vi.unstubAllGlobals()
	}
})

it('leaves an unlinked attachment alone and drops a pending attachment when every note open at its creation closes', async () => {
	const paths = ['assets/unlinked.png', 'assets/closed.png']
	const harness = createBurstProductionHarness({ filePaths: paths, content: '' })
	const { app, editor, view, files, plugin } = harness
	const events = await registerDownloadEvents(harness)
	plugin.settings.imageNamePattern = 'Note'
	plugin.settings.autoRename = true

	events.create(files[0])
	events.focusNonMarkdown()
	events.create(files[1])
	await new Promise<void>(resolve => setImmediate(resolve))
	expect(files.map(file => file.path)).toEqual(paths)

	const sourceLeaves = [{ view: view }]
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
	const { app, editor, view, files: [file], plugin } = harness
	const events = await registerDownloadEvents(harness)
	plugin.settings.autoRename = true
	plugin.settings.imageNamePattern = 'renamed'

	events.focusOtherNote()
	events.create(file)
	Object.assign(app.workspace, { getLeavesOfType: () => [{ view: view }] })
	events.layoutChange()
	const local = '![](assets/download.png)'
	editor.transaction({ changes: [{ from: { line: 0, ch: 0 }, to: { line: 0, ch: 0 }, text: local }] })
	events.index(local)

	await vi.waitFor(() => expect(file.path).toBe('assets/renamed.png'))
})

it('drops a pending file once each note open at its creation has closed, even if one reopens', async () => {
	const harness = createBurstProductionHarness({ filePaths: ['assets/download.png'], content: '' })
	const { app, editor, files: [file], plugin } = harness
	const events = await registerDownloadEvents(harness)
	plugin.settings.autoRename = true
	plugin.settings.imageNamePattern = 'renamed'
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
})

it('ignores a deferred tab without a file when recording open notes', async () => {
	const harness = createBurstProductionHarness({ filePaths: ['assets/pasted.png'], content: '' })
	const { app, editor, view, files: [file], plugin } = harness
	const events = await registerDownloadEvents(harness)
	const deferredLeaf = { view: {} }
	Object.assign(app.workspace, { getLeavesOfType: () => [deferredLeaf, { view: view }] })
	plugin.settings.autoRename = true
	plugin.settings.imageNamePattern = 'renamed'

	events.create(file)
	editor.transaction({ changes: [{ from: { line: 0, ch: 0 }, to: { line: 0, ch: 0 }, text: '![[assets/pasted.png]]' }] })
	events.editorChange()

	await vi.waitFor(() => expect(file.path).toBe('assets/renamed.png'))
})

it('opens the rename dialog for an encoded paste after indexing', async () => {
	const initial = 'Opening paragraph.\n\n'
	const harness = createBurstProductionHarness({
		filePaths: ['assets/Pasted image 20261203010202.png'],
		content: initial, manualIndex: true,
	})
	const { editor, files: [file], plugin } = harness
	const events = await registerDownloadEvents(harness)
	plugin.settings.imageNamePattern = 'Note'
	const dialogs: string[] = []
	dialogDecision = () => {
		dialogs.push(harness.diskContent())
		return { action: 'rename', name: 'renamed', applyToRemaining: false }
	}

	events.create(file)
	await Promise.resolve()
	const end = { line: 2, ch: 0 }
	editor.transaction({ changes: [{ from: end, to: end, text: '![](assets/Pasted%20image%2020261203010202.png)' }] })
	expect(harness.diskContent()).toBe(initial)
	events.editorChange()
	await new Promise<void>(resolve => setImmediate(resolve))
	expect(file.path).toBe('assets/Pasted image 20261203010202.png')
	expect(dialogs).toEqual([])
	events.index(harness.diskContent())
	await settle()

	expect(file.path).toBe('assets/renamed.png')
	expect(dialogs).toEqual(['Opening paragraph.\n\n![](assets/Pasted%20image%2020261203010202.png)'])
})

it('renames a live ordinary attachment link after indexing', async () => {
	const oldPath = 'assets/report.zip'
	const harness = createBurstProductionHarness({ filePaths: [oldPath], content: '', manualIndex: true })
	const { editor, files: [file], plugin } = harness
	const events = await registerDownloadEvents(harness)
	plugin.settings.imageNamePattern = 'source'
	plugin.settings.autoRename = true
	const indent = `    [Report](${oldPath})`
	const start = { line: 0, ch: 0 }

	events.create(file)
	editor.transaction({ changes: [{ from: start, to: start, text: indent }] })
	events.editorChange()
	await new Promise<void>(resolve => setImmediate(resolve))
	events.index(indent, {})
	expect(file.path).toBe(oldPath)

	editor.transaction({ changes: [{ from: start, to: { line: 0, ch: 4 }, text: '' }] })
	events.editorChange()
	await new Promise<void>(resolve => setImmediate(resolve))
	expect(file.path).toBe(oldPath)
	events.index(harness.diskContent())
	await settle()

	expect(file.path).toBe('assets/source.zip')
	expect(editor.getValue()).toBe('[Report](assets/source.zip)')
})

it.each([
	['> ', '\n', '[![alt](assets/Trump.webp)](https://substackcdn.com/image/full.jpeg)'],
	['> ', '\r\n', '[![alt](assets/Trump.webp)](https://substackcdn.com/image/full.jpeg)'],
	['>', '\n', '![[assets/Trump.webp]]'],
])('converts %j blockquote images with %j endings and preserves the callout', async (prefix, eol, embed) => {
	const path = 'assets/Trump.webp'
	const callout = ['> [!note]', '> ' + embed].join(eol)
	const blank = prefix.trimEnd()
	const content = [callout, '', blank, prefix + embed, blank, prefix + embed, prefix + 'credit'].join(eol)
	const harness = createBurstProductionHarness({ filePaths: [path], content })
	await runCreateBurst(harness, harness.files, false)

	const figure = renderFigure({ src: path, stem: 'Trump' }).split('\n').map(line => prefix + line)
	expect(harness.diskContent()).toBe([callout, '', blank, ...figure, blank, prefix + embed, prefix + 'credit'].join(eol))
})

it('keeps quoted prose, indentation and table cells, and reuses an existing quoted blank line', async () => {
	const embed = '![[assets/photo.png]]'
	const surrounding = [`>   ${embed}`, `> Look: ${embed}`, `> ${embed} text`, `> ${embed} | cell`]
	const content = [`> ${embed}`, '> ', ...surrounding, `>${embed}`, '>', `>${embed}`].join('\n')
	const harness = createBurstProductionHarness({ filePaths: ['assets/photo.png'], content })
	await runCreateBurst(harness, harness.files, false)

	const figure = renderFigure({ src: 'assets/photo.png', stem: 'photo' })
	expect(harness.diskContent()).toBe([figure.replace(/^/gm, '> '), '> ', ...surrounding, `>${embed}`, '>', figure.replace(/^/gm, '>')].join('\n'))
})

it.each([
	['lazy credit', '> ![[assets/photo.png]]\nCredit: Alice'],
	['list continuation', '> - Evidence\n> ![[assets/photo.png]]'],
	['preceding text', '> text\n> ![[assets/photo.png]]'],
	['different quote depth', '>\n> > ![[assets/photo.png]]'],
	['nested quote', '> >\n> > ![[assets/photo.png]]\n> >'],
	['code fence in the quote', '> ~~~\n> code\n> ~~~\n>\n> ![[assets/photo.png]]'],
	['comment in the quote', '> <!-- note -->\n>\n> ![[assets/photo.png]]'],
])('preserves quoted Markdown with %s', async (_label, content) => {
	const harness = createBurstProductionHarness({ filePaths: ['assets/photo.png'], content })
	const { cache } = cachedMetadataFor(content)
	cache.sections = [{ type: 'blockquote', position: positionIn(content, 0, content.length) }]
	await registerDownloadEvents(harness)
	harness.index(content, cache)
	await harness.plugin.updateFigures(harness.sourceFile, new Set(harness.files))
	expect(harness.diskContent()).toBe(content)
})

it.each([
	['extra label text', '[![](assets/photo.png) caption](https://example.invalid/full.png)'],
	['a multiline label', '[\n![](assets/photo.png)](https://example.invalid/full.png)'],
	['a multiline destination', '[![](assets/photo.png)](\nhttps://example.invalid/full.png)'],
	['indentation', ' [![](assets/photo.png)](https://example.invalid/full.png)'],
	['a table cell', 'Photo | Caption\n--- | ---\n[![](assets/photo.png)](https://example.invalid/full.png) | Sunset'],
	['a vault-file destination', '[![](assets/photo.png)](assets/report.pdf)'],
	['a web page destination', '[![](assets/photo.png)](https://publisher.example/article)'],
	['a page link inside angle brackets', '[![](assets/photo.png)](<https://example.org/photo.jpg credits.html>)'],
])('keeps a linked image in Markdown when it has %s', async (_context, content) => {
	const filePath = 'assets/photo.png'
	const harness = createBurstProductionHarness({ filePaths: [filePath], content })
	const { diskContent, files: [file], plugin } = harness
	plugin.settings.imageNamePattern = 'photo'
	chooseRename({ action: 'rename', name: 'renamed', applyToRemaining: false })

	await runCreateBurst(harness, [file], false)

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
	const harness = createBurstProductionHarness({ filePaths: [filePath], content })
	const { diskContent, files: [file], plugin } = harness
	plugin.settings.imageNamePattern = 'photo'
	chooseRename({ action: 'cancel', applyToRemaining: false })

	await runCreateBurst(harness, [file], false)

	const figure = renderFigure({ src: filePath, stem: 'photo', width: plugin.settings.imageWidth })
	expect(diskContent()).toBe([excluded, figure].join('\n\n'))
})

it.each([
	['wiki', 'assets/photo.png', '![[assets/photo.png|unfinished caption\n\nKeep this paragraph.\n\n', '![[assets/photo.png]]'],
	['Markdown', 'photo.png', '![Draft\n\nKeep this paragraph.\n\n](photo.png)\n\n', '![](photo.png)'],
])('preserves multiline %s text when converting a single-line embed after cancel', async (_kind, filePath, prefix, embed) => {
	const content = prefix + embed
	const harness = createBurstProductionHarness({ filePaths: [filePath], content })
	const { diskContent, files: [file], plugin } = harness
	plugin.settings.imageNamePattern = 'photo'
	chooseRename({ action: 'cancel', applyToRemaining: false })

	await runCreateBurst(harness, [file], false)

	expect(diskContent()).toBe(prefix + renderFigure({ src: filePath, stem: 'photo', width: 80 }))
})

it('finishes a pending rename when one of two source panes closes during the binary read', async () => {
	const oldPath = 'assets/photo.png'
	const harness = createBurstProductionHarness({
		filePaths: [oldPath], content: `![[${oldPath}]]`, imageOutput: 'markdown',
	})
	const { app, diskContent, view, files: [file], plugin } = harness
	const otherView = Object.assign(new MockMarkdownView(), view)
	let panes = [{ view: view }, { view: otherView }]
	Object.assign(app.workspace, { getLeavesOfType: () => panes })
	vi.spyOn(app.vault, 'readBinary').mockImplementation(async () => {
		panes = [{ view: otherView }]
		return new ArrayBuffer(0)
	})
	plugin.settings.imageNamePattern = 'photo'
	chooseRename({ action: 'rename', name: 'renamed', applyToRemaining: false })

	await runCreateBurst(harness, [file], false)

	expect(file.path).toBe('assets/renamed.png')
	expect(diskContent()).toBe('![[assets/renamed.png]]')
})

it('converts an escaped destination after cancelling rename with non-Markdown focus', async () => {
	const filePath = 'assets/photo(1).png'
	const harness = createBurstProductionHarness({ filePaths: [filePath], content: '' })
	const { editor, files: [file], plugin } = harness
	const events = await registerDownloadEvents(harness, false)
	plugin.settings.imageNamePattern = 'photo'
	chooseRename({ action: 'cancel', applyToRemaining: false })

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
	plugin.settings.imageNamePattern = 'photo'
	chooseRename({ action: 'cancel', applyToRemaining: false })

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
	['svg', 'RIFF\x00\x00\x00\x00WEBP', 'webp'],
	['jpg', '\xff\xd8\xff', 'jpg'],
	['png', 'RIFF\x00\x00\x00\x00WEBP', 'png', 'webp'],
	['png', '\xff\xd8\xff', 'jpg', 'jpeg'],
])('renames a pasted .%s using the final extension after indexing', async (original, header, extension, excludedFormat?) => {
	const oldPath = `assets/pasted.${original}`
	const harness = createBurstProductionHarness({
		filePaths: [oldPath, `assets/Note.${extension}`, 'assets/Note-9.png'],
		content: '', manualIndex: true,
	})
	const { app, editor, files, plugin } = harness
	const events = await registerDownloadEvents(harness)
	if (excludedFormat) plugin.attachmentTypes.images = plugin.attachmentTypes.images.filter(ext => ext !== excludedFormat)
	const [file] = files
	const stem = extension === 'png' ? 'Note-10' : 'Note-1'
	const expectedPath = `assets/${stem}.${extension}`
	vi.spyOn(app.vault, 'readBinary').mockResolvedValue(Uint8Array.from(header, character => character.charCodeAt(0)).buffer)
	plugin.settings.imageNamePattern = 'Note'
	plugin.settings.autoRename = true

	events.create(file)
	editor.transaction({ changes: [{ from: { line: 0, ch: 0 }, to: { line: 0, ch: 0 }, text: `![](${oldPath})` }] })
	events.editorChange()
	await new Promise<void>(resolve => setImmediate(resolve))
	expect(file.path).toBe(oldPath)
	events.index(harness.diskContent())
	await settle()

	expect(file.path).toBe(expectedPath)
	const expected = renderFigure({ src: expectedPath, stem, width: 80 })
	expect(harness.diskContent()).toBe(expected)
	expect(editor.getValue()).toBe(expected)
	expect(noticeMessages).toEqual([])
})

it('keeps both batch figures when a repaired extension frees the second image’s destination', async () => {
	const paths = ['assets/Photo.png', 'assets/scan.png']
	const harness = createBurstProductionHarness({
		sourcePath: 'Photo.md', filePaths: paths, content: paths.map(path => `![[${path}]]`).join('\n\n'),
	})
	const { app, diskContent, files, plugin } = harness
	await registerDownloadEvents(harness)
	vi.spyOn(app.vault, 'readBinary').mockImplementation(async file => Uint8Array.from(
		file === files[0] ? 'RIFF\x00\x00\x00\x00WEBP' : '\x89PNG\r\n\x1a\n', char => char.charCodeAt(0),
	).buffer)
	vi.useFakeTimers()
	try {
		await plugin.batchRenameAllImages()
		await vi.advanceTimersByTimeAsync(100)
		const destinations = ['assets/Photo.webp', 'assets/Photo.png']
		expect(files.map(file => file.path)).toEqual(destinations)
		expect(diskContent()).toBe(destinations.map(src => renderFigure({ src, stem: 'Photo', width: 80 })).join('\n\n'))
	} finally {
		vi.useRealTimers()
	}
})

it('confirms a batch dialog with the format read at confirmation, not the preview', async () => {
	const harness = createBurstProductionHarness({ filePaths: ['assets/photo.png'], content: '![[assets/photo.png]]' })
	const { app, files: [file], plugin } = harness
	const bytes = (text: string) => Uint8Array.from(text, character => character.charCodeAt(0)).buffer
	const readBinary = vi.spyOn(app.vault, 'readBinary').mockRejectedValue(new Error('busy'))
	const events = await registerDownloadEvents(harness)
	events.runCommand(patternBatchCommand)
	const [modal] = plugin.modals
	if (!(modal instanceof ImageBatchRenameModal)) throw new Error('Batch dialog did not open')
	const { tbody } = createBatchPreview()
	modal.invalidateBatchInput('namePattern', '^photo$')
	modal.invalidateBatchInput('nameReplace', 'cover')
	await modal.matchImageNames(tbody)

	readBinary.mockResolvedValue(bytes('RIFF\x00\x00\x00\x00WEBP'))
	await modal.renameAll()

	expect(file.path).toBe('assets/cover.webp')
})

it.each([
	['', 'My_Photo'],
	['New Photo', 'New_Photo'],
])('previews and applies the corrected extension with Name replace %j', async (replacement, stem) => {
	const oldPath = 'assets/My Photo.png'
	const content = `![[${oldPath}]]`
	const harness = createBurstProductionHarness({ filePaths: [oldPath], content })
	const { app, diskContent, files: [file], plugin } = harness
	vi.spyOn(app.vault, 'readBinary').mockResolvedValue(Uint8Array.from('RIFF\x00\x00\x00\x00WEBP', character => character.charCodeAt(0)).buffer)
	const events = await registerDownloadEvents(harness)
	events.runCommand('batch-rename-embeded-files')
	const [modal] = plugin.modals
	if (!(modal instanceof ImageBatchRenameModal)) throw new Error('Batch dialog did not open')
	const { rendered, tbody } = createBatchPreview()
	modal.invalidateBatchInput('namePattern', '^My Photo$')
	modal.invalidateBatchInput('nameReplace', replacement)
	await modal.matchImageNames(tbody)
	await modal.matchImageNames(tbody)
	expect(rendered).toContain(`${stem}.webp`)
	expect(rendered).toContain(`assets/${stem}.webp`)

	await modal.renameAll()

	expect(file.path).toBe(`assets/${stem}.webp`)
	expect(diskContent()).toBe(renderFigure({ src: `assets/${stem}.webp`, stem, width: 80 }))
})

function createBatchPreview() {
	const rendered: string[] = []
	const appendText = (options?: { text?: string }) => {
		if (options?.text) rendered.push(options.text)
	}
	const table = {
		empty: () => { rendered.length = 0 },
		createEl: () => table,
		createSpan: appendText,
		createDiv: appendText,
	}
	return { rendered, tbody: table as unknown as HTMLTableSectionElement }
}

it('keeps a stale batch preview hidden after editing a pattern during format detection', async () => {
	const oldPath = 'assets/photo.png'
	const harness = createBurstProductionHarness({ filePaths: [oldPath], content: `![[${oldPath}]]` })
	const { app, plugin } = harness
	let startRead = () => {}
	const readStarted = new Promise<void>(resolve => { startRead = resolve })
	let releaseRead = () => {}
	const binary = new Promise<ArrayBuffer>(resolve => { releaseRead = () => resolve(new ArrayBuffer(0)) })
	vi.spyOn(app.vault, 'readBinary').mockImplementation(() => {
		startRead()
		return binary
	})
	const events = await registerDownloadEvents(harness)
	events.runCommand(patternBatchCommand)
	const [modal] = plugin.modals
	if (!(modal instanceof ImageBatchRenameModal)) throw new Error('Batch dialog did not open')
	const { rendered, tbody } = createBatchPreview()
	// Obsidian's ButtonComponent ignores clicks by its own flag, which only setDisabled changes.
	const button = { disabled: true, setDisabled(disabled: boolean) { this.disabled = disabled; return this } }
	modal.resultsTbodyEl = tbody
	modal.renameAllButton = button as unknown as ButtonComponent
	modal.invalidateBatchInput('namePattern', '^photo$')
	modal.invalidateBatchInput('nameReplace', 'old-preview')

	const scan = modal.matchImageNames(tbody)
	await readStarted
	modal.invalidateBatchInput('nameReplace', 'new-preview')
	releaseRead()
	await scan

	expect(rendered).toHaveLength(0)
	expect(button.disabled).toBe(true)

	await modal.matchImageNames(tbody)
	expect(rendered).toEqual(['photo.png', oldPath, 'new-preview.png', 'assets/new-preview.png'])
	expect(button.disabled).toBe(false)
})

beforeEach(() => {
	noticeMessages.length = 0
	chooseRename({ action: 'cancel', applyToRemaining: false })
	vi.spyOn(console, 'error').mockImplementation(() => {})
	vi.stubGlobal("window", { setTimeout, moment: () => ({}) })
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

describe('attachment bursts', () => {
	it.each([
		['shortest Wikilink', 'notes/topic.md', '![[image.png]]', 'image.png'],
		['relative Markdown with encoded spaces', 'notes/deep/topic.md', '![image](../../assets/photo%20space.png)', '../../assets/photo space.png'],
		['angle-bracket Markdown with encoded spaces', 'notes/topic.md', '![image](<assets/photo%20space.png>)', 'assets/photo space.png'],
		['absolute Wikilink', 'notes/topic.md', '![[/assets/image.png]]', '/assets/image.png'],
	] as const)('converts a cancelled %s embed while preserving excluded containers', async (_label, sourcePath, generatedLink, destination) => {
		const filePath = `assets/${destination.split('/').pop()}`
		const excluded = [
			`- ${generatedLink}`, '> [!note]', `> ${generatedLink}`, '',
			`    ${generatedLink}`, '', '```md', generatedLink, '```', '',
		].join('\n')
		const content = `${excluded}\n${generatedLink}`
		const harness = createBurstProductionHarness({
			sourcePath,
			filePaths: [filePath],
			content,
			linkForPath: () => destination,
		})
		const { diskContent, files: [file], plugin } = harness
		plugin.settings.imageNamePattern = 'rename'
		chooseRename({ action: 'cancel', applyToRemaining: false })

		await runCreateBurst(harness, [file], false)

		expect(file.path).toBe(filePath)
		const figure = renderFigure({ src: filePath, stem: file.basename, width: plugin.settings.imageWidth })
		expect(diskContent()).toBe(`${excluded}\n${figure}`)
	})

	it('renames an ordinary link to a non-image attachment', async () => {
		const paths = ['assets/report.pdf', 'assets/second.png']
		const content = `[Report](${paths[0]})\n![[${paths[1]}]]`
		const harness = createBurstProductionHarness({ filePaths: paths, content, imageOutput: 'markdown' })
		const { editor, files, plugin } = harness
		plugin.settings.imageNamePattern = 'rename'
		chooseRename({ action: 'rename', name: 'report-renamed', applyToRemaining: false })

		await runCreateBurst(harness, files, false)

		expect(files[0].path).toBe('assets/report-renamed.pdf')
		expect(editor.getValue()).toContain('[Report](assets/report-renamed.pdf)')
	})

	it.each([
		['Wikilink', '[[assets/linked.png]]', '[[assets/renamed.png]]'],
		['Markdown link', '[Image](assets/linked.png)', '[Image](assets/renamed.png)'],
	])('retargets an ordinary image %s without converting it to a figure', async (_label, content, expected) => {
		const harness = createBurstProductionHarness({
			filePaths: ['assets/linked.png'], content, imageOutput: 'html',
		})
		const { editor, files: [file], plugin } = harness

		plugin.settings.imageNamePattern = 'renamed'
		await runCreateBurst(harness, [file], true)

		expect(file.path).toBe('assets/renamed.png')
		expect(editor.getValue()).toBe(expected)
		expect(noticeMessages).toEqual([])
	})

	it('renames every attachment in order when one modal choice applies to all remaining files', async () => {
		const paths = ['assets/first.png', 'assets/second.png', 'assets/third.png']
		const content = paths.map(path => `![[${path}]]`).join('\n')
		const harness = createBurstProductionHarness({ filePaths: paths, content, imageOutput: 'markdown' })
		const { editor, files, plugin } = harness
		plugin.settings.imageNamePattern = 'default'
		chooseRename({
			action: 'rename', name: 'first-confirmed', applyToRemaining: true,
		})

		await runCreateBurst(harness, files, false)

		expect(files.map(file => file.path)).toEqual([
			'assets/first-confirmed.png',
			'assets/default.png',
			'assets/default-1.png',
		])
		const expectedContent = '![[assets/first-confirmed.png]]\n![[assets/default.png]]\n![[assets/default-1.png]]'
		expect(editor.getValue()).toBe(expectedContent)
		expect(noticeMessages).toEqual([])
	})

	it('converts every renamed image into a canonical figure in HTML output', async () => {
		const paths = ['assets/first.png', 'assets/second.png', 'assets/third.png']
		const content = paths.map(path => `![[${path}]]`).join('\n')
		const harness = createBurstProductionHarness({ filePaths: paths, content, imageOutput: 'html' })
		const { editor, files, plugin } = harness
		plugin.settings.imageNamePattern = 'default'
		chooseRename({
			action: 'rename', name: 'first-confirmed', applyToRemaining: true,
		})

		await runCreateBurst(harness, files, false)

		const expectedPaths = ['assets/first-confirmed.png', 'assets/default.png', 'assets/default-1.png']
		const expectedContent = expectedPaths.map(path => renderFigure({
			src: path,
			stem: path.slice(path.lastIndexOf('/') + 1, path.lastIndexOf('.')),
			width: plugin.settings.imageWidth,
		})).join('\n\n')
		expect(editor.getValue()).toBe(expectedContent)
	})

	it('updates repeated occurrences while preserving container links in the live editor', async () => {
		const paths = ['assets/a.png', 'assets/b.png', 'assets/existing.png']
		const content = `![[${paths[0]}]]\n- ![[${paths[0]}]]\n\n![[${paths[1]}]]\n\n![[${paths[1]}]]![[${paths[2]}]]`
		const harness = createBurstProductionHarness({ filePaths: paths, content, imageOutput: 'html' })
		const { editor, files, plugin } = harness
		plugin.settings.imageNamePattern = 'default'
		chooseRename({
			action: 'rename', name: 'a-much-longer-confirmed', applyToRemaining: true,
		})

		await runCreateBurst(harness, files.slice(0, 2), false)

		const firstPath = 'assets/a-much-longer-confirmed.png'
		const secondPath = 'assets/default.png'
		const expectedContent = [
			renderFigure({ src: firstPath, stem: 'a-much-longer-confirmed', width: plugin.settings.imageWidth }),
			'',
			`- ![[${firstPath}]]`,
			'',
			renderFigure({ src: secondPath, stem: 'default', width: plugin.settings.imageWidth }),
			'',
			`![[${secondPath}]]![[${paths[2]}]]`,
		].join('\n')
		expect(editor.getValue()).toBe(expectedContent)
	})

	it('converts an encoded cached reference to a canonical figure in an actual burst', async () => {
		const rawPath = 'assets/raw%20 folder/Đọc image%.png'
		const encodedPath = rawPath.split('/').map(segment => encodeURIComponent(segment)).join('/')
		const secondPath = 'assets/second.png'
		const linkForPath = (path: string) => path.split('/').map(segment => encodeURIComponent(segment)).join('/')
		const content = `![[${encodedPath}]]\n![[${linkForPath(secondPath)}]]`
		const harness = createBurstProductionHarness({
			filePaths: [rawPath, secondPath],
			content,
			linkForPath,
			imageOutput: 'html',
		})
		const { editor, files, plugin } = harness
		plugin.settings.imageNamePattern = 'rename'
		chooseRename({ action: 'cancel', applyToRemaining: true })

		await runCreateBurst(harness, files, false)

		expect(editor.getValue()).toContain(`<img src="${encodedPath}"`)
		expect(editor.getValue()).not.toContain('<img src="../')
		expect(editor.getValue()).toContain('raw%2520%20folder')
		expect(editor.getValue()).toContain('%C4%90%E1%BB%8Dc')
		expect(editor.getValue()).toContain('image%25.png')
	})

	it('processes GIF, SVG, PNG, and JPEG in one burst in task order', async () => {
		const paths = ['assets/animated.gif', 'assets/diagram.svg', 'assets/hero.png', 'assets/photo.jpeg']
		const content = paths.map(path => `![[${path}]]`).join('\n')
		const harness = createBurstProductionHarness({ filePaths: paths, content, imageOutput: 'html' })
		const { editor, files, plugin } = harness
		plugin.settings.imageNamePattern = 'rename'
		chooseRename({ action: 'cancel', applyToRemaining: true })

		await runCreateBurst(harness, files, false)

		expect(editor.getValue()).toBe([
			renderFigure({ src: 'assets/animated.gif', stem: 'animated', width: 80 }),
			renderFigure({ src: 'assets/diagram.svg', stem: 'diagram', width: 80 }),
			renderFigure({ src: 'assets/hero.png', stem: 'hero', width: 80 }),
			renderFigure({ src: 'assets/photo.jpeg', stem: 'photo', width: 80 }),
		].join('\n\n'))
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
		const harness = createBurstProductionHarness({ sourcePath, filePaths: [filePath], content: `![[${filePath}]]` })
		const { editor, files: [file], plugin } = harness

		plugin.settings.imageNamePattern = file.basename
		chooseRename({ action: 'cancel', applyToRemaining: false })
		await runCreateBurst(harness, [file], false)
		const encodedPath = filePath.split('/').map(segment => encodeURIComponent(segment)).join('/')

		expect(editor.getValue()).toContain(`<img src="${encodedPath}"`)
	})
})

it('preserves an outside append when batch renaming from Reading view', async () => {
	const content = '![[assets/old.png]]'
	const appended = `${content}\nOutside edit`
	const harness = createBurstProductionHarness({
		filePaths: ['assets/old.png'], content, diskContent: appended,
		mode: 'preview', imageOutput: 'markdown',
	})

	const { diskContent, files: [file] } = harness
	const events = await registerDownloadEvents(harness)
	events.runCommand('batch-rename-all-images')

	await vi.waitFor(() => expect(diskContent()).toBe('![[assets/source.png]]\nOutside edit'))
	expect(file.path).toBe('assets/source.png')
})

const sharedFigure = (stem: string) => renderFigure({ src: `assets/${stem}.png`, stem, width: 80 })

function addClosedFigureNote(app: App, content = sharedFigure('old')) {
	const note = createFile('notes/shared.md')
	const { process, read, getAbstractFileByPath, getMarkdownFiles } = app.vault
	const { getFileCache } = app.metadataCache
	Object.assign(app.vault, {
		getMarkdownFiles: () => [...getMarkdownFiles(), note],
		getAbstractFileByPath: (path: string) => path === note.path ? note : getAbstractFileByPath(path),
		read: (file: TFile) => file === note ? Promise.resolve(content) : read(file),
		process: (file: TFile, transform: (value: string) => string) => file === note
			? Promise.resolve(content = transform(content)) : process(file, transform),
	})
	Object.assign(app.metadataCache, {
		getFileCache: (file: TFile) => file === note ? cachedMetadataFor(content).cache : getFileCache(file),
	})
	return () => content
}

it.each(['', '> '])('retargets a generated figure with prefix %j in a closed note', async prefix => {
	const body = (stem: string) => sharedFigure(stem).split('\n').map(line => prefix + line).join('\r\n')
	const harness = createBurstProductionHarness({ filePaths: ['assets/old.png'], content: '![[assets/old.png]]' })
	const otherText = addClosedFigureNote(harness.app, `Shared image\n\n${body('old')}\n`)
	const events = await registerDownloadEvents(harness)
	events.runCommand(instantBatchCommand)
	await vi.waitFor(() => expect(otherText()).toBe(`Shared image\n\n${body('source')}\n`))
	expect(harness.diskContent()).toBe(sharedFigure('source'))
})

it.each([
	['padded fenced example', ['> ~~~html', '>'], ['>', '> ~~~']],
	['padded comment', ['> <!--', '>'], ['>', '> -->']],
	['comment marker in a code span', ['> `<!--`', '>'], []],
])('leaves figures in a closed quote containing a %s and retargets a plain quote', async (_label, before, after) => {
	const quoted = (stem: string) => sharedFigure(stem).replace(/^/gm, '> ')
	const note = (plain: string) => [...before, quoted('old'), ...after, '', quoted(plain)].join('\n')
	const harness = createBurstProductionHarness({ filePaths: ['assets/old.png'], content: '' })
	const otherText = addClosedFigureNote(harness.app, note('old'))
	await registerDownloadEvents(harness)
	await harness.app.fileManager.renameFile(harness.files[0], 'assets/new.png')
	await vi.waitFor(() => expect(otherText()).toBe(note('new')))
})

it.each(['succeeds', 'moves then throws'])('retargets a generated figure in another note after a create rename that %s', async outcome => {
	const harness = createBurstProductionHarness({ filePaths: ['assets/old.png'], content: '![[assets/old.png]]', imageOutput: 'markdown' })
	const { app, files: [file] } = harness
	const otherText = addClosedFigureNote(app)
	if (outcome === 'moves then throws') {
		const { renameFile } = app.fileManager
		vi.spyOn(app.fileManager, 'renameFile').mockImplementation(async (target, path) => {
			await renameFile(target, path)
			throw new Error('after move')
		})
	}
	await runCreateBurst(harness, [file], true)
	expect(harness.diskContent()).toBe('![[assets/source.png]]')
	await vi.waitFor(() => expect(otherText()).toBe(sharedFigure('source')))
})

it('retargets chained manual renames in one closed-note pass, including reuse of a vacated name', async () => {
	const harness = createBurstProductionHarness({ filePaths: ['assets/old.png', 'assets/other.png'], content: '' })
	const { app, files: [first, second] } = harness
	const folderControl = sharedFigure('folder')
	const otherText = addClosedFigureNote(app, [sharedFigure('old'), sharedFigure('other'), folderControl].join('\n\n'))
	const events = await registerDownloadEvents(harness)
	const scan = vi.spyOn(app.vault, 'getMarkdownFiles')
	events.rename(new MockTAbstractFile(), 'assets/folder.png')
	await app.fileManager.renameFile(second, 'assets/new.bin')
	await app.fileManager.renameFile(first, 'assets/other.png')
	await app.fileManager.renameFile(first, 'assets/final.png')
	const expected = [sharedFigure('final'), renderFigure({ src: 'assets/new.bin', stem: 'new', width: 80 }), folderControl]
	await vi.waitFor(() => expect(otherText()).toBe(expected.join('\n\n')))
	expect(scan).toHaveBeenCalledTimes(1)
})

it('retargets an earlier move when unloaded in the next rename dialog', async () => {
	const paths = ['assets/old.png', 'assets/later.png']
	const harness = createBurstProductionHarness({ filePaths: paths, content: paths.map(path => `![[${path}]]`).join('\n') })
	const otherText = addClosedFigureNote(harness.app)
	dialogDecision = modal => {
		if (modal.hasRemaining) return { action: 'rename', name: 'first', applyToRemaining: false }
		harness.plugin.onunload()
		return { action: 'cancel', applyToRemaining: false }
	}
	await runCreateBurst(harness, harness.files, false)
	expect(harness.diskContent()).toBe('![[assets/first.png]]\n![[assets/later.png]]')
	await vi.waitFor(() => expect(otherText()).toBe(sharedFigure('first')))
})

it('retargets a closed note when processing the source figure fails', async () => {
	const harness = createBurstProductionHarness({ filePaths: ['assets/old.png'], content: sharedFigure('old'), imageOutput: 'markdown' })
	const otherText = addClosedFigureNote(harness.app)
	const unreadable = createFile('notes/unreadable.md')
	const { process, getMarkdownFiles } = harness.app.vault
	vi.spyOn(harness.app.vault, 'getMarkdownFiles').mockReturnValue([unreadable, ...getMarkdownFiles()])
	vi.spyOn(harness.app.vault, 'process').mockImplementation(async (file, transform) => {
		if (file === harness.sourceFile || file === unreadable) throw new Error('note write failed')
		return process(file, transform)
	})
	const events = await registerDownloadEvents(harness)
	events.runCommand(instantBatchCommand)
	await vi.waitFor(() => expect(otherText()).toBe(sharedFigure('source')))
	for (const note of [unreadable, harness.sourceFile]) {
		expect(console.error).toHaveBeenCalledWith(`Could not retarget figures in ${note.path}`, expect.any(Error))
	}
	expect(noticeMessages).toEqual(['Could not update attachment figures'])
})

it('retargets a closed figure note when its first index arrives after the drain starts', async () => {
	const harness = createBurstProductionHarness({ filePaths: ['assets/old.png'], content: '' })
	const { app, files: [file], sourceFile } = harness
	const otherText = addClosedFigureNote(app)
	const [, note] = app.vault.getMarkdownFiles()
	const events = await registerDownloadEvents(harness)
	const { getFileCache } = app.metadataCache
	const cache = vi.spyOn(app.metadataCache, 'getFileCache').mockImplementation(file => file === sourceFile ? getFileCache(file) : null)
	vi.useFakeTimers()
	try {
		await app.fileManager.renameFile(file, 'assets/new.png')
		await vi.advanceTimersByTimeAsync(100)
		cache.mockRestore()
		events.changed(note, otherText())
		await vi.advanceTimersByTimeAsync(0)
		expect(otherText()).toBe(sharedFigure('new'))
	} finally {
		vi.useRealTimers()
	}
})

it.each(['a written figure is not indexed yet', 'its image type is no longer allowed'] as const)('retargets a closed figure note when %s', async scenario => {
	const harness = createBurstProductionHarness({ filePaths: ['assets/old.png'], content: '' })
	const { app, files: [file], plugin } = harness
	const otherText = addClosedFigureNote(app)
	const [, note] = app.vault.getMarkdownFiles()
	const events = await registerDownloadEvents(harness)
	const { getFileCache } = app.metadataCache
	const stale = scenario === 'a written figure is not indexed yet'
	const cache = vi.spyOn(app.metadataCache, 'getFileCache').mockImplementation(target => stale && target === note ? { sections: [] } : getFileCache(target))
	if (stale) events.modify(note)
	else plugin.attachmentTypes.images = plugin.attachmentTypes.images.filter(extension => extension !== 'png')
	vi.useFakeTimers()
	try {
		await app.fileManager.renameFile(file, 'assets/new.png')
		await vi.advanceTimersByTimeAsync(100)
		cache.mockRestore()
		if (stale) events.changed(note, otherText())
		await vi.advanceTimersByTimeAsync(0)
		expect(otherText()).toBe(sharedFigure('new'))
	} finally {
		vi.useRealTimers()
	}
})

it('retargets a figure in a closed note once its link update is indexed, including moves queued during the wait', async () => {
	const harness = createBurstProductionHarness({ filePaths: ['assets/old.png', 'assets/other.png'], content: '![[assets/old.png]]', imageOutput: 'markdown' })
	const { app, sourceFile, files } = harness
	const note = createFile('notes/closed.md')
	const body = (link: string, first: string, second: string) =>
		`[[assets/${link}.png]]\n\n${sharedFigure(first)}\n\n${sharedFigure(second)}`
	let text = body('old', 'old', 'other')
	let closedCache = cachedMetadataFor(text).cache
	const { read, process, getAbstractFileByPath } = app.vault
	const { getFileCache } = app.metadataCache
	const events = await registerDownloadEvents(harness)
	const readClosed = vi.fn(() => Promise.resolve(text))
	Object.assign(app.vault, {
		getMarkdownFiles: () => [sourceFile, note],
		getAbstractFileByPath: (path: string) => path === note.path ? note : getAbstractFileByPath(path),
		read: (file: TFile) => file === note ? readClosed() : read(file),
		process: async (file: TFile, transform: (text: string) => string) => {
			if (file !== note) return process(file, transform)
			const updated = transform(text)
			if (text !== updated) {
				text = updated
				events.modify(note)
				closedCache = cachedMetadataFor(text).cache
				events.changed(note, text)
			}
			return text
		},
	})
	Object.assign(app.metadataCache, { getFileCache: (file: TFile) => file === note ? closedCache : getFileCache(file) })
	events.runCommand(instantBatchCommand)
	await settle()
	text = body('source', 'old', 'other')
	events.modify(note)
	await vi.waitFor(() => expect(readClosed).toHaveBeenCalled())
	expect(text).toBe(body('source', 'old', 'other'))

	await app.fileManager.renameFile(files[1], 'assets/later.png')
	await app.fileManager.renameFile(files[0], 'assets/other.png')
	text = body('other', 'old', 'other')
	events.modify(note)
	harness.plugin.onunload()
	closedCache = cachedMetadataFor(text).cache
	events.changed(note, text)
	await vi.waitFor(() => expect(text).toBe(body('other', 'other', 'later')))
})

it('batch renames a note with no metadata change since load', async () => {
	const harness = createBurstProductionHarness({
		filePaths: ['assets/old.png'], content: '![[assets/old.png]]',
		imageOutput: 'markdown',
	})
	const { diskContent, files: [file] } = harness
	const events = await registerDownloadEvents(harness)

	events.runCommand('batch-rename-all-images')

	await vi.waitFor(() => expect(diskContent()).toBe('![[assets/source.png]]'))
	expect(noticeMessages).toEqual([])
	expect(file.path).toBe('assets/source.png')
})

it('continues to an image after a non-image embed', async () => {
	const { diskContent, files, plugin } = createBurstProductionHarness({
		filePaths: ['assets/report.pdf', 'assets/old.png'],
		content: '![[assets/report.pdf]]\n![[assets/old.png]]',
		imageOutput: 'markdown',
	})
	await plugin.batchRenameAllImages()

	expect(files.map(file => file.path)).toEqual(['assets/report.pdf', 'assets/source.png'])
	expect(diskContent()).toBe('![[assets/report.pdf]]\n![[assets/source.png]]')
})

it('renames an attachment when the stored exclude pattern is invalid', async () => {
	const harness = createBurstProductionHarness({ filePaths: ['assets/old.png'], content: '' })
	const { app, files: [file], plugin, sourceFile } = harness
	plugin.settings.excludeExtensionPattern = '['
	plugin.settings.autoRename = true
	const events = await registerDownloadEvents(harness)

	events.create(file)
	const content = '![[assets/old.png]]'
	await app.vault.process(sourceFile, () => content)
	events.index(content)
	await vi.waitFor(() => expect(file.path).toBe('assets/source.png'))
})

it('uses the next duplicate number across filename cases', async () => {
	const { diskContent, files: [file], plugin } = createBurstProductionHarness({
		filePaths: ['assets/old.png', 'assets/SOURCE.PNG', 'assets/SOURCE-3.PNG'],
		content: '![[assets/old.png]]', imageOutput: 'markdown',
	})

	await plugin.batchRenameAllImages()

	expect(file.path).toBe('assets/source-4.png')
	expect(diskContent()).toBe('![[assets/source-4.png]]')
})

it('lists only canonical figures in plain one-level quotes during the batch scan', async () => {
	const quoted = (stem: string, prefix = '> ') => sharedFigure(stem).replace(/^/gm, prefix)
	const content = [
		quoted('edited').replace('> <img', '>  <img'),
		['> <!--', '>', quoted('hidden'), '>', '> -->'].join('\n'),
		['> ~~~html', '>', quoted('example'), '>', '> ~~~'].join('\n'),
		quoted('nested', '> > '),
		['> text', quoted('adjacent')].join('\n'),
		quoted('old'),
	].join('\n\n')
	const harness = createBurstProductionHarness({ filePaths: ['assets/old.png', 'assets/edited.png', 'assets/hidden.png', 'assets/example.png', 'assets/nested.png', 'assets/adjacent.png'], content })
	expect(await harness.plugin.scanBatchAttachments(harness.view, harness.sourceFile)).toEqual([harness.files[0]])
})

it('updates generated figures at their exact vault paths in Markdown mode', async () => {
	const decoy = createFile('notes/deep/assets/image.png')
	const content = renderFigure({ src: 'assets/image.png', stem: 'image', width: 50 })
	const harness = createBurstProductionHarness({
		sourcePath: 'notes/deep/source.md', filePaths: ['assets/image.png'], content,
		metadataResolve: () => decoy,
		imageOutput: 'markdown',
	})

	const { diskContent, editor, files: [file], plugin } = harness
	await registerDownloadEvents(harness)
	await plugin.batchRenameAllImages()

	expect(file.path).toBe('assets/source.png')
	expect(decoy.path).toBe('notes/deep/assets/image.png')
	const expected = renderFigure({ src: 'assets/source.png', stem: 'source', width: 50 })
	await vi.waitFor(() => expect(diskContent()).toBe(expected))
	expect(editor.getValue()).toBe(expected)
})

it('renames only embedded files present in the index after saving the Source view', async () => {
	const embed = '![[old.png#anchor]]'
	const content = ['`![[code.png]]`', '', '    ![[indented.png]]', '', '![[unindexed.png]]', '', embed].join('\n')
	const harness = createBurstProductionHarness({
		filePaths: ['assets/old.png', 'assets/code.png', 'assets/indented.png', 'assets/unindexed.png'],
		content, diskContent: '', imageOutput: 'markdown', manualIndex: true,
		linkForPath: path => path.split('/').pop() ?? path,
	})
	const { diskContent, files } = harness
	const events = await registerDownloadEvents(harness)

	events.runCommand('batch-rename-all-images')
	await settle()
	expect(files[0].path).toBe('assets/old.png')
	events.index(content, { embeds: [{
		link: 'old.png#anchor', original: embed, position: positionIn(content, content.indexOf(embed), content.length),
	}] })

	await vi.waitFor(() => expect(diskContent()).toBe(content.replace('old.png', 'source.png')))
	expect(files.map(file => file.path)).toEqual(['assets/source.png', 'assets/code.png', 'assets/indented.png', 'assets/unindexed.png'])
})

it('gives overlapping Source and Reading batch commands the current disk index', async () => {
	const content = '![[assets/old.png]]'
	const harness = createBurstProductionHarness({ filePaths: ['assets/old.png'], content, diskContent: '', manualIndex: true })
	const { app, plugin, view, sourceFile, files: [file] } = harness
	const events = await registerDownloadEvents(harness)
	const readingView = Object.assign(new MockMarkdownView(), { file: sourceFile, getMode: () => 'preview' }) as unknown as MarkdownView
	let active = view
	Object.assign(app.workspace, { getLeavesOfType: () => [{ view }, { view: readingView }], getActiveViewOfType: () => active })

	events.runCommand(instantBatchCommand)
	active = readingView
	events.runCommand(patternBatchCommand)
	const [modal] = plugin.modals
	if (!(modal instanceof ImageBatchRenameModal)) throw new Error('Batch dialog did not open')
	const { tbody, rendered } = createBatchPreview()
	modal.invalidateBatchInput('namePattern', '^old$')
	modal.invalidateBatchInput('nameReplace', 'reading')
	const preview = modal.matchImageNames(tbody)

	await settle()
	expect(file.path).toBe('assets/old.png')
	expect(rendered).not.toContain('reading.png')
	events.index(content)
	await preview
	expect(rendered).toContain('reading.png')
	await settle()
	expect(file.path).toBe('assets/source.png')
})

it('keeps waiting when an index event for an earlier save arrives after the batch saves', async () => {
	const content = '![[assets/old.png]]'
	const harness = createBurstProductionHarness({ filePaths: ['assets/old.png'], content, diskContent: '', manualIndex: true })
	const { files: [file] } = harness
	const events = await registerDownloadEvents(harness)

	events.runCommand(instantBatchCommand)
	await settle()
	events.index('')
	await settle()
	expect(file.path).toBe('assets/old.png')
	events.index(content)

	await vi.waitFor(() => expect(file.path).toBe('assets/source.png'))
})

it('ends the batch index wait when another writer replaces the save before indexing', async () => {
	const content = '![[assets/old.png]]'
	const synced = `${content}\nSynced`
	const harness = createBurstProductionHarness({ filePaths: ['assets/old.png'], content, diskContent: '', manualIndex: true })
	const { app, sourceFile, files: [file] } = harness
	const events = await registerDownloadEvents(harness)

	events.runCommand(instantBatchCommand)
	await settle()
	await app.vault.process(sourceFile, () => synced)
	events.index(synced)

	await vi.waitFor(() => expect(file.path).toBe('assets/source.png'))
})

it('waits for an embed typed during a batch save to be indexed', async () => {
	const content = '![[assets/old.png]]'
	const harness = createBurstProductionHarness({ filePaths: ['assets/old.png'], content: '', manualIndex: true })
	const { view, files: [file] } = harness
	const save = view.save.bind(view)
	let releaseSave = () => {}
	const heldSave = new Promise<void>(resolve => { releaseSave = resolve })
	vi.spyOn(view, 'save').mockImplementationOnce(async () => { await heldSave; await save() })
	const events = await registerDownloadEvents(harness)

	events.runCommand(instantBatchCommand)
	view.editor.transaction({ changes: [{ from: { line: 0, ch: 0 }, to: { line: 0, ch: 0 }, text: content }] })
	releaseSave()
	await settle()
	expect(harness.diskContent()).toBe(content)
	expect(file.path).toBe('assets/old.png')
	events.index(content)

	await vi.waitFor(() => expect(file.path).toBe('assets/source.png'))
})

it('converts a batch image that moved before Obsidian reported a rename error', async () => {
	const harness = createBurstProductionHarness({ filePaths: ['assets/old.png'], content: '![[assets/old.png]]' })
	const { app, files: [file] } = harness
	const rename = app.fileManager.renameFile.bind(app.fileManager)
	vi.spyOn(app.fileManager, 'renameFile').mockImplementation(async (target, destination) => {
		await rename(target, destination)
		throw new Error('unavailable')
	})
	const events = await registerDownloadEvents(harness)

	events.runCommand(instantBatchCommand)

	await vi.waitFor(() => expect(noticeMessages).toEqual(['An attachment was renamed, but Obsidian reported an error during the rename.']))
	expect(file.path).toBe('assets/source.png')
	expect(harness.diskContent()).toBe(renderFigure({ src: file.path, stem: 'source', width: 80 }))
})

it.each([['production', 0], ['development', 2]] as const)('adds the batch ribbon shortcuts only outside production (%s)', async (build, count) => {
	vi.stubEnv('BUILD_ENV', build)
	const harness = createBurstProductionHarness({ filePaths: [], content: '' })
	let ribbon: ReturnType<typeof vi.fn> | undefined
	await registerDownloadEvents(harness, true, () => { ribbon = vi.spyOn(harness.plugin, 'addRibbonIcon') as unknown as ReturnType<typeof vi.fn> })
	vi.unstubAllEnvs()

	expect(ribbon).toHaveBeenCalledTimes(count)
})

it('abandons a waiting batch scan when the initiating pane leaves the note', async () => {
	const content = '![[assets/old.png]]'
	const harness = createBurstProductionHarness({ filePaths: ['assets/old.png'], content, diskContent: '', manualIndex: true })
	const { plugin, view, sourceFile, files: [file] } = harness
	const events = await registerDownloadEvents(harness)

	const batch = plugin.batchRenameAllImages()
	await settle()
	view.file = createFile('Other.md')
	events.fileOpen()
	await batch
	expect(file.path).toBe('assets/old.png')

	view.file = sourceFile
	events.index(content)
	await plugin.batchRenameAllImages()
	expect(file.path).toBe('assets/source.png')
})

it('releases the index wait when the save fails, so a later clean scan runs', async () => {
	const content = '![[assets/old.png]]'
	const harness = createBurstProductionHarness({ filePaths: ['assets/old.png'], content, diskContent: '' })
	const { view, files: [file] } = harness
	const save = view.save.bind(view)
	vi.spyOn(view, 'save').mockRejectedValueOnce(new Error('unavailable'))
	const events = await registerDownloadEvents(harness)

	events.runCommand('batch-rename-all-images')
	await settle()
	expect(noticeMessages).toEqual(['Could not save or read the active note before batch rename'])
	expect(file.path).toBe('assets/old.png')
	await save()
	events.runCommand('batch-rename-all-images')

	await vi.waitFor(() => expect(file.path).toBe('assets/source.png'))
})

it('stops a batch quietly when unloaded while waiting for the saved note to be indexed', async () => {
	const content = '![[assets/old.png]]'
	const harness = createBurstProductionHarness({ filePaths: ['assets/old.png'], content, diskContent: '', manualIndex: true })
	const { plugin, files: [file] } = harness
	const events = await registerDownloadEvents(harness)

	events.runCommand('batch-rename-all-images')
	await settle()
	plugin.onunload()
	await settle()

	expect(file.path).toBe('assets/old.png')
	expect(noticeMessages).toEqual([])
})

it('lets files linked one at a time behind an open dialog share Apply to remaining files', async () => {
	const paths = ['assets/one.png', 'assets/two.png', 'assets/three.png']
	const harness = createBurstProductionHarness({ filePaths: paths, content: '', imageOutput: 'markdown' })
	const { editor, files, view } = harness
	const events = await registerDownloadEvents(harness)
	let release: () => void = () => undefined
	const held = new Promise<void>(resolve => { release = resolve })
	const remaining: boolean[] = []
	dialogDecision = async modal => {
		remaining.push(modal.hasRemaining)
		if (remaining.length === 1) {
			await held
			return { action: 'rename', name: 'first', applyToRemaining: false }
		}
		return { action: 'rename', name: 'rest', applyToRemaining: true }
	}

	for (const file of files) {
		events.create(file)
		editor.transaction({ changes: [{ from: { line: 0, ch: 0 }, to: { line: 0, ch: 0 }, text: `![[${file.path}]]\n` }] })
		await view.save()
		events.editorChange()
		await settle()
	}
	release()

	await vi.waitFor(() => expect(files.map(file => file.basename)).toEqual(['first', 'rest', 'source']))
	expect(remaining).toEqual([false, true])
})

it('leaves a queued file pending when its link is removed while an earlier dialog is open', async () => {
	const harness = createBurstProductionHarness({ filePaths: ['assets/one.png', 'assets/two.png'], content: '', imageOutput: 'markdown' })
	const { editor, files: [one, two], view } = harness
	const events = await registerDownloadEvents(harness)
	let release: () => void = () => undefined
	const held = new Promise<void>(resolve => { release = resolve })
	dialogDecision = async () => {
		await held
		return { action: 'rename', name: 'renamed', applyToRemaining: false }
	}
	const link = (file: TFile) => {
		events.create(file)
		editor.transaction({ changes: [{ from: { line: 0, ch: 0 }, to: { line: 0, ch: 0 }, text: `![[${file.path}]]\n` }] })
		void view.save()
		events.editorChange()
	}

	link(one)
	await settle()
	link(two)
	await settle()
	editor.transaction({ changes: [{ from: { line: 0, ch: 0 }, to: { line: 1, ch: 0 }, text: '' }] })
	await view.save()
	release()

	await vi.waitFor(() => expect(one.basename).toBe('renamed'))
	await settle()
	expect(two.path).toBe('assets/two.png')
})

it('lets the editor load a rename before a later file saves the note', async () => {
	const harness = createBurstProductionHarness({ filePaths: ['assets/one.png', 'assets/two.png'], content: '# Note\n', deferModify: true, imageOutput: 'markdown' })
	const { app, editor, files: [one, two], plugin, view } = harness
	const events = await registerDownloadEvents(harness)
	plugin.settings.autoRename = true
	const append = (file: TFile) => {
		const end = editor.offsetToPos(editor.getValue().length)
		editor.transaction({ changes: [{ from: end, to: end, text: `![[${file.path}]]\n` }] })
	}
	// Obsidian links the next dropped file as soon as the first rename returns, before the editor loads it.
	const rename = app.fileManager.renameFile.bind(app.fileManager)
	vi.spyOn(app.fileManager, 'renameFile').mockImplementationOnce(async (file, path) => {
		await rename(file, path)
		events.create(two)
		append(two)
		events.editorChange()
	})

	events.create(one)
	append(one)
	events.editorChange()
	await vi.waitFor(() => expect(one.path).toBe('assets/source.png'))
	await settle()
	expect(harness.diskContent()).toBe('# Note\n![[assets/source.png]]\n')

	// The harness reloads the editor from disk instead of merging, so the link is added again before the autosave.
	await new Promise(resolve => setTimeout(resolve, 10))
	append(two)
	await view.save()
	events.index(harness.diskContent())
	await vi.waitFor(() => expect(two.path).toBe('assets/source-1.png'))
	expect(harness.diskContent()).toBe('# Note\n![[assets/source.png]]\n![[assets/source-1.png]]\n')
})

it('does not save a stale editor over newer note text before a batch command', async () => {
	const harness = createBurstProductionHarness({ filePaths: ['assets/old.png'], content: '![[assets/old.png]]', deferModify: true, imageOutput: 'markdown' })
	const { app, editor, sourceFile, files: [file] } = harness
	const events = await registerDownloadEvents(harness)
	editor.transaction({ changes: [{ from: { line: 0, ch: 0 }, to: { line: 0, ch: 0 }, text: 'typed ' }] })
	await app.vault.process(sourceFile, () => '![[assets/old.png]]\n\nnewer')

	events.runCommand(instantBatchCommand)

	await vi.waitFor(() => expect(file.path).toBe('assets/source.png'))
	expect(harness.diskContent()).toBe('![[assets/source.png]]\n\nnewer')
})

it('saves the pane that runs a batch command when another pane shows the same note', async () => {
	const harness = createBurstProductionHarness({ filePaths: ['assets/photo.png'], content: '', imageOutput: 'markdown' })
	const { app, editor, view, files: [file] } = harness
	const events = await registerDownloadEvents(harness)
	Object.assign(app.workspace, { getLeavesOfType: () => [{ view: Object.assign(new MockMarkdownView(), view) }, { view }] })
	editor.transaction({ changes: [{ from: { line: 0, ch: 0 }, to: { line: 0, ch: 0 }, text: '![[assets/photo.png]]' }] })

	events.runCommand(instantBatchCommand)

	await vi.waitFor(() => expect(file.path).toBe('assets/source.png'))
})

it('leaves a file pending when its link is removed while an earlier file of a confirmed group is renamed', async () => {
	const paths = ['assets/first.png', 'assets/second.png']
	const harness = createBurstProductionHarness({ filePaths: paths, content: paths.map(path => `![[${path}]]`).join('\n'), imageOutput: 'markdown' })
	const { app, sourceFile, files: [first, second] } = harness
	chooseRename({ action: 'rename', name: 'confirmed', applyToRemaining: true })
	const rename = app.fileManager.renameFile.bind(app.fileManager)
	vi.spyOn(app.fileManager, 'renameFile').mockImplementationOnce(async (file, path) => {
		await app.vault.process(sourceFile, text => text.replace('\n![[assets/second.png]]', ''))
		await rename(file, path)
	})

	await runCreateBurst(harness, [first, second], false)
	await settle()

	expect(first.path).toBe('assets/confirmed.png')
	expect(second.path).toBe('assets/second.png')
	expect(harness.plugin.pendingRenameRequests.map(request => request.file)).toEqual([second])
})

it('does not rename a batch file whose embed is removed while its format is read', async () => {
	const harness = createBurstProductionHarness({ filePaths: ['assets/photo.png'], content: '![[assets/photo.png]]', imageOutput: 'markdown' })
	const { app, sourceFile, files: [file] } = harness
	const events = await registerDownloadEvents(harness)
	let finish = () => {}
	vi.spyOn(app.vault, 'readBinary').mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(new ArrayBuffer(0)) }))

	events.runCommand(instantBatchCommand)
	await settle()
	await app.vault.process(sourceFile, () => 'removed')
	finish()
	await settle()

	expect(file.path).toBe('assets/photo.png')
	expect(noticeMessages).toEqual(['Could not revalidate photo.png in the active note'])
})

it('checks each batch file against the note after earlier renames', async () => {
	const harness = createBurstProductionHarness({ filePaths: ['assets/one.png', 'assets/two.png'], content: '![[assets/one.png]]\n![[assets/two.png]]', imageOutput: 'markdown' })
	const { app, sourceFile, files: [one, two] } = harness
	const events = await registerDownloadEvents(harness)
	const rename = app.fileManager.renameFile.bind(app.fileManager)
	vi.spyOn(app.fileManager, 'renameFile').mockImplementationOnce(async (file, path) => {
		await rename(file, path)
		await app.vault.process(sourceFile, text => text.replace('\n![[assets/two.png]]', ''))
	})

	events.runCommand(instantBatchCommand)

	await vi.waitFor(() => expect(one.path).toBe('assets/source.png'))
	await settle()
	expect(two.path).toBe('assets/two.png')
	expect(noticeMessages).toContain('Could not revalidate two.png in the active note')
})

it('keeps a linked file pending when reading its note fails', async () => {
	const harness = createBurstProductionHarness({ filePaths: ['assets/one.png'], content: '', imageOutput: 'markdown' })
	const { app, editor, files: [one], plugin } = harness
	const events = await registerDownloadEvents(harness)
	plugin.settings.autoRename = true
	vi.mocked(app.vault.read).mockRejectedValueOnce(new Error('read failed'))

	events.create(one)
	editor.transaction({ changes: [{ from: { line: 0, ch: 0 }, to: { line: 0, ch: 0 }, text: '![[assets/one.png]]' }] })
	events.editorChange()
	await settle()
	expect(noticeMessages).toEqual(['Could not process attachment renames'])
	events.editorChange()

	await vi.waitFor(() => expect(one.path).toBe('assets/source.png'))
})

it('opens no rename dialog when the plugin unloads during the format read', async () => {
	const harness = createBurstProductionHarness({ filePaths: ['assets/photo.png'], content: '', imageOutput: 'markdown' })
	const { app, editor, plugin, files: [file] } = harness
	const events = await registerDownloadEvents(harness)
	let release: () => void = () => undefined
	vi.spyOn(app.vault, 'readBinary').mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(new ArrayBuffer(0)) }))
	const dialog = vi.fn(() => ({ action: 'cancel', applyToRemaining: false }) as const)
	dialogDecision = dialog

	events.create(file)
	editor.transaction({ changes: [{ from: { line: 0, ch: 0 }, to: { line: 0, ch: 0 }, text: '![[assets/photo.png]]' }] })
	events.editorChange()
	await vi.waitFor(() => expect(app.vault.readBinary).toHaveBeenCalled())
	plugin.onunload()
	release()
	await settle()

	expect(dialog).not.toHaveBeenCalled()
})

it('leaves a file linked during the save for the next run', async () => {
	const harness = createBurstProductionHarness({ filePaths: ['assets/one.png', 'assets/two.png'], content: '', imageOutput: 'markdown' })
	const { editor, files: [one, two], plugin, view } = harness
	const events = await registerDownloadEvents(harness)
	plugin.settings.autoRename = true
	const append = (file: TFile) => {
		const end = editor.offsetToPos(editor.getValue().length)
		editor.transaction({ changes: [{ from: end, to: end, text: `![[${file.path}]]\n` }] })
	}
	const save = view.save.bind(view)
	// Obsidian links the next dropped file while the save is writing, so the saved text lacks it.
	vi.spyOn(view, 'save').mockImplementationOnce(async () => {
		const saving = save()
		events.create(two)
		append(two)
		await saving
	})

	events.create(one)
	append(one)
	events.editorChange()
	// The confirmed rename saves the editor, so a later run renames the second file after the first.
	await vi.waitFor(() => expect([one.path, two.path]).toEqual(['assets/source.png', 'assets/source-1.png']))
})

it('renames a dialog-confirmed file with its format at confirmation', async () => {
	const harness = createBurstProductionHarness({ filePaths: ['assets/photo.png'], content: '', imageOutput: 'markdown' })
	const { app, editor, files: [file] } = harness
	const bytes = (text: string) => Uint8Array.from(text, character => character.charCodeAt(0)).buffer
	const readBinary = vi.spyOn(app.vault, 'readBinary').mockResolvedValue(bytes('\x89PNG\r\n\x1a\n'))
	const events = await registerDownloadEvents(harness)
	dialogDecision = () => {
		readBinary.mockResolvedValue(bytes('RIFF\x00\x00\x00\x00WEBP'))
		return { action: 'rename', name: 'cover', applyToRemaining: false }
	}

	events.create(file)
	editor.transaction({ changes: [{ from: { line: 0, ch: 0 }, to: { line: 0, ch: 0 }, text: '![[assets/photo.png]]' }] })
	events.editorChange()

	await vi.waitFor(() => expect(file.path).toBe('assets/cover.webp'))
})

const instantBatchCommand = 'batch-rename-all-images'
const patternBatchCommand = 'batch-rename-embeded-files'
const settle = () => new Promise<void>(resolve => setImmediate(resolve))

it('ignores startup, folder, note, excluded and no-view create events', async () => {
	const paths = ['assets/old.png', 'assets/new.MD', 'assets/excluded.pdf', 'assets/no-view.png']
	const content = paths.map(path => `![[${path}]]`).join('\n')
	const harness = createBurstProductionHarness({ filePaths: paths, content })
	const { app, files, plugin } = harness
	plugin.settings.autoRename = true
	plugin.settings.excludeExtensionPattern = '^pdf$'
	files[0].stat.ctime -= 2000
	const events = await registerDownloadEvents(harness)

	events.create(new MockTAbstractFile())
	for (const file of files.slice(0, 3)) events.create(file)
	events.emptyEditorChange()
	await settle()

	Object.assign(app.workspace, { getLeavesOfType: () => [] })
	events.fileOpen()
	events.create(files[3])
	events.index(content)
	await settle()
	expect(files.map(file => file.path)).toEqual(paths)
	expect(harness.diskContent()).toBe(content)
	expect(noticeMessages).toEqual([])
})

it('reports missing notes for both batch commands', async () => {
	const harness = createBurstProductionHarness({ filePaths: [], content: '' })
	const events = await registerDownloadEvents(harness, false)
	events.runCommand(patternBatchCommand)
	events.runCommand(instantBatchCommand)
	expect(noticeMessages).toEqual(['Error: No active file found.', 'Error: No active file found.'])
})

it.each([
	['no images', 'no images', 'report.pdf', '![[assets/report.pdf]]', []],
	['unknown', 'source', 'archive.xyz', '![[assets/archive.xyz]]', []],
	['unresolved', 'source', 'old.png', '![[missing.png]]', []],
	['empty name', '...', 'old.png', '![[assets/old.png]]', ['Failed to batch rename images: the generated name is not meaningful']],
] as const)('handles the %s batch command case without changing the note', async (_label, pattern, name, content, notices) => {
	const path = `assets/${name}`
	const harness = createBurstProductionHarness({ filePaths: [path], content })
	harness.plugin.settings.imageNamePattern = pattern
	const events = await registerDownloadEvents(harness)
	events.runCommand(instantBatchCommand)
	await settle()
	expect(harness.files[0].path).toBe(path)
	expect(harness.diskContent()).toBe(content)
	expect(noticeMessages).toEqual(notices)
})

it.each([instantBatchCommand, patternBatchCommand])('%s converts already-named images without renaming them', async command => {
	const filePaths = ['assets/source.webp', 'assets/source.png', 'assets/source.pdf']
	const [webp, png, pdf] = filePaths
	const quoted = `> \n> [![alt](${webp})](https://substackcdn.com/image/full.jpeg)\n> `
	const linked = (path: string) => `[![alt](${path})](https://example.com/full.png)`
	const unchanged = [
		`Look: ![[${png}]]`,
		`![[${pdf}]]`,
		`> ![[${png}]]![[${webp}]]`,
		`![[${png}]] ![second][two]`,
		`![[${png}]]![](https://example.com/remote.png)`,
		`![[${png}]]![[${pdf}]]![[${png}]]`,
		`![[${png}]] ![](${webp}) with text`,
		`![[${png}]] [![](${webp})](https://example.com/page)`,
		`[two]: ${webp}`,
	].join('\n\n')
	const content = [
		quoted, `![[${png}]]`, `![[${png}]]![[${png}]]`,
		`  ![[${png}]] \t![](${webp})`, linked(png) + linked(webp),
	].join('\n\n') + '\n' + unchanged
	const harness = createBurstProductionHarness({ filePaths, content })
	const rename = vi.spyOn(harness.app.fileManager, 'renameFile')
	const events = await registerDownloadEvents(harness)
	const figure = (src: string) => renderFigure({ src, stem: 'source', width: 80 })
	const expected = [
		`> \n${figure(webp).replace(/^/gm, '> ')}\n> `, figure(png),
		figure(png), figure(png),
		figure(png), figure(webp),
		figure(png), figure(webp),
		unchanged,
	].join('\n\n')

	for (let run = 0; run < 2; run++) {
		events.runCommand(command)
		if (command === patternBatchCommand) {
			const [modal] = harness.plugin.modals
			if (!(modal instanceof ImageBatchRenameModal)) throw new Error('Batch dialog did not open')
			modal.invalidateBatchInput('namePattern', '^source$')
			await modal.matchImageNames(createBatchPreview().tbody)
			await modal.renameAll()
			modal.close()
		}
		await settle()
		expect(harness.diskContent()).toBe(expected)
	}
	expect(rename).not.toHaveBeenCalled()
	expect(noticeMessages).toEqual([])
})

it.each([
	['save', 'Could not save or read the active note before batch rename'],
	['read', 'Could not save or read the active note before batch rename'],
	['index', 'Could not save or read the active note before batch rename'],
	['resolution', 'Could not batch rename images'],
	['rename', 'Failed to rename source.png: Error: unavailable'],
] as const)('preserves text and reports a batch %s failure', async (step, notice) => {
	const path = 'assets/old.png'
	const content = `![[${path}]]`
	const harness = createBurstProductionHarness({ filePaths: [path], content })
	const { app, view } = harness
	const error = new Error('unavailable')
	if (step === 'save') vi.spyOn(view, 'save').mockRejectedValue(error)
	if (step === 'read') vi.spyOn(app.vault, 'read').mockRejectedValue(error)
	if (step === 'index') vi.spyOn(app.metadataCache, 'getFileCache').mockImplementation(() => { throw error })
	if (step === 'resolution') vi.spyOn(app.metadataCache, 'getFirstLinkpathDest').mockImplementation(() => { throw error })
	if (step === 'rename') vi.spyOn(app.fileManager, 'renameFile').mockRejectedValue(error)
	const events = await registerDownloadEvents(harness)

	events.runCommand(instantBatchCommand)
	await settle()
	expect(harness.files[0].path).toBe(path)
	expect(harness.diskContent()).toBe(content)
	expect(noticeMessages).toEqual([notice])
})

it.each([false, true])('renames successfully and preserves its Markdown link if the figure write fails (%s)', async unloaded => {
	const harness = createBurstProductionHarness({ filePaths: ['assets/old.png'], content: '![[assets/old.png]]' })
	const { app, plugin, files: [file] } = harness
	plugin.settings.disableRenameNotice = false
	vi.spyOn(app.vault, 'readBinary').mockRejectedValue(new Error('format read failed'))
	vi.spyOn(app.vault, 'process').mockImplementation(async () => {
		if (unloaded) plugin.onunload()
		throw new Error('figure write failed')
	})
	await runCreateBurst(harness, [file], true)
	expect(file.path).toBe('assets/source.png')
	expect(harness.diskContent()).toBe('![[assets/source.png]]')
	expect(noticeMessages).toEqual(unloaded
		? ['Renamed old.png to source.png']
		// The retarget pass and the conversion each report their failed write.
		: ['Renamed old.png to source.png', 'Could not update attachment figures', 'Could not update attachment figures'])
})

it.each([
	['invalid', 'Invalid attachment types; using defaults without overwriting the file', false],
	['unreadable', 'Could not read attachment types; using defaults without overwriting the file', false],
	['shipped missing', 'Attachment types file missing; created defaults', true],
	['write error', 'Could not create attachment types: Error: unavailable', false],
] as const)('loads with a %s attachment type file', async (scenario, notice, createsFile) => {
	const harness = createBurstProductionHarness({ filePaths: ['assets/old.png'], content: '![[assets/old.png]]', imageOutput: 'markdown' })
	const { app } = harness
	const path = `${harness.plugin.manifest.dir}/attachment-types.json`
	const disk = new Map(scenario === 'invalid' ? [[path, '{invalid']] : [])
	Object.assign(app.vault.adapter, {
		exists: async () => scenario === 'invalid' || scenario === 'unreadable',
		read: async (filename: string) => {
			const text = disk.get(filename)
			if (text === undefined && scenario !== 'write error') throw new Error('unavailable')
			return text ?? JSON.stringify(DEFAULT_ATTACHMENT_TYPE_CONFIG)
		},
		write: async (filename: string, text: string) => {
			if (scenario === 'write error') throw new Error('unavailable')
			disk.set(filename, text)
		},
	})
	const events = await registerDownloadEvents(harness)
	events.runCommand(instantBatchCommand)
	await settle()
	expect(harness.diskContent()).toBe('![[assets/source.png]]')
	expect(noticeMessages).toEqual([notice])
	if (createsFile) expect(JSON.parse(disk.get(path) ?? 'null')).toEqual(DEFAULT_ATTACHMENT_TYPE_CONFIG)
	else expect(disk.get(path)).toBe(scenario === 'invalid' ? '{invalid' : undefined)
})

it('skips a cached embed that is no longer in the note text when a batch starts', async () => {
	const harness = createBurstProductionHarness({ filePaths: ['assets/old.png'], content: 'The embed was removed outside Obsidian.', mode: 'preview' })
	const { files: [file] } = harness
	const original = '![[assets/old.png]]'
	harness.index(original)
	const events = await registerDownloadEvents(harness)

	events.runCommand(instantBatchCommand)
	await settle()

	expect(file.path).toBe('assets/old.png')
})

it('retargets an existing figure for a completed batch rename when unloaded before the next file', async () => {
	const figures = ['assets/old.png', 'assets/other.png'].map(src => renderFigure({ src, stem: src.slice(7, -4), width: 80 }))
	const content = figures.join('\n\n')
	const harness = createBurstProductionHarness({ filePaths: ['assets/old.png', 'assets/other.png'], content })
	const { app, plugin } = harness
	const rename = app.fileManager.renameFile.bind(app.fileManager)
	vi.spyOn(app.fileManager, 'renameFile').mockImplementation(async (file, destination) => {
		await rename(file, destination)
		plugin.onunload()
	})
	const events = await registerDownloadEvents(harness)

	events.runCommand(instantBatchCommand)
	await settle()

	await vi.waitFor(() => expect(harness.diskContent()).toBe([renderFigure({ src: 'assets/source.png', stem: 'source', width: 80 }), figures[1]].join('\n\n')))
})

it.each(['save', 'read', 'rename', 'format', 'second file', 'figure'] as const)('stops a batch safely when unloaded during %s', async step => {
	const content = '![[assets/old.png]]\n![[assets/other.png]]'
	const harness = createBurstProductionHarness({ filePaths: ['assets/old.png', 'assets/other.png'], content })
	const { app, view, plugin, files } = harness
	const stop = () => plugin.onunload()
	const failed = async () => { stop(); throw new Error('unavailable') }
	if (step === 'save') vi.spyOn(view, 'save').mockImplementation(failed)
	if (step === 'read') vi.spyOn(app.vault, 'read').mockImplementation(failed)
	if (step === 'rename') vi.spyOn(app.fileManager, 'renameFile').mockImplementation(failed)
	if (step === 'format') vi.spyOn(app.vault, 'readBinary').mockImplementation(async () => { stop(); return new ArrayBuffer(0) })
	if (step === 'second file') {
		const rename = app.fileManager.renameFile.bind(app.fileManager)
		vi.spyOn(app.fileManager, 'renameFile').mockImplementation(async (file, destination) => {
			await rename(file, destination)
			stop()
		})
	}
	if (step === 'figure') {
		const process = app.vault.process.bind(app.vault)
		vi.spyOn(app.vault, 'process').mockImplementation((file, transform) => {
			stop()
			return process(file, transform)
		})
	}
	const events = await registerDownloadEvents(harness)

	events.runCommand(instantBatchCommand)
	await settle()
	const expected = step === 'figure' ? ['assets/source.png', 'assets/source-1.png']
		: step === 'second file' ? ['assets/source.png', 'assets/other.png'] : ['assets/old.png', 'assets/other.png']
	expect(harness.diskContent()).toBe(expected.map(path => `![[${path}]]`).join('\n'))
	expect(files.map(file => file.path)).toEqual(expected)
	expect(noticeMessages).toEqual([])
})

it.each(['load settings', 'check user file', 'read user file', 'read shipped file', 'write defaults', 'failed write'] as const)(
	'leaves attachments and notices alone if unloaded during %s',
	async step => {
		const harness = createBurstProductionHarness({ filePaths: ['assets/old.png'], content: '![[assets/old.png]]' })
		const { app, plugin, files: [file] } = harness
		const stopAt = (operation: typeof step) => {
			if (step === operation) plugin.onunload()
		}
		Object.assign(app.vault.adapter, {
			exists: async () => {
				stopAt('check user file')
				return step === 'read user file'
			},
			read: async () => {
				stopAt('read user file')
				stopAt('read shipped file')
				return JSON.stringify(DEFAULT_ATTACHMENT_TYPE_CONFIG)
			},
			write: async () => {
				stopAt('write defaults')
				stopAt('failed write')
				if (step === 'failed write') throw new Error('unavailable')
			},
		})
		const events = await registerDownloadEvents(harness, true, () => {
			Object.assign(plugin, { loadData: async () => { stopAt('load settings'); return { autoRename: true } } })
		})

		events.create(file)
		events.runCommand(instantBatchCommand)
		await settle()
		expect(file.path).toBe('assets/old.png')
		expect(harness.diskContent()).toBe('![[assets/old.png]]')
		expect(noticeMessages).toEqual([])
	},
)

it.each([false, true])('keeps attachments pending after a create-path save failure (unloaded: %s)', async unloaded => {
	const harness = createBurstProductionHarness({ filePaths: ['assets/old.png'], content: '![[assets/old.png]]', imageOutput: 'markdown' })
	const { view, plugin, files: [file] } = harness
	vi.spyOn(view, 'save').mockImplementationOnce(async () => {
		if (unloaded) plugin.onunload()
		throw new Error('unavailable')
	})
	const events = await runCreateBurst(harness, [file], true)
	events.index(harness.diskContent())
	await settle()

	expect(noticeMessages).toEqual(unloaded ? [] : ['Could not process attachment renames'])
	expect(file.path).toBe(unloaded ? 'assets/old.png' : 'assets/source.png')
	expect(harness.diskContent()).toBe(unloaded ? '![[assets/old.png]]' : '![[assets/source.png]]')
})

it('uses defaults when persisted settings contain an invalid width or a delimiter that file names drop', async () => {
	const harness = createBurstProductionHarness({ filePaths: ['assets/old.png'], content: '![[assets/old.png]]' })
	const events = await registerDownloadEvents(harness, true, () => {
		Object.assign(harness.plugin, { loadData: async () => ({ imageOutput: 'html', imageWidth: 'invalid', dupNumberDelimiter: '+', dupNumberAlways: true }) })
	})
	events.runCommand(instantBatchCommand)
	await settle()
	expect(harness.diskContent()).toBe(renderFigure({ src: 'assets/source-1.png', stem: 'source-1', width: 80 }))
})

it.each(['before preview', 'during save', 'during read', 'before confirmation', 'removed embed', 'empty replacement'] as const)(
	'leaves files unchanged when pattern batch hits %s',
	async scenario => {
		const path = 'assets/old.png'
		const content = `![[${path}]]`
		const harness = createBurstProductionHarness({ filePaths: [path], content })
		const { app, view, files: [file], plugin, sourceFile } = harness
		const events = await registerDownloadEvents(harness)
		events.runCommand(patternBatchCommand)
		const [modal] = plugin.modals
		if (!(modal instanceof ImageBatchRenameModal)) throw new Error('Batch dialog did not open')
		const navigate = () => Object.assign(view, { file: createFile('Elsewhere.md') })
		if (scenario === 'before preview') navigate()
		if (scenario === 'during save') vi.spyOn(view, 'save').mockImplementation(async () => { navigate() })
		if (scenario === 'during read') vi.spyOn(app.vault, 'read').mockImplementation(async () => { navigate(); return content })

		const { tbody } = createBatchPreview()
		modal.invalidateBatchInput('namePattern', '^old$')
		modal.invalidateBatchInput('nameReplace', scenario === 'empty replacement' ? '...' : 'new')
		await modal.matchImageNames(tbody)
		if (scenario === 'before confirmation') navigate()
		if (scenario === 'removed embed') await app.vault.process(sourceFile, () => '')
		await modal.renameAll()
		modal.close()

		expect(file.path).toBe(path)
		expect(harness.diskContent()).toBe(scenario === 'removed embed' ? '' : content)
		expect(noticeMessages).toEqual(scenario === 'removed embed' ? ['Could not revalidate old.png in the active note']
			: scenario === 'empty replacement' ? ['Failed to rename attachment: new name is empty'] : [])
	},
)

it('finds a generated figure even if the note has no indexed embeds', async () => {
	const path = 'assets/old.png'
	const harness = createBurstProductionHarness({ filePaths: [path], content: renderFigure({ src: path, stem: 'old', width: 50 }) })
	const events = await registerDownloadEvents(harness)
	events.runCommand(instantBatchCommand)
	await settle()
	await vi.waitFor(() => expect(harness.diskContent()).toBe(renderFigure({ src: 'assets/source.png', stem: 'source', width: 50 })))
})

it.each(['removed file', 'failed rename', 'partially failed rename', 'empty defaults', 'unload after skipped', 'unload with open dialog'] as const)(
	'preserves the result when a create burst encounters %s',
	async scenario => {
		const paths = ['assets/old.png', 'assets/other.png']
		const content = paths.map(path => `![[${path}]]`).join('\n')
		const harness = createBurstProductionHarness({ filePaths: paths, content, imageOutput: 'markdown' })
		const { app, files, plugin } = harness
		const events = await registerDownloadEvents(harness)
		if (scenario === 'empty defaults') plugin.settings.imageNamePattern = '...'

		let finish: (choice: ModalChoice) => void = () => { throw new Error('Dialog did not open') }
		const choice = new Promise<ModalChoice>(resolve => { finish = resolve })
		dialogDecision = () => choice
		for (const file of files) events.create(file)
		events.index(content)
		await settle()

		const rename = app.fileManager.renameFile.bind(app.fileManager)
		if (scenario === 'removed file') {
			const getFile = app.vault.getAbstractFileByPath.bind(app.vault)
			vi.spyOn(app.vault, 'getAbstractFileByPath').mockImplementation(path => path === paths[0] ? null : getFile(path))
		}
		if (scenario === 'failed rename' || scenario === 'partially failed rename' || scenario === 'unload after skipped') {
			vi.spyOn(app.fileManager, 'renameFile').mockImplementation(async (file, destination) => {
				if (scenario === 'partially failed rename') await rename(file, destination)
				if (scenario === 'unload after skipped' && file === files[1]) plugin.onunload()
				throw new Error('rename failed')
			})
		}
		if (scenario === 'unload with open dialog') plugin.onunload()
		finish({ action: 'rename', name: 'new', applyToRemaining: true })
		await settle()

		const expected = {
			'removed file': ['assets/old.png', 'assets/source.png'],
			'failed rename': paths,
			'partially failed rename': ['assets/new.png', 'assets/source.png'],
			'empty defaults': ['assets/new.png', 'assets/other.png'],
			'unload after skipped': paths,
			'unload with open dialog': paths,
		}[scenario]
		expect(files.map(file => file.path)).toEqual(expected)
		expect(harness.diskContent()).toBe(expected.map(path => `![[${path}]]`).join('\n'))
		expect(noticeMessages).toEqual(scenario === 'failed rename'
			? ['Skipped 2 attachments because the requested changes could not be applied.']
			: scenario === 'removed file' || scenario === 'empty defaults'
				? ['Skipped 1 attachment because the requested change could not be applied.']
				: scenario === 'partially failed rename' ? ['An attachment was renamed, but Obsidian reported an error during the rename.'] : [])
	},
)

it.each(['reading', 'saving', 'reading the format'])('abandons a create burst if its Source pane closes while %s', async step => {
	const content = '![[assets/old.png]]'
	const harness = createBurstProductionHarness({ filePaths: ['assets/old.png'], content })
	const { app, view, files: [file] } = harness
	const close = () => Object.assign(app.workspace, { getLeavesOfType: () => [] })
	if (step === 'reading') vi.spyOn(app.vault, 'read').mockImplementationOnce(async () => { close(); return content })
	else if (step === 'saving') vi.spyOn(view, 'save').mockImplementation(async () => { close() })
	else vi.spyOn(app.vault, 'readBinary').mockImplementationOnce(async () => { close(); return new ArrayBuffer(0) })
	await runCreateBurst(harness, [file], true)
	expect(file.path).toBe('assets/old.png')
	expect(harness.diskContent()).toBe(content)
})

it('keeps a file pending for another open note when its Source pane closes while saving', async () => {
	const content = '![[assets/old.png]]'
	const harness = createBurstProductionHarness({ filePaths: ['assets/old.png'], content, imageOutput: 'markdown' })
	const { app, view, files: [file], plugin } = harness
	const events = await registerDownloadEvents(harness)
	plugin.settings.autoRename = true
	const leaves = app.workspace.getLeavesOfType('markdown')
	vi.spyOn(view, 'save').mockImplementationOnce(async () => {
		Object.assign(app.workspace, { getLeavesOfType: () => leaves.slice(1) })
	})

	events.create(file)
	events.index(content)
	await settle()
	expect(file.path).toBe('assets/old.png')
	Object.assign(app.workspace, { getLeavesOfType: () => leaves })
	events.index(content)
	await settle()

	expect(file.path).toBe('assets/source.png')
	expect(harness.diskContent()).toBe('![[assets/source.png]]')
})

it.each(['layout change', 'pane gone', 'no change'] as const)('rechecks queued download bursts after %s', async scenario => {
	const first = '![[assets/first.png]]'
	const content = `${first}\n![[assets/second.png]]`
	const harness = createBurstProductionHarness({ filePaths: ['assets/first.png', 'assets/second.png'], content: first, imageOutput: 'markdown' })
	const { app, sourceFile, files } = harness
	const events = await registerDownloadEvents(harness)
	let finish: (choice: ModalChoice) => void = () => { throw new Error('Dialog did not open') }
	const decision = new Promise<ModalChoice>(resolve => { finish = resolve })
	dialogDecision = () => decision
	events.create(files[0])
	events.index(first)
	await settle()

	harness.plugin.settings.autoRename = true
	events.create(files[1])
	await app.vault.process(sourceFile, () => content)
	events.index(content)
	await settle()
	if (scenario === 'layout change') events.layoutChange()
	if (scenario === 'pane gone') Object.assign(app.workspace, { getLeavesOfType: () => [] })
	finish({ action: 'cancel', applyToRemaining: false })
	await settle()

	expect(harness.diskContent()).toBe(scenario === 'pane gone' ? content : content.replace('second.png', 'source.png'))
	expect(files[1].path).toBe(scenario === 'pane gone' ? 'assets/second.png' : 'assets/source.png')
})

it('ignores a pending note index event after its last Markdown pane closes', async () => {
	const content = '![[assets/old.png]]'
	const harness = createBurstProductionHarness({ filePaths: ['assets/old.png'], content: '' })
	const { app, sourceFile, files: [file] } = harness
	const events = await registerDownloadEvents(harness)
	events.create(file)
	await settle()
	Object.assign(app.workspace, { getLeavesOfType: () => [] })
	await app.vault.process(sourceFile, () => content)
	events.index(content)
	await settle()
	expect(file.path).toBe('assets/old.png')
	expect(harness.diskContent()).toBe(content)
})

it.each(['source', 'preview'] as const)('waits in %s mode when an autosave is on disk before its index event', async mode => {
	const content = '![[assets/new.png]]'
	const harness = createBurstProductionHarness({
		filePaths: ['assets/new.png'], content: '', mode, manualIndex: true, imageOutput: 'markdown',
	})
	const { app, sourceFile, files: [file] } = harness
	const events = await registerDownloadEvents(harness)
	events.index('')
	await app.vault.process(sourceFile, () => content)

	events.runCommand(instantBatchCommand)
	await settle()
	expect(file.path).toBe('assets/new.png')
	events.index(content)
	await settle()

	expect(file.path).toBe('assets/source.png')
	expect(harness.diskContent()).toBe('![[assets/source.png]]')
})

it('keeps a file named in inline and fenced code pending until a real link is indexed', async () => {
	const path = 'assets/code.png'
	const embed = '![[assets/code.png]]'
	const literal = '`' + embed + '`\n\n```md\n' + embed + '\n```'
	const harness = createBurstProductionHarness({ filePaths: [path], content: '', manualIndex: true, imageOutput: 'markdown' })
	const { editor, files: [file], plugin } = harness
	const events = await registerDownloadEvents(harness)
	plugin.settings.autoRename = true
	events.index('', {})
	events.create(file)
	const start = { line: 0, ch: 0 }
	editor.transaction({ changes: [{ from: start, to: start, text: literal }] })
	events.editorChange()
	await settle()
	events.index(literal, {})
	await settle()

	expect(file.path).toBe(path)
	expect(harness.diskContent()).toBe(literal)
	const linked = literal + '\n\n' + embed
	await harness.app.vault.process(harness.sourceFile, () => linked)
	events.index(linked, { embeds: [{ link: path, original: embed, position: positionIn(linked, linked.lastIndexOf(embed), linked.length) }] })
	await settle()

	expect(file.path).toBe('assets/source.png')
	expect(harness.diskContent()).toBe(literal + '\n\n![[assets/source.png]]')
})

it('keeps a lazy list embed and converts a top-level embed after a literal comment opener', async () => {
	const path = 'assets/photo.png'
	const embed = '![[assets/photo.png]]'
	const list = '- item\n' + embed
	const prefix = list + '\n\n`<!--`\n\n'
	const content = prefix + embed
	const harness = createBurstProductionHarness({ filePaths: [path], content, manualIndex: true })
	const { files: [file] } = harness
	const events = await registerDownloadEvents(harness)
	events.index(content, {
		embeds: [content.indexOf(embed), prefix.length].map(start => ({
			link: path, original: embed, position: positionIn(content, start, start + embed.length),
		})),
		sections: [
			{ type: 'list', position: positionIn(content, 0, list.length) },
			{ type: 'paragraph', position: positionIn(content, prefix.length, content.length) },
		],
	})
	events.create(file)
	await settle()

	expect(harness.diskContent()).toBe(prefix + renderFigure({ src: path, stem: 'photo', width: 80 }))
})

it('waits during both pattern preview and confirmation when autosave is ahead of the index', async () => {
	const oldPath = 'assets/old.png'
	const embed = '![[assets/old.png]]'
	const literal = '`' + embed + '`'
	const harness = createBurstProductionHarness({ filePaths: [oldPath], content: '', manualIndex: true })
	const { app, sourceFile, files: [file], plugin } = harness
	const events = await registerDownloadEvents(harness)
	await app.vault.process(sourceFile, () => embed)
	events.runCommand(patternBatchCommand)
	const [modal] = plugin.modals
	if (!(modal instanceof ImageBatchRenameModal)) throw new Error('Batch dialog did not open')
	const { tbody, rendered } = createBatchPreview()
	modal.invalidateBatchInput('namePattern', '^old$')
	modal.invalidateBatchInput('nameReplace', 'new')
	const preview = modal.matchImageNames(tbody)
	await settle()
	expect(rendered).not.toContain('new.png')
	events.index(embed)
	await preview
	expect(rendered).toContain('new.png')

	await app.vault.process(sourceFile, () => literal)
	const confirmation = modal.renameAll()
	await settle()
	expect(file.path).toBe(oldPath)
	events.index(literal, {})
	await confirmation
	expect(file.path).toBe(oldPath)
	expect(harness.diskContent()).toBe(literal)
	expect(noticeMessages).toEqual(['Could not revalidate old.png in the active note'])
})

it('abandons a waiting batch scan when its note is deleted', async () => {
	const content = '![[assets/old.png]]'
	const harness = createBurstProductionHarness({ filePaths: ['assets/old.png'], content, diskContent: '', manualIndex: true })
	const { plugin, sourceFile, files: [file] } = harness
	const events = await registerDownloadEvents(harness)

	const batch = plugin.batchRenameAllImages()
	await settle()
	events.delete(sourceFile)
	await batch

	expect(file.path).toBe('assets/old.png')
	expect(noticeMessages).toEqual([])
})

it('retries on the latest indexed text and updates an owned figure after a literal comment opener', async () => {
	const path = 'assets/old.png'
	const oldFigure = renderFigure({ src: path, stem: 'old', width: 45 }).replace(/\n/g, '\r\n')
	const prefix = '`<!--`\r\n\r\n'
	const embed = '![[assets/old.png]]'
	const content = prefix + oldFigure + '\r\n\r\n' + embed
	const fixture = (text: string, original: string, link: string): CachedMetadata => ({
		sections: [
			{ type: 'html', position: positionIn(text, prefix.length, prefix.length + oldFigure.length) },
			{ type: 'paragraph', position: positionIn(text, text.indexOf(original), text.indexOf(original) + original.length) },
		],
		embeds: [{ link, original, position: positionIn(text, text.indexOf(original), text.indexOf(original) + original.length) }],
	})
	const harness = createBurstProductionHarness({ filePaths: [path], content, manualIndex: true, deferRenameIndex: true })
	const { app, plugin, sourceFile, files: [file] } = harness
	const events = await registerDownloadEvents(harness)
	events.index(content, fixture(content, embed, path))
	plugin.settings.imageNamePattern = 'a_much_longer_name'

	const batch = plugin.batchRenameAllImages()
	await settle()
	expect(file.path).toBe('assets/a_much_longer_name.png')
	const renamedEmbed = '![[assets/a_much_longer_name.png]]'
	expect(harness.diskContent()).toBe(content.replace(embed, renamedEmbed))

	const appended = harness.diskContent() + '\r\n\r\nOutside edit'
	await app.vault.process(sourceFile, () => appended)
	events.index(content, fixture(content, embed, path))
	await settle()
	expect(harness.diskContent()).toBe(appended)
	events.index(appended, fixture(appended, renamedEmbed, file.path))
	await settle()
	events.index(harness.diskContent())
	await batch
	const newFigure = (width: number) => renderFigure({ src: file.path, stem: file.basename, width })
	await vi.waitFor(() => expect(harness.diskContent()).toBe(prefix + newFigure(45).replace(/\n/g, '\r\n') + '\r\n\r\n'
		+ newFigure(80) + '\r\n\r\nOutside edit'))
})

it.each(['before', 'after', 'around'] as const)('retargets a figure when native links %s it are rewritten just before unload', async placement => {
	const path = 'assets/old.png'
	const oldFigure = renderFigure({ src: path, stem: 'old', width: 45 })
	const embed = '![[assets/old.png]]'
	const note = (link: string, figure: string) => [
		...placement === 'after' ? [] : [link], figure, ...placement === 'before' ? [] : [link],
	].join('\n\n')
	const content = note(embed, oldFigure)
	const harness = createBurstProductionHarness({ filePaths: [path], content, deferRenameIndex: true })
	const { plugin, files: [file] } = harness
	await registerDownloadEvents(harness)

	const batch = plugin.batchRenameAllImages()
	await settle()
	expect(harness.diskContent()).toBe(note('![[assets/source.png]]', oldFigure))
	plugin.onunload()
	harness.index(harness.diskContent())
	await batch

	await vi.waitFor(() => expect(harness.diskContent()).toBe(note('![[assets/source.png]]', renderFigure({ src: file.path, stem: file.basename, width: 45 }))))
})

it('leaves the native Markdown rewrite intact when unload cancels a create figure wait', async () => {
	const path = 'assets/photo.png'
	const harness = createBurstProductionHarness({ filePaths: [path], content: '![[assets/photo.png]]', deferRenameIndex: true })
	const { plugin, files: [file] } = harness
	await runCreateBurst(harness, [file], true)
	expect(harness.diskContent()).toBe('![[assets/source.png]]')
	plugin.onunload()
	await settle()
	expect(harness.diskContent()).toBe('![[assets/source.png]]')
})

it.each([false, true])('keeps a pending attachment when its link is removed during confirmation (index lag: %s)', async manualIndex => {
	const path = 'assets/old.png'
	const content = '![[assets/old.png]]'
	const harness = createBurstProductionHarness({ filePaths: [path], content, imageOutput: 'markdown', manualIndex })
	const { app, sourceFile, files: [file] } = harness
	const events = await registerDownloadEvents(harness)
	let finish: (choice: ModalChoice) => void = () => { throw new Error('Dialog did not open') }
	const decision = new Promise<ModalChoice>(resolve => { finish = resolve })
	const dialog = vi.fn(() => decision)
	dialogDecision = dialog
	events.create(file)
	await settle()

	await app.vault.process(sourceFile, () => '`' + content + '`')
	finish({ action: 'rename', name: 'confirmed', applyToRemaining: false })
	await settle()
	expect(file.path).toBe(path)
	expect(harness.diskContent()).toBe('`' + content + '`')

	await app.vault.process(sourceFile, () => content)
	events.index(content)
	await settle()
	expect(file.path).toBe('assets/confirmed.png')
	expect(harness.diskContent()).toBe('![[assets/confirmed.png]]')
	// A late index keeps the confirmed decision; a link removed before confirmation asks again.
	expect(dialog).toHaveBeenCalledTimes(manualIndex ? 1 : 2)
})

it('keeps a pending attachment when its link is removed by unsaved typing during confirmation', async () => {
	const content = '![[assets/old.png]]'
	const harness = createBurstProductionHarness({ filePaths: ['assets/old.png'], content, imageOutput: 'markdown' })
	const { editor, files: [file] } = harness
	const events = await registerDownloadEvents(harness)
	let finish: (choice: ModalChoice) => void = () => { throw new Error('Dialog did not open') }
	dialogDecision = vi.fn(() => new Promise<ModalChoice>(resolve => { finish = resolve }))
	events.create(file)
	await settle()

	editor.transaction({ changes: [{ from: { line: 0, ch: 0 }, to: { line: 0, ch: content.length }, text: 'Removed' }] })
	finish({ action: 'rename', name: 'confirmed', applyToRemaining: false })
	await settle()

	expect(file.path).toBe('assets/old.png')
	expect(harness.diskContent()).toBe('Removed')
})

it('keeps a confirmed name when the pane waiting for the index closes and another still shows the note', async () => {
	const content = '![[assets/old.png]]'
	const harness = createBurstProductionHarness({ filePaths: ['assets/old.png'], content, imageOutput: 'markdown', manualIndex: true })
	const { app, view, sourceFile, files: [file] } = harness
	const events = await registerDownloadEvents(harness)
	const copy = Object.assign(new MockMarkdownView(), view)
	Object.assign(app.workspace, { getLeavesOfType: () => [{ view }, { view: copy }] })
	let finish: (choice: ModalChoice) => void = () => { throw new Error('Dialog did not open') }
	const decision = new Promise<ModalChoice>(resolve => { finish = resolve })
	const dialog = vi.fn(() => decision)
	dialogDecision = dialog
	events.create(file)
	events.index(content)
	await settle()

	await app.vault.process(sourceFile, () => `${content}\n`)
	finish({ action: 'rename', name: 'confirmed', applyToRemaining: false })
	await settle()
	Object.assign(app.workspace, { getLeavesOfType: () => [{ view: copy }] })
	events.layoutChange()
	await settle()
	events.index(harness.diskContent())

	await vi.waitFor(() => expect(file.path).toBe('assets/confirmed.png'))
	expect(dialog).toHaveBeenCalledTimes(1)
})

it('waits for the first index of a note before a batch command', async () => {
	const content = '![[assets/photo.png]]'
	const harness = createBurstProductionHarness({ filePaths: ['assets/photo.png'], content, manualIndex: true, imageOutput: 'markdown' })
	const { app, files: [file] } = harness
	const events = await registerDownloadEvents(harness)
	const getFileCache = app.metadataCache.getFileCache.bind(app.metadataCache)
	Object.assign(app.metadataCache, { getFileCache: () => null })

	events.runCommand(instantBatchCommand)
	await settle()
	expect(file.path).toBe('assets/photo.png')
	Object.assign(app.metadataCache, { getFileCache })
	events.index(content)

	await vi.waitFor(() => expect(file.path).toBe('assets/source.png'))
})

it('waits for the index when a closed note was written before a batch command', async () => {
	const content = '![[assets/old.png]]'
	const updated = `${content}\n\n![[assets/new.png]]`
	const harness = createBurstProductionHarness({ filePaths: ['assets/old.png', 'assets/new.png'], content, manualIndex: true, imageOutput: 'markdown' })
	const { app, sourceFile, files: [old, added] } = harness
	const events = await registerDownloadEvents(harness)
	const leaves = app.workspace.getLeavesOfType('markdown')
	Object.assign(app.workspace, { getLeavesOfType: () => [] })
	await app.vault.process(sourceFile, () => updated)
	Object.assign(app.workspace, { getLeavesOfType: () => leaves })

	events.runCommand(instantBatchCommand)
	await settle()
	expect(added.path).toBe('assets/new.png')
	events.index(updated)

	await vi.waitFor(() => expect(added.path).toBe('assets/source-1.png'))
	expect(old.path).toBe('assets/source.png')
})

it('inserts a figure when one of two panes showing the note closes while waiting for the index', async () => {
	const harness = createBurstProductionHarness({ filePaths: ['assets/photo.png'], content: '![[assets/photo.png]]', deferRenameIndex: true })
	const { app, view, files: [file], plugin } = harness
	const events = await registerDownloadEvents(harness)
	const copy = Object.assign(new MockMarkdownView(), view)
	Object.assign(app.workspace, { getLeavesOfType: () => [{ view }, { view: copy }] })
	plugin.settings.autoRename = true

	events.create(file)
	events.index(harness.diskContent())
	await settle()
	expect(harness.diskContent()).toBe('![[assets/source.png]]')
	Object.assign(app.workspace, { getLeavesOfType: () => [{ view: copy }] })
	events.layoutChange()
	await settle()
	events.index(harness.diskContent())
	await settle()

	expect(harness.diskContent()).toBe(renderFigure({ src: 'assets/source.png', stem: 'source', width: 80 }))
})

it('leaves a confirmed download pending if its note closes during revalidation', async () => {
	const path = 'assets/old.png'
	const content = '![[assets/old.png]]'
	const harness = createBurstProductionHarness({ filePaths: [path], content })
	const { app, files: [file] } = harness
	const events = await registerDownloadEvents(harness)
	let finish: (choice: ModalChoice) => void = () => { throw new Error('Dialog did not open') }
	const decision = new Promise<ModalChoice>(resolve => { finish = resolve })
	dialogDecision = () => decision
	events.create(file)
	await settle()

	// The save check reads first; the pane closes during the index wait's read.
	vi.spyOn(app.vault, 'read').mockImplementationOnce(async () => content).mockImplementationOnce(async () => {
		Object.assign(app.workspace, { getLeavesOfType: () => [] })
		events.layoutChange()
		return content
	})
	finish({ action: 'rename', name: 'confirmed', applyToRemaining: false })
	await settle()

	expect(file.path).toBe(path)
	expect(harness.diskContent()).toBe(content)
})

it('renames the ordinary link indexed inside an escaped embed marker', async () => {
	const path = 'assets/escaped.png'
	const content = String.raw`\![[assets/escaped.png]]`
	const harness = createBurstProductionHarness({ filePaths: [path], content, deferRenameIndex: true })
	const { files: [file], plugin } = harness
	const events = await registerDownloadEvents(harness)
	events.index(content, { links: [{ link: path, original: content.slice(2), position: positionIn(content, 2, content.length) }] })
	plugin.settings.autoRename = true
	events.create(file)
	await settle()

	expect(file.path).toBe('assets/source.png')
	const rewritten = String.raw`\![[assets/source.png]]`
	events.index(rewritten, {
		links: [{ link: file.path, original: rewritten.slice(2), position: positionIn(rewritten, 2, rewritten.length) }],
	})
	await settle()
	expect(harness.diskContent()).toBe(rewritten)
})

it('preserves an embed whose offset belongs to an older startup index', async () => {
	const path = 'assets/photo.png'
	const embed = '![[assets/photo.png]]'
	const indexed = embed + '\n\n' + embed
	const current = embed + '\n\nOutside edit\n\n' + embed
	const harness = createBurstProductionHarness({ filePaths: [path], content: current })
	harness.index(indexed)
	const events = await registerDownloadEvents(harness)
	events.create(harness.files[0])
	await settle()

	const figure = renderFigure({ src: path, stem: 'photo', width: 80 })
	expect(harness.diskContent()).toBe(figure + '\n\nOutside edit\n\n' + embed)
})

it('leaves a figure alone if its last indexed HTML cannot be located after unload', async () => {
	const path = 'assets/old.png'
	const oldFigure = renderFigure({ src: path, stem: 'old', width: 45 })
	const embed = '![[assets/old.png]]'
	const content = [embed, oldFigure, embed].join('\n\n')
	const harness = createBurstProductionHarness({ filePaths: [path], content, manualIndex: true, deferRenameIndex: true })
	const { app, plugin, sourceFile } = harness
	await registerDownloadEvents(harness)

	const batch = plugin.batchRenameAllImages()
	await settle()
	const rewritten = harness.diskContent().replace(oldFigure, 'Replaced while indexing')
	await app.vault.process(sourceFile, () => rewritten)
	plugin.onunload()
	harness.index(rewritten)
	await batch

	expect(harness.diskContent()).toBe('![[assets/source.png]]\n\nReplaced while indexing\n\n![[assets/source.png]]')
})

it('expires a download if all original panes close while its link is being removed', async () => {
	const path = 'assets/old.png'
	const content = '![[assets/old.png]]'
	const harness = createBurstProductionHarness({ filePaths: [path], content, imageOutput: 'markdown' })
	const { app, view, sourceFile, files: [file] } = harness
	const events = await registerDownloadEvents(harness)
	Object.assign(app.workspace, { getLeavesOfType: () => [{ view }] })
	let finish: (choice: ModalChoice) => void = () => { throw new Error('Dialog did not open') }
	const decision = new Promise<ModalChoice>(resolve => { finish = resolve })
	dialogDecision = () => decision
	events.create(file)
	await settle()

	Object.assign(app.workspace, { getLeavesOfType: () => [] })
	events.layoutChange()
	await app.vault.process(sourceFile, () => '')
	Object.assign(app.workspace, { getLeavesOfType: () => [{ view }] })
	finish({ action: 'rename', name: 'confirmed', applyToRemaining: false })
	await settle()
	await app.vault.process(sourceFile, () => content)
	await settle()

	expect(file.path).toBe(path)
	expect(harness.diskContent()).toBe(content)
})
