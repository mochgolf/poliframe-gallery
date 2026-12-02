import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { brotliDecompressSync } from 'node:zlib'

// The original OFL font bytes are immutable. Compression only changes their
// transport representation, never the font used by Pango or its manifest hash.
const root = fileURLToPath(new URL('../', import.meta.url))
const source = join(root, 'vendor/fonts/NotoSansCJKsc-Regular.otf.br')
const destination = join(root, 'resources/fonts/NotoSansCJKsc-Regular.otf')
const fontBytes = 16_437_364
const fontSha256 = '2c76254f6fc379fddfce0a7e84fb5385bb135d3e399294f6eeb6680d0365b74b'
const compressedSha256 = 'ca11f7a9ce189b1f3343877dcb69523a98f070d42d0264dc13637da5e6ec4b75'
const sha256 = data => createHash('sha256').update(data).digest('hex')

async function prepareFont() {
  try {
    const existing = await readFile(destination)
    if (existing.length === fontBytes && sha256(existing) === fontSha256) {
      console.log('Fixed Noto CJK font verified.')
      return
    }
    console.warn('Fixed Noto CJK font differs from its pinned bytes; restoring the verified asset.')
  }
  catch (error) {
    if (error.code !== 'ENOENT')
      throw error
  }

  const compressed = await readFile(source)
  if (sha256(compressed) !== compressedSha256)
    throw new Error('Compressed Noto CJK font SHA-256 mismatch; no font was replaced.')
  const font = brotliDecompressSync(compressed, { maxOutputLength: fontBytes })
  if (font.length !== fontBytes || sha256(font) !== fontSha256)
    throw new Error('Restored Noto CJK font SHA-256 mismatch; no font was replaced.')

  await mkdir(dirname(destination), { recursive: true })
  const temporary = join(dirname(destination), `.prepare-font-${randomUUID()}.tmp`)
  try {
    const handle = await open(temporary, 'wx', 0o644)
    try {
      await handle.writeFile(font)
      await handle.sync()
    }
    finally {
      await handle.close()
    }
    // Rename only after decompression, length and hash checks have succeeded.
    // An interrupted preparation cannot leave a partially written font.
    await rename(temporary, destination)
  }
  finally {
    await rm(temporary, { force: true })
  }
  console.log('Fixed Noto CJK font restored offline and verified.')
}

prepareFont().catch((error) => {
  console.error(`Cannot prepare the fixed CJK font: ${error.message}`)
  process.exitCode = 1
})
