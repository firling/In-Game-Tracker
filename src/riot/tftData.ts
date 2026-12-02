import axios from 'axios';
import { createLogger } from '../core/logger';

const log = createLogger('tft:data');

const CDRAGON = 'https://raw.communitydragon.org/latest';
const REFRESH_INTERVAL_MS = 12 * 60 * 60 * 1000;

export interface TftChampionInfo {
  name: string;
  cost: number;
  iconUrl: string | null;
}

export interface TftNamedAsset {
  name: string;
  iconUrl: string | null;
}

interface CdragonChampion {
  apiName: string;
  name: string;
  cost: number;
  tileIcon?: string | null;
  squareIcon?: string | null;
}

interface CdragonTrait {
  apiName: string;
  name: string;
  icon?: string | null;
}

interface CdragonItem {
  apiName: string;
  name: string;
  icon?: string | null;
}

interface CdragonTftData {
  items: CdragonItem[];
  sets: Record<string, { champions: CdragonChampion[]; traits: CdragonTrait[] }>;
}

/** CommunityDragon serves game textures as PNG under the same lower-cased path. */
export function cdragonAssetUrl(texturePath: string | null | undefined): string | null {
  if (!texturePath || texturePath === 'None') return null;
  return `${CDRAGON}/game/${texturePath.toLowerCase().replace(/\.(tex|dds)$/, '.png')}`;
}

/**
 * TFT static data (champion, trait and item names + icons) from CommunityDragon.
 *
 * Riot's match payload only carries internal ids (`TFT17_Jinx`,
 * `TFT_Item_InfinityEdge`), so this is what turns them into French names and
 * artwork. Every set is indexed, so a game from the previous set still renders
 * during a set transition. Failures are non-fatal: embeds fall back to ids.
 */
class TftDataService {
  private champions = new Map<string, TftChampionInfo>();
  private traits = new Map<string, TftNamedAsset>();
  private items = new Map<string, TftNamedAsset>();
  private refreshTimer: NodeJS.Timeout | null = null;
  private loading: Promise<void> | null = null;

  async initialize(): Promise<void> {
    await this.refresh();
    if (this.refreshTimer) return;
    this.refreshTimer = setInterval(() => {
      void this.refresh().catch((error) => log.warn('Rafraîchissement des données TFT échoué', { error: String(error) }));
    }, REFRESH_INTERVAL_MS);
    this.refreshTimer.unref();
  }

  stop(): void {
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    this.refreshTimer = null;
  }

  get ready(): boolean {
    return this.champions.size > 0;
  }

  /** Lazily (re)loads when a previous attempt failed — e.g. CDragon was down at boot. */
  async ensureLoaded(): Promise<void> {
    if (this.ready) return;
    await this.refresh().catch((error) => log.warn('Données TFT indisponibles', { error: String(error) }));
  }

  private refresh(): Promise<void> {
    // Concurrent callers share one 25 MB download.
    this.loading ??= this.load().finally(() => {
      this.loading = null;
    });
    return this.loading;
  }

  private async load(): Promise<void> {
    const response = await axios.get<CdragonTftData>(`${CDRAGON}/cdragon/tft/fr_fr.json`, { timeout: 60_000 });
    const data = response.data;

    const champions = new Map<string, TftChampionInfo>();
    const traits = new Map<string, TftNamedAsset>();
    // Ascending set order: the newest definition of a reused id wins.
    const setKeys = Object.keys(data.sets).sort((a, b) => Number(a) - Number(b));
    for (const key of setKeys) {
      const set = data.sets[key];
      for (const champion of set.champions) {
        champions.set(champion.apiName.toLowerCase(), {
          name: champion.name,
          cost: champion.cost,
          iconUrl: championIcon(champion)
        });
      }
      for (const trait of set.traits) {
        traits.set(trait.apiName.toLowerCase(), { name: trait.name, iconUrl: cdragonAssetUrl(trait.icon) });
      }
    }

    const items = new Map<string, TftNamedAsset>();
    for (const item of data.items) {
      items.set(item.apiName.toLowerCase(), { name: item.name, iconUrl: cdragonAssetUrl(item.icon) });
    }

    this.champions = champions;
    this.traits = traits;
    this.items = items;
    log.info('Données TFT chargées', { champions: champions.size, traits: traits.size, items: items.size });
  }

  champion(apiName: string): TftChampionInfo {
    return (
      this.champions.get(apiName.toLowerCase()) ?? { name: prettifyId(apiName), cost: 1, iconUrl: null }
    );
  }

  trait(apiName: string): TftNamedAsset {
    return this.traits.get(apiName.toLowerCase()) ?? { name: prettifyId(apiName), iconUrl: null };
  }

  item(apiName: string): TftNamedAsset {
    return this.items.get(apiName.toLowerCase()) ?? { name: prettifyId(apiName), iconUrl: null };
  }
}

/** The wide splash tile reads far better on a card than the 64 px HUD square. */
function championIcon(champion: CdragonChampion): string | null {
  if (champion.squareIcon && /splash_tile/i.test(champion.squareIcon)) return cdragonAssetUrl(champion.squareIcon);
  return cdragonAssetUrl(champion.tileIcon) ?? cdragonAssetUrl(champion.squareIcon);
}

/** "TFT17_MissFortune" -> "Miss Fortune"; last resort when CDragon has no entry. */
export function prettifyId(raw: string): string {
  return raw
    .replace(/^TFT\d*_?(Item_)?/i, '')
    .replace(/_/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .trim();
}

export const tftData = new TftDataService();
