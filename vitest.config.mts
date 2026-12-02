import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

export const resolveObsidianAlias = (baseUrl: string | URL): string =>
	fileURLToPath(new URL('./tests/mocks/obsidian.ts', baseUrl))

export default defineConfig({
	resolve: {
		alias: { obsidian: resolveObsidianAlias(import.meta.url) },
	},
	test: {
		include: ['tests/**/*.test.ts'],
		coverage: {
			provider: 'v8',
			reportsDirectory: '.tmp/coverage',
			include: [
				'src/attachment-types.ts',
				'src/filename.ts',
				'src/image-extension.ts',
				'src/figure.ts',
				'src/embeds.ts',
				'src/attachment-path.ts',
				'src/batch-state.ts',
				'src/embed-location.ts',
				'src/template.ts',
				'src/burst.ts',
				'src/retry.ts',
				'src/write-queue.ts',
				'src/attachment-links.ts',
				'src/attachment-reference.ts',
				'src/markdown-fence.ts',
				'src/markdown-context.ts',
				'src/settings-compat.ts',
				'src/batch-content.ts',
				'src/batch-occurrences.ts',
				'src/attachment-type-state.ts',
				'src/attachment-type-files.ts',
				'src/create-eligibility.ts',
				'src/figure-document.ts',
				'src/batch-scan-state.ts',
				'src/vault-text.ts',
			],
			thresholds: { statements: 100, branches: 100, functions: 100, lines: 100 },
		},
	},
})
