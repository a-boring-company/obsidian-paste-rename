import { Modal, TFile, App, Notice, Setting, type Plugin } from 'obsidian';

import { createElementTree, lockInputMethodComposition, previewPath } from './rename-modal';
import { matchBatchName } from './naming';
import { BatchScanInput, beginBatchScan, canRenameBatch, createBatchScanState, invalidateBatchScan, isCurrentBatchScan, isCurrentBatchScanInput, publishBatchScan, BatchScanState, supersedeBatchScan } from './batch-scan-state';

interface State {
	namePattern: string
	extPattern: string
	nameReplace: string
	renameTasks: RenameTask[]
}

interface RenameTask {
	file: TFile
	stem: string
	extension: string
}

type scanFuncType = () => Promise<TFile[] | null>
type renameFuncType = (tasks: readonly RenameTask[]) => Promise<void>

export class ImageBatchRenameModal extends Modal {
	scanFunc: scanFuncType
	renameFunc: renameFuncType
	renameExtension: (file: TFile) => Promise<string>
	onCloseExtra: () => void
	state: State
	scanState: BatchScanState = createBatchScanState()
	requestErrorEl: HTMLElement | null = null
	renameAllButtonEl: HTMLButtonElement | null = null
	resultsTbodyEl: HTMLElement | null = null

	constructor(app: App, scanFunc: scanFuncType, renameFunc: renameFuncType, renameExtension: (file: TFile) => Promise<string>, onClose: () => void) {
		super(app);
		this.scanFunc = scanFunc
		this.renameFunc = renameFunc
		this.renameExtension = renameExtension
		this.onCloseExtra = onClose

		this.state = {
			namePattern: '',
			extPattern: '',
			nameReplace: '',
			renameTasks: [],
		}
	}

	onOpen() {
		this.containerEl.addClass('image-rename-modal')
		const { contentEl, titleEl } = this;
		titleEl.setText('Batch rename embedded attachments')

		const namePatternSetting = new Setting(contentEl)
			.setName('Name pattern')
			.setDesc('Please input the name pattern to match files (regex)')
			.addText(text => text
				.setValue(this.state.namePattern)
				.onChange(value => this.invalidateBatchInput('namePattern', value)))
		const npInputEl = namePatternSetting.controlEl.children[0] as HTMLInputElement
		npInputEl.focus()
		const npInputState = lockInputMethodComposition(npInputEl)
		npInputEl.addEventListener('keydown', (e) => {
			if (e.key === 'Enter' && !npInputState.lock) {
				e.preventDefault()
				if (!this.state.namePattern) {
					errorEl.innerText = 'Error: "Name pattern" cannot be empty'
					errorEl.style.display = 'block'
					return
				}
				void this.matchImageNames(tbodyEl)
			}
		})

		const extPatternSetting = new Setting(contentEl)
			.setName('Extension pattern')
			.setDesc('Please input the extension pattern to match files (regex)')
			.addText(text => text
				.setValue(this.state.extPattern)
				.onChange(value => this.invalidateBatchInput('extPattern', value)))
		const extInputEl = extPatternSetting.controlEl.children[0] as HTMLInputElement
		extInputEl.addEventListener('keydown', (e) => {
			if (e.key === 'Enter') {
				e.preventDefault()
				void this.matchImageNames(tbodyEl)
			}
		})

		const nameReplaceSetting = new Setting(contentEl)
			.setName('Name replace')
			.setDesc('Please input the string to replace the matched name (use $1, $2 for regex groups)')
			.addText(text => text
				.setValue(this.state.nameReplace)
				.onChange(value => this.invalidateBatchInput('nameReplace', value)))

		const nrInputEl = nameReplaceSetting.controlEl.children[0] as HTMLInputElement
		const nrInputState = lockInputMethodComposition(nrInputEl)
		nrInputEl.addEventListener('keydown', (e) => {
			if (e.key === 'Enter' && !nrInputState.lock) {
				e.preventDefault()
				void this.matchImageNames(tbodyEl)
			}
		})


		const matchedContainer = contentEl.createDiv({
			cls: 'matched-container',
		})
		const tableET = createElementTree(matchedContainer, {
			tag: 'table',
			children: [
				{
					tag: 'thead',
					children: [
						{
							tag: 'tr',
							children: [
								{
									tag: 'td',
									text: 'Original path',
								},
								{
									tag: 'td',
									text: 'Renamed Name',
								}
							]
						}
					]
				},
				{
					tag: 'tbody',
				}
			]
		})
		const tbodyEl = tableET.children[1].el
		this.resultsTbodyEl = tbodyEl

		const errorEl = contentEl.createDiv({
			cls: 'error',
			attr: {
				style: 'display: none;',
			}
		})
		this.requestErrorEl = errorEl

		new Setting(contentEl)
			.addButton(button => {
				this.renameAllButtonEl = button.buttonEl
				button.setDisabled(true)
				button
					.setButtonText('Rename all')
					.setClass('mod-cta')
					.onClick(() => {
						if (!canRenameBatch(this.scanState)) return
						new ConfirmModal(
							this.app,
							'Confirm rename all',
							`Are you sure? This will rename all the ${this.state.renameTasks.length} attachments matched by the pattern.`,
							() => {
								void this.renameAll().catch(error => {
									console.error('Could not rename attachments', error)
									new Notice('Could not rename attachments')
								})
								this.close()
							}
						).open()
					})
			})
			.addButton(button => {
				button
					.setButtonText('Cancel')
					.onClick(() => { this.close() })
			})
	}

