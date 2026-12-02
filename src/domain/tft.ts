/**
 * Riot numbers TFT rounds sequentially. Stage 1 has 4 rounds (1-1 … 1-4),
 * every later stage has 7: round 5 is 2-1, round 12 is 3-1.
 */
export function tftStageLabel(lastRound: number | null | undefined): string | null {
  if (!lastRound || lastRound < 1) return null;
  if (lastRound <= 4) return `1-${lastRound}`;
  const offset = lastRound - 5;
  return `${2 + Math.floor(offset / 7)}-${(offset % 7) + 1}`;
}

/** "1ʳᵉ", "2ᵉ", … */
export function ordinalFr(placement: number): string {
  return placement === 1 ? '1ʳᵉ' : `${placement}ᵉ`;
}

/**
 * How a match numbers unit `rarity`. Older sets skip values (0, 1, 2, 4, 6 for
 * 1- to 5-cost); the newer client counts without gaps (0–4).
 */
export type TftRarityScale = 'sparse' | 'contiguous';

/**
 * Detects the scale from every unit in the lobby: a 6 only exists on the
 * sparse scale, and a 3 only on the contiguous one (4-cost units are on nearly
 * every end-of-game board, so one of the two shows up).
 */
export function tftRarityScale(rarities: Iterable<number>): TftRarityScale {
  let sawThree = false;
  for (const rarity of rarities) {
    if (rarity >= 6) return 'sparse';
    if (rarity === 3) sawThree = true;
  }
  return sawThree ? 'contiguous' : 'sparse';
}

const SPARSE_COSTS = [1, 2, 3, 4, 4, 5, 5, 6, 6];

/**
 * Gold cost from a match unit's `rarity`. Independent of static data, so it
 * stays valid on sets CommunityDragon has not published yet.
 */
export function tftCostFromRarity(rarity: number | null | undefined, scale: TftRarityScale): number {
  if (rarity === null || rarity === undefined || rarity < 0) return 1;
  if (scale === 'contiguous') return rarity + 1;
  return SPARSE_COSTS[Math.min(rarity, SPARSE_COSTS.length - 1)];
}
