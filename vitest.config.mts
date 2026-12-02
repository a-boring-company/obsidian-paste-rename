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
			include: ['src/**/*.ts'],
			exclude: ['src/rename-modal.ts', 'src/settings-tab.ts', 'src/batch.ts'],
			thresholds: { statements: 100, branches: 100, functions: 100, lines: 100 },
		},
	},
})
