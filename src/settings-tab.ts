import { App, Notice, PluginSettingTab, Setting } from 'obsidian'
import type PasteRenamePlugin from './main'
import type { PluginSettings } from './main'
import { applyAttachmentTypeSnapshot } from './attachment-type-state'
import { cloneAttachmentTypeConfig, DEFAULT_ATTACHMENT_TYPE_CONFIG, parseAttachmentTypeConfig, parseAttachmentTypeTextarea } from './attachment-types'
const filenameNotAllowedChars = /[^\p{L}0-9~`!@$&*()\-_=+{};'",<.>? ]/ug

const imageNamePatternDesc = `
The pattern indicates how the new name should be generated.

Available variables:
- {{fileName}}: name of the active file, without ".md" extension.
- {{dirName}}: name of the directory which contains the document (the root directory of vault results in an empty variable).
- {{imageNameKey}}: this variable is read from the markdown file's frontmatter, from the same key "imageNameKey".
- {{DATE:$FORMAT}}: use "$FORMAT" to format the current date, "$FORMAT" must be a Moment.js format string, e.g. {{DATE:YYYY-MM-DD}}.

Here are some examples from pattern to attachment names (repeat in sequence), variables: fileName = "My note", imageNameKey = "foo":
- {{fileName}}: My_note, My_note-1, My_note-2
- {{imageNameKey}}: foo, foo-1, foo-2
- {{imageNameKey}}-{{DATE:YYYYMMDD}}: foo-20220408, foo-20220408-1, foo-20220408-2
`

export class SettingTab extends PluginSettingTab {
	plugin: PasteRenamePlugin;

	constructor(app: App, plugin: PasteRenamePlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	async updateSetting<K extends keyof PluginSettings>(field: K, value: PluginSettings[K]): Promise<void> {
		this.plugin.settings[field] = value
		await this.plugin.saveData(this.plugin.settings)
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
			console.error('Could not save attachment types', error)
			new Notice(`Could not save attachment types: ${String(error)}`)
		}
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		new Setting(containerEl)
			.setName('Attachment name pattern')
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
				.onChange(async value => {
					if (value === 'html' || value === 'markdown') await this.updateSetting('imageOutput', value)
				}))

		new Setting(containerEl)
			.setName('Figure width')
			.setDesc('Integer percentage from 1 to 100; invalid values render at 80%.')
			.addText(text => text
				.setValue(String(this.plugin.settings.imageWidth))
				.onChange(async value => {
					const width = Number(value)
					if (Number.isFinite(width)) this.plugin.settings.imageWidth = width
					await this.plugin.saveData(this.plugin.settings)
				}))

		new Setting(containerEl)
			.setName('Duplicate number at start (or end)')
			.setDesc(`Enable this to put the duplicate number before the attachment name. By default, the number goes at the end.`)
			.addToggle(toggle => toggle
				.setValue(this.plugin.settings.dupNumberAtStart)
				.onChange(value => this.updateSetting('dupNumberAtStart', value)))

		new Setting(containerEl)
			.setName('Duplicate number delimiter')
			.setDesc(`The delimiter to generate the number prefix/suffix for duplicated names. For example, if the value is "-", the suffix will be like "-1", "-2", "-3", and the prefix will be like "1-", "2-", "3-". Only characters that are valid in file names are allowed.`)
			.addText(text => text
				.setValue(this.plugin.settings.dupNumberDelimiter)
				.onChange(async (value) => {
					this.plugin.settings.dupNumberDelimiter = value.replace(filenameNotAllowedChars, '').trim() || '-';
					await this.plugin.saveData(this.plugin.settings);
				}
			));

		new Setting(containerEl)
			.setName('Always add duplicate number')
			.setDesc(`If enabled, duplicate number will always be added to the attachment name. Otherwise, it will only be added when the name is duplicated.`)
			.addToggle(toggle => toggle
				.setValue(this.plugin.settings.dupNumberAlways)
				.onChange(value => this.updateSetting('dupNumberAlways', value)))

		new Setting(containerEl)
			.setName('Auto rename')
			.setDesc(`Rename eligible attachments automatically when the pattern produces a name. Otherwise, Paste Rename asks you to confirm.`)
			.addToggle(toggle => toggle
				.setValue(this.plugin.settings.autoRename)
				.onChange(value => this.updateSetting('autoRename', value)))

		new Setting(containerEl)
			.setName('Handle all attachments')
			.setDesc(`Pasted images are handled when their extension is allowlisted. Enable this for other allowlisted attachments.`)
			.addToggle(toggle => toggle
				.setValue(this.plugin.settings.handleAllAttachments)
				.onChange(value => this.updateSetting('handleAllAttachments', value)))

		const excludeSetting = new Setting(containerEl)
			.setName('Exclude extension pattern')
			.setDesc(`A regular expression for extensions to skip when "Handle all attachments" is enabled.`)
			.setClass('single-line-textarea')
			.addTextArea(text => text
				.setPlaceholder('docx?|xlsx?|pptx?|zip|rar')
				.setValue(this.plugin.settings.excludeExtensionPattern)
				.onChange(async value => {
					this.plugin.settings.excludeExtensionPattern = value
					this.plugin.compileExcludePattern()
					excludeError.setText(this.plugin.excludePatternError ?? '')
					await this.plugin.saveData(this.plugin.settings)
				}))
		const excludeError = excludeSetting.descEl.createDiv({ text: this.plugin.excludePatternError ?? '' })

		new Setting(containerEl)
			.setName('Disable rename notice')
			.setDesc(`Enable this option to hide the success notice for a single attachment rename.
			Obsidian may still show link-update notices.`)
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
					const revision = applyAttachmentTypeSnapshot(this.plugin.attachmentTypePersistence, DEFAULT_ATTACHMENT_TYPE_CONFIG)
					this.plugin.attachmentTypes = cloneAttachmentTypeConfig(this.plugin.attachmentTypePersistence.current)
					await this.plugin.saveAttachmentTypes(this.plugin.attachmentTypes, revision)
				} catch (error) {
					console.error('Could not save attachment types', error)
					new Notice(`Could not save attachment types: ${String(error)}`)
					return
				}
				this.display()
			}))
	}
}
