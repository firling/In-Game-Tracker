import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ordinalFr, tftCostFromRarity, tftRarityScale, tftStageLabel } from './tft';

describe('tftStageLabel', () => {
  it('maps stage 1 rounds', () => {
    assert.equal(tftStageLabel(1), '1-1');
    assert.equal(tftStageLabel(4), '1-4');
  });

  it('maps later stages of seven rounds', () => {
    assert.equal(tftStageLabel(5), '2-1');
    assert.equal(tftStageLabel(11), '2-7');
    assert.equal(tftStageLabel(12), '3-1');
    assert.equal(tftStageLabel(33), '6-1');
  });

  it('returns null for missing rounds', () => {
    assert.equal(tftStageLabel(0), null);
    assert.equal(tftStageLabel(undefined), null);
  });
});

describe('ordinalFr', () => {
  it('uses the feminine first form', () => {
    assert.equal(ordinalFr(1), '1ʳᵉ');
    assert.equal(ordinalFr(4), '4ᵉ');
  });
});

describe('tftCostFromRarity', () => {
  it('maps the sparse scale of older sets', () => {
    assert.deepEqual([0, 1, 2, 4, 6].map((r) => tftCostFromRarity(r, 'sparse')), [1, 2, 3, 4, 5]);
  });

  it('maps the contiguous scale of the new client', () => {
    assert.deepEqual([0, 1, 2, 3, 4].map((r) => tftCostFromRarity(r, 'contiguous')), [1, 2, 3, 4, 5]);
  });

  it('defaults to 1 when missing', () => {
    assert.equal(tftCostFromRarity(undefined, 'sparse'), 1);
  });
});

describe('tftRarityScale', () => {
  it('detects the contiguous scale from a rarity 3', () => {
    assert.equal(tftRarityScale([0, 1, 2, 3, 4]), 'contiguous');
  });

  it('detects the sparse scale from a rarity 6 or the absence of 3', () => {
    assert.equal(tftRarityScale([0, 2, 4, 6]), 'sparse');
    assert.equal(tftRarityScale([0, 1, 2, 4]), 'sparse');
  });
});
