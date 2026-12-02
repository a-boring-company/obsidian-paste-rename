import { describe, expect, it } from 'vitest'

import { cancelBurst, createBurstCancellation, isBurstCancelled, summarizeExactBurstOutcome } from '../src/burst'

describe('burst cancellation generation', () => {
	it('reports the cancelled generation', () => {
		const cancellation = createBurstCancellation()
		cancelBurst(cancellation)
		expect(cancellation.generation).toBe(1)
		expect(isBurstCancelled(cancellation, 0)).toBe(true)
	})

	it('keeps an active generation usable', () => {
		const cancellation = createBurstCancellation()
		expect(isBurstCancelled(cancellation, 0)).toBe(false)
		expect(isBurstCancelled(cancellation, 1)).toBe(true)
	})
})

describe('create burst notices', () => {
	it('omits empty summaries and pluralizes aggregate outcomes', () => {
		expect(summarizeExactBurstOutcome(0, 0)).toBeNull()
		expect(summarizeExactBurstOutcome(1, 0)).toBe('Skipped 1 attachment because the requested change could not be applied.')
		expect(summarizeExactBurstOutcome(0, 1)).toBe('Renamed 1 attachment, but references could not be synchronized.')
		expect(summarizeExactBurstOutcome(2, 2)).toBe('Renamed 2 attachments, but references could not be synchronized; skipped 2 attachments because the requested changes could not be applied.')
	})
})
