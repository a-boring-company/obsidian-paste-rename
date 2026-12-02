import {
	App,
	Editor,
  HeadingCache,
	MarkdownView,
  Modal,
  Notice,
  Plugin,
  PluginSettingTab,
  Setting,
  TAbstractFile,
  TFile,
} from 'obsidian';
import type { CachedMetadata } from 'obsidian'

import { ImageBatchRenameModal } from './batch';
import { BatchEditorSession, advanceBatchEditorBaseline, BatchMetadataLedger, batchCommitEditorState, batchDiskContentAllowed, expectedBatchNativeContent, fullDocumentChange, hasBatchEditorOwnership, prepareExactSourceSnapshot, replaceBatchAttachmentContent, rollbackBatchSourceWrite } from './batch-content';
import { relativeAttachmentPath, renameInPlace } from './attachment-path';
import { advanceMarkdownDocumentContext, emptyMarkdownDocumentContext } from './markdown-context';
import { batchNativeLinkSyncDecision, replaceCachedAttachmentReferences } from './attachment-reference';
import { CachedAttachmentGroup, CachedEmbedOccurrence, attachmentTargetDiscovered, cacheEmbedOccurrences, cacheReferenceOccurrences, deriveRetargetDestinations, groupCachedAttachments, mapCachedOccurrencesByTargetPath, retargetCachedOccurrences } from './batch-occurrences';
import { AttachmentTypeUserSource, chooseAttachmentTypeConfig } from './attachment-type-files';
import { applyAttachmentTypeSnapshot, commitAttachmentTypeSnapshot, createAttachmentTypePersistence, reconcileAttachmentTypeFailure } from './attachment-type-state';
import {
	AttachmentTypeConfig,
	cloneAttachmentTypeConfig,
	DEFAULT_ATTACHMENT_TYPE_CONFIG,
	isEligibleAttachmentExtension,
	isImageExtension,
	parseAttachmentTypeConfig,
	parseAttachmentTypeTextarea,
} from './attachment-types';
import { cancelBurst, createBurstCancellation, ExactBurstMutationStatus, isBurstCancelled, summarizeExactBurstOutcome } from './burst';
import { isEligibleAttachmentCreate } from './create-eligibility';
import { findReferenceOccurrences, logicalPath } from './embeds';
import { renderFigure } from './figure';
import { normalizeFilenameStem } from './filename';
import { sniffImageExtension } from './image-extension';
import { advanceMarkdownFence, MarkdownFenceState } from './markdown-fence';
import { applyBatchChoice, createBatchChoiceState } from './batch-state';
import { extractGeneratedFigurePaths } from './figure-document';
import { retryBounded } from './retry';
import { resolveImageOutput } from './settings-compat';
import { renderTemplate } from './template';
import { compareAndWriteVaultText, processVaultText } from './vault-text';
import { createSerializedWriteQueue } from './write-queue';
import {
  createElementTree,
  DEBUG,
  debugLog,
  escapeRegExp,
  lockInputMethodComposition,
  path,
  sanitizer,
} from './utils';

interface PluginSettings {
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
const FIGURE_RETRY_COUNT = 5
const FIGURE_RETRY_DELAY_MS = 50

interface RenameRequest {
	file: TFile
	sourceFile: TFile
	autoRename: boolean
}

type PendingRenameRequest = Omit<RenameRequest, 'sourceFile'> & { dropWithNote: TFile }

interface RenameTask extends RenameRequest {
	id: string
	stem: string
	extension: string
	isMeaningful: boolean
}

interface ModalChoice {
	action: 'rename' | 'cancel'
	name?: string
	applyToRemaining: boolean
}

type BatchEditorReadiness = { ready: true } | { detached: true }

interface BatchSourceSnapshot {
	content: string
	embeds: CachedEmbedOccurrence[]
	references: CachedEmbedOccurrence[]
}

type BatchSourcePreparationFailure = 'capture' | 'read' | 'synchronize' | 'rollback' | 'cancelled'

interface BatchSourcePreparationResult {
	snapshot: BatchSourceSnapshot | null
	failure: BatchSourcePreparationFailure | null
}

export default class PasteRenamePlugin extends Plugin {
	settings: PluginSettings
	attachmentTypes: AttachmentTypeConfig = DEFAULT_ATTACHMENT_TYPE_CONFIG
	modals: Modal[] = []
	excludeExtensionRegex: RegExp
	pendingRenameRequests: PendingRenameRequest[] = []
	private recentlyActiveNotes = new Set<TFile>()
	readyBursts: RenameRequest[][] = []
	processingBurst = false
	cancellation = createBurstCancellation()
	attachmentTypeWrites = createSerializedWriteQueue(cloneAttachmentTypeConfig)
	attachmentTypePersistence = createAttachmentTypePersistence(DEFAULT_ATTACHMENT_TYPE_CONFIG)
	metadataLedger = new BatchMetadataLedger()

	async onload() {
		const generation = this.cancellation.generation
		this.registerEvent(this.app.metadataCache.on('changed', (file, data, cache) => {
			this.metadataLedger.record(file.path, data, cache)
			this.wakePendingFiles(file, data, cache)
		}))
		this.registerEvent(this.app.workspace.on('editor-change', (_editor, info) => {
			if (info.file) this.wakePendingFiles(info.file)
		}))
		const rememberActiveNote = () => {
			const file = this.getActiveFile()
			if (!file) return
			this.recentlyActiveNotes.delete(file)
			this.recentlyActiveNotes.add(file)
		}
		rememberActiveNote()
		this.registerEvent(this.app.workspace.on('active-leaf-change', rememberActiveNote))
		this.registerEvent(this.app.workspace.on('layout-change', () => this.dropClosedRequests()))
		this.registerEvent(this.app.workspace.on('file-open', () => {
			rememberActiveNote()
			this.dropClosedRequests()
		}))
		this.registerEvent(this.app.vault.on('modify', file => this.metadataLedger.invalidate(file.path)))
		this.registerEvent(this.app.vault.on('delete', file => this.metadataLedger.invalidate(file.path)))
		this.registerEvent(this.app.vault.on('rename', (file, oldPath) => this.metadataLedger.invalidateRename(oldPath, file.path)))
		console.log(`Plugin loading: ${this.manifest.name} ${this.manifest.version} BUILD_ENV=${process.env.BUILD_ENV}`)
		await this.loadSettings();
		if (!this.isCurrent(generation)) return
		await this.loadAttachmentTypes(generation);
		if (!this.isCurrent(generation)) return

		this.registerEvent(
			this.app.vault.on('create', (file) => {
				// debugLog('file created', file)
				if (!(file instanceof TFile))
					return
				const timeGapMs = (new Date().getTime()) - file.stat.ctime
				// if the file is created more than 1 second ago, the event is most likely be fired on vault initialization when starting Obsidian app, ignore it
				if (timeGapMs > 1000)
					return
				// always ignore markdown file creation
				if (isMarkdownFile(file))
					return
				if (!this.isEligibleCreate(file)) return
				const dropWithNote = this.getActiveFile()
					?? [...this.recentlyActiveNotes].reverse().find(note => this.getOpenMarkdownView(note))
				if (!dropWithNote) return
				this.pendingRenameRequests.push({ file, dropWithNote, autoRename: this.settings.autoRename })
				queueMicrotask(() => this.wakePendingFiles(dropWithNote))
			})
		)

		const startBatchRenameProcess = () => {
			this.openBatchRenameModal()
		}
		this.addCommand({
			id: 'batch-rename-embeded-files',
			name: 'Batch rename embeded files (in the current file)',
			callback: startBatchRenameProcess,
		})
		if (DEBUG) {
			this.addRibbonIcon('wand-glyph', 'Batch rename embeded files', startBatchRenameProcess)
		}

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
		if (DEBUG) {
			this.addRibbonIcon('wand-glyph', 'Batch rename all images instantly (in the current file)', batchRenameAllImages)
		}

		// add settings tab
		this.addSettingTab(new SettingTab(this.app, this));

	}

