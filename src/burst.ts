interface BurstCancellation {
	cancelled: boolean
	generation: number
}

export type ExactBurstMutationStatus = 'success' | 'not-applied' | 'renamed-but-unsynchronized'

export function summarizeExactBurstOutcome(skippedCount: number, renamedCount: number): string | null {
	const notices: string[] = []
	if (renamedCount > 0) {
		notices.push(`Renamed ${renamedCount} attachment${renamedCount === 1 ? '' : 's'}, but references could not be synchronized`)
	}
	if (skippedCount > 0) {
		notices.push(`${notices.length > 0 ? 'skipped' : 'Skipped'} ${skippedCount} attachment${skippedCount === 1 ? '' : 's'} because the requested change${skippedCount === 1 ? '' : 's'} could not be applied`)
	}
	return notices.length > 0 ? `${notices.join('; ')}.` : null
}

export function createBurstCancellation(): BurstCancellation {
	return { cancelled: false, generation: 0 }
}

export function cancelBurst(state: BurstCancellation): void {
	state.cancelled = true
	state.generation += 1
}

export function isBurstCancelled(state: BurstCancellation, generation: number): boolean {
	return state.cancelled || state.generation !== generation
}
