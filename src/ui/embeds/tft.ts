import { EmbedBuilder } from 'discord.js';
import { formatDivision, formatLpChange, tierColor, tierMiniCrestUrl } from '../../domain/rank';
import type { RankDelta } from '../../domain/rank';
import { ordinalFr, tftCostFromRarity, tftRarityScale, tftStageLabel, type TftRarityScale } from '../../domain/tft';
import { tftData } from '../../riot/tftData';
import type { LeagueEntryDto, TftMatchDto, TftParticipantDto } from '../../riot/types';
import { clamp, formatDuration, lolchessUrl, mention, riotId, timestamp } from '../format';
import type { TftBoardView } from '../render/tftBoard';
import { BLANK, COLORS, EMOJI } from '../theme';
import type { PlayerRef } from '../viewModels';

export const TFT_BOARD_FILENAME = 'tft-board.png';

export interface TftResultView {
  matchId: string;
  queueName: string;
  endedAt: number;
  durationSeconds: number;
  player: PlayerRef;
  participant: TftParticipantDto;
  match: TftMatchDto;
  /** PUUIDs (as seen by the TFT key) of every tracked player, to highlight them in the lobby. */
  trackedPuuids: ReadonlySet<string>;
  rankAfter: LeagueEntryDto | null;
  delta: RankDelta | null;
}

const PLACEMENT_COLORS = [0xffcf40, 0xcfd8e3, 0xd8925a, 0x2dc08d];

/** Top 4 is a "win" in TFT; the palette follows that convention. */
function placementColor(placement: number): number {
  return PLACEMENT_COLORS[placement - 1] ?? 0xed4245;
}

function placementHeadline(placement: number): string {
  if (placement === 1) return '👑 Top 1';
  if (placement === 2) return '🥈 Top 2';
  if (placement === 3) return '🥉 Top 3';
  if (placement === 4) return '✅ Top 4';
  return `${EMOJI.defeat} ${ordinalFr(placement)} place`;
}

const TRAIT_STYLE_EMOJI = ['', '🟫', '⬜', '🟨', '💎'];

/** Only traits that actually activated, strongest first. */
export function activeTraits(participant: TftParticipantDto): TftParticipantDto['traits'] {
  return participant.traits
    .filter((trait) => trait.style > 0 && trait.tier_current > 0)
    .sort((a, b) => b.style - a.style || b.num_units - a.num_units);
}

/** Strongest units first: cost, then star level. */
/** The rarity scale is a property of the match, so it is read from the whole lobby. */
export function rarityScaleOf(match: TftMatchDto): TftRarityScale {
  return tftRarityScale(match.info.participants.flatMap((p) => p.units.map((unit) => unit.rarity)));
}

export function sortedUnits(participant: TftParticipantDto, scale: TftRarityScale): TftParticipantDto['units'] {
  return [...participant.units].sort(
    (a, b) =>
      tftCostFromRarity(b.rarity, scale) - tftCostFromRarity(a.rarity, scale) ||
      b.tier - a.tier ||
      (b.itemNames?.length ?? 0) - (a.itemNames?.length ?? 0)
  );
}

function rankLabel(view: TftResultView): string | null {
  if (!view.rankAfter) return null;
  return `${formatDivision(view.rankAfter.tier, view.rankAfter.rank)} · ${view.rankAfter.leaguePoints} LP`;
}

/** Everything the board image needs, resolved to display names and icon URLs. */
export function tftBoardView(view: TftResultView): TftBoardView {
  const { participant } = view;
  const scale = rarityScaleOf(view.match);
  return {
    playerName: riotId(view.player.gameName, view.player.tagLine),
    queueName: view.queueName,
    placement: participant.placement,
    level: participant.level,
    eliminatedAt: participant.placement === 1 ? null : tftStageLabel(participant.last_round),
    durationSeconds: view.durationSeconds,
    lpChange: view.delta?.lp ?? null,
    rankLabel: rankLabel(view),
    traits: activeTraits(participant).map((trait) => ({
      ...tftData.trait(trait.name),
      numUnits: trait.num_units,
      style: trait.style
    })),
    units: sortedUnits(participant, scale).map((unit) => {
      const champion = tftData.champion(unit.character_id);
      return {
        name: champion.name,
        cost: tftCostFromRarity(unit.rarity, scale),
        iconUrl: champion.iconUrl,
        stars: unit.tier,
        items: (unit.itemNames ?? []).map((item) => tftData.item(item))
      };
    })
  };
}

/** Lobby split in two columns (top 4 / bottom 4) to keep the embed short. */
function lobbyColumns(view: TftResultView): [string, string] {
  const lines = [...view.match.info.participants]
    .sort((a, b) => a.placement - b.placement)
    .map((p) => {
      const name = clamp(p.riotIdGameName || 'Joueur', 20);
      const highlighted = p.puuid === view.participant.puuid || view.trackedPuuids.has(p.puuid);
      return `\`${p.placement}\` ${highlighted ? `**${name}**` : name}`;
    });
  const half = Math.ceil(lines.length / 2);
  return [lines.slice(0, half).join('\n') || '—', lines.slice(half).join('\n') || '—'];
}

function compositionText(participant: TftParticipantDto, scale: TftRarityScale): string {
  const units = sortedUnits(participant, scale).map((unit) => {
    const name = tftData.champion(unit.character_id).name;
    const stars = '★'.repeat(Math.max(1, unit.tier));
    const items = (unit.itemNames ?? []).map((item) => tftData.item(item).name);
    return `${stars} **${name}**${items.length > 0 ? ` — ${items.join(', ')}` : ''}`;
  });
  return units.length > 0 ? clamp(units.join('\n'), 1024) : '—';
}

