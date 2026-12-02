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

/* ---------------------------------------------------------------- palette -- */

const FONT = '"DejaVu Sans", "Segoe UI", Arial, sans-serif';
const WIDTH = 1000;
const PADDING = 28;

const BG_TOP = '#161a23';
const BG_BOTTOM = '#0d1016';
const TEXT = '#f2f4f8';
const TEXT_MUTED = '#8b93a5';

export function placementColor(placement: number): string {
  if (placement === 1) return '#ffcf40';
  if (placement === 2) return '#cfd8e3';
  if (placement === 3) return '#d8925a';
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

const STAR_COLORS = ['#cd8a4f', '#d7e1ea', '#ffd34d', '#7ef9ff'];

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
  if (style === 2) return '#9fb2c0';
  return '#9a6b55';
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

/* ---------------------------------------------------------------- layout -- */

const HEADER_HEIGHT = 112;
const TRAIT_RADIUS = 25;
const TRAIT_ROW_HEIGHT = 74;
const CARD = 92;
const CARD_GAP = 14;
const STAR_ROW = 22;
const ITEM = 28;
const UNIT_ROW_HEIGHT = STAR_ROW + CARD + 6 + ITEM + 26 + 12;
const MAX_TRAITS = Math.floor((WIDTH - PADDING * 2 + 18) / (TRAIT_RADIUS * 2 + 18));
const UNITS_PER_ROW = Math.floor((WIDTH - PADDING * 2 + CARD_GAP) / (CARD + CARD_GAP));

/** Renders the end-of-game board as a PNG suitable for a Discord embed image. */
export async function renderTftBoard(view: TftBoardView): Promise<Buffer> {
  const traits = view.traits.slice(0, MAX_TRAITS);
  const units = view.units.slice(0, UNITS_PER_ROW * 2);
  const unitRows = Math.max(1, Math.ceil(units.length / UNITS_PER_ROW));
  const height = HEADER_HEIGHT + (traits.length > 0 ? TRAIT_ROW_HEIGHT : 0) + unitRows * UNIT_ROW_HEIGHT + PADDING;

  // Kick every download off at once; drawing below awaits the cached promises.
  const [traitIcons, unitIcons, itemIcons] = await Promise.all([
    Promise.all(traits.map((trait) => fetchImage(trait.iconUrl))),
    Promise.all(units.map((unit) => fetchImage(unit.iconUrl))),
    Promise.all(units.map((unit) => Promise.all(unit.items.map((item) => fetchImage(item.iconUrl)))))
  ]);

  const canvas = createCanvas(WIDTH, height);
  const ctx = canvas.getContext('2d');

  drawBackground(ctx, height, view.placement);
  drawHeader(ctx, view);

  let y = HEADER_HEIGHT;
  if (traits.length > 0) {
    drawTraits(ctx, traits, traitIcons, y);
    y += TRAIT_ROW_HEIGHT;
  }

  units.forEach((unit, index) => {
    const row = Math.floor(index / UNITS_PER_ROW);
    const column = index % UNITS_PER_ROW;
    const x = PADDING + column * (CARD + CARD_GAP);
    drawUnit(ctx, unit, unitIcons[index], itemIcons[index], x, y + row * UNIT_ROW_HEIGHT);
  });

  if (units.length === 0) {
    ctx.fillStyle = TEXT_MUTED;
    ctx.font = `italic 20px ${FONT}`;
    ctx.fillText('Aucune unité sur le plateau', PADDING, y + 60);
  }

  return canvas.encode('png');
}

function drawBackground(ctx: SKRSContext2D, height: number, placement: number): void {
  const gradient = ctx.createLinearGradient(0, 0, 0, height);
  gradient.addColorStop(0, BG_TOP);
  gradient.addColorStop(1, BG_BOTTOM);
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, WIDTH, height);

  // Soft glow in the placement colour behind the header.
  const glow = ctx.createRadialGradient(0, 0, 10, 0, 0, 520);
  glow.addColorStop(0, `${placementColor(placement)}40`);
  glow.addColorStop(1, `${placementColor(placement)}00`);
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, WIDTH, height);

  ctx.fillStyle = placementColor(placement);
  ctx.fillRect(0, 0, 6, height);
}

function drawHeader(ctx: SKRSContext2D, view: TftBoardView): void {
  const color = placementColor(view.placement);

  // Placement badge.
  const badgeX = PADDING + 40;
  const badgeY = 58;
  hexagonPath(ctx, badgeX, badgeY, 42);
  ctx.fillStyle = '#0b0d12';
  ctx.fill();
  ctx.lineWidth = 4;
  ctx.strokeStyle = color;
  ctx.stroke();

  ctx.fillStyle = color;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `bold 36px ${FONT}`;
  ctx.fillText(`#${view.placement}`, badgeX, badgeY + 1);

  // Name + meta line.
  const textX = badgeX + 62;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = TEXT;
  ctx.font = `bold 30px ${FONT}`;
  ctx.fillText(fitText(ctx, view.playerName, 560), textX, 52);

  const meta = [
    view.queueName,
    `Niveau ${view.level}`,
    view.eliminatedAt ? `Round ${view.eliminatedAt}` : null,
    formatDuration(view.durationSeconds)
  ].filter(Boolean);
  ctx.fillStyle = TEXT_MUTED;
  ctx.font = `18px ${FONT}`;
  ctx.fillText(fitText(ctx, meta.join('  ·  '), 560), textX, 84);

  // LP swing on the right.
  ctx.textAlign = 'right';
  const right = WIDTH - PADDING;
  if (view.lpChange !== null) {
    const lp = view.lpChange;
    ctx.fillStyle = lp > 0 ? '#2dc08d' : lp < 0 ? '#ed4245' : TEXT_MUTED;
    ctx.font = `bold 34px ${FONT}`;
    ctx.fillText(`${lp > 0 ? '+' : ''}${lp} LP`, right, view.rankLabel ? 52 : 68);
  }
  if (view.rankLabel) {
    ctx.fillStyle = TEXT_MUTED;
    ctx.font = `18px ${FONT}`;
    ctx.fillText(view.rankLabel, right, view.lpChange !== null ? 84 : 68);
  }
  ctx.textAlign = 'left';

  // Separator.
  ctx.fillStyle = '#ffffff14';
  ctx.fillRect(PADDING, HEADER_HEIGHT - 8, WIDTH - PADDING * 2, 2);
}

