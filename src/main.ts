import { getLinkpath, MarkdownView, Modal, Notice, Plugin, TFile } from 'obsidian'
import type { CachedMetadata } from 'obsidian'

import { ImageBatchRenameModal } from './batch';
import { renameInPlace } from './attachment-path';
import { attachmentFigureReplacement } from './attachment-reference';
import { deduplicateNewName, duplicateDelimiter, generateNewName } from './naming'
import { ImageRenameModal, ModalChoice } from './rename-modal'
import { SettingTab } from './settings-tab'
import { AttachmentTypeUserSource, chooseAttachmentTypeConfig } from './attachment-type-files';
import { commitAttachmentTypeSnapshot, createAttachmentTypePersistence, reconcileAttachmentTypeFailure } from './attachment-type-state';
import {
	AttachmentTypeConfig,
	cloneAttachmentTypeConfig,
	DEFAULT_ATTACHMENT_TYPE_CONFIG,
	isEligibleAttachmentExtension,
	isImageExtension,
} from './attachment-types';
import { isEligibleAttachmentCreate } from './create-eligibility';
import { findReferenceOccurrences, logicalPath } from './embeds';
import { renderFigure } from './figure';
import { normalizeFilenameStem } from './filename';
import { sniffImageExtension } from './image-extension';
import { applyBatchChoice, createBatchChoiceState } from './batch-state';
import { indexedFigures, isFigureSection } from './figure-document';
import { resolveImageOutput } from './settings-compat';
import { createSerializedWriteQueue } from './write-queue';

export interface PluginSettings {
	// {{imageNameKey}}-{{DATE:YYYYMMDD}}
	imageNamePattern: string
	dupNumberAtStart: boolean
	dupNumberDelimiter: string
	dupNumberAlways: boolean
	autoRename: boolean
	handleAllAttachments: boolean
	imageOutput: 'html' | 'markdown'
	imageWidth: number
	excludeExtensionPattern: string
	disableRenameNotice: boolean
}

export const DEFAULT_SETTINGS: PluginSettings = {
	imageNamePattern: '{{fileName}}',
	dupNumberAtStart: false,
	dupNumberDelimiter: '-',
	dupNumberAlways: false,
	autoRename: false,
	handleAllAttachments: true,
	imageOutput: 'html',
	imageWidth: 80,
	excludeExtensionPattern: '',
	disableRenameNotice: false,
}

const PASTED_IMAGE_PREFIX = 'Pasted image '

type NoteIndex = { text: string; cache: CachedMetadata | null }

interface RenameRequest {
	file: TFile
	autoRename: boolean
}

type PendingRenameRequest = RenameRequest & { openNotesAtCreate: TFile[] }

interface RenameTask extends RenameRequest {
	id: string
	stem: string
	isMeaningful: boolean
}

export default class PasteRenamePlugin extends Plugin {
	settings = { ...DEFAULT_SETTINGS }
	attachmentTypes: AttachmentTypeConfig = DEFAULT_ATTACHMENT_TYPE_CONFIG
	modals: Modal[] = []
	excludeExtensionRegex: RegExp | null = null
	excludePatternError: string | null = null
	pendingRenameRequests: PendingRenameRequest[] = []
	readyNotes: TFile[] = []
	noteIndexes = new WeakMap<TFile, NoteIndex | null>()
	indexWaiters = new Set<() => void>()
	processingBurst = false
	private finishFigureRenames!: () => Promise<void>
	unloaded = false
	attachmentTypeWrites = createSerializedWriteQueue(cloneAttachmentTypeConfig)
	attachmentTypePersistence = createAttachmentTypePersistence(DEFAULT_ATTACHMENT_TYPE_CONFIG)

