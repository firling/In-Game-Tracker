import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ordinalFr, tftStageLabel } from './tft';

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
