import axios from 'axios';
import { createCanvas, loadImage, type Image, type SKRSContext2D } from '@napi-rs/canvas';
import { createLogger } from '../../core/logger';
import { formatDuration } from '../format';

const log = createLogger('render:tft');

export interface TftBoardUnit {
  name: string;
  cost: number;
  stars: number;
  iconUrl: string | null;
  items: Array<{ name: string; iconUrl: string | null }>;
}

export interface TftBoardTrait {
  name: string;
  iconUrl: string | null;
  numUnits: number;
  /** Riot's match style: 1 bronze, 2 silver, 3 gold, 4 prismatic. */
  style: number;
}

export interface TftBoardView {
  playerName: string;
  queueName: string;
  placement: number;
  level: number;
  /** Stage label, e.g. "5-3". */
  eliminatedAt: string | null;
  durationSeconds: number;
  lpChange: number | null;
  rankLabel: string | null;
  traits: TftBoardTrait[];
  units: TftBoardUnit[];
}

/*
 * Discord shows embed images at roughly 400–520 px wide, whatever their real
 * size. The canvas is kept narrow and every element large so the board stays
 * readable once scaled down — that matters more than fitting many units per row.
 */

const FONT = '"DejaVu Sans", "Segoe UI", Arial, sans-serif';
const WIDTH = 760;
const PADDING = 24;

const BG_TOP = '#171b24';
const BG_BOTTOM = '#0d1016';
const TEXT = '#f4f6fa';
const TEXT_MUTED = '#9aa3b5';

export function placementColor(placement: number): string {
  if (placement === 1) return '#ffcf40';
  if (placement === 2) return '#cfd8e3';
  if (placement === 3) return '#e09a5f';
  if (placement === 4) return '#2dc08d';
  return '#ed4245';
}

function costColor(cost: number): string {
  if (cost <= 1) return '#9aa4af';
  if (cost === 2) return '#1bc660';
  if (cost === 3) return '#1f8ee0';
  if (cost === 4) return '#c440da';
  if (cost === 5) return '#ffb93b';
  return '#ff5a7a';
}

const STAR_COLORS = ['#d08f55', '#dfe8f0', '#ffd34d', '#7ef9ff'];

type Fill = string | ReturnType<SKRSContext2D['createLinearGradient']>;

function traitFill(ctx: SKRSContext2D, style: number, x: number, y: number, size: number): Fill {
  if (style >= 4) {
    const gradient = ctx.createLinearGradient(x - size, y - size, x + size, y + size);
    gradient.addColorStop(0, '#7ef9ff');
    gradient.addColorStop(0.5, '#c58cff');
    gradient.addColorStop(1, '#ff8ee6');
    return gradient;
  }
  if (style === 3) return '#e3b448';
  if (style === 2) return '#a9bac7';
  return '#a2705a';
}

/* ----------------------------------------------------------------- images -- */

const IMAGE_CACHE_LIMIT = 600;
const imageCache = new Map<string, Promise<Image | null>>();

/** Icons are fetched once per process; a failed fetch is cached as null too. */
function fetchImage(url: string | null): Promise<Image | null> {
  if (!url) return Promise.resolve(null);
  const cached = imageCache.get(url);
  if (cached) return cached;

  const pending = axios
    .get<ArrayBuffer>(url, { responseType: 'arraybuffer', timeout: 8_000 })
    .then((response) => loadImage(Buffer.from(response.data)))
    .catch((error) => {
      log.debug('Icône TFT introuvable', { url, error: String(error) });
      return null;
    });

  if (imageCache.size >= IMAGE_CACHE_LIMIT) {
    const oldest = imageCache.keys().next().value;
    if (oldest !== undefined) imageCache.delete(oldest);
  }
  imageCache.set(url, pending);
  return pending;
}

/* ---------------------------------------------------------------- shapes -- */

