// The one cache-hit-rate definition shared by the JSON report, menubar payload, dashboard
// and model comparison: cache reads over (fresh input + cache reads). Cache writes count
// tokens being stored, not served, so they stay out of the denominator. Returns null when
// there is no fresh input and no cache read, so each surface keeps its own no-data display.
export function cacheHitFraction(inputTokens: number, cacheReadTokens: number): number | null {
  const denom = inputTokens + cacheReadTokens
  return denom > 0 ? cacheReadTokens / denom : null
}
