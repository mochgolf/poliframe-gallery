#!/usr/bin/env node
/**
 * Native Fine Art performance and numerical comparison harness.
 * Build first: pnpm build:main
 * Run: node scripts/benchmark-fine-art.mjs --source /photos/large.tiff --out /benchmarks
 * Optional: --baseline /benchmarks/previous-export.tiff --compiled /frozen/build
 * Recheck a build without repeating cold conversion: --reuse-cache /prior/run/cache
 * Outputs must be outside the repository: photographs and caches stay private.
 */
import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { cp, mkdir, readdir, readFile, stat, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(import.meta.url)
const repository = path.resolve(path.dirname(script), '..')
const arguments_ = process.argv.slice(2)
const options = {}
for (let i = 0; i < arguments_.length; i++) {
  const argument = arguments_[i]
  if (argument === '--help') {
    console.log('Build with pnpm build:main, then:\nnode scripts/benchmark-fine-art.mjs --source <RGB image> --out <directory outside repository> [--baseline <previous TIFF>] [--compiled <frozen build>] [--reuse-cache <previous run/cache>]')
    process.exit(0)
  }
  if (!['--source', '--out', '--baseline', '--compiled', '--reuse-cache', '--worker', '--config'].includes(argument) || !arguments_[i + 1])
    throw new Error(`Unknown argument or missing value: ${argument}`)
  options[argument.slice(2)] = arguments_[++i]
}

async function json(file, value) {
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`)
}

async function sha256(file) {
  const hash = createHash('sha256')
  for await (const data of createReadStream(file))
    hash.update(data)
  return hash.digest('hex')
}

async function directoryBytes(directory) {
  let bytes = 0
  for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
    const filename = path.join(directory, entry.name)
    if (entry.isDirectory())
      bytes += await directoryBytes(filename)
    else if (entry.isFile())
      bytes += await stat(filename).then(value => value.size).catch(() => 0)
  }
  return bytes
}

function percentile(values, fraction) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)] ?? null
}

async function runWorker(name, config) {
  const require = createRequire(path.join(repository, 'package.json'))
  process.env.PANGOCAIRO_BACKEND = 'fontconfig'
  const sharp = require('sharp')
  const { exportFineArt, renderFineArt } = require(path.join(config.compiled, 'main/imaging/fine-art-renderer.js'))
  const { importFineArtPreview } = require(path.join(config.compiled, 'main/imaging/fine-art-preview-source.js'))
  const { hashFineArtDecodedPixels, stableFineArtJson } = require(path.join(config.compiled, 'main/imaging/fine-art-color.js'))
  const { defaultFineArtDocument } = require(path.join(config.compiled, 'shared/fine-art.js'))
  const scratchDir = path.join(config.run, 'temporary', name)
  const cacheRoot = config.cacheRoot ?? path.join(config.run, 'cache')
  await mkdir(scratchDir, { recursive: true })
  const records = []
  const measured = async (stage, operation) => {
    console.log(JSON.stringify({ event: 'stage-start', worker: name, stage, pid: process.pid }))
    const started = performance.now()
    const value = await operation()
    const elapsedMs = performance.now() - started
    records.push({ stage, elapsedMs })
    console.log(JSON.stringify({ event: 'stage-complete', worker: name, stage, elapsedMs }))
    return value
  }
  const document = defaultFineArtDocument()
  document.output.format = 'tiff'
  document.output.depth = 16
  const renderOptions = { resources: config.resources, scratchDir, maxSize: 1024, previewQuality: 'interactive', previewCacheRoot: path.join(cacheRoot, 'sources') }
  const report = { name, records, startedAt: new Date().toISOString(), environment: { node: process.version, platform: process.platform, arch: process.arch, logicalCpus: os.cpus().length, cpuModel: os.cpus()[0]?.model, totalMemoryBytes: os.totalmem(), sharpConcurrency: sharp.concurrency(), sharpVersions: sharp.versions } }
  const savePreview = async (label, result) => {
    await writeFile(path.join(config.run, `${label}.png`), result.data)
    await json(path.join(config.run, `${label}.manifest.json`), result.manifest)
    return { label, width: result.width, height: result.height, rendererElapsedMs: result.elapsedMs, cacheHit: result.cacheHit, hashes: result.manifest.hashes, sourceLevel: result.manifest.raster.sourceLevel, layout: result.layout, fonts: result.manifest.fonts, iccSha256: result.manifest.color.outputIccSha256, warnings: result.warnings }
  }
  if (name === 'export') {
    document.output.dpi = 96
    const destination = path.join(config.run, 'optimized-96dpi.tiff')
    const result = await measured('reference-export-96dpi', () => exportFineArt(document, config.source, destination, { resources: config.resources, scratchDir }))
    await json(path.join(config.run, 'optimized-96dpi.manifest.json'), result.manifest)
    report.source = result.manifest.source
    report.output = { width: result.width, height: result.height, bytes: (await stat(destination)).size, hashes: result.manifest.hashes }
    if (config.baseline) {
      const fileHash = await sha256(config.baseline)
      const decodedHash = await hashFineArtDecodedPixels(config.baseline, scratchDir)
      report.baseline = { fileSha256: fileHash, decodedRgb16Sha256: decodedHash, fileBytesIdentical: fileHash === result.manifest.hashes.outputFileSha256, decodedPixelsIdentical: decodedHash === result.manifest.hashes.decodedOutputRgb16PixelsSha256 }
    }
  }
  else if (name === 'cold-import') {
    if (await directoryBytes(cacheRoot))
      throw new Error('Cold-import benchmark requires an empty cache')
    const imported = await measured('cold-import-and-linear-pyramid', () => importFineArtPreview(config.source, 'reject', cacheRoot, 1200, scratchDir))
    report.source = imported.info
    const thumbnail = Buffer.from(imported.thumbnail.split(',')[1], 'base64')
    await writeFile(path.join(config.run, 'source-thumbnail.png'), thumbnail)
    report.thumbnailBytes = thumbnail.length
    report.cacheBytes = await directoryBytes(cacheRoot)
  }
  else if (name === 'warm-interactive') {
    await measured('warm-reopen-new-process', () => importFineArtPreview(config.source, 'reject', cacheRoot, 1200, scratchDir))
    document.output.dpi = 300
    report.previews = []
    const render = async (label, value) => {
      const result = await measured(label, () => renderFineArt(value, config.source, renderOptions))
      report.previews.push(await savePreview(label, result))
      return result
    }
    await render('overview', document)
    let lastCrop
    let lastResult
    for (let i = 0; i < 8; i++) {
      const crop = structuredClone(document)
      crop.crop.aspect = 'free'
      crop.crop.rect = { x: 0.03 + i * 0.03, y: 0.02 + i * 0.025, width: 0.72 - i * 0.04, height: 0.72 - i * 0.04 }
      lastResult = await render(`crop-${i + 1}`, crop)
      lastCrop = crop
    }
    const repeated = await render('crop-repeat', lastCrop)
    report.repeat = { fileBytesIdentical: repeated.data.equals(lastResult.data), decodedPixelsIdentical: repeated.manifest.hashes.decodedOutputRgb16PixelsSha256 === lastResult.manifest.hashes.decodedOutputRgb16PixelsSha256 }
    const deep = structuredClone(document)
    deep.crop.aspect = 'free'
    deep.crop.rect = { x: 0.68, y: 0.5, width: 0.08, height: 0.08 }
    await render('deep-crop', deep)
    const rotated = structuredClone(document)
    rotated.crop.rotation = 0.5
    await render('rotation-0.5', rotated)
    const floating = structuredClone(document)
    floating.mount.style = 'float'
    await render('style-float', floating)
    const caption = structuredClone(document)
    caption.caption.enabled = true
    caption.metadata.title = 'Fine Art / 100 MP / 16-bit'
    await render('caption', caption)
    const cropTimes = records.filter(record => /^crop-\d+$/.test(record.stage)).map(record => record.elapsedMs)
    report.cropTiming = { samples: cropTimes.length, p50Ms: percentile(cropTimes, 0.5), p95Ms: percentile(cropTimes, 0.95), minimumMs: Math.min(...cropTimes), maximumMs: Math.max(...cropTimes), percentileMethod: 'nearest-rank' }
  }
  else if (name === 'reference-preview') {
    document.output.dpi = 300
    report.comparisons = []
    const interactiveReport = JSON.parse(await readFile(path.join(config.run, 'warm-interactive.json'), 'utf8'))
    for (const label of ['overview', 'caption']) {
      const value = structuredClone(document)
      if (label === 'caption') {
        value.caption.enabled = true
        value.metadata.title = 'Fine Art / 100 MP / 16-bit'
      }
      const reference = await measured(`reference-${label}-300dpi`, () => renderFineArt(value, config.source, { ...renderOptions, previewQuality: 'reference' }))
      await savePreview(`reference-${label}`, reference)
      const interactive = await readFile(path.join(config.run, `${label}.png`))
      const interactiveManifest = JSON.parse(await readFile(path.join(config.run, `${label}.manifest.json`), 'utf8'))
      const actual = await sharp(interactive, { ignoreIcc: true }).removeAlpha().raw().toBuffer({ resolveWithObject: true })
      const expected = await sharp(reference.data, { ignoreIcc: true }).removeAlpha().raw().toBuffer({ resolveWithObject: true })
      if (actual.info.width !== expected.info.width || actual.info.height !== expected.info.height || actual.info.channels !== 3 || expected.info.channels !== 3)
        throw new Error('Preview comparison dimensions or channels do not match')
      const statistics = (rect) => {
        const histogram = new Uint32Array(256)
        let sum = 0
        let squared = 0
        let count = 0
        for (let y = rect.top; y < rect.bottom; y++) {
          for (let x = rect.left; x < rect.right; x++) {
            for (let c = 0; c < 3; c++) {
              const index = (y * expected.info.width + x) * 3 + c
              const difference = Math.abs(actual.data[index] - expected.data[index])
              histogram[difference]++
              sum += difference
              squared += difference * difference
              count++
            }
          }
        }
        let cumulative = 0
        let p99 = null
        let maximum = 0
        for (let value = 0; value < histogram.length; value++) {
          cumulative += histogram[value]
          if (p99 === null && cumulative >= Math.ceil(count * 0.99))
            p99 = value
          if (histogram[value])
            maximum = value
        }
        return { samples: count, maeCodeValues: sum / count, rmseCodeValues: Math.sqrt(squared / count), p99CodeValues: p99, maximumCodeValues: maximum, identicalFraction: histogram[0] / count, withinOneCodeValueFraction: (histogram[0] + histogram[1]) / count }
      }
      const image = reference.layout.image
      const scaleX = reference.width / reference.layout.widthMm
      const scaleY = reference.height / reference.layout.heightMm
      const photoInterior = { left: Math.ceil(image.x * scaleX) + 2, top: Math.ceil(image.y * scaleY) + 2, right: Math.floor((image.x + image.width) * scaleX) - 2, bottom: Math.floor((image.y + image.height) * scaleY) - 2 }
      report.comparisons.push({ label, width: reference.width, height: reference.height, layoutIdentical: stableFineArtJson(reference.layout) === stableFineArtJson(interactiveReport.previews.find(preview => preview.label === label).layout), fontEvidenceIdentical: stableFineArtJson(reference.manifest.fonts) === stableFineArtJson(interactiveManifest.fonts), fontCount: reference.manifest.fonts.length, outputIccIdentical: reference.manifest.color.outputIccSha256 === interactiveManifest.color.outputIccSha256, wholeRaster: statistics({ left: 0, top: 0, right: reference.width, bottom: reference.height }), photoInterior: statistics(photoInterior), notes: 'RGB8 code-value differences; interactive sampling is approximate. No display-calibration or real-photo quality claim.' })
    }
  }
  else {
    throw new Error(`Unknown benchmark worker ${name}`)
  }
  report.maxRssKiB = process.resourceUsage().maxRSS
  report.scratchBytesAfter = await directoryBytes(scratchDir)
  report.cacheBytesAfter = await directoryBytes(cacheRoot)
  report.completedAt = new Date().toISOString()
  await json(path.join(config.run, `${name}.json`), report)
}

async function main() {
  if (options.worker) {
    const config = JSON.parse(await readFile(options.config, 'utf8'))
    try {
      await runWorker(options.worker, config)
    }
    catch (error) {
      await json(path.join(config.run, `${options.worker}.failure.json`), { message: error.message, stack: error.stack, maxRssKiB: process.resourceUsage().maxRSS })
      throw error
    }
    return
  }
  if (!options.source || !options.out)
    throw new Error('Required: --source <RGB image> --out <directory outside repository>')
  const source = path.resolve(options.source)
  const output = path.resolve(options.out)
  if (output === repository || output.startsWith(`${repository}${path.sep}`))
    throw new Error('Benchmark output must be outside the repository to protect private photographs and large caches')
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const run = path.join(output, `run-${stamp}`)
  const compiled = path.join(run, 'compiled')
  const inputBuild = path.resolve(options.compiled ?? path.join(repository, 'build'))
  await mkdir(compiled, { recursive: true })
  for (const folder of ['main', 'shared'])
    await cp(path.join(inputBuild, folder), path.join(compiled, folder), { recursive: true })
  await symlink(path.join(repository, 'node_modules'), path.join(compiled, 'node_modules'), 'junction')
  const buildHashes = {}
  const inspectBuild = async (directory) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name)
      if (entry.isDirectory())
        await inspectBuild(file)
      else if (entry.isFile() && entry.name.endsWith('.js'))
        buildHashes[path.relative(compiled, file)] = await sha256(file)
    }
  }
  await inspectBuild(path.join(compiled, 'main'))
  await inspectBuild(path.join(compiled, 'shared'))
  await json(path.join(run, 'compiled-hashes.json'), buildHashes)
  const cacheRoot = options['reuse-cache'] ? path.resolve(options['reuse-cache']) : path.join(run, 'cache')
  if (options['reuse-cache'] && !await directoryBytes(cacheRoot))
    throw new Error('--reuse-cache requires an existing nonempty preview cache')
  const config = { run, compiled, source, cacheRoot, baseline: options.baseline ? path.resolve(options.baseline) : null, resources: path.join(repository, 'resources') }
  const configFile = path.join(run, 'benchmark-config.json')
  await json(configFile, config)
  console.log(JSON.stringify({ event: 'benchmark-start', run, source, isolatedProcesses: true, sampleIntervalMs: 250 }))
  const summary = { schemaVersion: 1, notes: ['Synthetic samples establish transport and performance, not real-photograph quality.', 'Cold means an empty application cache; the operating system file cache is not flushed.', 'Timings exclude test artifact writing. RSS is isolated per worker process.', 'Temporary and cache disk peaks are sampled every 250 ms; very short-lived peaks may be missed.'], stages: {} }
  const stages = options['reuse-cache'] ? ['export', 'warm-interactive', 'reference-preview'] : ['export', 'cold-import', 'warm-interactive', 'reference-preview']
  for (const name of stages) {
    const samples = []
    let sampling = false
    const sample = async () => {
      if (sampling)
        return
      sampling = true
      try {
        samples.push({ timeMs: performance.now(), scratchBytes: await directoryBytes(path.join(run, 'temporary')), cacheBytes: await directoryBytes(cacheRoot) })
      }
      finally {
        sampling = false
      }
    }
    await sample()
    const interval = setInterval(() => {
      void sample()
    }, 250)
    try {
      await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [script, '--worker', name, '--config', configFile], { cwd: repository, env: { ...process.env, PANGOCAIRO_BACKEND: 'fontconfig' }, stdio: ['ignore', 'inherit', 'inherit'] })
        child.once('error', reject)
        child.once('exit', code => code === 0 ? resolve() : reject(new Error(`Benchmark ${name} exited with ${code}`)))
      })
    }
    finally {
      clearInterval(interval)
      await sample()
      await json(path.join(run, `${name}.resource-samples.json`), samples)
    }
    const result = JSON.parse(await readFile(path.join(run, `${name}.json`), 'utf8'))
    result.sampledPeakScratchBytes = Math.max(...samples.map(value => value.scratchBytes), 0)
    result.sampledPeakCacheBytes = Math.max(...samples.map(value => value.cacheBytes), 0)
    result.sampledPeakCombinedWorkingBytes = Math.max(...samples.map(value => value.scratchBytes + value.cacheBytes), 0)
    summary.stages[name] = result
    await json(path.join(run, 'benchmark-summary.json'), summary)
  }
  if (summary.stages.export.baseline && (!summary.stages.export.baseline.fileBytesIdentical || !summary.stages.export.baseline.decodedPixelsIdentical))
    throw new Error(`Baseline comparison failed; inspect ${path.join(run, 'benchmark-summary.json')}`)
  const repeat = summary.stages['warm-interactive'].repeat
  if (!repeat.fileBytesIdentical || !repeat.decodedPixelsIdentical)
    throw new Error(`Repeated interactive crop is not deterministic; inspect ${path.join(run, 'benchmark-summary.json')}`)
  if (summary.stages['reference-preview'].comparisons.some(comparison => !comparison.layoutIdentical || !comparison.fontEvidenceIdentical || !comparison.outputIccIdentical))
    throw new Error(`Preview geometry, fonts or ICC differ from the reference; inspect ${path.join(run, 'benchmark-summary.json')}`)
  console.log(JSON.stringify({ event: 'benchmark-complete', run, summary: path.join(run, 'benchmark-summary.json'), cropTiming: summary.stages['warm-interactive'].cropTiming, baseline: summary.stages.export.baseline }))
}

await main()
