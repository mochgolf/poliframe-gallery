import type { FineArtRect } from '../src/shared/fine-art'
import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import {
  calculateFineArtLayout,
  clampCrop,
  defaultFineArtDocument,
  expandedImageSize,
  FINE_ART_ASPECT_PRESETS,
  FINE_ART_PAGE_PRESETS,
  fineArtCaptionLines,
  fitCropAspect,
  fromMillimetres,
  moveCrop,
  resetFineArtCrop,
  toMillimetres,
  validateFineArtDocument,
  zoomCrop,
} from '../src/shared/fine-art'

const close = (actual: number, expected: number, tolerance = 1e-8) => assert.ok(Math.abs(actual - expected) < tolerance, `${actual} != ${expected}`)
function inside(inner: FineArtRect, outer: FineArtRect) {
  return inner.x >= outer.x - 1e-8
    && inner.y >= outer.y - 1e-8 && inner.x + inner.width <= outer.x + outer.width + 1e-8
    && inner.y + inner.height <= outer.y + outer.height + 1e-8
}

describe('fine-art document boundary', () => {
  it('has isolated defaults, explicit color assumptions and no invented camera metadata', () => {
    const a = defaultFineArtDocument()
    const b = defaultFineArtDocument()
    assert.equal(validateFineArtDocument(JSON.parse(JSON.stringify(a))).schemaVersion, 1)
    assert.equal(a.color.untaggedPolicy, 'reject')
    assert.ok(Object.values(a.metadata).every(v => v === ''))
    a.page.marginsMm.left = 99
    a.caption.fields.push('camera')
    assert.equal(b.page.marginsMm.left, 28)
    assert.equal(b.caption.fields.includes('camera'), false)
  })

  it('rejects future schemas and malformed crop/metadata/color rather than coercing them', () => {
    assert.throws(() => validateFineArtDocument({ ...defaultFineArtDocument(), schemaVersion: 2 }), /schema/)
    const doc = defaultFineArtDocument()
    doc.crop.rect = { x: 0.8, y: 0, width: 0.3, height: 1 }
    assert.throws(() => validateFineArtDocument(doc), /inside/)
    doc.crop.rect = { x: 0, y: 0, width: 1, height: 1 }
    doc.crop.rotation = Number.NaN
    assert.throws(() => validateFineArtDocument(doc), /finite/)
    doc.crop.rotation = 0
    doc.mat.color = 'url(https://example.com/texture)'
    assert.throws(() => validateFineArtDocument(doc), /hexadecimal/)
    doc.mat.color = '#ffffff'
    doc.caption.fields = ['title', 'title']
    assert.throws(() => validateFineArtDocument(doc), /unique/)
    doc.caption.fields = ['title']
    doc.metadata.film = null as unknown as string
    assert.throws(() => validateFineArtDocument(doc), /metadata.film/)
  })

  it('converts real page dimensions without rounding away inches', () => {
    close(toMillimetres(11, 'in'), 279.4)
    close(toMillimetres(40, 'cm'), 400)
    close(fromMillimetres(25.4, 'px', 300), 300)
    close(toMillimetres(300, 'px', 300), 25.4)
    assert.deepEqual(FINE_ART_PAGE_PRESETS.map(v => [v.widthMm, v.heightMm]), [[279.4, 355.6], [406.4, 508], [300, 400], [400, 500]])
  })

  it('rejects unsupported output bit depth and codec quality before starting a render', () => {
    const doc = defaultFineArtDocument()
    doc.output.format = 'jpeg'
    assert.throws(() => validateFineArtDocument(doc), /8-bit/)
    doc.output.depth = 8
    assert.equal(validateFineArtDocument(doc).output.format, 'jpeg')
    doc.output.quality = 95.5
    assert.throws(() => validateFineArtDocument(doc), /integer/)
    doc.output.quality = 95
    doc.output.format = 'tiff'
    assert.throws(() => validateFineArtDocument(doc), /16-bit/)
    doc.output.format = 'png'
    assert.equal(validateFineArtDocument(doc).output.depth, 8)
    doc.output.depth = 16
    assert.equal(validateFineArtDocument(doc).output.depth, 16)
  })
})

