import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { baseNameCandidates, normalizeName, prettifyId } from './tftData';

describe('baseNameCandidates', () => {
  it('strips set prefixes, digits and variant suffixes', () => {
    assert.deepEqual(baseNameCandidates('DA_Braum19'), ['Braum']);
    assert.deepEqual(baseNameCandidates('DA_19_Ahri'), ['Ahri']);
    assert.deepEqual(baseNameCandidates('DA_Seraphine19_Indie'), ['Seraphine']);
    assert.deepEqual(baseNameCandidates('TFT17_MissFortune'), ['MissFortune', 'Miss']);
  });

  it('tries shorter camel-case prefixes for skinned variants', () => {
    assert.deepEqual(baseNameCandidates('DA_AkaliKDA19'), ['AkaliKDA', 'Akali']);
  });

  it('handles items and components', () => {
    assert.deepEqual(baseNameCandidates('DA_Component_GiantsBelt'), ['GiantsBelt', 'Giants']);
    assert.equal(baseNameCandidates('TFT_Item_InfinityEdge')[0], 'InfinityEdge');
  });
});

describe('prettifyId / normalizeName', () => {
  it('produces readable fallbacks', () => {
    assert.equal(prettifyId('DA_DemonVision19'), 'Demon Vision');
    assert.equal(prettifyId('DA_Juggernaut19'), 'Juggernaut');
  });

  it('normalises names for joins', () => {
    assert.equal(normalizeName("Protector's Vow"), 'protectorsvow');
    assert.equal(normalizeName('Dr. Mundo'), 'drmundo');
    assert.equal(normalizeName('K’Santé'), 'ksante');
  });
});
