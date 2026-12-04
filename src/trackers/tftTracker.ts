import { AttachmentBuilder } from 'discord.js';
import { mapWithConcurrency } from '../core/async';
import { createLogger } from '../core/logger';
import { getDatabase } from '../db';
import * as accountsRepo from '../db/repositories/accounts';
import { saveSnapshot } from '../db/repositories/snapshots';
import type { Account } from '../db/types';
import { rankDelta } from '../domain/rank';
import { queueNameFor, tftQueueTypeFor, TRACKED_TFT_QUEUES } from '../riot/constants';
import { RiotApiError } from '../riot/http';
import type { TftApi } from '../riot/tftApi';
import { tftData } from '../riot/tftData';
import type { LeagueEntryDto, TftMatchDto } from '../riot/types';
import { renderTftBoard } from '../ui/render/tftBoard';
import {
  TFT_BOARD_FILENAME,
  tftBoardView,
  tftResultEmbed,
  tftStartEmbed,
  type TftResultView,
  type TftStartView
} from '../ui/embeds/tft';
import type { Notifier } from '../services/notifier';

const log = createLogger('tracker:tft');

/** Older results are backfilled silently instead of spamming the channel. */
const ANNOUNCE_WINDOW_MS = 3 * 60 * 60 * 1000;
const ACCOUNT_CONCURRENCY = 3;
const MATCHES_PER_CHECK = 5;
/** Minimum delay between two "key has no TFT access" warnings. */
const ACCESS_WARNING_INTERVAL_MS = 30 * 60 * 1000;
const ACCOUNT_WARNING_INTERVAL_MS = 30 * 60 * 1000;
/**
 * After a 403 the key is re-tested this rarely, unless it changes: a LoL-only
 * key shares the League budget, which must not be spent on doomed TFT calls.
 */
const ACCESS_RETRY_INTERVAL_MS = 15 * 60 * 1000;
/** A started game that never shows up in the match history is given up after this. */
const PENDING_TIMEOUT_MS = 3 * 60 * 60 * 1000;

interface PendingStartRow {
  account_id: number;
  match_id: string;
  queue_id: number;
  started_at: number;
  tier_before: string | null;
  rank_before: string | null;
  lp_before: number | null;
}

export interface TftTrackerOptions {
  intervalMs: number;
  maxAccountsPerCycle: number;
}

/**
 * TFT tracker for ranked queues.
 *
 * The spectator endpoint announces a game when it starts (one message per
 * lobby) and records the rank at that moment; the match history then completes
 * that row and announces the result with the final board. Accounts the
 * spectator endpoint never sees (streamer mode) still get their result.
 */
export class TftTracker {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private stopped = false;
  private lastAccessWarningAt = 0;
  /** Set while the key is known to lack TFT access: when, and for which key. */
  private accessDenied: { at: number; keyVersion: number } | null = null;
  private readonly accountWarnings = new Map<number, number>();
  /** Accounts whose LP baseline was already checked this process. */
  private readonly baselined = new Set<number>();

  constructor(
    private readonly api: TftApi,
    private readonly notifier: Notifier,
    private readonly options: TftTrackerOptions
  ) {}

  start(): void {
    this.stopped = false;
    log.info('Démarrage du suivi TFT', {
      intervalSeconds: this.options.intervalMs / 1000,
      cleDediee: this.api.usesDedicatedKey
    });
    void tftData.initialize().catch((error) =>
      log.warn('Données TFT indisponibles au démarrage — rendu dégradé', { error: String(error) })
    );
    void this.runCycle();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    tftData.stop();
  }