	onClose() {
		invalidateBatchScan(this.scanState)
		this.requestErrorEl = null
		this.renameAllButtonEl = null
		this.resultsTbodyEl = null
		const { contentEl } = this;
		contentEl.empty();
		this.onCloseExtra()
	}

	invalidateBatchInput(field: 'namePattern' | 'extPattern' | 'nameReplace', value: string) {
		this.state[field] = value
		supersedeBatchScan(this.scanState)
		this.state.renameTasks = []
		this.resultsTbodyEl?.empty()
		if (this.renameAllButtonEl) this.renameAllButtonEl.disabled = true
	}

	reportMatchError(message: string, error: unknown) {
		console.error(message, error)
		if (this.requestErrorEl) {
			this.requestErrorEl.innerText = message
			this.requestErrorEl.style.display = 'block'
		}
		new Notice(message)
	}

	async renameAll() {

		await this.renameFunc(this.state.renameTasks)
	}

	async matchImageNames(tbodyEl: HTMLElement) {
		const token = beginBatchScan(this.scanState)
		this.state.renameTasks = []
		tbodyEl.empty()
		if (this.renameAllButtonEl) this.renameAllButtonEl.disabled = true
		if (this.requestErrorEl) {
			this.requestErrorEl.innerText = ''
			this.requestErrorEl.style.display = 'none'
		}
		const state: BatchScanInput = {
			namePattern: this.state.namePattern,
			extPattern: this.state.extPattern,
			nameReplace: this.state.nameReplace,
		}
		try {
			const groups = await this.scanFunc()
			if (!isCurrentBatchScan(this.scanState, token) || !groups || !isCurrentBatchScanInput(state, this.state)) return

			const namePatternRegex = new RegExp(state.namePattern, 'g')
			const extPatternRegex = new RegExp(state.extPattern)
			const renameTasks: RenameTask[] = []
			for (const file of groups) {
				const renamedStem = matchBatchName(file, namePatternRegex, extPatternRegex, state.nameReplace)
				if (renamedStem === null) continue
				const extension = await this.renameExtension(file)
				if (!isCurrentBatchScan(this.scanState, token) || !isCurrentBatchScanInput(state, this.state)) return
				renameTasks.push({ file, stem: renamedStem, extension })
				const renamedName = extension ? `${renamedStem}.${extension}` : renamedStem

				createElementTree(tbodyEl, {
					tag: 'tr',
					children: [
						{
							tag: 'td',
							children: [
								{
									tag: 'span',
									text: file.name,
								},
								{
									tag: 'div',
									text: file.path,
									attr: {
										class: 'file-path',
									}
								}
							]
						},
						{
							tag: 'td',
							children: [
								{
									tag: 'span',
									text: renamedName,
								},
								{
									tag: 'div',
									text: previewPath(file, renamedName),
									attr: {
										class: 'file-path',
									}
								}
							]
						}
					]
				})
			}

			const published = publishBatchScan(this.scanState, renameTasks.length)
			if (this.renameAllButtonEl) this.renameAllButtonEl.disabled = !published
			if (published) {
				this.state.renameTasks = renameTasks
			}
		} catch (error) {
			if (!isCurrentBatchScan(this.scanState, token) || !isCurrentBatchScanInput(state, this.state)) return
			this.state.renameTasks = []
			if (this.renameAllButtonEl) this.renameAllButtonEl.disabled = true
			tbodyEl.empty()
			const message = error instanceof SyntaxError ? 'Invalid rename pattern' : 'Could not read attachments'
			this.reportMatchError(message, error)
		}
	}
}


class ConfirmModal extends Modal {
	title: string
	message: string
	onConfirm: () => void

	constructor(app: App, title: string, message: string, onConfirm: () => void) {
		super(app);
		this.title = title
		this.message = message
		this.onConfirm = onConfirm
	}

	onOpen(): void {
		const { contentEl, titleEl } = this;
		titleEl.setText(this.title)
		contentEl.createEl('p', {
			text: this.message,
		})

		new Setting(contentEl)
			.addButton(button => {
				button
					.setButtonText('Yes')
					.setClass('mod-warning')
					.onClick(() => {
						this.onConfirm()
						this.close()
					})
			})
			.addButton(button => {
				button
					.setButtonText('No')
					.onClick(() => { this.close() })
			})
	}
}

export function addDevelopmentRibbon(plugin: Plugin, icon: string, title: string, callback: () => void) {
	if (process.env.BUILD_ENV !== 'production') plugin.addRibbonIcon(icon, title, callback)
}
