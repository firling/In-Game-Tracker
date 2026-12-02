import { EmbedBuilder } from 'discord.js';
import { formatDivision, formatLpChange, tierMiniCrestUrl } from '../../domain/rank';
import type { RankDelta } from '../../domain/rank';
import { ordinalFr, tftStageLabel } from '../../domain/tft';
import { tftData } from '../../riot/tftData';
import type { LeagueEntryDto, TftMatchDto, TftParticipantDto } from '../../riot/types';
import { clamp, formatDuration, lolchessUrl, mention, riotId } from '../format';
import type { TftBoardView } from '../render/tftBoard';
import { EMOJI } from '../theme';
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
export function sortedUnits(participant: TftParticipantDto): TftParticipantDto['units'] {
  return [...participant.units].sort(
    (a, b) =>
      tftData.champion(b.character_id).cost - tftData.champion(a.character_id).cost ||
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
    units: sortedUnits(participant).map((unit) => {
      const champion = tftData.champion(unit.character_id);
      return {
        name: champion.name,
        cost: champion.cost,
        iconUrl: champion.iconUrl,
        stars: unit.tier,
        items: (unit.itemNames ?? []).map((item) => tftData.item(item))
      };
    })
  };
}

function lobbyLines(view: TftResultView): string {
  const players = [...view.match.info.participants].sort((a, b) => a.placement - b.placement);
  return players
    .map((p) => {
      const name = p.riotIdGameName ? p.riotIdGameName : 'Joueur';
      const self = p.puuid === view.participant.puuid;
      const tracked = view.trackedPuuids.has(p.puuid);
      const label = self || tracked ? `**${name}**` : name;
      return `\`${p.placement}\` ${self ? '➤ ' : ''}${label} · niv. ${p.level}`;
    })
    .join('\n');
}

function compositionText(participant: TftParticipantDto): string {
  const units = sortedUnits(participant).map((unit) => {
    const name = tftData.champion(unit.character_id).name;
    const stars = '★'.repeat(Math.max(1, unit.tier));
    const items = (unit.itemNames ?? []).map((item) => tftData.item(item).name);
    return `${stars} **${name}**${items.length > 0 ? ` — ${items.join(', ')}` : ''}`;
  });
  return units.length > 0 ? clamp(units.join('\n'), 1024) : '—';
}

/**
 * End-of-game TFT embed. With `withBoardImage`, the composition is shown by
 * the attached render (see `renderTftBoard`) instead of a text field.
 */
export function tftResultEmbed(view: TftResultView, withBoardImage = false): EmbedBuilder {
  const { participant, player } = view;
  const stage = tftStageLabel(participant.last_round);

  const summary = [
    `${mention(player.discordUserId)} termine **${ordinalFr(participant.placement)}** sur ${view.match.info.participants.length}`,
    `Niveau ${participant.level}`,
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

  embed.addFields(
    { name: `${EMOJI.damage} Dégâts`, value: `${participant.total_damage_to_players}`, inline: true },
    { name: '☠️ Éliminations', value: `${participant.players_eliminated ?? 0}`, inline: true }
  );

  const traits = activeTraits(participant)
    .slice(0, 10)
    .map((trait) => `${TRAIT_STYLE_EMOJI[Math.min(trait.style, 4)]} ${trait.num_units} ${tftData.trait(trait.name).name}`);
  if (traits.length > 0) {
    embed.addFields({ name: '🧬 Synergies', value: clamp(traits.join('  '), 1024), inline: false });
  }

  if (!withBoardImage) {
    embed.addFields({ name: '🎲 Composition', value: compositionText(participant), inline: false });
  }

  embed.addFields({ name: '🧩 Lobby', value: clamp(lobbyLines(view), 1024), inline: false });

  if (withBoardImage) embed.setImage(`attachment://${TFT_BOARD_FILENAME}`);
  return embed;
}