  private async runCycle(): Promise<void> {
    if (this.stopped || this.running) return;
    this.running = true;
    const startedAt = Date.now();

    try {
      if (this.inAccessBackoff()) return;

      const accounts = accountsRepo.listAccounts().slice(0, this.options.maxAccountsPerCycle);
      let accessDenied = false;

      await mapWithConcurrency(accounts, ACCOUNT_CONCURRENCY, async (account) => {
        if (accessDenied) return;
        try {
          await this.checkAccount(account);
        } catch (error) {
          if (isAccessDenied(error)) {
            accessDenied = true;
            return;
          }
          if (error instanceof RiotApiError && error.status === 400) {
            // The stored PUUID was encrypted by another key: resolve it again next cycle.
            this.api.forgetPuuid(account);
            return;
          }
          this.warnAccount(account, error);
        }
      });

      this.abandonStalePending();
      await this.announcePendingStarts();

      if (accessDenied) {
        this.accessDenied = { at: Date.now(), keyVersion: this.api.keyVersion };
        this.warnAccessDenied();
      } else if (this.accessDenied) {
        log.info('Accès TFT rétabli');
        this.accessDenied = null;
      }
    } catch (error) {
      log.error('Cycle TFT en échec', error);
    } finally {
      this.running = false;
      const elapsed = Date.now() - startedAt;
      if (!this.stopped) {
        this.timer = setTimeout(() => void this.runCycle(), Math.max(1000, this.options.intervalMs - elapsed));
      }
    }
  }

  private inAccessBackoff(): boolean {
    if (!this.accessDenied) return false;
    if (this.accessDenied.keyVersion !== this.api.keyVersion) return false;
    return Date.now() - this.accessDenied.at < ACCESS_RETRY_INTERVAL_MS;
  }

  private warnAccessDenied(): void {
    if (Date.now() - this.lastAccessWarningAt < ACCESS_WARNING_INTERVAL_MS) return;
    this.lastAccessWarningAt = Date.now();
    log.warn(
      'La clé Riot n’a pas accès aux endpoints TFT (403). Enregistre une clé TFT avec ' +
        '`/apikey jeu:TFT` (ou RIOT_TFT_API_KEY) — une clé LoL personnelle/production ne couvre pas TFT.',
      { cleDediee: this.api.usesDedicatedKey }
    );
  }

  private warnAccount(account: Account, error: unknown): void {
    const last = this.accountWarnings.get(account.id) ?? 0;
    if (Date.now() - last < ACCOUNT_WARNING_INTERVAL_MS) return;
    this.accountWarnings.set(account.id, Date.now());
    log.warn('Vérification TFT impossible', {
      account: `${account.gameName}#${account.tagLine}`,
      error: String(error)
    });
  }

  private async checkAccount(account: Account): Promise<void> {
    const puuid = await this.api.puuidFor(account);
    if (!puuid) return;

    await this.ensureBaseline(account, puuid);
    await this.recordActiveGame(account, puuid);

    const matchIds = await this.api.getMatchIds(puuid, MATCHES_PER_CHECK);
    // Oldest first so a burst of games is announced in the order they happened.
    for (const matchId of [...matchIds].reverse()) {
      if (this.alreadyRecorded(account.id, matchId)) continue;

      const match = await this.api.getMatch(matchId);
      if (!match) continue;

      const queueId = match.info.queue_id ?? match.info.queueId ?? 0;
      if (!TRACKED_TFT_QUEUES.includes(queueId)) {
        this.recordSilently(account.id, matchId, queueId, match);
        continue;
      }

      await this.handleMatch(account, puuid, matchId, queueId, match);
    }
  }

  /**
   * Without a prior snapshot the first game has no "LP before". Recording the
   * current rank once per account makes the very first announcement show its
   * LP swing too.
   */
  private async ensureBaseline(account: Account, puuid: string): Promise<void> {
    if (this.baselined.has(account.id)) return;
    const hasSnapshot = getDatabase()
      .prepare('SELECT 1 FROM tft_league_snapshots WHERE account_id = ? LIMIT 1')
      .get(account.id);
    if (!hasSnapshot) {
      const entries = await this.api.getLeagueEntries(puuid, { fresh: true });
      for (const entry of entries) this.snapshot(account.id, entry);
    }
    this.baselined.add(account.id);
  }