	trackFigureRenames() {
		const { vault, metadataCache } = this.app
		const pending = new Map<string, TFile>()
		let draining: Promise<void> | undefined
		const hasFigureSection = (cache: CachedMetadata) => cache.sections?.some(({ type }) => isFigureSection(type))
		const changed = metadataCache.on('changed', (file, data, cache) => {
			if (((pending.size || draining) && hasFigureSection(cache)) || this.getOpenMarkdownView(file)) this.noteIndexes.set(file, { text: data, cache })
			else this.noteIndexes.delete(file)
			this.wakeIndexWaiters()
			this.wakePendingFiles(file, data)
		})
		const modified = vault.on('modify', file => {
			// A write seen before a note's first changed event, even while it is closed, makes its cached index stale.
			if (file instanceof TFile && !this.noteIndexes.has(file)) this.noteIndexes.set(file, null)
		})
		const deleted = metadataCache.on('deleted', file => {
			this.noteIndexes.delete(file)
			this.wakeIndexWaiters()
		})
		let timer: ReturnType<typeof setTimeout>
		const run = async () => {
			let failed = false
			while (pending.size) {
				const moves = new Map(Array.from(pending, ([oldPath, file]) => [oldPath, { src: file.path, stem: file.basename }]))
				pending.clear()
				for (const note of vault.getMarkdownFiles()) {
					try {
						// A missing index, or a write not indexed yet, may hide a figure, so only a current index without figure sections is skipped.
						const cache = metadataCache.getFileCache(note)
						if (cache && !hasFigureSection(cache) && !this.noteIndexes.has(note)) continue
						await this.processIndexedNote(note, true, (text, cache) => {
							for (const { path, start, end, width, separator } of indexedFigures(text, cache).sort((a, b) => b.start - a.start)) {
								const target = moves.get(path)
								if (!target) continue
								const figure = renderFigure({ ...target, width })
								text = text.slice(0, start) + figure.replace(/\n/g, separator) + text.slice(end)
							}
							return text
						})
					} catch (error) {
						console.error(`Could not retarget figures in ${note.path}`, error)
						failed = true
					}
				}
			}
			draining = undefined
			if (failed && !this.unloaded) new Notice('Could not update attachment figures')
			if (this.unloaded) {
				metadataCache.offref(changed)
				metadataCache.offref(deleted)
				vault.offref(modified)
			}
		}
		const drain = () => {
			clearTimeout(timer)
			return draining ??= Promise.resolve().then(run)
		}
		this.registerEvent(vault.on('rename', (file, oldPath) => {
			// A figure made before an image type left the allowlist still needs its moves.
			if (!(file instanceof TFile) || file.extension === 'md') return
			if (!pending.has(oldPath)) pending.set(oldPath, file)
			if (draining) return
			clearTimeout(timer)
			timer = setTimeout(() => void drain(), 100)
		}))
		// A queued retarget still needs modify/changed/deleted until its last index wait finishes.
		return drain
	}

	async onload() {
		this.finishFigureRenames = this.trackFigureRenames()
		this.registerEvent(this.app.workspace.on('editor-change', (_editor, info) => {
			if (info.file) this.wakePendingFiles(info.file)
		}))
		const panesChanged = () => {
			this.dropClosedRequests()
			this.wakeIndexWaiters()
		}
		this.registerEvent(this.app.workspace.on('layout-change', panesChanged))
		this.registerEvent(this.app.workspace.on('file-open', panesChanged))
		await this.loadSettings();
		if (this.unloaded) return
		await this.loadAttachmentTypes();
		if (this.unloaded) return

		this.registerEvent(
			this.app.vault.on('create', (file) => {
				if (!(file instanceof TFile))
					return
				const timeGapMs = (new Date().getTime()) - file.stat.ctime
				// if the file is created more than 1 second ago, the event is most likely be fired on vault initialization when starting Obsidian app, ignore it
				if (timeGapMs > 1000)
					return
				// always ignore markdown file creation
				if (file.extension.toLowerCase() === 'md')
					return
				if (!this.isEligibleCreate(file)) return
				// Any open note may link the file, so it waits until all notes open now have closed.
				const openNotesAtCreate = [...new Set(this.app.workspace.getLeavesOfType('markdown')
					.flatMap(({ view }) => view instanceof MarkdownView ? [view.file] : [])
					.filter((note): note is TFile => note instanceof TFile))]
				if (!openNotesAtCreate.length) return
				this.pendingRenameRequests.push({ file, openNotesAtCreate, autoRename: this.settings.autoRename })
				queueMicrotask(() => openNotesAtCreate.forEach(note => this.wakePendingFiles(note)))
			})
		)

		const startBatchRenameProcess = () => {
			this.openBatchRenameModal()
		}
		this.addCommand({
			id: 'batch-rename-embeded-files',
			name: 'Batch rename embedded attachments (in the current file)',
			callback: startBatchRenameProcess,
		})
		const development = process.env.BUILD_ENV !== 'production'
		if (development) this.addRibbonIcon('wand-glyph', 'Batch rename embedded attachments', startBatchRenameProcess)

		const batchRenameAllImages = () => {
			void this.batchRenameAllImages().catch(error => {
				console.error('Could not batch rename images', error)
				new Notice('Could not batch rename images')
			})
		}
		this.addCommand({
			id: 'batch-rename-all-images',
			name: 'Batch rename all images instantly (in the current file)',
			callback: batchRenameAllImages,
		})
		if (development) this.addRibbonIcon('wand-glyph', 'Batch rename all images instantly (in the current file)', batchRenameAllImages)

		this.addSettingTab(new SettingTab(this.app, this));
	}

