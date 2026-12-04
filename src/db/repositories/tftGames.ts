import { getDatabase } from '../index';

export interface TftPeriodStats {
  accountId: number;
  games: number;
  firsts: number;
  top4: number;
  averagePlacement: number;
  bestPlacement: number;
  lpChange: number;
}

/** Per-account TFT results over a window, from recorded (announced or backfilled) games. */
export function tftStatsSince(since: number, queueIds: readonly number[]): TftPeriodStats[] {
  if (queueIds.length === 0) return [];
  return getDatabase()
    .prepare(
      `SELECT
         account_id AS accountId,
         COUNT(*) AS games,
         SUM(CASE WHEN placement = 1 THEN 1 ELSE 0 END) AS firsts,
         SUM(CASE WHEN placement <= 4 THEN 1 ELSE 0 END) AS top4,
         AVG(placement) AS averagePlacement,
         MIN(placement) AS bestPlacement,
         COALESCE(SUM(lp_change), 0) AS lpChange
       FROM tracked_tft_games
       WHERE status = 'completed' AND placement IS NOT NULL
         AND COALESCE(ended_at, started_at) >= ?
         AND queue_id IN (${queueIds.map(() => '?').join(',')})
       GROUP BY account_id`
    )
    .all(since, ...queueIds) as TftPeriodStats[];
}