  /** Records a ranked game in progress; announced later by `announcePendingStarts`. */
  private async recordActiveGame(account: Account, puuid: string): Promise<void> {
    let game;
    try {
      game = await this.api.getActiveGame(puuid);
    } catch (error) {
      // Spectator is Riot's flakiest endpoint: a failure means "unknown", and
      // the result is still announced from the match history.
      if (isAccessDenied(error)) throw error;
      log.debug('Partie TFT en cours illisible', { accountId: account.id, error: String(error) });
      return;
    }
    if (!game || !TRACKED_TFT_QUEUES.includes(game.gameQueueConfigId)) return;

    const matchId = `${game.platformId.toUpperCase()}_${game.gameId}`;
    const known = getDatabase()
      .prepare('SELECT 1 FROM tracked_tft_games WHERE account_id = ? AND match_id = ?')
      .get(account.id, matchId);
    if (known) return;

    const queueType = tftQueueTypeFor(game.gameQueueConfigId);
    const rank = queueType ? await this.api.getRankedEntry(puuid, queueType, true).catch(() => null) : null;
    if (rank) this.snapshot(account.id, rank);

    getDatabase()
      .prepare(
        `INSERT OR IGNORE INTO tracked_tft_games
           (account_id, match_id, queue_id, started_at, notified_start, notified_end, status,
            tier_before, rank_before, lp_before)
         VALUES (?, ?, ?, ?, 0, 0, 'pending', ?, ?, ?)`
      )
      .run(
        account.id,
        matchId,
        game.gameQueueConfigId,
        // Riot reports 0 while the lobby is still loading.
        game.gameStartTime > 0 ? game.gameStartTime : Date.now(),
        rank?.tier ?? null,
        rank?.rank ?? null,
        rank?.leaguePoints ?? null
      );

    log.info('Partie TFT détectée', {
      account: `${account.gameName}#${account.tagLine}`,
      matchId,
      queue: queueNameFor(game.gameQueueConfigId)
    });
  }

  /**
   * One message per lobby, however many tracked players are in it. Kept apart
   * from detection so a failed send is retried by the next cycle's query
   * rather than lost — but marked either way, never re-sent forever.
   */
  private async announcePendingStarts(): Promise<void> {
    const rows = getDatabase()
      .prepare(
        `SELECT account_id, match_id, queue_id, started_at, tier_before, rank_before, lp_before
         FROM tracked_tft_games WHERE status = 'pending' AND notified_start = 0
         ORDER BY started_at ASC`
      )
      .all() as PendingStartRow[];
    if (rows.length === 0) return;

    const byMatch = new Map<string, PendingStartRow[]>();
    for (const row of rows) byMatch.set(row.match_id, [...(byMatch.get(row.match_id) ?? []), row]);

    for (const [matchId, games] of byMatch) {
      const players = games
        .map((game) => {
          const account = accountsRepo.findById(game.account_id);
          if (!account) return null;
          return {
            player: {
              accountId: account.id,
              discordUserId: account.discordUserId,
              gameName: account.gameName,
              tagLine: account.tagLine,
              platform: account.platform
            },
            rank:
              game.tier_before && game.rank_before && game.lp_before !== null
                ? { tier: game.tier_before, rank: game.rank_before, leaguePoints: game.lp_before }
                : null
          };
        })
        .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

      if (players.length > 0) {
        const view: TftStartView = {
          queueName: queueNameFor(games[0].queue_id),
          startedAt: games[0].started_at,
          players
        };
        const sent = await this.notifier.send(tftStartEmbed(view));
        if (!sent) log.warn('Annonce de début TFT non envoyée', { matchId });
      }

      getDatabase()
        .prepare('UPDATE tracked_tft_games SET notified_start = 1 WHERE match_id = ? AND status = ?')
        .run(matchId, 'pending');
    }
  }