	isEligibleCreate(file: TFile): boolean {
		return isEligibleAttachmentCreate(
			file.extension,
			file.name.startsWith(PASTED_IMAGE_PREFIX),
			this.settings.handleAllAttachments,
			() => this.testExcludeExtension(file),
			this.attachmentTypes,
		)
	}

	getOpenMarkdownView(file: TFile): MarkdownView | undefined {
		const views = this.app.workspace.getLeavesOfType('markdown')
			.flatMap(({ view }) => view instanceof MarkdownView && view.file === file ? [view] : [])
		return views.find(view => view.getMode() === 'source') ?? views[0]
	}

	dropClosedRequests() {
		const openNotes = new Set(this.app.workspace.getLeavesOfType('markdown').flatMap(({ view }) => view instanceof MarkdownView ? [view.file] : []))
		const exists = (file: TFile) => this.getExactVaultFile(file.path) === file
		this.pendingRenameRequests = this.pendingRenameRequests
			.map(request => ({ ...request, openNotesAtCreate: request.openNotesAtCreate.filter(note => openNotes.has(note)) }))
			.filter(request => request.openNotesAtCreate.length && exists(request.file))
	}

	wakePendingFiles(sourceFile: TFile, indexedText?: string) {
		if (this.unloaded || !this.pendingRenameRequests.length) return
		this.dropClosedRequests()
		const view = this.getOpenMarkdownView(sourceFile)
		if (!view) return
		const live = view.getMode() === 'source' ? view.editor.getValue() : view.getViewData()
		const dirty = view.getMode() === 'source' && live !== view.data
		const targets = this.indexedTargets(sourceFile, dirty ? live : indexedText ?? live, this.app.metadataCache.getFileCache(sourceFile))
		if (dirty) {
			for (const reference of findReferenceOccurrences(live)) {
				targets.add(this.resolveAttachment(sourceFile, reference.kind === 'markdown' ? logicalPath(reference.path) : reference.path))
			}
		}
		if (!this.pendingRenameRequests.some(request => targets.has(request.file))) return
		if (!this.readyNotes.includes(sourceFile)) this.readyNotes.push(sourceFile)
		void this.processPendingBursts()
	}

	// An unseen note uses the existing cache until this session observes a write; a note not indexed yet has none.
	indexedCache(file: TFile, text: string): CachedMetadata | null | undefined {
		const index = this.noteIndexes.get(file)
		return index === undefined ? this.app.metadataCache.getFileCache(file) ?? undefined
			: index?.text === text ? index.cache : undefined
	}

	wakeIndexWaiters() {
		for (const wake of this.indexWaiters) wake()
	}