function drawTraits(ctx: SKRSContext2D, traits: TftBoardTrait[], icons: Array<Image | null>, top: number): void {
  const cy = top + TRAIT_ROW_HEIGHT / 2 - 2;
  let x = PADDING + TRAIT_RADIUS;

  traits.forEach((trait, index) => {
    hexagonPath(ctx, x, cy, TRAIT_RADIUS);
    ctx.fillStyle = traitFill(ctx, trait.style, x, cy, TRAIT_RADIUS);
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = '#00000080';
    ctx.stroke();

    const icon = icons[index];
    if (icon) {
      // Trait glyphs are white; draw them dark on the coloured hexagon.
      const size = TRAIT_RADIUS * 1.15;
      const glyph = createCanvas(Math.ceil(size), Math.ceil(size));
      const glyphCtx = glyph.getContext('2d');
      glyphCtx.drawImage(icon, 0, 0, size, size);
      glyphCtx.globalCompositeOperation = 'source-in';
      glyphCtx.fillStyle = '#14161c';
      glyphCtx.fillRect(0, 0, size, size);
      ctx.drawImage(glyph, x - size / 2, cy - size / 2, size, size);
    }

    // Unit count bubble.
    ctx.beginPath();
    ctx.arc(x + TRAIT_RADIUS * 0.8, cy + TRAIT_RADIUS * 0.75, 11, 0, Math.PI * 2);
    ctx.fillStyle = '#0b0d12';
    ctx.fill();
    ctx.fillStyle = TEXT;
    ctx.font = `bold 13px ${FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(String(trait.numUnits), x + TRAIT_RADIUS * 0.8, cy + TRAIT_RADIUS * 0.75 + 1);

    x += TRAIT_RADIUS * 2 + 18;
  });
  ctx.textAlign = 'left';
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
  const starColor = STAR_COLORS[stars - 1];
  const starSize = 9;
  const starsWidth = stars * starSize * 2 + (stars - 1) * 2;
  let starX = x + CARD / 2 - starsWidth / 2 + starSize;
  for (let i = 0; i < stars; i += 1) {
    starPath(ctx, starX, top + 10, starSize);
    ctx.fillStyle = starColor;
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = '#00000099';
    ctx.stroke();
    starX += starSize * 2 + 2;
  }

  // Portrait card.
  const cardY = top + STAR_ROW;
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(x, cardY, CARD, CARD, 12);
  ctx.clip();
  if (icon) {
    ctx.drawImage(icon, x, cardY, CARD, CARD);
  } else {
    ctx.fillStyle = '#252a36';
    ctx.fillRect(x, cardY, CARD, CARD);
    ctx.fillStyle = TEXT_MUTED;
    ctx.font = `bold 34px ${FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(unit.name.charAt(0), x + CARD / 2, cardY + CARD / 2);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
  }
  // Darken the bottom so the cost chip stays readable on bright splash art.
  const shade = ctx.createLinearGradient(0, cardY + CARD * 0.55, 0, cardY + CARD);
  shade.addColorStop(0, '#00000000');
  shade.addColorStop(1, '#000000a0');
  ctx.fillStyle = shade;
  ctx.fillRect(x, cardY, CARD, CARD);
  ctx.restore();

  ctx.beginPath();
  ctx.roundRect(x, cardY, CARD, CARD, 12);
  ctx.lineWidth = 4;
  ctx.strokeStyle = color;
  ctx.stroke();

  // Cost chip.
  ctx.fillStyle = color;
  ctx.font = `bold 14px ${FONT}`;
  ctx.textAlign = 'right';
  ctx.fillText(`${unit.cost}●`, x + CARD - 8, cardY + CARD - 8);
  ctx.textAlign = 'left';

  // Items.
  const itemsTop = cardY + CARD + 6;
  const itemCount = Math.min(3, unit.items.length);
  const itemsWidth = itemCount * ITEM + Math.max(0, itemCount - 1) * 3;
  let itemX = x + CARD / 2 - itemsWidth / 2;
  for (let i = 0; i < itemCount; i += 1) {
    const itemIcon = itemIcons[i];
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(itemX, itemsTop, ITEM, ITEM, 5);
    ctx.clip();
    if (itemIcon) {
      ctx.drawImage(itemIcon, itemX, itemsTop, ITEM, ITEM);
    } else {
      ctx.fillStyle = '#2b3140';
      ctx.fillRect(itemX, itemsTop, ITEM, ITEM);
    }
    ctx.restore();
    ctx.beginPath();
    ctx.roundRect(itemX, itemsTop, ITEM, ITEM, 5);
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = '#000000aa';
    ctx.stroke();
    itemX += ITEM + 3;
  }

  // Name.
  ctx.fillStyle = TEXT;
  ctx.font = `600 15px ${FONT}`;
  ctx.textAlign = 'center';
  ctx.fillText(fitText(ctx, unit.name, CARD + 8), x + CARD / 2, itemsTop + ITEM + 20);
  ctx.textAlign = 'left';
}