  private abandonStalePending(): void {
    const result = getDatabase()
      .prepare(`UPDATE tracked_tft_games SET status = 'abandoned' WHERE status = 'pending' AND started_at < ?`)
      .run(Date.now() - PENDING_TIMEOUT_MS);
    if (result.changes > 0) log.warn(`${result.changes} partie(s) TFT jamais résolue(s) abandonnée(s)`);
  }

  /** A pending row (game seen live) still needs its result. */
  private alreadyRecorded(accountId: number, matchId: string): boolean {
    const row = getDatabase()
      .prepare(`SELECT 1 FROM tracked_tft_games WHERE account_id = ? AND match_id = ? AND status <> 'pending'`)
      .get(accountId, matchId);
    return row !== undefined;
  }

  /** Rank captured when the game was seen starting: the most accurate "before". */
  private rankAtStart(
    accountId: number,
    matchId: string
  ): { tier: string; rank: string; leaguePoints: number } | null {
    const row = getDatabase()
      .prepare(
        `SELECT tier_before, rank_before, lp_before FROM tracked_tft_games
         WHERE account_id = ? AND match_id = ? AND status = 'pending'`
      )
      .get(accountId, matchId) as Pick<PendingStartRow, 'tier_before' | 'rank_before' | 'lp_before'> | undefined;
    if (!row?.tier_before || !row.rank_before || row.lp_before === null) return null;
    return { tier: row.tier_before, rank: row.rank_before, leaguePoints: row.lp_before };
  }

  private async handleMatch(
    account: Account,
    puuid: string,
    matchId: string,
    queueId: number,
    match: TftMatchDto
  ): Promise<void> {
    const participant = match.info.participants.find((p) => p.puuid === puuid);
    if (!participant) {
      this.recordSilently(account.id, matchId, queueId, match);
      return;
    }

    const endedAt = match.info.game_datetime;
    const durationSeconds = Math.round(match.info.game_length);
    // Older results (first run, downtime) are history, not news.
    const fresh = Date.now() - endedAt <= ANNOUNCE_WINDOW_MS;

    const queueType = tftQueueTypeFor(queueId);
    const rankBefore = queueType
      ? (this.rankAtStart(account.id, matchId) ?? this.lastKnownRank(account.id, queueType, endedAt))
      : null;
    const rankAfter = queueType ? await this.api.getRankedEntry(puuid, queueType, true).catch(() => null) : null;
    const delta = rankBefore && rankAfter ? rankDelta(rankBefore, rankAfter) : null;

    getDatabase()
      .prepare(
        `INSERT INTO tracked_tft_games
           (account_id, match_id, queue_id, started_at, ended_at, notified_start, notified_end, status,
            tier_before, rank_before, lp_before, tier_after, rank_after, lp_after, lp_change,
            placement, level, duration_seconds)
         VALUES (@accountId, @matchId, @queueId, @startedAt, @endedAt, 0, @notified, 'completed',
                 @tierBefore, @rankBefore, @lpBefore, @tierAfter, @rankAfter, @lpAfter, @lpChange,
                 @placement, @level, @durationSeconds)
         ON CONFLICT(account_id, match_id) DO UPDATE SET
           ended_at = excluded.ended_at, notified_end = excluded.notified_end, status = 'completed',
           tier_before = excluded.tier_before, rank_before = excluded.rank_before, lp_before = excluded.lp_before,
           tier_after = excluded.tier_after, rank_after = excluded.rank_after, lp_after = excluded.lp_after,
           lp_change = excluded.lp_change, placement = excluded.placement, level = excluded.level,
           duration_seconds = excluded.duration_seconds`
      )
      .run({
        accountId: account.id,
        matchId,
        queueId,
        startedAt: endedAt - durationSeconds * 1000,
        endedAt,
        notified: fresh ? 1 : 0,
        tierBefore: rankBefore?.tier ?? null,
        rankBefore: rankBefore?.rank ?? null,
        lpBefore: rankBefore?.leaguePoints ?? null,
        tierAfter: rankAfter?.tier ?? null,
        rankAfter: rankAfter?.rank ?? null,
        lpAfter: rankAfter?.leaguePoints ?? null,
        lpChange: delta?.lp ?? null,
        placement: participant.placement,
        level: participant.level,
        durationSeconds
      });

    if (rankAfter) this.snapshot(account.id, rankAfter);

    if (!fresh) {
      log.debug('Partie TFT ancienne enregistrée sans annonce', { matchId });
      return;
    }

    const view: TftResultView = {
      matchId,
      queueName: queueNameFor(queueId),
      endedAt,
      durationSeconds,
      player: {
        accountId: account.id,
        discordUserId: account.discordUserId,
        gameName: account.gameName,
        tagLine: account.tagLine,
        platform: account.platform
      },
      participant,
      match,
      trackedPuuids: new Set(
        accountsRepo
          .listAccounts()
          .map((other) => other.tftPuuid)
          .filter((value): value is string => Boolean(value))
      ),
      rankAfter,
      delta
    };

    const sent = await this.announce(view);
    if (!sent) log.warn('Annonce TFT non envoyée', { matchId });

    log.info('Partie TFT annoncée', {
      account: `${account.gameName}#${account.tagLine}`,
      matchId,
      placement: participant.placement
    });
  }

