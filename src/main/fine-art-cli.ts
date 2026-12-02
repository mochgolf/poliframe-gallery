#!/usr/bin/env node
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { parseArgs } from 'node:util'
import { calculateFineArtLayout, defaultFineArtDocument, validateFineArtDocument } from '../shared/fine-art'
import { exportFineArt, inspectFineArtSource } from './imaging/fine-art-renderer'
import { publishFineArtFiles } from './services/fine-art-export'
import { assertDistinctDestination, atomicJson, fileSha256, openFineArtProject } from './services/fine-art-projects'

const help = `Poliframe Fine Art — offline, deterministic framing

  node build/main/fine-art-cli.js init --output settings.json
  node build/main/fine-art-cli.js inspect --input photograph.tiff
  node build/main/fine-art-cli.js render --input photograph.tiff --settings settings.json --output framed.tiff
  node build/main/fine-art-cli.js render --project work.pfart.json --output print.tiff --purpose print
  node build/main/fine-art-cli.js plan --project work.pfart.json --output frame.plan.json

Options:
  --input FILE              Original RGB8/RGB16 image; never overwritten
  --settings FILE           Versioned FineArtDocument JSON (no source paths)
  --project FILE            Portable project; verifies SHA-256 of its source
  --output FILE             Output path (.png / .tif / .tiff / .jpg / .jpeg)
  --purpose display|print   Simulated framing or clean print surface
  --profile srgb|p3         Embedded output profile
  --depth 8|16              PNG precision; TIFF is 16-bit, JPEG is 8-bit
  --dpi NUMBER              Physical output resolution
  --assume-srgb             Explicitly assign sRGB to an untagged input
  --help

Every rendered image has a .render.json provenance record. Layout, materials,
ICC settings, library versions and file/pixel hashes are recorded. No account,
network API, RAW conversion, printer soft proof or creative tone edit is used.
`

function print(value: string) {
  process.stdout.write(`${value}\n`)
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      'input': { type: 'string' },
      'settings': { type: 'string' },
      'project': { type: 'string' },
      'output': { type: 'string' },
      'purpose': { type: 'string' },
      'profile': { type: 'string' },
      'depth': { type: 'string' },
      'dpi': { type: 'string' },
      'assume-srgb': { type: 'boolean', default: false },
      'help': { type: 'boolean', default: false },
    },
  })
  const command = positionals[0]
  if (values.help || !command) {
    print(help)
    return
  }
  if (!['init', 'inspect', 'render', 'plan'].includes(command) || positionals.length !== 1)
    throw new Error('Unknown command. Use --help.')
  if (command === 'init') {
    if (!values.output)
      throw new Error('init requires --output settings.json')
    // No implicit overwrite of a manually edited preset.
    await writeFile(path.resolve(values.output), `${JSON.stringify(defaultFineArtDocument(), null, 2)}\n`, { flag: 'wx' })
    print(JSON.stringify({ saved: path.resolve(values.output) }))
    return
  }
  if (values.project && (values.input || values.settings))
    throw new Error('--project cannot be combined with --input or --settings.')
  let sourceFile: string
  let document = defaultFineArtDocument()
  if (values.project) {
    const opened = await openFineArtProject(path.resolve(values.project))
    sourceFile = opened.sourceFile
    document = opened.project.document
  }
  else {
    if (!values.input)
      throw new Error('An --input or --project is required.')
    sourceFile = path.resolve(values.input)
    if (values.settings)
      document = validateFineArtDocument(JSON.parse(await readFile(path.resolve(values.settings), 'utf8')))
  }
  const info = await inspectFineArtSource(sourceFile)
  if (command === 'inspect') {
    print(JSON.stringify(info, null, 2))
    return
  }
  if (!values.output)
    throw new Error('An --output path is required.')
  const destination = path.resolve(values.output)
  await assertDistinctDestination(destination, sourceFile)
  await assertDistinctDestination(`${destination}.render.json`, sourceFile)
  for (const configurationFile of [values.project, values.settings].filter((value): value is string => !!value)) {
    try {
      await assertDistinctDestination(destination, path.resolve(configurationFile))
      await assertDistinctDestination(`${destination}.render.json`, path.resolve(configurationFile))
    }
    catch (cause) {
      throw new Error('输出不能覆盖输入工程或装裱参数文件。请选择其他输出文件名。', { cause })
    }
  }
  if (values['assume-srgb'])
    document.color.untaggedPolicy = 'assume-srgb'
  if (values.purpose) {
    if (!['display', 'print'].includes(values.purpose))
      throw new Error('--purpose must be display or print.')
    document.output.purpose = values.purpose as 'display' | 'print'
  }
  if (values.profile) {
    if (!['srgb', 'p3'].includes(values.profile))
      throw new Error('--profile must be srgb or p3.')
    document.output.profile = values.profile as 'srgb' | 'p3'
  }
  if (values.dpi)
    document.output.dpi = Number(values.dpi)
  if (values.depth) {
    if (values.depth !== '8' && values.depth !== '16')
      throw new Error('--depth must be 8 or 16.')
    document.output.depth = Number(values.depth) as 8 | 16
  }
  if (command === 'plan') {
    document.output.purpose = 'plan'
    document = validateFineArtDocument(document)
    await atomicJson(destination, {
      format: 'poliframe-fine-art-plan',
      version: 1,
      units: 'mm',
      document,
      layout: calculateFineArtLayout(document, info),
      sourceSha256: info.sourceSha256,
      note: 'Measured design; confirm frame rebate, tolerances and cut dimensions with the framer.',
    })
    print(JSON.stringify({ saved: destination }))
    return
  }
  const ext = path.extname(destination).toLowerCase()
  if (!['.jpg', '.jpeg', '.png', '.tif', '.tiff'].includes(ext))
    throw new Error('Output extension must be .jpg, .jpeg, .png, .tif or .tiff.')
  document.output.format = ['.jpg', '.jpeg'].includes(ext) ? 'jpeg' : ext === '.png' ? 'png' : 'tiff'
  if (document.output.format === 'tiff' && !values.depth)
    document.output.depth = 16
  if (document.output.format === 'jpeg') {
    if (values.depth === '16')
      throw new Error('JPEG cannot store 16-bit samples. Choose TIFF or PNG.')
    document.output.depth = 8
  }
  document = validateFineArtDocument(document)
  const scratchDir = await mkdtemp(path.join(path.dirname(destination), '.poliframe-fa-cli-'))
  try {
    const stagedImage = path.join(scratchDir, `image${ext}`)
    const result = await exportFineArt(document, sourceFile, stagedImage, {
      resources: path.join(__dirname, '../../resources'),
      scratchDir,
    })
    if (await fileSha256(sourceFile) !== info.sourceSha256)
      throw new Error('The source changed while rendering; output was discarded.')
    const record = path.join(scratchDir, 'render.json')
    await writeFile(record, `${JSON.stringify({
      ...result.manifest,
      outputFileName: path.basename(destination),
      outputFileSha256: await fileSha256(stagedImage),
    }, null, 2)}\n`, { flag: 'wx' })
    await publishFineArtFiles(stagedImage, record, destination)
    print(JSON.stringify({ saved: destination, record: `${destination}.render.json`, warnings: result.warnings }, null, 2))
  }
  finally { await rm(scratchDir, { recursive: true, force: true }) }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