describe('rotate then normalized crop', () => {
  it('supports arbitrary angles and exact quarter turns in the expanded coordinate space', () => {
    assert.deepEqual(expandedImageSize({ width: 6000, height: 4000 }, 90), { width: 4000, height: 6000 })
    const a = expandedImageSize({ width: 6000, height: 4000 }, 45)
    close(a.width, 10000 / Math.sqrt(2))
    close(a.height, 10000 / Math.sqrt(2))
    assert.deepEqual(expandedImageSize({ width: 6000, height: 4000 }, -45), a)
    const r = fitCropAspect({ width: 6000, height: 4000 }, 45, '617')
    close(a.width * r.width / (a.height * r.height), 3)
    assert.ok(inside(r, { x: 0, y: 0, width: 1, height: 1 }))
  })

  it('fits every film preset in portrait and landscape without depending on page aspect', () => {
    const source = { width: 2048, height: 1667 }
    for (const preset of FINE_ART_ASPECT_PRESETS.filter(v => v.ratio)) {
      for (const orientation of ['portrait', 'landscape'] as const) {
        const r = fitCropAspect(source, 0.75, preset.id, undefined, orientation)
        const b = expandedImageSize(source, 0.75)
        close(b.width * r.width / (b.height * r.height), orientation === 'portrait' ? 1 / preset.ratio! : preset.ratio!)
        assert.ok(inside(r, { x: 0, y: 0, width: 1, height: 1 }))
      }
    }
    assert.deepEqual(fitCropAspect(source, 7, 'original'), { x: 0, y: 0, width: 1, height: 1 })
  })

  it('bounds pan and anchor zoom without drifting aspect or retaining an off-image centre', () => {
    const crop = { x: 0.2, y: 0.1, width: 0.6, height: 0.4 }
    assert.deepEqual(moveCrop(crop, 1, -1), { x: 0.4, y: 0, width: 0.6, height: 0.4 })
    const zoom = zoomCrop(crop, 2, { x: 0.2, y: 0.1 })
    assert.deepEqual(zoom, { x: 0.2, y: 0.1, width: 0.3, height: 0.2 })
    const out = zoomCrop(crop, 0.01)
    close(out.width / out.height, crop.width / crop.height)
    assert.ok(inside(out, { x: 0, y: 0, width: 1, height: 1 }))
    assert.throws(() => zoomCrop(crop, 0), /positive/)
    assert.throws(() => clampCrop({ ...crop, x: Number.NaN }), /finite/)
  })

  it('edge-preserving reset removes both geometric cropping and potentially covering overlap', () => {
    const original = defaultFineArtDocument()
    original.crop.rotation = 1.2
    original.crop.flipX = true
    original.crop.rect = { x: 0.1, y: 0.1, width: 0.8, height: 0.8 }
    original.mount.overlapMm = 9
    original.metadata.film = 'Hand-entered film'
    const reset = resetFineArtCrop(original)
    assert.deepEqual(reset.crop, defaultFineArtDocument().crop)
    assert.equal(reset.mount.overlapMm, 0)
    assert.deepEqual(reset.page, original.page)
    assert.deepEqual(reset.metadata, original.metadata)
    assert.equal(original.crop.rotation, 1.2)
  })
})

