import axios from 'axios';
import { createLogger } from '../core/logger';
import { dataDragon } from './ddragon';

const log = createLogger('tft:data');

const CDRAGON = 'https://raw.communitydragon.org/latest';
const DDRAGON = 'https://ddragon.leagueoflegends.com';
const REFRESH_INTERVAL_MS = 12 * 60 * 60 * 1000;

export interface TftNamedAsset {
  name: string;
  iconUrl: string | null;
}

interface CdragonChampion {
  apiName: string;
  name: string;
  tileIcon?: string | null;
  squareIcon?: string | null;
}

interface CdragonNamed {
  apiName: string;
  name: string;
  icon?: string | null;
}

interface CdragonTftData {
  items: CdragonNamed[];
  sets: Record<string, { champions: CdragonChampion[]; traits: CdragonNamed[] }>;
}

interface DdragonTftFile {
  data: Record<string, { id: string; name: string; image: { full: string; icon?: string } }>;
}

interface AssetIndex {
  /** Keyed by lower-cased apiName. */
  byApiName: Map<string, TftNamedAsset>;
  /** Keyed by normalised English name ("steadfastheart", "drmundo"). */
  byEnglishName: Map<string, TftNamedAsset>;
}

function emptyIndex(): AssetIndex {
  return { byApiName: new Map(), byEnglishName: new Map() };
}

/** CommunityDragon serves game textures as PNG under the same lower-cased path. */
export function cdragonAssetUrl(texturePath: string | null | undefined): string | null {
  if (!texturePath || texturePath === 'None') return null;
  return `${CDRAGON}/game/${texturePath.toLowerCase().replace(/\.(tex|dds)$/, '.png')}`;
}