	keepsWaiting(file: TFile, closed: boolean): boolean {
		return this.getExactVaultFile(file.path) === file && (closed || (!this.unloaded && Boolean(this.getOpenMarkdownView(file))))
	}

	async waitForIndex(file: TFile, closed = false): Promise<NoteIndex | null> {
		while (this.keepsWaiting(file, closed)) {
			let wake!: () => void
			const changed = new Promise<void>(resolve => { wake = resolve })
			this.indexWaiters.add(wake)
			try {
				const text = await this.app.vault.read(file)
				if (!this.keepsWaiting(file, closed)) return null
				const cache = this.indexedCache(file, text)
				if (cache !== undefined) return { text, cache }
				await changed
			} finally {
				this.indexWaiters.delete(wake)
			}
		}
		return null
	}

	// Saving unsaved edits before the editor loads a newer file, such as a rename's link update, would write old links over it.
	async saveUnlessStale(file: TFile, view: MarkdownView): Promise<boolean> {
		const disk = await this.app.vault.read(file)
		if (view.file !== file || !this.app.workspace.getLeavesOfType('markdown').some(leaf => leaf.view === view)) return false
		if (view.getMode() !== 'source') return true
		// The editor text is read after the disk, so an editor that loaded the newer file in between is not stale.
		const text = view.editor.getValue()
		if (text !== view.data && disk !== text && disk !== view.data) return false
		await view.save()
		return true
	}

	async processPendingBursts() {
		if (this.processingBurst) return
		this.processingBurst = true
		try {
			let sourceFile
			while (!this.unloaded && (sourceFile = this.readyNotes.shift())) {
				try {
					this.dropClosedRequests()
					// A stale editor leaves the files waiting for the next index of the note.
					const view = this.getOpenMarkdownView(sourceFile)
					if (!view || !await this.saveUnlessStale(sourceFile, view)) continue
					const saved = await this.app.vault.read(sourceFile)
					if (this.unloaded || !this.getOpenMarkdownView(sourceFile)) continue
					const cache = this.indexedCache(sourceFile, saved)
					if (cache === undefined) continue
					const targets = this.indexedTargets(sourceFile, saved, cache)
					const requests = this.pendingRenameRequests.filter(request => targets.has(request.file))
					const decided = new Set<TFile>()
					try {
						if (requests.length) await this.processRenameBurst(sourceFile, requests, decided)
					} finally {
						// While a decision is open, pane changes can still expire the pending files.
						this.pendingRenameRequests = this.pendingRenameRequests.filter(request => !decided.has(request.file))
					}
				} catch (error) {
					console.error('Could not process attachment renames', error)
					if (!this.unloaded) new Notice('Could not process attachment renames')
				}
			}
		} finally {
			this.processingBurst = false
		}
	}