describe('independent image, paper, window and page geometry', () => {
  it('overlaps real paper border first and warns only when the opening actually hides image', () => {
    const doc = defaultFineArtDocument()
    doc.mount.paperBorderMm = { top: 8, right: 8, bottom: 8, left: 8 }
    doc.mount.overlapMm = 3
    const a = calculateFineArtLayout(doc, { width: 6000, height: 4000 })
    assert.ok(inside(a.image, a.window!))
    close(a.window!.x - a.paper.x, 3)
    close(a.image.x - a.window!.x, 5)
    assert.ok(!a.warnings.some(v => v.includes('covers part')))
    doc.mount.overlapMm = 9
    const b = calculateFineArtLayout(doc, { width: 6000, height: 4000 })
    assert.ok(b.warnings.some(v => v.includes('covers part')))
    assert.deepEqual(a.image, b.image)
    assert.deepEqual(a.paper, b.paper)
  })

  it('retains image aspect through different page presets, four independent margins and mounts', () => {
    const doc = defaultFineArtDocument()
    doc.page.marginsMm = { top: 13, right: 29, bottom: 41, left: 19 }
    doc.mount.paperBorderMm = { top: 4, right: 8, bottom: 10, left: 6 }
    doc.crop.rect = { x: 0.1, y: 0.15, width: 0.7, height: 0.6 }
    for (const preset of FINE_ART_PAGE_PRESETS) {
      doc.page.widthMm = preset.widthMm
      doc.page.heightMm = preset.heightMm
      for (const style of ['window-mat', 'paper', 'float'] as const) {
        doc.mount.style = style
        const result = calculateFineArtLayout(doc, { width: 17000, height: 6000 })
        close(result.image.width / result.image.height, 17000 * 0.7 / (6000 * 0.6))
        assert.ok(inside(result.image, result.available))
        assert.ok(inside(result.paper, result.page))
        close(result.available.x - result.page.x, 19)
        close(result.available.y - result.page.y, 13)
        close(result.page.x + result.page.width - result.available.x - result.available.width, 29)
        close(result.page.y + result.page.height - result.available.y - result.available.height, 41)
      }
    }
  })

  it('reserves caption space independently and leaves the image untouched by text fields', () => {
    const doc = defaultFineArtDocument()
    doc.caption.enabled = true
    doc.caption.fields = ['title', 'film', 'format']
    doc.metadata.title = 'Aviation archive'
    doc.metadata.film = 'Aerocolor IV 2460'
    doc.metadata.format = '8 × 10'
    const result = calculateFineArtLayout(doc, { width: 2048, height: 1667 })
    assert.equal(fineArtCaptionLines(doc).length, 3)
    assert.ok(result.caption)
    assert.ok(result.paper.y + result.paper.height <= result.caption!.y - doc.caption.gapMm + 1e-8)
    assert.ok(inside(result.caption!, result.page))
    assert.deepEqual(doc.crop.rect, { x: 0, y: 0, width: 1, height: 1 })
    doc.caption.heightMm = 300
    assert.throws(() => calculateFineArtLayout(doc, { width: 2048, height: 1667 }), /Caption/)
  })

  it('print uses the nominal page dimensions and identical physical image placement', () => {
    const doc = defaultFineArtDocument()
    const display = calculateFineArtLayout(doc, { width: 6000, height: 4000 })
    doc.output.purpose = 'print'
    const print = calculateFineArtLayout(doc, { width: 6000, height: 4000 })
    assert.equal(print.widthMm, 400)
    assert.equal(print.heightMm, 300)
    assert.equal(print.frameOuter, null)
    close(print.image.width, display.image.width)
    close(print.image.x - print.page.x, display.image.x - display.page.x)
    close(print.image.y - print.page.y, display.image.y - display.page.y)
    assert.deepEqual(print.croppedSource, display.croppedSource)
  })

  it('planning retains complete frame geometry but excludes wall padding', () => {
    const doc = defaultFineArtDocument()
    doc.output.purpose = 'plan'
    const plan = calculateFineArtLayout(doc, { width: 6000, height: 4000 })
    assert.equal(plan.widthMm, 410)
    assert.equal(plan.heightMm, 310)
    assert.deepEqual(plan.frameOuter, { x: 0, y: 0, width: 410, height: 310 })
    assert.deepEqual(plan.page, { x: 5, y: 5, width: 400, height: 300 })
    assert.ok(plan.window)
    assert.ok(inside(plan.paper, plan.page))
  })
})