  /** Sends the result with the rendered board, falling back to a text-only embed. */
  private async announce(view: TftResultView): Promise<boolean> {
    await tftData.ensureLoaded();
    try {
      const png = await renderTftBoard(tftBoardView(view));
      const file = new AttachmentBuilder(png, { name: TFT_BOARD_FILENAME });
      return await this.notifier.send(tftResultEmbed(view, true), [], [file]);
    } catch (error) {
      log.warn('Rendu du plateau TFT impossible — embed texte', { matchId: view.matchId, error: String(error) });
      return this.notifier.send(tftResultEmbed(view, false));
    }
  }

  private snapshot(accountId: number, entry: LeagueEntryDto): void {
    // Hyper Roll entries carry a rating instead of a tier.
    if (!entry.tier || !entry.rank) return;
    saveSnapshot(
      {
        accountId,
        queueType: entry.queueType,
        tier: entry.tier,
        rank: entry.rank,
        leaguePoints: entry.leaguePoints,
        wins: entry.wins,
        losses: entry.losses
      },
      'tft_league_snapshots'
    );
  }

  /**
   * Last rank recorded in this queue before the game ended — the "before" side
   * of the LP delta. A later snapshot (baseline taken after the game, e.g. on a
   * first run) already includes the result and would report a bogus ±0.
   */
  private lastKnownRank(
    accountId: number,
    queueType: string,
    endedAt: number
  ): { tier: string; rank: string; leaguePoints: number } | null {
    const row = getDatabase()
      .prepare(
        `SELECT tier, rank, league_points FROM tft_league_snapshots
         WHERE account_id = ? AND queue_type = ? AND captured_at <= ?
         ORDER BY captured_at DESC, id DESC LIMIT 1`
      )
      .get(accountId, queueType, endedAt) as { tier: string; rank: string; league_points: number } | undefined;
    return row ? { tier: row.tier, rank: row.rank, leaguePoints: row.league_points } : null;
  }

  private recordSilently(accountId: number, matchId: string, queueId: number, match: TftMatchDto): void {
    getDatabase()
      .prepare(
        `INSERT OR IGNORE INTO tracked_tft_games
           (account_id, match_id, queue_id, started_at, ended_at, notified_end, status, duration_seconds)
         VALUES (?, ?, ?, ?, ?, 0, 'completed', ?)`
      )
      .run(
        accountId,
        matchId,
        queueId,
        match.info.game_datetime - Math.round(match.info.game_length * 1000),
        match.info.game_datetime,
        Math.round(match.info.game_length)
      );
  }
}

function isAccessDenied(error: unknown): boolean {
  return error instanceof RiotApiError && (error.status === 401 || error.status === 403);
}