	async processRenameBurst(sourceFile: TFile, requests: RenameRequest[], decided: Set<TFile>) {
		const current = () => !this.unloaded && Boolean(this.getOpenMarkdownView(sourceFile))
		const tasks: RenameTask[] = []
		for (const { file, autoRename } of requests) {
			tasks.push({ file, autoRename, ...generateNewName(this.app, this.settings, sourceFile), id: String(tasks.length) })
		}
		let skipped = 0
		let unfinished = 0
		const completed = new Set<TFile>()
		let state = createBatchChoiceState(tasks.map(task => ({ id: task.id, proposedName: task.stem })))
		burst: while (state.remaining.length && current()) {
			const task = tasks[Number(state.remaining[0].id)]
			const choice: ModalChoice = task.autoRename && task.isMeaningful
				? { action: 'rename', name: task.stem, applyToRemaining: false }
				: await this.openRenameModal(task, state.remaining.length > 1)
			const selected = applyBatchChoice(state, choice.action, choice)
			state = selected.state
			for (const decision of selected.decisions) {
				if (!current()) break burst
				const { file } = tasks[Number(decision.id)]
				const oldPath = file.path
				const oldName = file.name
				if (this.getExactVaultFile(oldPath) !== file) {
					decided.add(file)
					skipped++
					continue
				}
				if (decision.action === 'rename') {
					const extension = await this.renameExtension(file)
					// The note can change during a dialog or an earlier rename, so each file is checked against the latest index
					// of the saved editor text; a stale editor leaves the file pending. A late index waits instead of dropping the decision.
					const view = this.getOpenMarkdownView(sourceFile)
					if (!view || !await this.saveUnlessStale(sourceFile, view)) continue
					const index = await this.waitForIndex(sourceFile)
					if (!index || !current()) break burst
					if (!this.indexedTargets(sourceFile, index.text, index.cache).has(file)) continue
					decided.add(file)
					if (!await this.renameFile(file, decision.name, extension, false, current)) {
						if (file.path === oldPath) skipped++
						else unfinished++
						continue
					}
				}
				decided.add(file)
				completed.add(file)
				if (tasks.length === 1 && current() && !this.settings.disableRenameNotice && file.path !== oldPath) {
					new Notice(`Renamed ${oldName} to ${file.name}`)
				}
			}
		}
		if (!this.unloaded && completed.size) void this.updateFigures(sourceFile, completed)
		if (skipped && !this.unloaded) {
			new Notice(`Skipped ${skipped} attachment${skipped === 1 ? '' : 's'} because the requested change${skipped === 1 ? '' : 's'} could not be applied.`)
		}
		if (unfinished && !this.unloaded) {
			new Notice('An attachment was renamed, but Obsidian reported an error during the rename.')
		}
	}

	// The index can lag edits, and a link indexed before its file existed gets no new index event, so take cached
	// links from the index and keep those whose text is still in the note.
	indexedTargets(sourceFile: TFile, content: string, cache: CachedMetadata | null, only?: 'embeds'): Set<TFile | null> {
		const embeds = cache?.embeds ?? []
		const references = only ? embeds : [...embeds, ...cache?.links ?? [], ...cache?.frontmatterLinks ?? []]
		return new Set(references.filter(reference => 'position' in reference
			? content.slice(reference.position.start.offset, reference.position.end.offset) === reference.original
			: content.includes(reference.original)).map(reference => this.resolveAttachment(sourceFile, reference.link)))
	}

	resolveAttachment(sourceFile: TFile, link: string): TFile | null {
		return this.app.metadataCache.getFirstLinkpathDest(getLinkpath(link), sourceFile.path)
	}

	async processIndexedNote(file: TFile, closed: boolean, transform: (text: string, cache: CachedMetadata) => string) {
		let wait = false
		do {
			await this.app.vault.process(file, text => {
				const cache = this.indexedCache(file, text)
				wait = cache === undefined
				return cache ? transform(text, cache) : text
			})
		} while (wait && await this.waitForIndex(file, closed))
	}

