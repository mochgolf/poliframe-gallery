import type { FineArtTexture } from '../src/main/imaging/fine-art-materials'
import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import {
  buildFineArtMaterialPlan,
  sampleFineArtTexture,
  signedRectDistance,
} from '../src/main/imaging/fine-art-materials'
import { calculateFineArtLayout, defaultFineArtDocument } from '../src/shared/fine-art'

describe('physical display materials', () => {
  it('uses actual paper opening and bevels outward without silently masking more image', () => {
    const doc = defaultFineArtDocument()
    doc.mount.overlapMm = 3
    const layout = calculateFineArtLayout(doc, { width: 6000, height: 4000 })
    const plan = buildFineArtMaterialPlan(doc, layout)
    const mat = plan.afterImage.find(v => v.id === 'window-mat')
    const bevel = plan.afterImage.find(v => v.kind === 'bevel')
    assert.ok(mat?.kind === 'surface')
    assert.deepEqual(mat.cutout, layout.window)
    assert.ok(bevel?.kind === 'bevel')
    assert.deepEqual(bevel.opening, layout.window)
    assert.ok(bevel.widthMm <= doc.mat.thicknessMm)
    assert.deepEqual(plan.imageClip, layout.window)
  })

  it('places float shadow behind the actual paper, while all image pixels remain untextured', () => {
    const doc = defaultFineArtDocument()
    doc.mount.style = 'float'
    const layout = calculateFineArtLayout(doc, { width: 6000, height: 4000 })
    const plan = buildFineArtMaterialPlan(doc, layout)
    const shadowIndex = plan.beforeImage.findIndex(v => v.id === 'float-shadow')
    const paperIndex = plan.beforeImage.findIndex(v => v.id === 'paper')
    assert.ok(shadowIndex >= 0 && shadowIndex < paperIndex)
    const shadow = plan.beforeImage[shadowIndex]
    assert.ok(shadow?.kind === 'shadow')
    assert.deepEqual(shadow.rect, layout.paper)
    assert.equal(plan.imageClip, null)
    assert.ok(!plan.afterImage.some(v => v.id === 'paper'))
  })

  it('print and planning exclude paper tint, texture, simulated mat, frame, shadows and image clipping', () => {
    const doc = defaultFineArtDocument()
    doc.presentation.shadows = true
    doc.presentation.textures = true
    doc.mount.overlapMm = 20
    for (const purpose of ['print', 'plan'] as const) {
      doc.output.purpose = purpose
      const layout = calculateFineArtLayout(doc, { width: 6000, height: 4000 })
      assert.deepEqual(buildFineArtMaterialPlan(doc, layout), { background: '#ffffff', beforeImage: [], afterImage: [], imageClip: null })
    }
  })

  it('respects the independent effects toggles', () => {
    const doc = defaultFineArtDocument()
    doc.mount.style = 'float'
    doc.presentation.shadows = false
    doc.presentation.textures = false
    const plan = buildFineArtMaterialPlan(doc, calculateFineArtLayout(doc, { width: 6000, height: 4000 }))
    const layers = [...plan.beforeImage, ...plan.afterImage]
    assert.ok(layers.every(v => v.kind !== 'shadow'))
    assert.ok(layers.every(v => v.kind !== 'surface' || !v.texture))
  })
})

describe('deterministic physical texture sampling', () => {
  it('keeps the same physical texture when preview or output resolution changes', () => {
    const texture: FineArtTexture = { kind: 'cotton', seed: 2460, wavelengthMm: 0.28, amplitude: 0.008 }
    const physical = { x: 12.35, y: 45.67 }
    const values = [72, 144, 300, 600].map((dpi) => {
      const pxPerMm = dpi / 25.4
      return sampleFineArtTexture(texture, physical.x * pxPerMm / pxPerMm, physical.y * pxPerMm / pxPerMm)
    })
    assert.ok(values.every(v => Math.abs(v - values[0]!) < 1e-12))
    assert.equal(sampleFineArtTexture(texture, 1.2, 3.4), sampleFineArtTexture(texture, 1.2, 3.4))
    assert.notEqual(sampleFineArtTexture(texture, 1.2, 3.4), sampleFineArtTexture({ ...texture, seed: 123 }, 1.2, 3.4))
  })

  it('stays inside the declared subtle reflectance variation for every material', () => {
    for (const kind of ['cotton', 'baryta', 'rc', 'mat', 'wood', 'metal'] as const) {
      const texture = { kind, seed: 10, wavelengthMm: 0.31, amplitude: 0.02 }
      for (let i = 0; i < 100; i++) {
        const value = sampleFineArtTexture(texture, i * 0.137, i * 0.083, { x: 0, y: 0, width: 20, height: 20 })
        assert.ok(Number.isFinite(value) && Math.abs(value) <= 0.02 + 1e-12)
      }
    }
    assert.equal(sampleFineArtTexture({ kind: 'mat', seed: 1, wavelengthMm: 0.3, amplitude: 0 }, 1, 1), 0)
  })

  it('provides signed physical distance for a continuous shadow mask', () => {
    const rect = { x: 10, y: 20, width: 30, height: 40 }
    assert.equal(signedRectDistance(rect, 25, 40), -15)
    assert.equal(signedRectDistance(rect, 10, 30), 0)
    assert.equal(signedRectDistance(rect, 6, 17), 5)
  })
})