	isEligibleCreate(file: TFile): boolean {
		return isEligibleAttachmentCreate(
			file.extension,
			isPastedImage(file),
			this.settings.handleAllAttachments,
			() => this.testExcludeExtension(file),
			this.attachmentTypes,
		)
	}

	getOpenMarkdownView(file: TFile): MarkdownView | undefined {
		return this.app.workspace.getLeavesOfType('markdown')
			.map(leaf => leaf.view as MarkdownView)
			.find(view => view.file === file)
	}

	dropClosedRequests() {
		for (const note of this.recentlyActiveNotes) {
			if (!this.getOpenMarkdownView(note)) this.recentlyActiveNotes.delete(note)
		}
		const isOpen = (file: TFile, sourceFile: TFile) =>
			this.getOpenMarkdownView(sourceFile) && this.getExactVaultFile(file.path) === file
		this.pendingRenameRequests = this.pendingRenameRequests.filter(({ file, dropWithNote }) => isOpen(file, dropWithNote))
		this.readyBursts = this.readyBursts
			.map(burst => burst.filter(({ file, sourceFile }) => isOpen(file, sourceFile)))
			.filter(burst => burst.length)
	}

	createReferences(content: string, cache: CachedMetadata | null): CachedEmbedOccurrence[] {
		if (cache) return cacheReferenceOccurrences(content, [...(cache.embeds ?? []), ...(cache.links ?? [])])
		// Keep block boundaries and offsets while finding inline code spans.
		const mask = (value: string) => value.replace(/[^\r\n]/g, ' ')
		const maskInline = (value: string) => value.replace(
			/<!--[\s\S]*?(?:-->|$)|(?<!`)(`+)(?!`)(?:(?!\r?\n[ \t]*(?:\r?\n|<!--))[\s\S])*?(?<!`)\1(?!`)|\\[\\!`[]/g,
			mask,
		)
		let context = emptyMarkdownDocumentContext()
		let proseStart = 0
		let prose = ''
		for (const line of content.matchAll(/[^\n]*(?:\n|$)/g)) {
			const next = advanceMarkdownDocumentContext(context, line[0].replace(/\r?\n$/, ''))
			if (context.fence || next.fence || context.frontmatter || next.frontmatter) {
				prose += maskInline(content.slice(proseStart, line.index)) + mask(line[0])
				proseStart = line.index + line[0].length
			}
			context = next
		}
		prose += maskInline(content.slice(proseStart))
		// A comment opener inside a code span can hide later fence markers from the raw scan.
		let fence: MarkdownFenceState | null = null
		prose = prose.replace(/[^\n]+/g, (line: string, start: number) => {
			const wasFenced = fence !== null
			if (!wasFenced && !advanceMarkdownFence(null, line)) return line
			fence = advanceMarkdownFence(fence, content.slice(start, start + line.length))
			return wasFenced || fence ? mask(line) : line
		})
		return findReferenceOccurrences(prose)
			.map(reference => ({
				...reference,
				link: reference.kind === 'markdown' ? logicalPath(reference.path) : reference.path,
				original: content.slice(reference.start, reference.end),
			}))
	}

	wakePendingFiles(sourceFile: TFile, indexedText?: string, cache?: CachedMetadata) {
		if (this.cancellation.cancelled || !this.pendingRenameRequests.length) return
		this.dropClosedRequests()
		const requests = this.pendingRenameRequests
		const view = this.getOpenMarkdownView(sourceFile)
		if (!requests.length || !view) return
		const content = view.editor.getValue()
		if (cache && indexedText !== content) return
		const exact = cache ?? this.metadataLedger.exact(sourceFile.path, content)
		const references = this.createReferences(content, exact)
		const candidates = exact ? references : references.filter(reference => {
			const lineStart = content.lastIndexOf('\n', reference.start - 1) + 1
			const prefix = content.slice(lineStart, reference.start)
			return !/^(?: {4}|\t)/.test(prefix)
		})
		const occurrences = mapCachedOccurrencesByTargetPath(candidates, requests.map(request => request.file.path),
			link => this.app.metadataCache.getFirstLinkpathDest(link, sourceFile.path))
		const ready = requests.filter(request => occurrences.has(request.file.path))
		if (!ready.length) return
		this.pendingRenameRequests = this.pendingRenameRequests.filter(request => !ready.includes(request))
		this.readyBursts.push(ready.map(({ file, autoRename }) => ({ file, autoRename, sourceFile })))
		void this.processPendingBursts()
	}

	async processPendingBursts() {
		if (this.processingBurst) return
		this.processingBurst = true
		const generation = this.cancellation.generation
		try {
			while (this.readyBursts.length && this.isCurrent(generation)) {
				const requests = this.readyBursts.shift()!
				try {
					await this.processRenameBurst(requests, generation)
				} catch (error) {
					console.error('Could not process attachment renames', error)
					if (this.isCurrent(generation)) new Notice('Could not process attachment renames')
				}
			}
		} finally {
			this.processingBurst = false
		}
	}

	async processRenameBurst(requests: RenameRequest[], generation: number) {
		const sourceFile = requests[0].sourceFile
		const view = this.getOpenMarkdownView(sourceFile)
		const current = () => this.isCurrent(generation) && this.getOpenMarkdownView(sourceFile) === view
		if (!view || !current()) return
		await view.save()
		const tasks: RenameTask[] = []
		for (const request of requests) {
			if (!current()) return
			tasks.push({
				...request,
				...this.generateNewName(sourceFile),
				extension: await this.renameExtension(request.file),
				id: String(tasks.length),
			})
		}
		let skipped = 0
		let renamedButUnsynchronized = 0
		const completed = new Set<TFile>()
		const resolve = (link: string) => this.app.metadataCache.getFirstLinkpathDest(link, sourceFile.path)
		let state = createBatchChoiceState(tasks.map(task => ({ id: task.id, proposedName: task.stem })))
		burst: while (state.remaining.length && current()) {
			const task = tasks[Number(state.remaining[0].id)]
			const choice = task.autoRename && task.isMeaningful
				? { action: 'rename' as const, applyToRemaining: false }
				: await this.openRenameModal(task, state.remaining.length > 1, generation)
			const selected = applyBatchChoice(state, choice.action, choice)
			state = selected.state
			for (const decision of selected.decisions) {
				if (!current()) break burst
				const { file, extension } = tasks[Number(decision.id)]
				const oldPath = file.path
				const text = await this.app.vault.read(sourceFile)
				if (!current()) break burst
				if (this.getExactVaultFile(oldPath) !== file) {
					skipped++
					continue
				}
				const references = this.createReferences(text, this.metadataLedger.exact(sourceFile.path, text))
				if (!references.some(reference => resolve(reference.link) === file)) continue
				if (decision.action === 'rename' && !await this.renameFile(file, decision.name, extension, false, current)) {
					if (file.path === oldPath) skipped++
					else renamedButUnsynchronized++
					continue
				}
				completed.add(file)
				if (tasks.length === 1 && current() && !this.settings.disableRenameNotice && file.path !== oldPath) {
					new Notice(`Renamed ${path.basename(oldPath)} to ${file.name}`)
				}
			}
		}
		if (this.isCurrent(generation) && this.settings.imageOutput === 'html' && completed.size) {
			await this.app.vault.process(sourceFile, text => {
				if (!this.isCurrent(generation)) return text
				let result = text
				for (const reference of this.createReferences(text, null).reverse()) {
					if (!reference.original.startsWith('!')) continue
					const file = resolve(reference.link)
					if (!file || !completed.has(file) || !isImageExtension(file.extension, this.attachmentTypes)) continue
					const figure = renderFigure({ src: file.path, stem: file.basename, width: this.settings.imageWidth })
					result = replaceCachedAttachmentReferences({ content: result, replacement: figure, asFigure: true }, [reference])?.text ?? result
				}
				return result
			})
		}
		const notice = summarizeExactBurstOutcome(skipped, renamedButUnsynchronized)
		if (notice && this.isCurrent(generation)) new Notice(notice)
	}

	async renameExtension(file: TFile): Promise<string> {
		const current = file.extension
		const extension = current.toLowerCase()
		if (extension === 'svg' || !isImageExtension(extension, this.attachmentTypes)) return current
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
		if (!normalizedStem) {
			if (notify && isCurrent()) new Notice('Failed to rename attachment: new name is empty')
			return false
		}
		const name = extension ? `${normalizedStem}.${extension}` : normalizedStem
		if (file.name === name) return isCurrent()
		let newName = name
		try {
			newName = await this.deduplicateNewName(normalizedStem, extension, file)
			if (!isCurrent()) return false
			await this.app.fileManager.renameFile(file, renameInPlace(file.path, newName))
		} catch (error) {
			if (notify && isCurrent()) new Notice(`Failed to rename ${newName}: ${error}`)
			return false
		}
		return true
	}

	openRenameModal(task: RenameTask, hasRemaining: boolean, generation = this.cancellation.generation): Promise<ModalChoice> {
		return new Promise(resolve => {
			if (!this.isCurrent(generation)) {
				resolve({ action: 'cancel', applyToRemaining: true })
				return
			}
			let settled = false
			const finish = (choice: ModalChoice) => {
				if (settled) return
				settled = true
				resolve(choice)
			}
			const modal = new ImageRenameModal(this.app, task.file, task.stem, task.extension, hasRemaining, this.attachmentTypes, finish, () => {
				const index = this.modals.indexOf(modal)
				if (index >= 0) this.modals.splice(index, 1)
			})
			this.modals.push(modal)
			modal.open()
			debugLog('modals count', this.modals.length)
		})
	}

	openBatchRenameModal() {
		const activeFile = this.getActiveFile()
		if (!activeFile) {
			new Notice('Error: No active file found.')
			return
		}
		const editorSession = this.getBatchEditorSession(activeFile)
		if (!editorSession) {
			new Notice('Could not capture the active note editor')
			return
		}
		const generation = this.cancellation.generation
		const extensions = new Map<TFile, { mtime: number; extension: Promise<string> }>()
		const modal = new ImageBatchRenameModal(
			this.app,
			() => this.scanBatchAttachments(activeFile, editorSession, generation),
			(file, stem, extension) => this.renameBatchAttachment(file, stem, activeFile, editorSession, generation, extension),
			file => {
				const cached = extensions.get(file)
				if (cached?.mtime === file.stat.mtime) return cached.extension
				const extension = this.renameExtension(file)
				extensions.set(file, { mtime: file.stat.mtime, extension })
				return extension
			},
			() => {
				const index = this.modals.indexOf(modal)
				if (index >= 0) this.modals.splice(index, 1)
			}
		)
		this.modals.push(modal)
		modal.open()
	}

	async batchRenameAllImages() {
		const activeFile = this.getActiveFile()
		if (!activeFile) {
			new Notice('Error: No active file found.')
			return
		}
		const editorSession = this.getBatchEditorSession(activeFile)
		if (!editorSession) {
			new Notice('Could not capture the active note editor')
			return
		}
		const generation = this.cancellation.generation
		const groups = await this.scanBatchAttachments(activeFile, editorSession, generation)
		if (!this.isCurrent(generation) || !groups) return
		for (const group of groups) {
			if (!this.isCurrent(generation)) return
			const file = group.file
			if (!isImageExtension(file.extension, this.attachmentTypes)) continue

			// rename
			const { stem, isMeaningful } = this.generateNewName(activeFile)
			debugLog('generated stem:', stem, isMeaningful)
			if (!isMeaningful) {
				if (!this.isCurrent(generation)) return
				new Notice('Failed to batch rename images: the generated name is not meaningful')
				break;
			}

			if (!await this.renameBatchAttachment(file, stem, activeFile, editorSession, generation)) return
		}
	}

	async prepareBatchSource(
		sourceFile: TFile,
		session: BatchEditorSession<Editor, MarkdownView>,
		generation: number,
		notify = true,
	): Promise<BatchSourceSnapshot | null> {
		const prepared = await this.prepareBatchSourceExact(sourceFile, session, generation)
		if (prepared.snapshot || !this.isCurrent(generation)) return prepared.snapshot
		if (notify && prepared.failure === 'capture') new Notice('Could not capture the active note editor')
		else if (notify && prepared.failure === 'read') new Notice('Could not read the active note before batch rename')
		else if (notify && (prepared.failure === 'synchronize' || prepared.failure === 'rollback')) new Notice('Could not synchronize the active note before batch rename')
		return null
	}

	async prepareBatchSourceExact(
		sourceFile: TFile,
		session: BatchEditorSession<Editor, MarkdownView>,
		generation: number,
	): Promise<BatchSourcePreparationResult> {
		if (!this.isBatchEditorSessionBound(session, sourceFile)) return { snapshot: null, failure: 'capture' }
		if (!this.isCurrent(generation)) return { snapshot: null, failure: 'cancelled' }
		const snapshot = session.editor.getValue()
		const baselineContent = session.baselineContent
		let disk: string
		try {
			disk = await this.app.vault.read(sourceFile)
		} catch (error) {
			console.error('Could not read active note before batch rename', error)
			return { snapshot: null, failure: 'read' }
		}
		const isSnapshotCurrent = () => this.isCurrent(generation)
			&& this.isBatchEditorSessionBound(session, sourceFile)
			&& session.editor.getValue() === snapshot
		if (!isSnapshotCurrent()) return { snapshot: null, failure: 'cancelled' }
		const snapshotFromCache = (cache: CachedMetadata): BatchSourceSnapshot => {
			const embeds = cacheEmbedOccurrences(snapshot, cache.embeds ?? [])
			const references = cacheReferenceOccurrences(snapshot, [...(cache.embeds ?? []), ...(cache.links ?? [])])
			return { content: snapshot, embeds, references }
		}
		const prepared = await prepareExactSourceSnapshot({
			snapshot,
			disk,
			isCurrent: () => this.isCurrent(generation) && this.isBatchEditorSessionBound(session, sourceFile),
			isSnapshotCurrent,
			writeSnapshot: recordSource => compareAndWriteVaultText(
				this.app.vault,
				sourceFile,
				content => {
					recordSource(content)
					return content === baselineContent || content === snapshot
				},
				isSnapshotCurrent,
				snapshot,
			),
			readExactCache: () => this.metadataLedger.exact(sourceFile.path, snapshot),
			readDisk: () => this.app.vault.read(sourceFile),
			rollbackSnapshot: sourceContent => rollbackBatchSourceWrite(this.app.vault, sourceFile, snapshot, sourceContent),
			advanceBaseline: () => isSnapshotCurrent()
				&& advanceBatchEditorBaseline(session, sourceFile.path, snapshot, session.view.file?.path, session.view.editor),
			retries: FIGURE_RETRY_COUNT,
			wait: () => new Promise(resolve => window.setTimeout(resolve, FIGURE_RETRY_DELAY_MS)),
		})
		if (!prepared.value) {
			if (prepared.failure === 'synchronize') console.error('Could not synchronize active note before batch rename')
			return { snapshot: null, failure: prepared.failure }
		}
		return { snapshot: snapshotFromCache(prepared.value), failure: null }
	}

	async scanBatchAttachments(
		sourceFile: TFile,
		session: BatchEditorSession<Editor, MarkdownView>,
		generation: number,
	): Promise<CachedAttachmentGroup<TFile>[] | null> {
		const prepared = await this.prepareBatchSource(sourceFile, session, generation)
		if (!prepared || !this.isCurrent(generation)) return null
		const groups = groupCachedAttachments<TFile>(
			prepared.content,
			prepared.embeds,
			link => this.app.metadataCache.getFirstLinkpathDest(link, sourceFile.path),
		).filter(group => isEligibleAttachmentExtension(group.file.extension, this.attachmentTypes))
		const grouped = new Map(groups.map(group => [group.file.path, group]))
		for (const link of extractGeneratedFigurePaths(prepared.content)) {
			const file = this.getExactVaultFile(link)
			if (file && file.path === link && isEligibleAttachmentExtension(file.extension, this.attachmentTypes) && !grouped.has(file.path)) grouped.set(file.path, { file })
		}
		return [...grouped.values()]
	}

	async renameBatchAttachmentOutcome(
		file: TFile,
		stem: string,
		sourceFile: TFile,
		editorSession: BatchEditorSession<Editor, MarkdownView>,
		generation = this.cancellation.generation,
		notify = true,
		extension?: string,
	): Promise<ExactBurstMutationStatus> {
		const finalExtension = extension ?? await this.renameExtension(file)
		if (!this.isCurrent(generation)) return 'not-applied'
		const prepared = await this.prepareBatchSource(sourceFile, editorSession, generation, notify)
		if (!prepared || !this.isCurrent(generation)) return 'not-applied'
		const freshGroups = groupCachedAttachments<TFile>(
			prepared.content,
			prepared.embeds,
			link => this.app.metadataCache.getFirstLinkpathDest(link, sourceFile.path),
		).filter(group => isEligibleAttachmentExtension(group.file.extension, this.attachmentTypes))
		const generatedPaths = extractGeneratedFigurePaths(prepared.content).filter(link => {
			const generatedFile = this.getExactVaultFile(link)
			return generatedFile !== null && generatedFile.path === link && isEligibleAttachmentExtension(generatedFile.extension, this.attachmentTypes)
		})
		if (!attachmentTargetDiscovered(
			freshGroups,
			generatedPaths,
			file.path,
			link => this.getExactVaultFile(link),
		)) {
			if (notify && this.isCurrent(generation)) new Notice(`Could not revalidate ${file.name} in the active note`)
			return 'not-applied'
		}
		const oldOccurrences = prepared.references.filter(occurrence =>
			this.app.metadataCache.getFirstLinkpathDest(occurrence.link, sourceFile.path)?.path === file.path)
		const oldPath = file.path
		const oldStem = file.basename
		const renamedFile = await this.renameFile(file, stem, finalExtension, notify, () => this.isCurrent(generation))
		if (!renamedFile) return file.path === oldPath ? 'not-applied' : 'renamed-but-unsynchronized'
		if (!this.isCurrent(generation)) return 'renamed-but-unsynchronized'
		if (file.path === oldPath) return 'success'
		const synchronizationFailure = (): ExactBurstMutationStatus => {
			if (notify && this.isCurrent(generation)) new Notice(`Renamed ${file.name}, but references could not be synchronized`)
			return 'renamed-but-unsynchronized'
		}
		const currentOccurrences = this.retargetReferences(file, sourceFile, oldOccurrences)
		const expectedNativeContent = expectedBatchNativeContent(prepared.content, oldOccurrences, currentOccurrences)
		const readiness = await this.waitForBatchEditorContent(editorSession, sourceFile, prepared.content, expectedNativeContent, oldOccurrences.length > 0, generation)
		if (!this.isCurrent(generation)) return synchronizationFailure()
		if (readiness === null) return synchronizationFailure()
		if ('detached' in readiness) {
			let contentRejected = false
			let processResult: 'written' | 'cancelled'
			try {
				processResult = await processVaultText(this.app.vault, sourceFile, content => {
					if (!batchDiskContentAllowed(content, prepared.content, expectedNativeContent)) {
						contentRejected = true
						return content
					}
					const nextContent = replaceBatchAttachmentContent(
						content,
						oldPath,
						file.path,
						oldStem,
						file.basename,
						oldOccurrences,
						currentOccurrences,
					)
					return nextContent
				}, () => this.isCurrent(generation))
			} catch (error) {
				if (this.isCurrent(generation)) {
					console.error('Could not save synchronized attachment references', error)
				}
				return synchronizationFailure()
			}
			if (processResult === 'cancelled' || contentRejected) return synchronizationFailure()
			return this.isCurrent(generation) ? 'success' : synchronizationFailure()
		}
		if (!this.isCurrent(generation) || !this.isBatchEditorSessionBound(editorSession, sourceFile)) return synchronizationFailure()
		const capturedContent = editorSession.editor.getValue()
		if (capturedContent !== prepared.content && capturedContent !== expectedNativeContent) return synchronizationFailure()
		const capturedNextContent = replaceBatchAttachmentContent(
			capturedContent,
			oldPath,
			file.path,
			oldStem,
			file.basename,
			oldOccurrences,
			currentOccurrences,
		)
		const contentChanged = capturedNextContent !== capturedContent
		const capturedChange = fullDocumentChange(capturedContent, capturedNextContent)
		let writeResult: 'written' | 'conflict' | 'cancelled'
		let liveMutationStarted = false
		let liveDiskContent: string | null = null
		const restoreLiveMutation = async (): Promise<boolean> => {
			if (editorSession.editor.getValue() === capturedNextContent && capturedChange) {
				const revert = fullDocumentChange(capturedNextContent, capturedContent)
				try {
					if (revert) editorSession.editor.transaction({ changes: [revert] })
				} catch { return false }
			}
			if (editorSession.editor.getValue() !== capturedContent) return false
			if (!liveMutationStarted || liveDiskContent === null) return true
			if (await rollbackBatchSourceWrite(this.app.vault, sourceFile, capturedNextContent, liveDiskContent)) return true
			try { return await this.app.vault.read(sourceFile) === liveDiskContent } catch { return false }
		}
		try {
			writeResult = await compareAndWriteVaultText(
				this.app.vault,
				sourceFile,
				content => {
					liveDiskContent = content
					return this.isCurrent(generation)
						&& this.isBatchEditorSessionBound(editorSession, sourceFile)
						&& editorSession.editor.getValue() === capturedContent
						&& batchDiskContentAllowed(content, prepared.content, expectedNativeContent)
				},
				() => this.isCurrent(generation) && this.isBatchEditorSessionBound(editorSession, sourceFile),
				capturedNextContent,
				() => {
					if (!this.isCurrent(generation)
						|| !this.isBatchEditorSessionBound(editorSession, sourceFile)
						|| editorSession.editor.getValue() !== capturedContent) return false
					liveMutationStarted = contentChanged
					if (capturedChange) editorSession.editor.transaction({ changes: [capturedChange] })
					return true
				},
			)
		} catch (error) {
			await restoreLiveMutation()
			if (this.isCurrent(generation)) {
				console.error('Could not save synchronized attachment references', error)
			}
			return synchronizationFailure()
		}
		if (writeResult === 'cancelled' || writeResult === 'conflict') return synchronizationFailure()
		if (!this.isBatchEditorSessionBound(editorSession, sourceFile)) return synchronizationFailure()
		const latestContent = editorSession.editor.getValue()
		const commitState = batchCommitEditorState(capturedContent, capturedNextContent, latestContent)
		if (commitState === 'captured') {
			if (capturedChange) editorSession.editor.transaction({ changes: [capturedChange] })
		}
		return advanceBatchEditorBaseline(editorSession, sourceFile.path, capturedNextContent, editorSession.view.file?.path, editorSession.view.editor)
			? 'success'
			: synchronizationFailure()
	}

	retargetReferences(file: TFile, sourceFile: TFile, occurrences: readonly CachedEmbedOccurrence[]) {
		const newLinkText = this.app.fileManager.generateMarkdownLink(file, sourceFile.path)
		const wikiDestination = this.app.metadataCache.fileToLinktext(file, sourceFile.path, false)
		const markdownFallback = wikiDestination === file.name || wikiDestination === file.basename
			? file.name
			: relativeAttachmentPath(sourceFile.path, file.path)
		return retargetCachedOccurrences(occurrences, deriveRetargetDestinations(wikiDestination, newLinkText, markdownFallback))
	}

	async renameBatchAttachment(
		file: TFile,
		stem: string,
		sourceFile: TFile,
		editorSession: BatchEditorSession<Editor, MarkdownView>,
		generation = this.cancellation.generation,
		extension?: string,
	): Promise<boolean> {
		return (await this.renameBatchAttachmentOutcome(file, stem, sourceFile, editorSession, generation, true, extension)) === 'success'
	}

	async waitForBatchEditorContent(
		session: BatchEditorSession<Editor, MarkdownView>,
		sourceFile: TFile,
		baselineContent: string,
		expectedNativeContent: string,
		hasReferences: boolean,
		generation: number,
	): Promise<BatchEditorReadiness | null> {
		const ready = await retryBounded(FIGURE_RETRY_COUNT, async attempt => {
			if (!this.isCurrent(generation)) return null
			if (!this.isBatchEditorSessionBound(session, sourceFile)) return { detached: true as const }
			let diskContent: string
			try {
				diskContent = await this.app.vault.read(sourceFile)
			} catch {
				return null
			}
			if (!batchDiskContentAllowed(diskContent, baselineContent, expectedNativeContent)) return null
			if (!this.isCurrent(generation)) return null
			if (!this.isBatchEditorSessionBound(session, sourceFile)) return { detached: true as const }
			const editorContent = session.editor.getValue()
			const diskState = diskContent === baselineContent ? 'old' : diskContent === expectedNativeContent ? 'current' : null
			const editorState = editorContent === baselineContent ? 'old' : editorContent === expectedNativeContent ? 'current' : 'none'
			if (!hasReferences || batchNativeLinkSyncDecision(diskState, editorState, attempt + 1 === FIGURE_RETRY_COUNT) === 'proceed') return { ready: true as const }
			if (attempt + 1 < FIGURE_RETRY_COUNT) {
				await new Promise(resolve => window.setTimeout(resolve, FIGURE_RETRY_DELAY_MS))
				if (!this.isCurrent(generation)) return null
			}
			return null
		}, () => !this.isCurrent(generation))
		return ready
	}

	generateNewName(activeFile: TFile) {
		let imageNameKey = ''
		let firstHeading = ''
		let frontmatter
		const fileCache = this.app.metadataCache.getFileCache(activeFile)
		if (fileCache) {
			debugLog('frontmatter', fileCache.frontmatter)
			frontmatter = fileCache.frontmatter
			imageNameKey = frontmatter?.imageNameKey || ''
			firstHeading = getFirstHeading(fileCache.headings)
		} else {
			console.warn('could not get file cache from active file', activeFile.name)
		}

		const stem = normalizeFilenameStem(renderTemplate(
			this.settings.imageNamePattern,
			{
				imageNameKey,
				fileName: activeFile.basename,
				dirName: activeFile.parent.name,
				firstHeading,
			},
			frontmatter))

		return {
			stem,
			isMeaningful: stem !== '',
		}
	}

	async deduplicateNewName(stem: string, extension: string, file: TFile): Promise<string> {
		const listed = await this.app.vault.adapter.list(file.parent.path)
		const suffix = extension ? `.${extension}` : ''
		const newName = stem + suffix
		const stemEscaped = escapeRegExp(stem)
		const suffixEscaped = escapeRegExp(suffix)
		const delimiter = this.settings.dupNumberDelimiter
		const delimiterEscaped = escapeRegExp(delimiter)

		let dupNameRegex
		if (this.settings.dupNumberAtStart) {
			dupNameRegex = new RegExp(
				`^(?<number>\\d+)${delimiterEscaped}${stemEscaped}${suffixEscaped}$`)
		} else {
			dupNameRegex = new RegExp(
				`^${stemEscaped}${delimiterEscaped}(?<number>\\d+)${suffixEscaped}$`)
		}
		debugLog('dupNameRegex', dupNameRegex)

		const dupNameNumbers: number[] = []
		let isNewNameExist = false
		for (let sibling of listed.files) {
			sibling = path.basename(sibling)
			if (sibling == newName) {
				isNewNameExist = true
				continue
			}

			// match dupNames
			const m = dupNameRegex.exec(sibling)
			if (!m) continue
			// parse int for m.groups.number
			dupNameNumbers.push(parseInt(m.groups.number))
		}

		if (!isNewNameExist && !this.settings.dupNumberAlways) return newName
		const newNumber = dupNameNumbers.length > 0 ? Math.max(...dupNameNumbers) + 1 : 1
		return this.settings.dupNumberAtStart
			? `${newNumber}${delimiter}${stem}${suffix}`
			: `${stem}${delimiter}${newNumber}${suffix}`
	}

	getActiveFile() {
		const view = this.app.workspace.getActiveViewOfType(MarkdownView)
		const file = view?.file
		debugLog('active file', file?.path)
		return file
	}
	getExactVaultFile(filePath: string): TFile | null {
		const file = this.app.vault.getAbstractFileByPath(filePath)
		return file instanceof TFile ? file : null
	}
	getBatchEditorSession(file: TFile): BatchEditorSession<Editor, MarkdownView> | null {
		const view = this.app.workspace.getActiveViewOfType(MarkdownView)
		return view?.file?.path === file.path ? { filePath: file.path, editor: view.editor, view, baselineContent: view.data } : null
	}
	isBatchEditorSessionBound(session: BatchEditorSession<Editor, MarkdownView>, sourceFile: TFile): boolean {
		return hasBatchEditorOwnership(session, sourceFile.path, session.view.file?.path, session.view.editor)
	}

	isCurrent(generation: number): boolean {
		return !isBurstCancelled(this.cancellation, generation)
	}

	onunload() {
		cancelBurst(this.cancellation)
		this.metadataLedger.clear()
		this.readyBursts = []
		this.pendingRenameRequests = []
		this.recentlyActiveNotes.clear()
		const modals = this.modals.slice()
		this.modals = []
		for (const modal of modals) modal.close()
	}

	testExcludeExtension(file: TFile): boolean {
		const pattern = this.settings.excludeExtensionPattern
		if (!pattern) return false
		return new RegExp(pattern).test(file.extension)
	}

	attachmentTypesPath(): string {
		return `${this.manifest.dir}/attachment-types.json`
	}

	attachmentTypesDefaultPath(): string {
		return `${this.manifest.dir}/attachment-types.default.json`
	}

	async loadAttachmentTypes(generation = this.cancellation.generation) {
		let user: AttachmentTypeUserSource
		try {
			const exists = await this.app.vault.adapter.exists(this.attachmentTypesPath())
			if (!this.isCurrent(generation)) return
			if (!exists) {
				user = { status: 'missing' }
			} else {
				try {
					user = { status: 'read', text: await this.app.vault.adapter.read(this.attachmentTypesPath()) }
					if (!this.isCurrent(generation)) return
				} catch {
					user = { status: 'unreadable' }
				}
			}
		} catch {
			user = { status: 'unreadable' }
		}
		if (!this.isCurrent(generation)) return

		let shippedText: string | null = null
		if (user.status === 'missing') {
			try {
				shippedText = await this.app.vault.adapter.read(this.attachmentTypesDefaultPath())
			} catch {
				shippedText = null
			}
			if (!this.isCurrent(generation)) return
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
				if (this.isCurrent(generation)) new Notice('Attachment types file missing; created defaults')
			} catch (error) {
				if (this.isCurrent(generation)) new Notice(`Could not create attachment types: ${error}`)
			}
		}
	}