function hexagonPath(ctx: SKRSContext2D, cx: number, cy: number, radius: number): void {
  ctx.beginPath();
  for (let i = 0; i < 6; i += 1) {
    const angle = (Math.PI / 3) * i + Math.PI / 6;
    const x = cx + radius * Math.cos(angle);
    const y = cy + radius * Math.sin(angle);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.closePath();
}

function starPath(ctx: SKRSContext2D, cx: number, cy: number, outer: number): void {
  const inner = outer * 0.48;
  ctx.beginPath();
  for (let i = 0; i < 10; i += 1) {
    const radius = i % 2 === 0 ? outer : inner;
    const angle = (Math.PI / 5) * i - Math.PI / 2;
    const x = cx + radius * Math.cos(angle);
    const y = cy + radius * Math.sin(angle);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.closePath();
}

function fitText(ctx: SKRSContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let truncated = text;
  while (truncated.length > 1 && ctx.measureText(`${truncated}…`).width > maxWidth) {
    truncated = truncated.slice(0, -1);
  }
  return `${truncated}…`;
}

/** Up to two initials, for icons we have no artwork for. */
function initials(name: string): string {
  const words = name.split(/\s+/).filter(Boolean);
  if (words.length >= 2) return `${words[0][0]}${words[1][0]}`.toUpperCase();
  return name.slice(0, 2).toUpperCase();
}

/* ---------------------------------------------------------------- layout -- */

const HEADER_HEIGHT = 128;

const PILL_HEIGHT = 44;
const PILL_GAP = 10;
const PILL_HEX = 17;
const MAX_TRAIT_ROWS = 2;

const CARD = 106;
const CARD_GAP = 13;
const STAR_ROW = 26;
const ITEM = 34;
const UNIT_ROW_HEIGHT = STAR_ROW + CARD + 6 + ITEM + 30 + 14;
const UNITS_PER_ROW = Math.floor((WIDTH - PADDING * 2 + CARD_GAP) / (CARD + CARD_GAP));
const MAX_UNIT_ROWS = 2;

interface PillLayout {
  trait: TftBoardTrait;
  icon: Image | null;
  label: string;
  x: number;
  y: number;
  width: number;
}

/** Renders the end-of-game board as a PNG suitable for a Discord embed image. */
export async function renderTftBoard(view: TftBoardView): Promise<Buffer> {
  const units = view.units.slice(0, UNITS_PER_ROW * MAX_UNIT_ROWS);

  // Kick every download off at once; drawing below awaits the cached promises.
  const [traitIcons, unitIcons, itemIcons] = await Promise.all([
    Promise.all(view.traits.map((trait) => fetchImage(trait.iconUrl))),
    Promise.all(units.map((unit) => fetchImage(unit.iconUrl))),
    Promise.all(units.map((unit) => Promise.all(unit.items.slice(0, 3).map((item) => fetchImage(item.iconUrl)))))
  ]);

  // Trait pills are laid out first: their wrapping decides the canvas height.
  const measure = createCanvas(1, 1).getContext('2d');
  measure.font = `bold 19px ${FONT}`;
  const pills = layoutPills(measure, view.traits, traitIcons, HEADER_HEIGHT);
  const lastPillRowTop = pills.length > 0 ? Math.max(...pills.map((pill) => pill.y)) : HEADER_HEIGHT;
  const traitsHeight = pills.length > 0 ? lastPillRowTop - HEADER_HEIGHT + PILL_HEIGHT + 18 : 0;

  const unitRows = Math.max(1, Math.ceil(units.length / UNITS_PER_ROW));
  const unitsTop = HEADER_HEIGHT + traitsHeight;
  const height = unitsTop + unitRows * UNIT_ROW_HEIGHT + PADDING - 14;

  const canvas = createCanvas(WIDTH, height);
  const ctx = canvas.getContext('2d');

  drawBackground(ctx, height, view.placement);
  drawHeader(ctx, view);
  for (const pill of pills) drawPill(ctx, pill);

  units.forEach((unit, index) => {
    const row = Math.floor(index / UNITS_PER_ROW);
    const column = index % UNITS_PER_ROW;
    const rowCount = Math.min(UNITS_PER_ROW, units.length - row * UNITS_PER_ROW);
    // Centre a partial last row instead of leaving it hanging on the left.
    const rowWidth = rowCount * CARD + (rowCount - 1) * CARD_GAP;
    const x = (WIDTH - rowWidth) / 2 + column * (CARD + CARD_GAP);
    drawUnit(ctx, unit, unitIcons[index], itemIcons[index], x, unitsTop + row * UNIT_ROW_HEIGHT);
  });

  if (units.length === 0) {
    ctx.fillStyle = TEXT_MUTED;
    ctx.font = `italic 22px ${FONT}`;
    ctx.fillText('Aucune unité sur le plateau', PADDING, unitsTop + 60);
  }

  return canvas.encode('png');
}

function layoutPills(
  ctx: SKRSContext2D,
  traits: TftBoardTrait[],
  icons: Array<Image | null>,
  top: number
): PillLayout[] {
  const pills: PillLayout[] = [];
  let x = PADDING;
  let row = 0;

  for (let index = 0; index < traits.length; index += 1) {
    const trait = traits[index];
    const label = `${trait.numUnits} ${trait.name}`;
    const width = Math.min(PILL_HEX * 2 + 22 + ctx.measureText(label).width, WIDTH - PADDING * 2);
    if (x + width > WIDTH - PADDING) {
      row += 1;
      x = PADDING;
    }
    if (row >= MAX_TRAIT_ROWS) break;
    pills.push({ trait, icon: icons[index], label, x, y: top + row * (PILL_HEIGHT + PILL_GAP), width });
    x += width + PILL_GAP;
  }
  return pills;
}

function drawBackground(ctx: SKRSContext2D, height: number, placement: number): void {
  const gradient = ctx.createLinearGradient(0, 0, 0, height);
  gradient.addColorStop(0, BG_TOP);
  gradient.addColorStop(1, BG_BOTTOM);
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, WIDTH, height);

  // Soft glow in the placement colour behind the header.
  const glow = ctx.createRadialGradient(0, 0, 10, 0, 0, 460);
  glow.addColorStop(0, `${placementColor(placement)}45`);
  glow.addColorStop(1, `${placementColor(placement)}00`);
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, WIDTH, height);

  ctx.fillStyle = placementColor(placement);
  ctx.fillRect(0, 0, 8, height);
}

