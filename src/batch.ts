import { Modal, TFile, App, Notice, Setting } from 'obsidian';

import { lockInputMethodComposition, previewPath } from './rename-modal';
import { matchBatchName } from './naming';
import { beginBatchScan, canRenameBatch, createBatchScanState, invalidateBatchScan, isCurrentBatchScan, publishBatchScan, BatchScanState, supersedeBatchScan } from './batch-scan-state';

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
	private state: State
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

		new Setting(contentEl)
			.setName('Name pattern')
			.setDesc('Please input the name pattern to match files (regex)')
			.addText(text => {
				text.setValue(this.state.namePattern)
					.onChange(value => this.invalidateBatchInput('namePattern', value))
				const input = text.inputEl
				input.focus()
				const inputState = lockInputMethodComposition(input)
				input.addEventListener('keydown', e => {
					if (e.key === 'Enter' && !inputState.lock) {
						e.preventDefault()
						if (!this.state.namePattern) {
							errorEl.innerText = 'Error: "Name pattern" cannot be empty'
							errorEl.style.display = 'block'
							return
						}
						void this.matchImageNames(tbodyEl)
					}
				})
			})

		new Setting(contentEl)
			.setName('Extension pattern')
			.setDesc('Please input the extension pattern to match files (regex)')
			.addText(text => {
				text.setValue(this.state.extPattern)
					.onChange(value => this.invalidateBatchInput('extPattern', value))
				text.inputEl.addEventListener('keydown', e => {
					if (e.key === 'Enter') {
						e.preventDefault()
						void this.matchImageNames(tbodyEl)
					}
				})
			})

		new Setting(contentEl)
			.setName('Name replace')
			.setDesc('Please input the string to replace the matched name (use $1, $2 for regex groups)')
			.addText(text => {
				text.setValue(this.state.nameReplace)
					.onChange(value => this.invalidateBatchInput('nameReplace', value))
				const input = text.inputEl
				const inputState = lockInputMethodComposition(input)
				input.addEventListener('keydown', e => {
					if (e.key === 'Enter' && !inputState.lock) {
						e.preventDefault()
						void this.matchImageNames(tbodyEl)
					}
				})
			})

		const table = contentEl.createDiv({ cls: 'matched-container' }).createEl('table')
		const header = table.createEl('thead').createEl('tr')
		header.createEl('td', { text: 'Original path' })
		header.createEl('td', { text: 'Renamed Name' })
		const tbodyEl = table.createEl('tbody')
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
		const { namePattern, extPattern, nameReplace } = this.state
		try {
			const groups = await this.scanFunc()
			if (!isCurrentBatchScan(this.scanState, token) || !groups) return

			const namePatternRegex = new RegExp(namePattern, 'g')
			const extPatternRegex = new RegExp(extPattern)
			const renameTasks: RenameTask[] = []
			for (const file of groups) {
				const renamedStem = matchBatchName(file, namePatternRegex, extPatternRegex, nameReplace)
				if (renamedStem === null) continue
				const extension = await this.renameExtension(file)
				if (!isCurrentBatchScan(this.scanState, token)) return
				renameTasks.push({ file, stem: renamedStem, extension })
				const renamedName = extension ? `${renamedStem}.${extension}` : renamedStem

				const row = tbodyEl.createEl('tr')
				const original = row.createEl('td')
				original.createSpan({ text: file.name })
				original.createDiv({ text: file.path, cls: 'file-path' })
				const renamed = row.createEl('td')
				renamed.createSpan({ text: renamedName })
				renamed.createDiv({ text: previewPath(file, renamedName), cls: 'file-path' })
			}

			const published = publishBatchScan(this.scanState, renameTasks.length)
			if (this.renameAllButtonEl) this.renameAllButtonEl.disabled = !published
			if (published) {
				this.state.renameTasks = renameTasks
			}
		} catch (error) {
			if (!isCurrentBatchScan(this.scanState, token)) return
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
