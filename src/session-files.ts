import { readdir } from 'fs/promises'
import { join } from 'path'

/// Lists a Claude project directory's transcripts: its top-level `*.jsonl` files, then each other
/// entry's `<entry>/subagents/*.jsonl` files, every level in `readdir` order. Only that one
/// subagent level is traversed, and a missing or unreadable directory contributes nothing.
export async function collectJsonlFiles(dirPath: string): Promise<string[]> {
  const files = await readdir(dirPath).catch(() => [])
  const jsonlFiles = files.filter(f => f.endsWith('.jsonl')).map(f => join(dirPath, f))

  for (const entry of files) {
    if (entry.endsWith('.jsonl')) continue
    const subagentsPath = join(dirPath, entry, 'subagents')
    const subFiles = await readdir(subagentsPath).catch(() => [])
    for (const sf of subFiles) {
      if (sf.endsWith('.jsonl')) jsonlFiles.push(join(subagentsPath, sf))
    }
  }

  return jsonlFiles
}