/**
 * End-of-game TFT embed. With `withBoardImage`, the attached render (see
 * `renderTftBoard`) carries the level, traits and composition, so the embed
 * keeps only what the image does not show.
 */
export function tftResultEmbed(view: TftResultView, withBoardImage = false): EmbedBuilder {
  const { participant, player } = view;
  const stage = tftStageLabel(participant.last_round);

  const summary = [
    `${mention(player.discordUserId)} termine **${ordinalFr(participant.placement)}** sur ${view.match.info.participants.length}`,
    withBoardImage ? null : `Niveau ${participant.level}`,
    participant.placement > 1 && stage ? `éliminé en ${stage}` : null
  ]
    .filter(Boolean)
    .join(' · ');

  const embed = new EmbedBuilder()
    .setColor(placementColor(participant.placement))
    .setAuthor({
      name: `${placementHeadline(participant.placement)} · ${view.queueName}`,
      iconURL: tierMiniCrestUrl(view.rankAfter?.tier)
    })
    .setTitle(riotId(player.gameName, player.tagLine))
    .setURL(lolchessUrl(player.gameName, player.tagLine, player.platform))
    .setDescription(summary)
    .setTimestamp(view.endedAt)
    .setFooter({
      text: `${player.platform.toUpperCase()} · Set ${view.match.info.tft_set_number} · ${formatDuration(view.durationSeconds)}`
    });

  if (view.rankAfter) {
    const lines = [`**${formatDivision(view.rankAfter.tier, view.rankAfter.rank)}** · ${view.rankAfter.leaguePoints} LP`];
    if (view.delta) {
      const trend = view.delta.lp > 0 ? EMOJI.up : view.delta.lp < 0 ? EMOJI.down : EMOJI.flat;
      lines.push(`${trend} ${formatLpChange(view.delta.lp)}`);
    }
    embed.addFields({ name: `${EMOJI.rank} Rang`, value: lines.join('\n'), inline: true });
  }

  // Some modes report these as 0 for everyone: only show them when meaningful.
  if (participant.total_damage_to_players > 0) {
    embed.addFields({ name: `${EMOJI.damage} Dégâts`, value: `${participant.total_damage_to_players}`, inline: true });
  }
  if ((participant.players_eliminated ?? 0) > 0) {
    embed.addFields({ name: '☠️ Éliminations', value: `${participant.players_eliminated}`, inline: true });
  }

  if (!withBoardImage) {
    const traits = activeTraits(participant)
      .slice(0, 10)
      .map((trait) => `${TRAIT_STYLE_EMOJI[Math.min(trait.style, 4)]} ${trait.num_units} ${tftData.trait(trait.name).name}`);
    if (traits.length > 0) {
      embed.addFields({ name: '🧬 Synergies', value: clamp(traits.join('  '), 1024), inline: false });
    }
    embed.addFields({ name: '🎲 Composition', value: compositionText(participant, rarityScaleOf(view.match)), inline: false });
  }

  const [top, bottom] = lobbyColumns(view);
  embed.addFields(
    { name: '🧩 Lobby', value: top, inline: true },
    { name: BLANK, value: bottom, inline: true }
  );

  if (withBoardImage) embed.setImage(`attachment://${TFT_BOARD_FILENAME}`);
  return embed;
}

export interface TftStartView {
  queueName: string;
  startedAt: number;
  players: Array<{
    player: PlayerRef;
    rank: { tier: string; rank: string; leaguePoints: number } | null;
  }>;
}

function rankText(rank: TftStartView['players'][number]['rank']): string {
  return rank ? `${formatDivision(rank.tier, rank.rank)} · ${rank.leaguePoints} LP` : 'Non classé';
}

/** Ranked game kickoff: one message per lobby, however many tracked players are in it. */
export function tftStartEmbed(view: TftStartView): EmbedBuilder {
  const [first] = view.players;
  const embed = new EmbedBuilder()
    .setTimestamp(view.startedAt)
    .setFooter({ text: `${first.player.platform.toUpperCase()} · Bonne chance !` });

  if (view.players.length === 1) {
    const { player, rank } = first;
    return embed
      .setColor(rank ? tierColor(rank.tier) : COLORS.live)
      .setAuthor({ name: `${EMOJI.live} En partie · ${view.queueName}`, iconURL: tierMiniCrestUrl(rank?.tier) })
      .setTitle(riotId(player.gameName, player.tagLine))
      .setURL(lolchessUrl(player.gameName, player.tagLine, player.platform))
      .setDescription(`${mention(player.discordUserId)} lance une partie **${view.queueName}**.`)
      .addFields(
        { name: `${EMOJI.rank} Rang`, value: rankText(rank), inline: true },
        { name: `${EMOJI.duration} Début`, value: timestamp(view.startedAt), inline: true }
      );
  }

  const lines = view.players.map(
    ({ player, rank }) => `${mention(player.discordUserId)} · **${player.gameName}** · ${rankText(rank)}`
  );
  return embed
    .setColor(COLORS.live)
    .setAuthor({ name: `${EMOJI.live} En partie · ${view.queueName}` })
    .setTitle(`${EMOJI.duo} ${view.players.length} joueurs dans le même lobby`)
    .setDescription(clamp(lines.join('\n'), 4000))
    .addFields({ name: `${EMOJI.duration} Début`, value: timestamp(view.startedAt), inline: true });
}