	async saveAttachmentTypes(config = this.attachmentTypes, revision = this.attachmentTypePersistence.revision) {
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

	async resetAttachmentTypes() {
		const revision = applyAttachmentTypeSnapshot(this.attachmentTypePersistence, DEFAULT_ATTACHMENT_TYPE_CONFIG)
		this.attachmentTypes = cloneAttachmentTypeConfig(this.attachmentTypePersistence.current)
		await this.saveAttachmentTypes(this.attachmentTypes, revision)
	}

	async loadSettings() {
		const stored = await this.loadData()
		this.settings = Object.assign({}, DEFAULT_SETTINGS, stored)
		this.settings.imageOutput = resolveImageOutput(stored, DEFAULT_SETTINGS.imageOutput)
		if (typeof this.settings.imageWidth !== 'number' || !Number.isFinite(this.settings.imageWidth)) this.settings.imageWidth = DEFAULT_SETTINGS.imageWidth
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}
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

function isPastedImage(file: TAbstractFile): boolean {
	if (file instanceof TFile) {
		if (file.name.startsWith(PASTED_IMAGE_PREFIX)) {
			return true
		}
	}
	return false
}

function isMarkdownFile(file: TAbstractFile): boolean {
	if (file instanceof TFile) {
		if (file.extension.toLowerCase() === 'md') {
			return true
		}
	}
	return false
}

class ImageRenameModal extends Modal {
	src: TFile
	stem: string
	extension: string
	hasRemaining: boolean
	attachmentTypes: AttachmentTypeConfig
	finish: (choice: ModalChoice) => void
	onCloseExtra: () => void
	settled = false
	applyToRemaining = false

	constructor(app: App, src: TFile, stem: string, extension: string, hasRemaining: boolean, attachmentTypes: AttachmentTypeConfig, finish: (choice: ModalChoice) => void, onClose: () => void) {
		super(app)
		this.src = src
		this.stem = stem
		this.extension = extension
		this.hasRemaining = hasRemaining
		this.attachmentTypes = attachmentTypes
		this.finish = finish
		this.onCloseExtra = onClose
	}

	onOpen() {
		this.containerEl.addClass('image-rename-modal')
		const { contentEl, titleEl } = this
		titleEl.setText('Rename attachment')

		if (isImageExtension(this.src.extension, this.attachmentTypes)) {
			const imageContainer = contentEl.createDiv({ cls: 'image-container' })
			imageContainer.createEl('img', { attr: { src: this.app.vault.getResourcePath(this.src) } })
		}

		let stem = this.stem
		const ext = this.extension
		const getNewName = (stem: string) => ext ? `${stem}.${ext}` : stem
		const getNewPath = (stem: string) => path.join(this.src.parent.path, getNewName(stem))

		const infoET = createElementTree(contentEl, {
			tag: 'ul',
			cls: 'info',
			children: [
				{
					tag: 'li',
					children: [
						{
							tag: 'span',
							text: 'Origin path',
						},
						{
							tag: 'span',
							text: this.src.path,
						}
					],
				},
				{
					tag: 'li',
					children: [
						{
							tag: 'span',
							text: 'New path',
						},
						{
							tag: 'span',
							text: getNewPath(stem),
						}
					],
				}
			]
		})

		const errorEl = contentEl.createDiv({ cls: 'error', attr: { style: 'display: none;' } })
		const finish = (action: 'rename' | 'cancel') => {
			if (this.settled) return
			if (action === 'rename' && !stem) {
				errorEl.innerText = 'Error: "New name" could not be empty'
				errorEl.style.display = 'block'
				return
			}
			this.settled = true
			this.finish({ action, name: action === 'rename' ? stem : undefined, applyToRemaining: this.applyToRemaining })
			this.close()
		}

		const nameSetting = new Setting(contentEl)
			.setName('New name')
			.setDesc('Input the new attachment name without its extension')
			.addText(text => text
				.setValue(stem)
				.onChange((value) => {
					stem = normalizeFilenameStem(value)
					infoET.children[1].children[1].el.innerText = getNewPath(stem)
				}
				))

		const nameInputEl = nameSetting.controlEl.children[0] as HTMLInputElement
		nameInputEl.focus()
		const nameInputState = lockInputMethodComposition(nameInputEl)
		nameInputEl.addEventListener('keydown', (e) => {
			if (e.key === 'Enter' && !nameInputState.lock) {
				e.preventDefault()
				finish('rename')
			}
		})

		if (this.hasRemaining) {
			new Setting(contentEl)
				.setName('Apply to remaining files')
				.addToggle(toggle => toggle.setValue(false).onChange(value => { this.applyToRemaining = value }))
		}

		new Setting(contentEl)
			.addButton(button => button.setButtonText('Rename').onClick(() => finish('rename')))
			.addButton(button => button.setButtonText('Cancel').onClick(() => finish('cancel')))
	}

	onClose() {
		if (!this.settled) {
			this.settled = true
			this.finish({ action: 'cancel', applyToRemaining: this.applyToRemaining })
		}
		this.contentEl.empty()
		this.onCloseExtra()
	}
}

const imageNamePatternDesc = `
The pattern indicates how the new name should be generated.

Available variables:
- {{fileName}}: name of the active file, without ".md" extension.
- {{dirName}}: name of the directory which contains the document (the root directory of vault results in an empty variable).
- {{imageNameKey}}: this variable is read from the markdown file's frontmatter, from the same key "imageNameKey".
- {{DATE:$FORMAT}}: use "$FORMAT" to format the current date, "$FORMAT" must be a Moment.js format string, e.g. {{DATE:YYYY-MM-DD}}.

Here are some examples from pattern to image names (repeat in sequence), variables: fileName = "My note", imageNameKey = "foo":
- {{fileName}}: My note, My note-1, My note-2
- {{imageNameKey}}: foo, foo-1, foo-2
- {{imageNameKey}}-{{DATE:YYYYMMDD}}: foo-20220408, foo-20220408-1, foo-20220408-2
`

class SettingTab extends PluginSettingTab {
	plugin: PasteRenamePlugin;

	constructor(app: App, plugin: PasteRenamePlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	async updateSetting<K extends keyof PluginSettings>(field: K, value: PluginSettings[K]): Promise<void> {
		this.plugin.settings[field] = value
		await this.plugin.saveSettings()
	}

	async updateAttachmentTypes(field: 'images' | 'attachments', value: string) {
		const candidate = {
			...this.plugin.attachmentTypes,
			[field]: parseAttachmentTypeTextarea(value),
		}
		const result = parseAttachmentTypeConfig(candidate)
		if (result.ok === false) {
			new Notice(`Invalid attachment types: ${result.error}`)
			return
		}
		const revision = applyAttachmentTypeSnapshot(this.plugin.attachmentTypePersistence, result.value)
		this.plugin.attachmentTypes = cloneAttachmentTypeConfig(this.plugin.attachmentTypePersistence.current)
		try {
			await this.plugin.saveAttachmentTypes(this.plugin.attachmentTypes, revision)
		} catch (error) {
			this.plugin.attachmentTypes = cloneAttachmentTypeConfig(this.plugin.attachmentTypePersistence.current)
			new Notice(`Could not save attachment types: ${error}`)
		}
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		new Setting(containerEl)
			.setName('Image name pattern')
			.setDesc(imageNamePatternDesc)
			.setClass('long-description-setting-item')
			.addText(text => text
				.setPlaceholder('{{imageNameKey}}')
				.setValue(this.plugin.settings.imageNamePattern)
				.onChange(value => this.updateSetting('imageNamePattern', value)
			));

		new Setting(containerEl)
			.setName('Image output')
			.setDesc('Use centered HTML figures or preserve Obsidian Markdown embeds for configured image types.')
			.addDropdown(dropdown => dropdown
				.addOptions({ html: 'HTML figure', markdown: 'Markdown' })
				.setValue(this.plugin.settings.imageOutput)
				.onChange((value: 'html' | 'markdown') => this.updateSetting('imageOutput', value)))

		new Setting(containerEl)
			.setName('Figure width')
			.setDesc('Integer percentage from 1 to 100; invalid values render at 80%.')
			.addText(text => text
				.setValue(String(this.plugin.settings.imageWidth))
				.onChange(async value => {
					const width = Number(value)
					if (Number.isFinite(width)) this.plugin.settings.imageWidth = width
					await this.plugin.saveSettings()
				}))

		new Setting(containerEl)
			.setName('Duplicate number at start (or end)')
			.setDesc(`If enabled, duplicate number will be added at the start as prefix for the image name, otherwise it will be added at the end as suffix for the image name.`)
			.addToggle(toggle => toggle
				.setValue(this.plugin.settings.dupNumberAtStart)
				.onChange(value => this.updateSetting('dupNumberAtStart', value)))

		new Setting(containerEl)
			.setName('Duplicate number delimiter')
			.setDesc(`The delimiter to generate the number prefix/suffix for duplicated names. For example, if the value is "-", the suffix will be like "-1", "-2", "-3", and the prefix will be like "1-", "2-", "3-". Only characters that are valid in file names are allowed.`)
			.addText(text => text
				.setValue(this.plugin.settings.dupNumberDelimiter)
				.onChange(async (value) => {
					this.plugin.settings.dupNumberDelimiter = sanitizer.delimiter(value);
					await this.plugin.saveSettings();
				}
			));

		new Setting(containerEl)
			.setName('Always add duplicate number')
			.setDesc(`If enabled, duplicate number will always be added to the image name. Otherwise, it will only be added when the name is duplicated.`)
			.addToggle(toggle => toggle
				.setValue(this.plugin.settings.dupNumberAlways)
				.onChange(value => this.updateSetting('dupNumberAlways', value)))

		new Setting(containerEl)
			.setName('Auto rename')
			.setDesc(`By default, the rename modal will always be shown to confirm before renaming, if this option is set, the image will be auto renamed after pasting.`)
			.addToggle(toggle => toggle
				.setValue(this.plugin.settings.autoRename)
				.onChange(value => this.updateSetting('autoRename', value)))

		new Setting(containerEl)
			.setName('Handle all attachments')
			.setDesc(`Pasted images are handled when their extension is allowlisted. Enable this for other allowlisted attachments.`)
			.addToggle(toggle => toggle
				.setValue(this.plugin.settings.handleAllAttachments)
				.onChange(value => this.updateSetting('handleAllAttachments', value)))

		new Setting(containerEl)
			.setName('Exclude extension pattern')
			.setDesc(`This option is only useful when "Handle all attachments" is enabled.
			Write a Regex pattern to exclude certain extensions from being handled. Only the first line will be used.`)
			.setClass('single-line-textarea')
			.addTextArea(text => text
				.setPlaceholder('docx?|xlsx?|pptx?|zip|rar')
				.setValue(this.plugin.settings.excludeExtensionPattern)
				.onChange(value => this.updateSetting('excludeExtensionPattern', value)))

		new Setting(containerEl)
			.setName('Disable rename notice')
			.setDesc(`Turn off this option if you don't want to see the notice when renaming images.
			Note that Obsidian may display a notice when a link has changed, this option cannot disable that.`)
			.addToggle(toggle => toggle
				.setValue(this.plugin.settings.disableRenameNotice)
				.onChange(value => this.updateSetting('disableRenameNotice', value)))

		new Setting(containerEl)
			.setName('Image extensions')
			.setDesc('Comma-separated allowlist. Leading dots are optional; entries are lowercased and deduplicated.')
			.addTextArea(text => text
				.setValue(this.plugin.attachmentTypes.images.join(', '))
				.onChange(value => this.updateAttachmentTypes('images', value)))

		new Setting(containerEl)
			.setName('Attachment extensions')
			.setDesc('Comma-separated allowlist for non-image attachments. Unknown extensions remain ignored.')
			.addTextArea(text => text
				.setValue(this.plugin.attachmentTypes.attachments.join(', '))
				.onChange(value => this.updateAttachmentTypes('attachments', value)))

		new Setting(containerEl)
			.setName('Attachment type defaults')
			.setDesc('Reset the editable allowlist and write the checked-in defaults to the plugin configuration file.')
			.addButton(button => button.setButtonText('Reset defaults').onClick(async () => {
				try {
					await this.plugin.resetAttachmentTypes()
					this.display()
				} catch (error) {
					new Notice(`Could not save attachment types: ${error}`)
				}
			}))
	}
}
