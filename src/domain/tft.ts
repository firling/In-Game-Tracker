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
