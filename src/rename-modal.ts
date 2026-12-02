import { App, Modal, Setting, TFile } from 'obsidian'
import { AttachmentTypeConfig, isImageExtension } from './attachment-types'
import { normalizeFilenameStem } from './filename'

export type ModalChoice = {
	action: 'rename'
	name: string
	applyToRemaining: boolean
} | { action: 'cancel'; applyToRemaining: boolean }

export class ImageRenameModal extends Modal {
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
		const getNewPath = (stem: string) => previewPath(this.src, getNewName(stem))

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
				errorEl.innerText = 'Error: "New name" cannot be empty'
				errorEl.style.display = 'block'
				return
			}
			this.settled = true
			const applyToRemaining = this.applyToRemaining
			this.finish(action === 'rename' ? { action, name: stem, applyToRemaining } : { action, applyToRemaining })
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

interface ElementTreeOptions extends DomElementInfo {
	tag: keyof HTMLElementTagNameMap
	children?: ElementTreeOptions[]
}

interface ElementTree {
	el: HTMLElement
	children: ElementTree[]
}

export function createElementTree(rootEl: HTMLElement, opts: ElementTreeOptions): ElementTree {
	const result: ElementTree = {
		el: rootEl.createEl(opts.tag, opts as DomElementInfo),
		children: [],
	}
	const children = opts.children || []
	for (const child of children) {
		result.children.push(createElementTree(result.el, child))
	}
	return result
}

interface CompositionState {
	lock: boolean
}

export function lockInputMethodComposition(el: HTMLInputElement): CompositionState {
	const state: CompositionState = {
		lock: false,
	}
	el.addEventListener('compositionstart', () => {
		state.lock = true
	})
	el.addEventListener('compositionend', () => {
		state.lock = false
	})
	return state
}

export function previewPath(file: TFile, name: string) {
	const parent = file.parent?.path
	if (parent === '/') return name ? `/${name}` : ''
	return [parent, name].filter(Boolean).join('/')
}
