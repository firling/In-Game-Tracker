import cron, { ScheduledTask } from 'node-cron';
import { mapWithConcurrency } from '../core/async';
import { createLogger } from '../core/logger';
import * as accountsRepo from '../db/repositories/accounts';
import { tftStatsSince } from '../db/repositories/tftGames';
import { QUEUE_TFT_RANKED } from '../riot/constants';
import type { TftApi } from '../riot/tftApi';
import type { LeagueEntryDto } from '../riot/types';
import { tftRecapEmbed, type TftRecapRow } from '../ui/embeds/recap';
import type { Notifier } from './notifier';
import type { RecapOptions } from './recap';

const log = createLogger('recap:tft');

/**
 * Morning TFT summary, posted in the TFT channel on the same schedule as the
 * League one. Ranked (solo) TFT only, for the same reason the League recap is
 * Solo/Duo only: the LP total must match the rank shown next to it.
 */
export class TftRecapService {
  private task: ScheduledTask | null = null;

  constructor(
    private readonly api: TftApi,
    private readonly notifier: Notifier,
    private readonly options: RecapOptions
  ) {}

  start(): void {
    if (!cron.validate(this.options.cron)) {
      log.error('Expression cron invalide, récap TFT désactivé', { cron: this.options.cron });
      return;
    }
    this.task = cron.schedule(
      this.options.cron,
      () => {
        void this.publish(24 * 60 * 60 * 1000, 'des dernières 24 h').catch((error) =>
          log.error('Récap TFT quotidien en échec', error)
        );
      },
      { timezone: this.options.timezone }
    );
    log.info('Récap TFT quotidien programmé', { cron: this.options.cron, timezone: this.options.timezone });
  }

  stop(): void {
    this.task?.stop();
    this.task = null;
  }

  async collect(windowMs: number): Promise<TftRecapRow[]> {
    const stats = tftStatsSince(Date.now() - windowMs, [QUEUE_TFT_RANKED]);
    if (stats.length === 0) return [];

    const results = await mapWithConcurrency(stats, 3, async (row): Promise<TftRecapRow | null> => {
      const account = accountsRepo.findById(row.accountId);
      if (!account) return null;

      let currentRank: LeagueEntryDto | null = null;
      try {
        const puuid = await this.api.puuidFor(account);
        currentRank = puuid ? await this.api.getRankedEntry(puuid, 'RANKED_TFT') : null;
      } catch (error) {
        log.debug('Rang TFT indisponible pour le récap', { accountId: account.id, error: String(error) });
      }

      return {
        account,
        games: row.games,
        firsts: row.firsts,
        top4: row.top4,
        averagePlacement: row.averagePlacement,
        lpChange: row.lpChange,
        currentRank
      };
    });

    return results
      .filter((result) => result.status === 'fulfilled')
      .map((result) => (result as PromiseFulfilledResult<TftRecapRow | null>).value)
      .filter((row): row is TftRecapRow => row !== null);
  }

  async publish(windowMs: number, label: string): Promise<boolean> {
    const rows = await this.collect(windowMs);
    if (rows.length === 0) {
      log.info('Aucune partie TFT sur la période, récap non envoyé');
      return false;
    }
    return this.notifier.send(tftRecapEmbed(rows, label));
  }
}