/** "Dr. Mundo" / "DrMundo" / "Protector's Vow" -> "drmundo" / "protectorsvow". */
export function normalizeName(value: string): string {
  return value
    .normalize('NFD')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

/**
 * Candidate base names for an id CommunityDragon does not know, most specific
 * first: "DA_AkaliKDA19" -> ["AkaliKDA", "Akali"], "DA_19_Ahri" -> ["Ahri"],
 * "DA_Seraphine19_Indie" -> ["Seraphine"].
 */
export function baseNameCandidates(apiName: string): string[] {
  const base = apiName
    .replace(/^(TFT\d*|DA)_/i, '')
    .replace(/^(Item_|Component_|\d+_)+/i, '')
    .replace(/\d+/g, '')
    .split('_')
    .filter(Boolean)[0];
  if (!base) return [];

  const candidates = [base];
  const words = base.match(/[A-Z]?[a-z]+|[A-Z]+(?![a-z])|\d+/g) ?? [];
  for (let size = words.length - 1; size >= 1; size -= 1) {
    candidates.push(words.slice(0, size).join(''));
  }
  return [...new Set(candidates)];
}

/** "DemonVision" -> "Demon Vision". */
export function prettifyId(raw: string): string {
  const base = baseNameCandidates(raw)[0] ?? raw;
  return base.replace(/([a-z])([A-Z])/g, '$1 $2').trim();
}

/** Unique traits are named after their champion: "DA_Garen19_UniqueTrait". */
const UNIQUE_TRAIT = /_(Unique|Superstar)Trait$/i;
const EMBLEM = /_Emblem$|EmblemItem$/i;

/**
 * TFT static data (champion, trait and item names + icons).
 *
 * Riot's match payload only carries internal ids (`DA_Braum19`,
 * `TFT_Item_InfinityEdge`). Exact ids are looked up in Data Dragon's TFT files
 * (live set) and CommunityDragon (every set). An id neither knows yet falls back to
 * the English name hidden in the id, matched against every known set — items
 * and many traits are reused across sets — then to Data Dragon for champions,
 * which are always League champions. Failures are non-fatal.
 */
class TftDataService {
  private champions = emptyIndex();
  private traits = emptyIndex();
  private items = emptyIndex();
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
    return this.items.byApiName.size > 0;
  }

  /** Lazily (re)loads when a previous attempt failed — e.g. CDragon was down at boot. */
  async ensureLoaded(): Promise<void> {
    if (this.ready) return;
    await this.refresh().catch((error) => log.warn('Données TFT indisponibles', { error: String(error) }));
  }

  private refresh(): Promise<void> {
    // Concurrent callers share the downloads.
    this.loading ??= this.load().finally(() => {
      this.loading = null;
    });
    return this.loading;
  }

  private async load(): Promise<void> {
    const champions = emptyIndex();
    const traits = emptyIndex();
    const items = emptyIndex();

    try {
      await this.loadCommunityDragon(champions, traits, items);
    } catch (error) {
      log.warn('CommunityDragon indisponible — seules les données officielles du set courant sont chargées', {
        error: String(error)
      });
    }
    // Riot's own data for the live set wins over CommunityDragon's extraction,
    // which lags behind new sets (and missed set 19's `DA_*` ids entirely).
    await this.loadOfficial(champions, traits, items);

    if (items.byApiName.size === 0) throw new Error('Aucune donnée TFT chargée');
    this.champions = champions;
    this.traits = traits;
    this.items = items;
    log.info('Données TFT chargées', {
      champions: champions.byApiName.size,
      traits: traits.byApiName.size,
      items: items.byApiName.size
    });
  }

  /** Data Dragon's `tft-*.json`: the live set only, but always up to date. */
  private async loadOfficial(champions: AssetIndex, traits: AssetIndex, items: AssetIndex): Promise<void> {
    try {
      const { data: versions } = await axios.get<string[]>(`${DDRAGON}/api/versions.json`, { timeout: 10_000 });
      const version = versions[0];
      const fetchFile = (name: string) =>
        axios
          .get<DdragonTftFile>(`${DDRAGON}/cdn/${version}/data/fr_FR/${name}.json`, { timeout: 15_000 })
          .then((response) => Object.values(response.data.data));

      const [championList, traitList, itemList] = await Promise.all([
        fetchFile('tft-champion'),
        fetchFile('tft-trait'),
        fetchFile('tft-item')
      ]);
      const image = (group: string, file: string) => `${DDRAGON}/cdn/${version}/img/${group}/${file}`;
      for (const entry of championList) {
        champions.byApiName.set(entry.id.toLowerCase(), {
          name: entry.name,
          iconUrl: image('tft-champion', entry.image.icon ?? entry.image.full)
        });
      }
      for (const entry of traitList) {
        traits.byApiName.set(entry.id.toLowerCase(), { name: entry.name, iconUrl: image('tft-trait', entry.image.full) });
      }
      for (const entry of itemList) {
        items.byApiName.set(entry.id.toLowerCase(), { name: entry.name, iconUrl: image('tft-item', entry.image.full) });
      }
      log.info('Données TFT officielles chargées', { version, champions: championList.length, traits: traitList.length });
    } catch (error) {
      log.warn('Données TFT de Data Dragon indisponibles', { error: String(error) });
    }
  }

  /** Every set CommunityDragon extracted: names, artwork, and English names for fallbacks. */
  private async loadCommunityDragon(champions: AssetIndex, traits: AssetIndex, items: AssetIndex): Promise<void> {
    // English names only serve as a join key; fetched first and dropped so the
    // two ~25 MB payloads are never held at the same time.
    const english = await this.fetchEnglishNames();
    const response = await axios.get<CdragonTftData>(`${CDRAGON}/cdragon/tft/fr_fr.json`, { timeout: 60_000 });
    const data = response.data;

    const add = (index: AssetIndex, apiName: string, asset: TftNamedAsset) => {
      index.byApiName.set(apiName.toLowerCase(), asset);
      const englishName = english.get(apiName.toLowerCase());
      // Keep the first entry that has artwork for a given English name.
      const key = englishName ? normalizeName(englishName) : null;
      if (key && (!index.byEnglishName.has(key) || (asset.iconUrl && !index.byEnglishName.get(key)?.iconUrl))) {
        index.byEnglishName.set(key, asset);
      }
    };

    // Newest set first, so English-name matches prefer the latest artwork.
    const setKeys = Object.keys(data.sets).sort((a, b) => Number(b) - Number(a));
    for (const key of setKeys) {
      for (const champion of data.sets[key].champions) {
        add(champions, champion.apiName, { name: champion.name, iconUrl: championIcon(champion) });
      }
      for (const trait of data.sets[key].traits) {
        add(traits, trait.apiName, { name: trait.name, iconUrl: cdragonAssetUrl(trait.icon) });
      }
    }
    for (const item of data.items) {
      add(items, item.apiName, { name: item.name, iconUrl: cdragonAssetUrl(item.icon) });
    }
  }

  private async fetchEnglishNames(): Promise<Map<string, string>> {
    const names = new Map<string, string>();
    try {
      const { data } = await axios.get<CdragonTftData>(`${CDRAGON}/cdragon/tft/en_us.json`, { timeout: 60_000 });
      for (const set of Object.values(data.sets)) {
        for (const entry of [...set.champions, ...set.traits]) names.set(entry.apiName.toLowerCase(), entry.name);
      }
      for (const item of data.items) names.set(item.apiName.toLowerCase(), item.name);
    } catch (error) {
      log.warn('Noms anglais TFT indisponibles — correspondances de secours réduites', { error: String(error) });
    }
    return names;
  }

  /**
   * Shorter prefixes ("AkaliKDA" -> "Akali") only make sense for champion
   * skins; for traits and items they produce false matches ("DemonVision" -> "Demon").
   */
  private byEnglish(index: AssetIndex, apiName: string, allowPrefixes = false): TftNamedAsset | null {
    const candidates = baseNameCandidates(apiName);
    for (const candidate of allowPrefixes ? candidates : candidates.slice(0, 1)) {
      const hit = index.byEnglishName.get(normalizeName(candidate));
      if (hit) return hit;
    }
    return null;
  }

  champion(apiName: string): TftNamedAsset {
    const exact = this.champions.byApiName.get(apiName.toLowerCase());
    if (exact) return exact;

    // TFT artwork of the same champion from another set, else its League tile:
    // every TFT unit outside one-off summons is a League champion.
    const fromOtherSet = this.byEnglish(this.champions, apiName, true);
    if (fromOtherSet?.iconUrl) return fromOtherSet;
    for (const candidate of baseNameCandidates(apiName)) {
      const league = dataDragon.findChampion(candidate);
      if (league) return { name: league.name, iconUrl: league.tileUrl };
    }
    return fromOtherSet ?? { name: prettifyId(apiName), iconUrl: null };
  }

  trait(apiName: string): TftNamedAsset {
    const exact = this.traits.byApiName.get(apiName.toLowerCase());
    if (exact) return exact;

    if (UNIQUE_TRAIT.test(apiName)) {
      const champion = this.champion(apiName.replace(UNIQUE_TRAIT, ''));
      return { name: champion.name, iconUrl: null };
    }
    return this.byEnglish(this.traits, apiName) ?? { name: prettifyId(apiName), iconUrl: null };
  }

  item(apiName: string): TftNamedAsset {
    const exact = this.items.byApiName.get(apiName.toLowerCase());
    if (exact) return exact;

    if (EMBLEM.test(apiName)) {
      const traitId = apiName.replace(EMBLEM, '');
      const byName = this.items.byEnglishName.get(`${normalizeName(prettifyId(traitId))}emblem`);
      return byName ?? { name: `Emblème ${this.trait(traitId).name}`, iconUrl: null };
    }
    return this.byEnglish(this.items, apiName) ?? { name: prettifyId(apiName), iconUrl: null };
  }
}

/** The wide splash tile reads far better on a card than the 64 px HUD square. */
function championIcon(champion: CdragonChampion): string | null {
  if (champion.squareIcon && /splash_tile/i.test(champion.squareIcon)) return cdragonAssetUrl(champion.squareIcon);
  return cdragonAssetUrl(champion.tileIcon) ?? cdragonAssetUrl(champion.squareIcon);
}

export const tftData = new TftDataService();
