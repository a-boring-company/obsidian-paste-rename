function normalisePosix(path: string): string {
	const parts: string[] = []
	for (const part of path.replace(/\\/g, '/').split('/')) {
		if (!part || part === '.') continue
		if (part === '..') {
			if (parts.length && parts[parts.length - 1] !== '..') parts.pop()
			else parts.push(part)
			continue
		}
		parts.push(part)
	}
	return parts.join('/')
}

export function renameInPlace(currentPath: string, newFilename: string): string {
	if (!newFilename || newFilename === '.' || newFilename === '..' || /[\\/]/.test(newFilename)) {
		throw new Error('new name must be a filename without a path')
	}
	const current = normalisePosix(currentPath)
	const parent = current.includes('/') ? current.slice(0, current.lastIndexOf('/')) : ''
	return parent ? `${parent}/${newFilename}` : newFilename
}