function drawHeader(ctx: SKRSContext2D, view: TftBoardView): void {
  const color = placementColor(view.placement);

  // Placement badge.
  const badgeX = PADDING + 46;
  const badgeY = 60;
  hexagonPath(ctx, badgeX, badgeY, 48);
  ctx.fillStyle = '#0b0d12';
  ctx.fill();
  ctx.lineWidth = 5;
  ctx.strokeStyle = color;
  ctx.stroke();

  ctx.fillStyle = color;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `bold 42px ${FONT}`;
  ctx.fillText(`#${view.placement}`, badgeX, badgeY + 2);

  // LP swing on the right; measured first so the name never runs into it.
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'right';
  const right = WIDTH - PADDING;
  let reserved = 0;
  if (view.lpChange !== null) {
    const lp = view.lpChange;
    ctx.fillStyle = lp > 0 ? '#2dc08d' : lp < 0 ? '#ed4245' : TEXT_MUTED;
    ctx.font = `bold 38px ${FONT}`;
    const text = `${lp > 0 ? '+' : ''}${lp} LP`;
    reserved = ctx.measureText(text).width;
    ctx.fillText(text, right, view.rankLabel ? 56 : 72);
  }
  if (view.rankLabel) {
    ctx.fillStyle = TEXT_MUTED;
    ctx.font = `20px ${FONT}`;
    reserved = Math.max(reserved, ctx.measureText(view.rankLabel).width);
    ctx.fillText(view.rankLabel, right, view.lpChange !== null ? 90 : 72);
  }

  // Name + meta line.
  const textX = badgeX + 66;
  const textWidth = right - textX - (reserved > 0 ? reserved + 20 : 0);
  ctx.textAlign = 'left';
  ctx.fillStyle = TEXT;
  ctx.font = `bold 32px ${FONT}`;
  ctx.fillText(fitText(ctx, view.playerName, textWidth), textX, 56);

  const meta = [
    `Niv. ${view.level}`,
    view.eliminatedAt ? `Round ${view.eliminatedAt}` : null,
    formatDuration(view.durationSeconds)
  ].filter(Boolean);
  ctx.fillStyle = TEXT_MUTED;
  ctx.font = `21px ${FONT}`;
  ctx.fillText(fitText(ctx, meta.join('  ·  '), textWidth), textX, 90);

  // Separator.
  ctx.fillStyle = '#ffffff18';
  ctx.fillRect(PADDING, HEADER_HEIGHT - 14, WIDTH - PADDING * 2, 2);
}