	async updateFigures(sourceFile: TFile, files: ReadonlySet<TFile>) {
		if (this.settings.imageOutput !== 'html') return
		try {
			await this.finishFigureRenames()
			await this.processIndexedNote(sourceFile, false, (text, cache) => {
				if (this.unloaded || this.settings.imageOutput !== 'html') return text
				const replacements: Array<{ start: number; end: number; value: string }> = []
				const sections = (cache.sections ?? []).filter(({ type }) => type === 'paragraph' || type === 'blockquote')
				const references = new Map(findReferenceOccurrences(text).filter(reference => reference.image)
					.map(reference => [reference.start, reference]))
				const lines = new Map<number, Array<{ start: number; end: number; figure: string; section: typeof sections[number]; inline: boolean }>>()
				for (const { original, position, link } of cache.embeds ?? []) {
					const start = position.start.offset
					const end = position.end.offset
					if (text.slice(start, end) !== original) continue
					const reference = references.get(start)
					const outer = reference?.outerLink
					if (outer) {
						const url = outer.path.replace(/[?#].*/, '')
						if (start !== outer.start + 1 || end !== outer.labelEnd || !/^https?:\/\//i.test(url)
							|| !isImageExtension(url.slice(url.lastIndexOf('.') + 1).toLowerCase(), this.attachmentTypes)) continue
					}
					const from = outer?.start ?? start
					const to = outer?.end ?? end
					const section = sections.find(({ position }) => position.start.offset <= from && to <= position.end.offset)
					if (!section) continue
					const file = this.resolveAttachment(sourceFile, link)
					if (!file || !files.has(file) || !isImageExtension(file.extension, this.attachmentTypes)) continue
					const figure = renderFigure({ src: file.path, stem: file.basename, width: this.settings.imageWidth })
					const lineStart = text.lastIndexOf('\n', from - 1) + 1
					const images = lines.get(lineStart) ?? []
					images.push({ start: from, end: to, figure, section, inline: reference?.end === end })
					lines.set(lineStart, images)
				}
				for (const [lineStart, images] of lines) {
					images.sort((a, b) => a.start - b.start)
					const [first] = images
					let { start, end, figure } = first
					if (images.length > 1) {
						end = images[images.length - 1].end
						// Every gap must be horizontal whitespace, including gaps left by ineligible images.
						if (images.some((image, index) => {
							const previousEnd = images[index - 1]?.end ?? lineStart
							return image.section.type !== 'paragraph' || !image.inline || image.start < previousEnd
								|| !/^[ \t]*$/.test(text.slice(previousEnd, image.start))
						}) || !/^[ \t]*(?:[\r\n]|$)/.test(text.slice(end))) continue
						start = lineStart
						figure = images.map(image => image.figure).join('\n\n')
					}
					const quote = first.section.type === 'blockquote' ? first.section.position : undefined
					const value = attachmentFigureReplacement(text, start, end, figure, quote)
					if (value !== null) replacements.push({ start, end, value })
				}
				return replacements.sort((a, b) => b.start - a.start).reduce((result, { start, end, value }) =>
					result.slice(0, start) + value + result.slice(end), text)
			})
		} catch (error) {
			console.error('Could not update attachment figures', error)
			if (!this.unloaded) new Notice('Could not update attachment figures')
		}
	}

	async renameExtension(file: TFile): Promise<string> {
		const current = file.extension
		const extension = current.toLowerCase()
		if (!isImageExtension(extension, this.attachmentTypes)) return current
		try {
			let detected = sniffImageExtension(await this.app.vault.readBinary(file))
			// Either JPEG suffix is correct, so keep jpg, and use it when jpeg is not allowed.
			if (detected === 'jpeg' && (extension === 'jpg' || !isImageExtension(detected, this.attachmentTypes))) detected = 'jpg'
			if (detected && detected !== extension && isImageExtension(detected, this.attachmentTypes)) return detected
		} catch (error) {
			console.error('Could not read attachment format', error)
		}
		return current
	}

	async renameFile(file: TFile, stem: string, extension: string, notify: boolean, isCurrent: () => boolean): Promise<boolean> {
		const normalizedStem = normalizeFilenameStem(stem)
		if (!normalizedStem) {
			if (notify) new Notice('Failed to rename attachment: new name is empty')
			return false
		}
		const newName = deduplicateNewName(this.settings, normalizedStem, extension, file)
		if (file.name === newName) return true
		const oldPath = file.path
		try {
			await this.app.fileManager.renameFile(file, renameInPlace(file.path, newName))
		} catch (error) {
			console.error(`Failed to rename ${newName}`, error)
			if (notify && isCurrent()) {
				new Notice(file.path === oldPath ? `Failed to rename ${newName}: ${String(error)}`
					: 'An attachment was renamed, but Obsidian reported an error during the rename.')
			}
			return false
		}
		return true
	}

	// Automatic renames skip the preview, so only a dialog reads the format before the rename reads it again.
	async openRenameModal(task: RenameTask, hasRemaining: boolean): Promise<ModalChoice> {
		const extension = await this.renameExtension(task.file)
		if (this.unloaded) return { action: 'cancel', applyToRemaining: false }
		return new Promise(resolve => {
			const modal = new ImageRenameModal(this.app, task.file, task.stem, extension, hasRemaining, this.attachmentTypes, resolve, () => {
				this.modals = this.modals.filter(open => open !== modal)
			})
			this.modals.push(modal)
			modal.open()
		})
	}

	openBatchRenameModal() {
		const view = this.app.workspace.getActiveViewOfType(MarkdownView)
		const sourceFile = view?.file
		if (!view || !sourceFile) {
			new Notice('Error: No active file found.')
			return
		}
		const extensions = new Map<TFile, { mtime: number; extension: Promise<string> }>()
		const modal = new ImageBatchRenameModal(
			this.app,
			() => this.scanBatchAttachments(view, sourceFile),
			tasks => this.renameBatch(view, sourceFile, tasks),
			file => {
				const cached = extensions.get(file)
				if (cached?.mtime === file.stat.mtime) return cached.extension
				const extension = this.renameExtension(file)
				extensions.set(file, { mtime: file.stat.mtime, extension })
				return extension
			},
			() => {
				this.modals = this.modals.filter(open => open !== modal)
			},
		)
		this.modals.push(modal)
		modal.open()
	}

	async batchRenameAllImages() {
		const view = this.app.workspace.getActiveViewOfType(MarkdownView)
		const sourceFile = view?.file
		if (!view || !sourceFile) {
			new Notice('Error: No active file found.')
			return
		}
		const images = (await this.scanBatchAttachments(view, sourceFile))?.filter(file => isImageExtension(file.extension, this.attachmentTypes))
		if (!images?.length) return
		const { stem, isMeaningful } = generateNewName(this.app, this.settings, sourceFile)
		if (!isMeaningful) {
			new Notice('Failed to batch rename images: the generated name is not meaningful')
			return
		}
		await this.renameBatch(view, sourceFile, images.map(file => ({ file, stem })))
	}

	async scanBatchAttachments(view: MarkdownView, sourceFile: TFile) {
		if (this.unloaded || view.file !== sourceFile) return null
		let index: NoteIndex | null
		try {
			await this.saveUnlessStale(sourceFile, view)
			index = await this.waitForIndex(sourceFile)
		} catch (error) {
			console.error('Could not save or read the active note before batch rename', error)
			if (!this.unloaded) new Notice('Could not save or read the active note before batch rename')
			return null
		}
		if (!index) return null
		const files = this.indexedTargets(sourceFile, index.text, index.cache, 'embeds')
		for (const { path } of indexedFigures(index.text, index.cache)) files.add(this.getExactVaultFile(path))
		return [...files].filter((file): file is TFile => file !== null && isEligibleAttachmentExtension(file.extension, this.attachmentTypes))
	}

	async renameBatch(view: MarkdownView, sourceFile: TFile, tasks: readonly { file: TFile; stem: string }[]) {
		const completed = new Set<TFile>()
		for (const { file, stem } of tasks) {
			if (this.unloaded) break
			// A file can change while a dialog is open, so the rename detects its format again.
			const extension = await this.renameExtension(file)
			// The note can change during earlier renames or the format read, so each file is checked against the latest index.
			const scan = await this.scanBatchAttachments(view, sourceFile)
			if (!scan) break
			if (!scan.includes(file) || this.getExactVaultFile(file.path) !== file) {
				new Notice(`Could not revalidate ${file.name} in the active note`)
				break
			}
			const oldPath = file.path
			const proceed = await this.renameFile(file, stem, extension, true, () => !this.unloaded && Boolean(this.getOpenMarkdownView(sourceFile)))
			if (proceed || file.path !== oldPath) completed.add(file)
			if (!proceed) break
		}
		if (completed.size && !this.unloaded) await this.updateFigures(sourceFile, completed)
	}

	getExactVaultFile(filePath: string): TFile | null {
		const file = this.app.vault.getAbstractFileByPath(filePath)
		return file instanceof TFile ? file : null
	}
	onunload() {
		this.unloaded = true
		void this.finishFigureRenames()
		this.wakeIndexWaiters()
		this.readyNotes = []
		this.pendingRenameRequests = []
		for (const modal of this.modals.splice(0)) modal.close()
	}

	testExcludeExtension(file: TFile): boolean {
		return this.excludeExtensionRegex?.test(file.extension) ?? false
	}

	compileExcludePattern() {
		const pattern = this.settings.excludeExtensionPattern
		this.excludeExtensionRegex = null
		this.excludePatternError = null
		if (!pattern) return
		try {
			this.excludeExtensionRegex = new RegExp(pattern)
		} catch (error) {
			console.error('Invalid exclude extension pattern', error)
			this.excludePatternError = String(error).replace(/^SyntaxError: /, '')
		}
	}

	attachmentTypesPath(): string {
		return `${this.manifest.dir}/attachment-types.json`
	}

	attachmentTypesDefaultPath(): string {
		return `${this.manifest.dir}/attachment-types.default.json`
	}

	async loadAttachmentTypes() {
		let user: AttachmentTypeUserSource
		try {
			const exists = await this.app.vault.adapter.exists(this.attachmentTypesPath())
			if (this.unloaded) return
			user = exists
				? { status: 'read', text: await this.app.vault.adapter.read(this.attachmentTypesPath()) }
				: { status: 'missing' }
		} catch (error) {
			console.error('Could not read attachment types', error)
			user = { status: 'unreadable' }
		}
		if (this.unloaded) return

		let shippedText: string | null = null
		if (user.status === 'missing') {
			try {
				shippedText = await this.app.vault.adapter.read(this.attachmentTypesDefaultPath())
			} catch (error) {
				console.error('Could not read shipped attachment types', error)
			}
			if (this.unloaded) return
		}

		const selection = chooseAttachmentTypeConfig(user, shippedText)
		this.attachmentTypes = cloneAttachmentTypeConfig(selection.config)
		this.attachmentTypePersistence.current = cloneAttachmentTypeConfig(this.attachmentTypes)
		commitAttachmentTypeSnapshot(this.attachmentTypePersistence, this.attachmentTypes)
		if (selection.invalidUserFile) {
			new Notice('Invalid attachment types; using defaults without overwriting the file')
			return
		}
		if (selection.unreadableUserFile) {
			new Notice('Could not read attachment types; using defaults without overwriting the file')
			return
		}
		if (selection.createUserFile) {
			try {
				await this.saveAttachmentTypes(this.attachmentTypes)
				if (!this.unloaded) new Notice('Attachment types file missing; created defaults')
			} catch (error) {
				console.error('Could not create attachment types', error)
				if (!this.unloaded) new Notice(`Could not create attachment types: ${String(error)}`)
			}
		}
	}

	async saveAttachmentTypes(config: AttachmentTypeConfig, revision = this.attachmentTypePersistence.revision) {
		const snapshot = cloneAttachmentTypeConfig(config)
		try {
			await this.attachmentTypeWrites.enqueue(snapshot, async queuedSnapshot => {
				await this.app.vault.adapter.write(this.attachmentTypesPath(), `${JSON.stringify(queuedSnapshot, null, 2)}\n`)
			})
			commitAttachmentTypeSnapshot(this.attachmentTypePersistence, snapshot)
		} catch (error) {
			reconcileAttachmentTypeFailure(this.attachmentTypePersistence, revision)
			this.attachmentTypes = cloneAttachmentTypeConfig(this.attachmentTypePersistence.current)
			throw error
		}
	}

	async loadSettings() {
		const stored: unknown = await this.loadData()
		this.settings = Object.assign({}, DEFAULT_SETTINGS, stored)
		this.settings.imageOutput = resolveImageOutput(stored, DEFAULT_SETTINGS.imageOutput)
		if (typeof this.settings.imageWidth !== 'number' || !Number.isFinite(this.settings.imageWidth)) this.settings.imageWidth = DEFAULT_SETTINGS.imageWidth
		this.settings.dupNumberDelimiter = duplicateDelimiter(this.settings.dupNumberDelimiter)
		this.compileExcludePattern()
	}
}
