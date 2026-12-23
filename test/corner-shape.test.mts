import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { test } from 'node:test'

/** Full-round radii that are not followed by `corner-shape: round`, in a stylesheet or an inline style. */
const unpaired = (source: string) =>
  source.match(/border-?radius:\s*'?(?:50%|999px)(?!'?[;,]\s*corner-?shape:\s*'?round)[^\n]*/gi) ?? []

test('full-round shapes opt out of the smooth corners the host theme gives every element', async () => {
  assert.equal(unpaired('.dot { border-radius: 50%; }').length, 1)
  assert.equal(unpaired("{ borderRadius: '999px', width: 6 }").length, 1)
  assert.deepEqual(unpaired('.dot { border-radius: 50%; corner-shape: round; }'), [])
  assert.deepEqual(unpaired("{ borderRadius: '999px', cornerShape: 'round' }"), [])
  const client = new URL('../src/client/', import.meta.url)
  const files = (await readdir(client, { recursive: true })).filter(name => /\.(?:tsx?|css)$/.test(name))
  const sources = await Promise.all(files.map(name => readFile(new URL(name, client), 'utf8')))
  assert.match(sources.join('\n'), /corner-?shape:\s*'?round/i)
  assert.deepEqual(files.flatMap((name, index) => unpaired(sources[index]).map(rule => `${name}: ${rule}`)), [])
})
