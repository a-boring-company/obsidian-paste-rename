import { getLinkpath, MarkdownView, Modal, Notice, Plugin, TFile } from 'obsidian'
import type { CachedMetadata } from 'obsidian'

import { ImageBatchRenameModal } from './batch';
import { renameInPlace } from './attachment-path';
import { advanceMarkdownDocumentContext, emptyMarkdownDocumentContext } from './markdown-context';
import { replaceAttachmentReferenceWithFigure } from './attachment-reference';
import { deduplicateNewName, generateNewName } from './naming'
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
import { findReferenceOccurrences, logicalPath, type ReferencePath } from './embeds';
import { renderFigure } from './figure';
import { normalizeFilenameStem } from './filename';
import { sniffImageExtension } from './image-extension';
import { applyBatchChoice, createBatchChoiceState } from './batch-state';
import { extractGeneratedFigurePaths, replaceGeneratedFigures } from './figure-document';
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

interface RenameRequest {
	file: TFile
	autoRename: boolean
}

type PendingRenameRequest = RenameRequest & { openNotesAtCreate: TFile[] }

type RenameBurst = { sourceFile: TFile; requests: PendingRenameRequest[] }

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
	readyBursts: RenameBurst[] = []
	savedNotes = new Map<TFile, Promise<void>>()
	indexResolvers = new Map<TFile, (indexedText?: string) => void>()
	processingBurst = false
	unloaded = false
	attachmentTypeWrites = createSerializedWriteQueue(cloneAttachmentTypeConfig)
	attachmentTypePersistence = createAttachmentTypePersistence(DEFAULT_ATTACHMENT_TYPE_CONFIG)

	async onload() {
		this.registerEvent(this.app.metadataCache.on('changed', (file, data, cache) => {
			this.indexResolvers.get(file)?.(data)
			this.wakePendingFiles(file, data, cache)
		}))
		this.registerEvent(this.app.workspace.on('editor-change', (_editor, info) => {
			if (info.file) this.wakePendingFiles(info.file)
		}))
		this.registerEvent(this.app.workspace.on('layout-change', () => this.dropClosedRequests()))
		this.registerEvent(this.app.workspace.on('file-open', () => this.dropClosedRequests()))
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
		this.readyBursts = this.readyBursts
			.filter(burst => openNotes.has(burst.sourceFile))
			.map(burst => ({ ...burst, requests: burst.requests.filter(({ file }) => exists(file)) }))
			.filter(burst => burst.requests.length)
	}

	createReferences(content: string): Array<ReferencePath & { link: string; original: string }> {
		const references = findReferenceOccurrences(content)
		const occurrences: Array<ReferencePath & { link: string; original: string }> = []
		let context = emptyMarkdownDocumentContext()
		let index = 0
		for (const line of content.matchAll(/[^\n]*(?:\n|$)/g)) {
			if (index === references.length) break
			const next = advanceMarkdownDocumentContext(context, line[0].replace(/\r?\n$/, ''))
			const excluded = context.fence || next.fence || context.frontmatter || next.frontmatter
			const lineEnd = line.index + line[0].length
			let inComment = context.comment
			const tokens = line[0].matchAll(/<!--|-->/g)
			let token = tokens.next().value
			for (; index < references.length && references[index].start < lineEnd; index++) {
				if (excluded) continue
				const reference = references[index]
				while (token && line.index + token.index < reference.start) {
					inComment = token[0] === '<!--'
					token = tokens.next().value
				}
				if (inComment) continue
				occurrences.push({
					...reference,
					link: reference.kind === 'markdown' ? logicalPath(reference.path) : reference.path,
					original: content.slice(reference.start, reference.end),
				})
			}
			context = next
		}
		return occurrences
	}

	wakePendingFiles(sourceFile: TFile, indexedText?: string, cache?: CachedMetadata) {
		if (this.unloaded || !this.pendingRenameRequests.length) return
		this.dropClosedRequests()
		const requests = this.pendingRenameRequests
		const view = this.getOpenMarkdownView(sourceFile)
		if (!requests.length || !view) return
		const targets = this.linkedTargets(sourceFile, view, indexedText, cache)
		const ready = requests.filter(request => targets.has(request.file))
		if (!ready.length) return
		this.pendingRenameRequests = this.pendingRenameRequests.filter(request => !ready.includes(request))
		this.readyBursts.push({ sourceFile, requests: ready })
		void this.processPendingBursts()
	}

	// The index decides, except for Source edits that Obsidian has not indexed yet, which only the live text shows.
	linkedTargets(sourceFile: TFile, view: MarkdownView, indexedText?: string, cache?: CachedMetadata): Set<TFile | null> {
		const inSourceMode = view.getMode() === 'source'
		const content = inSourceMode ? view.editor.getValue() : indexedText ?? view.getViewData()
		if (inSourceMode && cache && indexedText !== content) return new Set()
		const targets = this.indexedTargets(sourceFile, content, cache ?? null)
		if (inSourceMode && !cache) {
			for (const reference of this.createReferences(content)) {
				const lineStart = content.lastIndexOf('\n', reference.start - 1) + 1
				if (!/^(?: {4}|\t)/.test(content.slice(lineStart, reference.start))) targets.add(this.resolveAttachment(sourceFile, reference.link))
			}
		}
		return targets
	}

	async processPendingBursts() {
		if (this.processingBurst) return
		this.processingBurst = true
		try {
			let burst
			while (!this.unloaded && (burst = this.readyBursts.shift())) {
				// Obsidian links dropped or pasted files one at a time, so files of one note that queued behind a
				// dialog join one run and can share "Apply to remaining files".
				const { sourceFile } = burst
				const joined = this.readyBursts.filter(next => next.sourceFile === sourceFile)
				this.readyBursts = this.readyBursts.filter(next => next.sourceFile !== sourceFile)
				const view = this.getOpenMarkdownView(sourceFile)
				if (!view) continue
				// Saving unsaved edits before the editor loads a newer file, such as a previous rename's link update,
				// would write old links over it, so the files wait for the next index of the note.
				const text = view.getMode() === 'source' ? view.editor.getValue() : view.data
				const stale = text !== view.data && ![text, view.data].includes(await this.app.vault.read(sourceFile))
				// A queued file can also lose its link while an earlier dialog is open, so it waits for a link again.
				const targets = stale ? new Set<TFile | null>() : this.linkedTargets(sourceFile, view)
				const requests = [burst, ...joined].flatMap(next => next.requests)
				this.pendingRenameRequests.push(...requests.filter(request => !targets.has(request.file)))
				const linked = requests.filter(request => targets.has(request.file))
				if (!linked.length) continue
				try {
					await this.processRenameBurst({ sourceFile, requests: linked })
				} catch (error) {
					console.error('Could not process attachment renames', error)
					if (!this.unloaded) new Notice('Could not process attachment renames')
				}
			}
		} finally {
			this.processingBurst = false
		}
	}

	async processRenameBurst({ sourceFile, requests }: RenameBurst) {
		const view = this.getOpenMarkdownView(sourceFile)
		if (view?.getMode() === 'source') await view.save()
		const current = () => !this.unloaded && Boolean(this.getOpenMarkdownView(sourceFile))
		const tasks: RenameTask[] = []
		if (!current()) return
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
					skipped++
					continue
				}
				// A file can change while a dialog is open, so the rename detects its format again.
				if (decision.action === 'rename' && !await this.renameFile(file, decision.name, await this.renameExtension(file), false, current)) {
					if (file.path === oldPath) skipped++
					else unfinished++
					continue
				}
				completed.add(file)
				if (tasks.length === 1 && current() && !this.settings.disableRenameNotice && file.path !== oldPath) {
					new Notice(`Renamed ${oldName} to ${file.name}`)
				}
			}
		}
		if (!this.unloaded && this.settings.imageOutput === 'html' && completed.size) {
			await this.updateFigures(sourceFile, completed)
		}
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
		const indexed = cache ?? this.app.metadataCache.getFileCache(sourceFile)
		const references = only ? indexed?.embeds ?? [] : [...indexed?.embeds ?? [], ...indexed?.links ?? [], ...indexed?.frontmatterLinks ?? []]
		return new Set(references.filter(reference => content.includes(reference.original)).map(reference => this.resolveAttachment(sourceFile, reference.link)))
	}

	resolveAttachment(sourceFile: TFile, link: string): TFile | null {
		return this.app.metadataCache.getFirstLinkpathDest(getLinkpath(link), sourceFile.path)
	}

	async updateFigures(sourceFile: TFile, files: Pick<ReadonlySet<TFile>, 'has'>, renamedFigures?: ReadonlyMap<TFile, { oldPath: string; oldStem: string }>) {
		try {
			await this.app.vault.process(sourceFile, text => {
				let result = text
				if (renamedFigures) {
					for (const [file, { oldPath, oldStem }] of renamedFigures) {
						result = replaceGeneratedFigures(result, oldPath, file.path, oldStem, file.basename)
					}
				}
				if (!this.unloaded && this.settings.imageOutput === 'html') {
					for (const reference of this.createReferences(result).reverse()) {
						if (!reference.original.startsWith('!')) continue
						const { outerLink } = reference
						if (outerLink && (reference.start !== outerLink.start + 1 || reference.end !== outerLink.labelEnd)) continue
						const { start, end } = outerLink ?? reference
						// Only a link to a web copy of an image gives way to the figure; a link to a page or a vault file stays.
						if (outerLink) {
							const url = outerLink.path.replace(/[?#].*/, '')
							const extension = url.slice(url.lastIndexOf('.') + 1).toLowerCase()
							if (!/^https?:\/\//i.test(url) || !isImageExtension(extension, this.attachmentTypes)) continue
						}
						const original = result.slice(start, end)
						if (/[\r\n]/.test(original)) continue
						const file = this.resolveAttachment(sourceFile, reference.link)
						if (!file || !files.has(file) || !isImageExtension(file.extension, this.attachmentTypes)) continue
						const figure = renderFigure({ src: file.path, stem: file.basename, width: this.settings.imageWidth })
						result = replaceAttachmentReferenceWithFigure(result, start, end, figure)
					}
				}
				return result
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
			const detected = sniffImageExtension(await this.app.vault.readBinary(file))
			if (detected && detected !== extension && !(detected === 'jpeg' && extension === 'jpg')
				&& isImageExtension(detected, this.attachmentTypes)) return detected
		} catch (error) {
			console.error('Could not read attachment format', error)
		}
		return current
	}

	async renameFile(file: TFile, stem: string, extension: string, notify: boolean, isCurrent: () => boolean): Promise<boolean> {
		const normalizedStem = normalizeFilenameStem(stem)
		if (!isCurrent()) return false
		if (!normalizedStem) {
			if (notify) new Notice('Failed to rename attachment: new name is empty')
			return false
		}
		const name = `${normalizedStem}.${extension}`
		if (file.name === name) return true
		const newName = deduplicateNewName(this.settings, normalizedStem, extension, file)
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
			async tasks => {
				const files = await this.scanBatchAttachments(view, sourceFile)
				// A file can change or become readable while the dialog is open, so the rename detects its format again.
				if (files) await this.renameBatch(sourceFile, tasks, new Set(files))
			},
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
		const files = await this.scanBatchAttachments(view, sourceFile)
		if (!files) return
		const images = files.filter(file => isImageExtension(file.extension, this.attachmentTypes))
		if (!images.length) return
		const { stem, isMeaningful } = generateNewName(this.app, this.settings, sourceFile)
		if (!isMeaningful) {
			new Notice('Failed to batch rename images: the generated name is not meaningful')
			return
		}
		await this.renameBatch(sourceFile, images.map(file => ({ file, stem })), new Set(files))
	}

	async scanBatchAttachments(view: MarkdownView, sourceFile: TFile): Promise<TFile[] | null> {
		if (this.unloaded || view.file !== sourceFile) return null
		try {
			// The index lags a save, so when a Source save changes the note, wait for Obsidian to index the saved text.
			// Overlapping scans in any mode share that save, so they all get its result and none reads the index too early.
			if (view.getMode() === 'source' && !this.savedNotes.has(sourceFile)) {
				this.savedNotes.set(sourceFile, (async () => {
					const disk = await this.app.vault.cachedRead(sourceFile)
					if (this.unloaded || view.file !== sourceFile || view.getMode() !== 'source') return
					// A late index of the text on disk before this save must not end the wait. Any newer text ends it, even
					// when another writer replaced this save before indexing; unload ends it with no text.
					const indexed = view.editor.getValue() === disk ? null
						: new Promise<void>(resolve => this.indexResolvers.set(sourceFile, indexedText => {
							if (indexedText !== disk) resolve()
						}))
					await view.save()
					await indexed
				})().finally(() => {
					this.savedNotes.delete(sourceFile)
					this.indexResolvers.delete(sourceFile)
				}))
			}
			await this.savedNotes.get(sourceFile)
		} catch (error) {
			console.error('Could not save the active note before batch rename', error)
			if (!this.unloaded) new Notice('Could not save the active note before batch rename')
			return null
		}
		if (this.unloaded || view.file !== sourceFile) return null
		let text: string
		try {
			text = await this.app.vault.read(sourceFile)
		} catch (error) {
			console.error('Could not read the active note before batch rename', error)
			if (!this.unloaded) new Notice('Could not read the active note before batch rename')
			return null
		}
		return this.unloaded || view.file !== sourceFile ? null : this.findBatchAttachments(sourceFile, text)
	}

	findBatchAttachments(sourceFile: TFile, text: string): TFile[] {
		const files = new Set<TFile>()
		const include = (file: TFile | null) => {
			if (file && isEligibleAttachmentExtension(file.extension, this.attachmentTypes)) files.add(file)
		}
		for (const file of this.indexedTargets(sourceFile, text, null, 'embeds')) include(file)
		for (const path of extractGeneratedFigurePaths(text)) include(this.getExactVaultFile(path))
		return [...files]
	}

	async renameBatch(
		sourceFile: TFile,
		tasks: readonly { file: TFile; stem: string }[],
		attachments: ReadonlySet<TFile>,
	) {
		const renamed = new Map<TFile, { oldPath: string; oldStem: string }>()
		for (const { file, stem } of tasks) {
			if (this.unloaded) break
			if (!attachments.has(file) || this.getExactVaultFile(file.path) !== file) {
				new Notice(`Could not revalidate ${file.name} in the active note`)
				break
			}
			const oldPath = file.path
			const oldStem = file.basename
			const proceed = await this.renameFile(file, stem, await this.renameExtension(file), true, () => !this.unloaded)
			if (file.path !== oldPath) renamed.set(file, { oldPath, oldStem })
			if (!proceed) break
		}
		// Obsidian does not update generated figure paths, so retarget them for completed renames even after unload.
		if (renamed.size) await this.updateFigures(sourceFile, renamed, renamed)
	}

	getExactVaultFile(filePath: string): TFile | null {
		const file = this.app.vault.getAbstractFileByPath(filePath)
		return file instanceof TFile ? file : null
	}
	onunload() {
		this.unloaded = true
		for (const resolve of [...this.indexResolvers.values()]) resolve()
		this.readyBursts = []
		this.pendingRenameRequests = []
		const modals = this.modals.slice()
		this.modals = []
		for (const modal of modals) modal.close()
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
		this.compileExcludePattern()
	}
}
