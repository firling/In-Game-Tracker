import { TtlCache } from '../core/cache';
import { createLogger } from '../core/logger';
import * as accountsRepo from '../db/repositories/accounts';
import type { Account } from '../db/types';
import type { Platform, RegionalRoute } from './constants';
import { RiotApiError, RiotHttpClient } from './http';
import type { DEFAULT_APP_LIMITS } from './rateLimiter';
import type { CurrentGameInfoDto, LeagueEntryDto, RiotAccountDto, TftMatchDto } from './types';

const log = createLogger('riot:tft');

type KeyTier = keyof typeof DEFAULT_APP_LIMITS;

/**
 * Teamfight Tactics endpoints.
 *
 * Riot grants API access per game: a key registered for League answers 403 on
 * every `/tft/*` route. TFT can therefore run on its own key, with its own HTTP
 * client — rate limits are per key too. Without a dedicated key it shares the
 * League client.
 *
 * PUUIDs are encrypted per key, so the PUUID stored at /register (LoL key) is
 * not usable with a different TFT key. Each account's TFT PUUID is resolved
 * from its Riot ID with the TFT key and cached on the account row.
 */
export class TftApi {
  private readonly platformHost: string;
  private readonly regionHost: string;
  private readonly entriesCache = new TtlCache<string, LeagueEntryDto[]>(30_000);
  private http: RiotHttpClient;
  private dedicated: boolean;
  private version = 0;

  constructor(
    private readonly sharedHttp: RiotHttpClient,
    private readonly keyTier: KeyTier,
    platform: Platform,
    region: RegionalRoute,
    dedicatedKey: string | null
  ) {
    this.platformHost = `${platform}.api.riotgames.com`;
    this.regionHost = `${region}.api.riotgames.com`;
    this.dedicated = Boolean(dedicatedKey);
    this.http = dedicatedKey ? new RiotHttpClient(dedicatedKey, keyTier) : sharedHttp;
  }

  get usesDedicatedKey(): boolean {
    return this.dedicated;
  }

  /** Bumped on every key change, so the tracker can retry right away after a 403 back-off. */
  get keyVersion(): number {
    return this.version;
  }

  /** Switches TFT onto its own key. Cached PUUIDs belong to the old key and are dropped. */
  setDedicatedKey(key: string): void {
    if (this.dedicated) this.http.setApiKey(key);
    else this.http = new RiotHttpClient(key, this.keyTier);
    this.dedicated = true;
    this.version += 1;
    this.entriesCache.clear();
    accountsRepo.clearTftPuuids();
  }

  /** Restores a previous state after a rejected key. */
  restore(previousKey: string | null): void {
    if (previousKey) {
      this.setDedicatedKey(previousKey);
    } else {
      this.http = this.sharedHttp;
      this.dedicated = false;
      this.version += 1;
      this.entriesCache.clear();
      accountsRepo.clearTftPuuids();
    }
  }

  /** Resolves (and caches) the account's PUUID as seen by the TFT key. */
  async puuidFor(account: Account): Promise<string | null> {
    if (account.tftPuuid) return account.tftPuuid;

    const riotAccount = await this.http.request<RiotAccountDto>({
      method: 'account-v1.by-riot-id',
      host: this.regionHost,
      path: `/riot/account/v1/accounts/by-riot-id/${encodeURIComponent(account.gameName)}/${encodeURIComponent(account.tagLine)}`,
      allow404: true
    });
    if (!riotAccount) {
      log.warn('Compte introuvable pour la clé TFT', { account: `${account.gameName}#${account.tagLine}` });
      return null;
    }

    accountsRepo.setTftPuuid(account.id, riotAccount.puuid);
    account.tftPuuid = riotAccount.puuid;
    return riotAccount.puuid;
  }

  /**
   * Called when Riot answers 400 for a PUUID: it was encrypted by another key
   * (key rotated outside the bot). The next cycle resolves it again.
   */
  forgetPuuid(account: Account): void {
    accountsRepo.setTftPuuid(account.id, null);
    account.tftPuuid = null;
  }

  async getLeagueEntries(puuid: string, options: { fresh?: boolean } = {}): Promise<LeagueEntryDto[]> {
    if (!options.fresh) {
      const cached = this.entriesCache.get(puuid);
      if (cached) return cached;
    }

    const entries =
      (await this.http.request<LeagueEntryDto[]>({
        method: 'tft-league-v1.by-puuid',
        host: this.platformHost,
        path: `/tft/league/v1/by-puuid/${puuid}`,
        allow404: true
      })) ?? [];

    this.entriesCache.set(puuid, entries);
    return entries;
  }

  async getRankedEntry(puuid: string, queueType: string, fresh = false): Promise<LeagueEntryDto | null> {
    const entries = await this.getLeagueEntries(puuid, { fresh });
    return entries.find((entry) => entry.queueType === queueType) ?? null;
  }

  async getMatchIds(puuid: string, count = 5): Promise<string[]> {
    return (
      (await this.http.request<string[]>({
        method: 'tft-match-v1.ids-by-puuid',
        host: this.regionHost,
        path: `/tft/match/v1/matches/by-puuid/${puuid}/ids`,
        params: { start: 0, count },
        allow404: true
      })) ?? []
    );
  }

  /** Returns null when the player is not in a TFT game. */
  async getActiveGame(puuid: string): Promise<CurrentGameInfoDto | null> {
    return this.http.request<CurrentGameInfoDto>({
      method: 'spectator-tft-v5.active-game',
      host: this.platformHost,
      path: `/lol/spectator/tft/v5/active-games/by-puuid/${puuid}`,
      allow404: true
    });
  }

  async getMatch(matchId: string): Promise<TftMatchDto | null> {
    return this.http.request<TftMatchDto>({
      method: 'tft-match-v1.by-id',
      host: this.regionHost,
      path: `/tft/match/v1/matches/${matchId}`,
      allow404: true
    });
  }

  /**
   * True when the current key may call TFT endpoints. Uses a real account
   * because Riot only reveals a missing product grant on the `/tft/*` routes.
   */
  async probeAccess(account: Pick<Account, 'gameName' | 'tagLine'>): Promise<boolean> {
    const riotAccount = await this.http.request<RiotAccountDto>({
      method: 'account-v1.by-riot-id',
      host: this.regionHost,
      path: `/riot/account/v1/accounts/by-riot-id/${encodeURIComponent(account.gameName)}/${encodeURIComponent(account.tagLine)}`,
      allow404: true
    });
    if (!riotAccount) return true;
    try {
      await this.getLeagueEntries(riotAccount.puuid, { fresh: true });
      return true;
    } catch (error) {
      if (error instanceof RiotApiError && (error.status === 401 || error.status === 403)) return false;
      throw error;
    }
  }
}
