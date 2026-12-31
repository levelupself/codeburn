// Fixture for `semgrep --test .semgrep/rules`: each `ruleid` line must be flagged and
// each `ok` line must not. Keys stand in for model, tool or project names from logs.
type Totals = { calls: number; cost: number }

export function unsafe(names: string[], day: { models: Record<string, Totals> }) {
  const counts: Record<string, number> = {}
  const totals: Record<string, Totals> = {}
  for (const name of names) {
    // ruleid: no-bracket-assign-on-literal-object-map
    counts[name] = (counts[name] ?? 0) + 1
    // ruleid: no-bracket-assign-on-literal-object-map
    if (!totals[name]) totals[name] = { calls: 0, cost: 0 }
    // ruleid: no-bracket-assign-on-literal-object-map
    if (!totals[name]) { totals[name] = { calls: 0, cost: 0 } }
    // ruleid: no-bracket-assign-on-literal-object-map
    totals[name] ??= { calls: 0, cost: 0 }
    // ruleid: no-bracket-assign-on-literal-object-map
    const acc = day.models[name] ?? { calls: 0, cost: 0 }
    acc.calls += 1
    day.models[name] = acc
  }
  for (const call of names.map(model => ({ model }))) {
    // ruleid: no-bracket-assign-on-literal-object-map
    const model = day.models[call.model] ?? { calls: 0, cost: 0 }
    model.calls += 1
    day.models[call.model] = model
  }
  return { counts, totals }
}

export function safe(names: string[]) {
  const counts: Record<string, number> = Object.create(null)
  const totals: Record<string, Totals> = Object.create(null)
  for (const name of names) {
    // ok: no-bracket-assign-on-literal-object-map
    counts[name] = (counts[name] ?? 0) + 1
    // ok: no-bracket-assign-on-literal-object-map
    if (!totals[name]) totals[name] = { calls: 0, cost: 0 }
    // ok: no-bracket-assign-on-literal-object-map
    const acc = totals[name] ?? { calls: 0, cost: 0 }
    acc.calls += 1
    totals[name] = acc
  }
  return { counts, totals }
}