function drawPill(ctx: SKRSContext2D, pill: PillLayout): void {
  const { trait, x, y, width } = pill;

  ctx.beginPath();
  ctx.roundRect(x, y, width, PILL_HEIGHT, PILL_HEIGHT / 2);
  ctx.fillStyle = '#ffffff12';
  ctx.fill();

  const cx = x + PILL_HEX + 6;
  const cy = y + PILL_HEIGHT / 2;
  hexagonPath(ctx, cx, cy, PILL_HEX);
  ctx.fillStyle = traitFill(ctx, trait.style, cx, cy, PILL_HEX);
  ctx.fill();

  if (pill.icon) {
    // Trait glyphs are white; draw them dark on the coloured hexagon.
    const size = PILL_HEX * 1.25;
    const glyph = createCanvas(Math.ceil(size), Math.ceil(size));
    const glyphCtx = glyph.getContext('2d');
    glyphCtx.drawImage(pill.icon, 0, 0, size, size);
    glyphCtx.globalCompositeOperation = 'source-in';
    glyphCtx.fillStyle = '#14161c';
    glyphCtx.fillRect(0, 0, size, size);
    ctx.drawImage(glyph, cx - size / 2, cy - size / 2, size, size);
  } else {
    ctx.fillStyle = '#14161c';
    ctx.font = `bold 13px ${FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(initials(trait.name), cx, cy + 1);
  }

  ctx.fillStyle = TEXT;
  ctx.font = `bold 19px ${FONT}`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(fitText(ctx, pill.label, width - PILL_HEX * 2 - 22), cx + PILL_HEX + 8, cy + 1);
  ctx.textBaseline = 'alphabetic';
}

function drawUnit(
  ctx: SKRSContext2D,
  unit: TftBoardUnit,
  icon: Image | null,
  itemIcons: Array<Image | null>,
  x: number,
  top: number
): void {
  const color = costColor(unit.cost);

  // Stars.
  const stars = Math.max(1, Math.min(4, unit.stars));
  const starSize = 11;
  const starsWidth = stars * starSize * 2 + (stars - 1) * 3;
  let starX = x + CARD / 2 - starsWidth / 2 + starSize;
  for (let i = 0; i < stars; i += 1) {
    starPath(ctx, starX, top + 12, starSize);
    ctx.fillStyle = STAR_COLORS[stars - 1];
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = '#000000aa';
    ctx.stroke();
    starX += starSize * 2 + 3;
  }

  // Portrait card.
  const cardY = top + STAR_ROW;
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(x, cardY, CARD, CARD, 14);
  ctx.clip();
  if (icon) {
    ctx.drawImage(icon, x, cardY, CARD, CARD);
  } else {
    ctx.fillStyle = '#262c3a';
    ctx.fillRect(x, cardY, CARD, CARD);
    ctx.fillStyle = TEXT_MUTED;
    ctx.font = `bold 36px ${FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(initials(unit.name), x + CARD / 2, cardY + CARD / 2);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
  }
  ctx.restore();

  ctx.beginPath();
  ctx.roundRect(x, cardY, CARD, CARD, 14);
  ctx.lineWidth = 5;
  ctx.strokeStyle = color;
  ctx.stroke();

  // Cost chip, top-right corner.
  ctx.beginPath();
  ctx.arc(x + CARD - 14, cardY + 14, 13, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.fill();
  ctx.fillStyle = '#0b0d12';
  ctx.font = `bold 16px ${FONT}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(String(unit.cost), x + CARD - 14, cardY + 15);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';

  // Items.
  const itemsTop = cardY + CARD + 6;
  const itemCount = Math.min(3, unit.items.length);
  const itemsWidth = itemCount * ITEM + Math.max(0, itemCount - 1) * 2;
  let itemX = x + CARD / 2 - itemsWidth / 2;
  for (let i = 0; i < itemCount; i += 1) {
    const itemIcon = itemIcons[i];
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(itemX, itemsTop, ITEM, ITEM, 6);
    ctx.clip();
    if (itemIcon) {
      ctx.drawImage(itemIcon, itemX, itemsTop, ITEM, ITEM);
    } else {
      ctx.fillStyle = '#323949';
      ctx.fillRect(itemX, itemsTop, ITEM, ITEM);
      ctx.fillStyle = TEXT;
      ctx.font = `bold 13px ${FONT}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(initials(unit.items[i].name), itemX + ITEM / 2, itemsTop + ITEM / 2 + 1);
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
    }
    ctx.restore();
    ctx.beginPath();
    ctx.roundRect(itemX, itemsTop, ITEM, ITEM, 6);
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = '#000000bb';
    ctx.stroke();
    itemX += ITEM + 2;
  }

  // Name.
  ctx.fillStyle = TEXT;
  ctx.font = `bold 19px ${FONT}`;
  ctx.textAlign = 'center';
  ctx.fillText(fitText(ctx, unit.name, CARD + 10), x + CARD / 2, itemsTop + ITEM + 25);
  ctx.textAlign = 'left';
}
