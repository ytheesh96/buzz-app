// Where the Machines map puts its cards and how it draws the lines between
// them. This computer sits in the middle column; the other machines, then the
// Add machine card, fill the left and right columns row by row. Each line
// leaves the side of This computer, runs out to a vertical lane halfway
// between the columns, and enters the side of its card, with rounded corners.

export const CARD_WIDTH = 216;
export const CARD_HEIGHT = 156;
const COLUMN_GAP = 144;
const ROW_GAP = 48;
const PADDING = 32;
/** Between lines where they leave This computer. */
const LINE_GAP = 36;
/** A map wider than its area shrinks to fit, down to this scale; below it the
 * page shows a plain list instead, before small text gets hard to read. */
const MAP_MIN_SCALE = 0.9;
/** The details panel, when it sits beside the map. */
export const DETAILS_WIDTH = 304;

export type Point = readonly [number, number];

export type MapNode = Readonly<{
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
}>;

export type MapEdge = Readonly<{
  id: string;
  points: readonly Point[];
  /** Where the edge's label pill goes. */
  label: Point;
}>;

export type MapLayout = Readonly<{
  width: number;
  height: number;
  center: MapNode;
  nodes: readonly MapNode[];
  edges: readonly MapEdge[];
}>;

/** Lays out This computer (`centerId`) and the other node ids, in order. */
export function layoutMap(centerId: string, ids: readonly string[]): MapLayout {
  const rows = Math.ceil(ids.length / 2);
  const sideHeight = rows
    ? rows * CARD_HEIGHT + (rows - 1) * ROW_GAP
    : CARD_HEIGHT;
  const columnX = (column: number) =>
    PADDING + column * (CARD_WIDTH + COLUMN_GAP);
  const center: MapNode = {
    id: centerId,
    x: columnX(1),
    y: PADDING + (sideHeight - CARD_HEIGHT) / 2,
    width: CARD_WIDTH,
    height: CARD_HEIGHT,
  };
  // With one card it goes on the right, beside This computer.
  const nodes = ids.map((id, index): MapNode => {
    const side = ids.length === 1 ? 1 : index % 2;
    return {
      id,
      x: columnX(side === 0 ? 0 : 2),
      y: PADDING + Math.floor(index / 2) * (CARD_HEIGHT + ROW_GAP),
      width: CARD_WIDTH,
      height: CARD_HEIGHT,
    };
  });
  const edges: MapEdge[] = [];
  for (const left of [true, false]) {
    const side = nodes.filter((node) => node.x < center.x === left);
    // Spread where the lines leave This computer, so they stay apart. A card
    // level with This computer gets a straight line, and the others move over.
    const middle = center.y + center.height / 2;
    const reach = center.height / 2 - 20;
    const gap = Math.min(LINE_GAP, (2 * reach) / Math.max(1, side.length - 1));
    const starts = side.map(
      (_, index) => middle + (index - (side.length - 1) / 2) * gap,
    );
    const ends = side.map((node) => node.y + node.height / 2);
    const level = ends.findIndex((y) => Math.abs(y - middle) < LINE_GAP);
    const shift =
      level < 0 ? 0 : (ends[level] as number) - (starts[level] as number);
    side.forEach((node, index) => {
      const startY =
        middle + clamp((starts[index] as number) + shift - middle, reach);
      const startX = left ? center.x : center.x + center.width;
      const endX = left ? node.x + node.width : node.x;
      const endY = ends[index] as number;
      // The farther a card is up or down, the nearer to This computer its
      // line turns, so the lines never cross.
      const far = Math.abs(index - (level < 0 ? (side.length - 1) / 2 : level));
      const lane = clamp((far - side.length / 4) * 20, 24);
      const laneX = (startX + endX) / 2 + (left ? lane : -lane);
      const points: Point[] =
        Math.abs(startY - endY) < 1
          ? [
              [startX, endY],
              [endX, endY],
            ]
          : [
              [startX, startY],
              [laneX, startY],
              [laneX, endY],
              [endX, endY],
            ];
      const label: Point =
        points.length === 2 ? [laneX, endY] : [laneX, (startY + endY) / 2];
      edges.push({ id: node.id, points, label });
    });
  }
  return {
    width: columnX(2) + CARD_WIDTH + PADDING,
    height: sideHeight + 2 * PADDING,
    center,
    nodes,
    edges,
  };
}

/**
 * What a page `pageWidth` wide has room for. Work this out from the whole page,
 * never from what is left beside the details: if showing the details could
 * change the answer to one that hides them, the page would flip between the
 * two for as long as it is open.
 */
export function fitMap(
  pageWidth: number,
  mapWidth: number,
  detailsOpen: boolean,
) {
  const least = mapWidth * MAP_MIN_SCALE;
  /** The map and the details side by side; if not, details replace the map. */
  const beside = pageWidth - DETAILS_WIDTH >= least;
  const room = beside && detailsOpen ? pageWidth - DETAILS_WIDTH : pageWidth;
  return {
    /** Too narrow even for the map alone: a plain list instead. */
    list: pageWidth < least,
    beside,
    scale: Math.min(1, room / mapWidth),
  };
}

function clamp(value: number, limit: number) {
  return Math.max(-limit, Math.min(limit, value));
}

/** An SVG path through orthogonal `points` with rounded corners. */
export function roundedPath(points: readonly Point[], radius = 12): string {
  const [first, ...rest] = points;
  if (!first) return "";
  let d = `M${first[0]},${first[1]}`;
  for (let i = 1; i < points.length - 1; i++) {
    const [px, py] = points[i - 1] as Point;
    const [x, y] = points[i] as Point;
    const [nx, ny] = points[i + 1] as Point;
    const r = Math.min(
      radius,
      Math.hypot(x - px, y - py) / 2,
      Math.hypot(nx - x, ny - y) / 2,
    );
    d += ` L${x - Math.sign(x - px) * r},${y - Math.sign(y - py) * r}`;
    d += ` Q${x},${y} ${x + Math.sign(nx - x) * r},${y + Math.sign(ny - y) * r}`;
  }
  const last = rest[rest.length - 1] ?? first;
  return `${d} L${last[0]},${last[1]}`;
}
