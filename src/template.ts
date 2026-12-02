import { FrontMatterCache } from 'obsidian';

interface DateFormatter {
	format(format: string): string
}

interface TemplateData {
	imageNameKey: string
	fileName: string
	dirName: string
	firstHeading: string
}

const templateTokenRegex = /{{DATE:([^}]+)}}|{{frontmatter:([^}]+)}}|{{(imageNameKey|fileName|dirName|firstHeading)}}/gm

// Use plain property values in names: scalars as text and lists as their plain items joined with commas.
export const frontmatterText = (value: unknown): string => {
	const scalar = (item: unknown) => typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean'
	if (Array.isArray(value)) return value.filter(scalar).join(',')
	return scalar(value) ? String(value) : ''
}

export const expandTemplate = (
	tmpl: string,
	data: TemplateData,
	frontmatter: FrontMatterCache | undefined,
	date: DateFormatter,
) => tmpl.replace(templateTokenRegex, (_match, dateFormat: string, frontmatterKey: string, field: keyof TemplateData) => {
	if (dateFormat !== undefined) return date.format(dateFormat)
	if (frontmatterKey !== undefined && frontmatter && Object.prototype.hasOwnProperty.call(frontmatter, frontmatterKey)) {
		return frontmatterText(frontmatter[frontmatterKey])
	}
	if (frontmatterKey !== undefined) return ''
	return data[field]
})

export const renderTemplate = (tmpl: string, data: TemplateData, frontmatter?: FrontMatterCache) => {
	return expandTemplate(tmpl, data, frontmatter, window.moment())
}
