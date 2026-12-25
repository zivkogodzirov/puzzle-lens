/**
 * The plain picture of a photo file. iPhone photos (and those of newer Android phones) carry a second, small picture,
 * the gain map: a screen that can shine brighter than white uses it to light up the bright parts. createImageBitmap in
 * some browsers applies it too, and then cuts off everything above white: a cream table comes out pure white, and
 * its pieces are lost (measured in WebKit on a Mac: 61 % of a photo pure white, against 0.1 % in the plain picture).
 * No option of createImageBitmap turns that off, so the file is changed before it is opened: what announces the gain map
 * is blotted out in the first few KB, byte for byte, so that nothing in the file moves. The picture itself, its colour
 * profile and which way up it is stay as they are. A file that isn't understood comes back as it was.
 */
import { JPEG_HEADER_BYTES, parseJpegHeader } from '../device/jpeg';

export interface PhotoSize {
  width: number;
  height: number;
}

/** A HEIC says what is in it at its start (4 to 5 KB on an iPhone); read this much at first, and at most HEIC_HEAD_MAX. */
const HEIC_HEAD = 64 * 1024;
const HEIC_HEAD_MAX = 4 * 1024 * 1024;

/** The kinds of auxiliary picture that are gain maps: Apple's own name, and the standard's. */
const GAIN_MAP_KINDS = ['urn:com:apple:photo:2020:aux:hdrgainmap', 'urn:iso:std:iso:ts:21496:'];

/** Written over what must not be found: kinds that no decoder knows, and the standard's name for "nothing here". */
const UNKNOWN_KIND = 'urn:x-none:';
const UNKNOWN_ITEM = 'none';
const FREE_BOX = 'free';

const ascii = (b: Uint8Array, from: number, to: number): string => {
  let s = '';
  for (let i = from; i < to && i < b.length; i++) s += String.fromCharCode(b[i]!);
  return s;
};

/** Whole number of `n` bytes, the highest first (0 beyond the end). */
const num = (b: Uint8Array, at: number, n: number): number => {
  let v = 0;
  for (let i = 0; i < n; i++) v = v * 256 + (b[at + i] ?? 0);
  return v;
};

const write = (b: Uint8Array, at: number, text: string): void => {
  for (let i = 0; i < text.length; i++) b[at + i] = text.charCodeAt(i);
};

// ——— HEIC (and AVIF): boxes in boxes, each with its length and a name of 4 letters ———

interface Box {
  type: string;
  /** Where its length stands, where its content starts, and where it ends. */
  start: number;
  data: number;
  end: number;
}

/** The boxes that lie between two places; null when they don't add up. A last box may run past `to` only when `cut` is set. */
function boxesIn(b: Uint8Array, from: number, to: number, cut = false): Box[] | null {
  const out: Box[] = [];
  let at = from;
  while (at < to) {
    if (at + 8 > to) return cut ? out : null;
    let size = num(b, at, 4);
    let data = at + 8;
    if (size === 1) {
      size = num(b, at + 8, 8);
      data = at + 16;
    } else if (size === 0) size = Math.max(to - at, 8);
    const end = at + size;
    if (end < data || (end > to && !cut)) return null;
    out.push({ type: ascii(b, at + 4, at + 8), start: at, data, end });
    at = end;
  }
  return out;
}

/** The file's list of contents: the boxes `ftyp` and `meta`; null when this is no such file or `meta` isn't among these bytes. */
function heicHead(b: Uint8Array): { ftyp: Box; meta: Box } | null {
  if (b.length < 16 || ascii(b, 4, 8) !== 'ftyp') return null;
  const top = boxesIn(b, 0, b.length, true);
  const ftyp = top?.[0];
  const meta = top?.find((x) => x.type === 'meta');
  return ftyp && meta ? { ftyp, meta } : null;
}

interface HeicMap {
  /** The number of the picture that is shown. */
  primary: number;
  /** Every item: its number, its kind and where that kind is written. */
  items: Array<{ id: number; type: string; typeAt: number }>;
  /** Properties in the file's order, and which of them belong to an item (counted from 1). */
  props: Box[];
  propsOf: Map<number, number[]>;
  groups: Box[];
}

function readHeic(b: Uint8Array, meta: Box): HeicMap | null {
  if (meta.end > b.length) return null;
  const inMeta = boxesIn(b, meta.data + 4, meta.end);
  const box = (t: string): Box | undefined => inMeta?.find((x) => x.type === t);
  const [pitm, iinf, iprp, grpl] = [box('pitm'), box('iinf'), box('iprp'), box('grpl')];
  if (!pitm || !iinf || !iprp) return null;
  const primary = num(b, pitm.data + 4, b[pitm.data] === 0 ? 2 : 4);
  const items: HeicMap['items'] = [];
  for (const e of boxesIn(b, iinf.data + (b[iinf.data] === 0 ? 6 : 8), iinf.end) ?? []) {
    const version = b[e.data]!;
    if (e.type !== 'infe' || version < 2) continue;
    const idBytes = version === 2 ? 2 : 4;
    const typeAt = e.data + 4 + idBytes + 2;
    if (typeAt + 4 <= e.end) items.push({ id: num(b, e.data + 4, idBytes), type: ascii(b, typeAt, typeAt + 4), typeAt });
  }
  const parts = boxesIn(b, iprp.data, iprp.end) ?? [];
  const ipco = parts.find((x) => x.type === 'ipco');
  const props = ipco ? boxesIn(b, ipco.data, ipco.end) : null;
  if (!props) return null;
  const propsOf: HeicMap['propsOf'] = new Map();
  for (const ipma of parts.filter((x) => x.type === 'ipma')) {
    const idBytes = b[ipma.data] === 0 ? 2 : 4;
    const wide = (b[ipma.data + 3]! & 1) === 1;
    let at = ipma.data + 8;
    for (let k = num(b, ipma.data + 4, 4); k > 0 && at < ipma.end; k--) {
      const id = num(b, at, idBytes);
      const n = b[at + idBytes] ?? 0;
      at += idBytes + 1;
      const list = propsOf.get(id) ?? [];
      for (let i = 0; i < n; i++, at += wide ? 2 : 1) list.push(wide ? num(b, at, 2) & 0x7fff : (b[at] ?? 0) & 0x7f);
      propsOf.set(id, list);
    }
  }
  return { primary, items, props, propsOf, groups: grpl ? (boxesIn(b, grpl.data, grpl.end) ?? []) : [] };
}

/** Size of a HEIC's picture as displayed (after its turn), from its first bytes; null if unknown. */
export function heicSize(b: Uint8Array): PhotoSize | null {
  const head = heicHead(b);
  const map = head && readHeic(b, head.meta);
  if (!map) return null;
  let size: PhotoSize | null = null;
  let turned = false;
  for (const i of map.propsOf.get(map.primary) ?? []) {
    const p = map.props[i - 1];
    if (p?.type === 'ispe') size = { width: num(b, p.data + 4, 4), height: num(b, p.data + 8, 4) };
    else if (p?.type === 'irot') turned = (b[p.data]! & 1) === 1;
    else if (p?.type === 'clap') return null; // shows only a part of itself: no iPhone photo has this
  }
  if (!size || !size.width || !size.height) return null;
  return turned ? { width: size.height, height: size.width } : size;
}

/**
 * The first bytes of a HEIC without its gain map, or null when there is none (or the file isn't understood). Apple's
 * decoder finds it in two ways: as an auxiliary picture of a certain kind, and as the item `tmap` (picture and gain map
 * put together, ISO 21496-1), which a group offers in place of the plain picture. Both get names that mean nothing to it.
 */
export function plainHeicHead(bytes: Uint8Array): Uint8Array<ArrayBuffer> | null {
  const head = heicHead(bytes);
  const map = head && readHeic(bytes, head.meta);
  if (!head || !map) return null;
  const b = bytes.slice(0, head.meta.end);
  let changed = false;
  for (const p of map.props) {
    if (p.type !== 'auxC') continue;
    const kind = ascii(b, p.data + 4, p.end).split('\0')[0]!;
    if (!GAIN_MAP_KINDS.some((k) => kind.startsWith(k))) continue;
    // Still an auxiliary picture, so it is never taken for a photo of its own, but of a kind that nobody knows.
    write(b, p.data + 4, UNKNOWN_KIND.padEnd(kind.length, 'x'));
    changed = true;
  }
  const tmaps = map.items.filter((i) => i.type === 'tmap' && i.id !== map.primary);
  for (const i of tmaps) {
    write(b, i.typeAt, UNKNOWN_ITEM);
    changed = true;
  }
  if (tmaps.length) {
    for (const g of map.groups) {
      const ids = Array.from({ length: Math.min(num(b, g.data + 8, 4), (g.end - g.data - 12) / 4) }, (_, k) => num(b, g.data + 12 + 4 * k, 4));
      if (g.type === 'altr' && ids.some((id) => tmaps.some((t) => t.id === id))) write(b, g.start + 4, FREE_BOX);
    }
    // The list of what a reader may find in the file: its own first name once more in place of `tmap`.
    for (let at = head.ftyp.data + 8; at + 4 <= head.ftyp.end; at += 4)
      if (ascii(b, at, at + 4) === 'tmap') b.copyWithin(at, head.ftyp.data, head.ftyp.data + 4);
  }
  return changed ? b : null;
}

// ——— JPEG: segments, then the picture; further pictures (gain map, depth, preview) stand after its end ———

const MPF = 'MPF\0';
const ISO_GAIN_MAP = 'urn:iso:std:iso:ts:21496:';
const XMP = 'http://ns.adobe.com/xap/1.0/\0';
const XMP_GAIN_MAP = /ns\.adobe\.com\/hdr-gain-map|ns\.apple\.com\/HDRGainMap|aux:hdrgainmap/;

/** Where the first picture ends, from the list of pictures (MPF, CIPA DC-007): its own length; null if it isn't told. */
function firstPictureEnd(b: Uint8Array, start: number, end: number): number | null {
  const tiff = start + 4;
  const little = b[tiff] === 0x49;
  const int = (at: number, n: number): number => {
    if (at < tiff || at + n > end) return 0;
    let v = 0;
    for (let i = 0; i < n; i++) v = v * 256 + b[little ? at + n - 1 - i : at + i]!;
    return v;
  };
  if (int(tiff + 2, 2) !== 42) return null;
  const dir = tiff + int(tiff + 4, 4);
  for (let i = int(dir, 2) - 1; i >= 0; i--) {
    const e = dir + 2 + 12 * i;
    // Tag B002: 16 bytes a picture (what it is, its length, where it starts), the first picture first.
    if (int(e, 2) === 0xb002 && int(e + 4, 4) >= 32) return int(tiff + int(e + 8, 4) + 4, 4) || null;
  }
  return null;
}

/**
 * The first bytes of a JPEG with the segments blotted out that announce a gain map or further pictures, and where the
 * first picture says that it ends (null if it doesn't say); null when there is nothing to blot out.
 */
export function plainJpegHead(bytes: Uint8Array): { head: Uint8Array<ArrayBuffer>; end: number | null } | null {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  const found: Array<[from: number, to: number]> = [];
  let end: number | null = null;
  let at = 2;
  while (at + 4 <= bytes.length && bytes[at] === 0xff) {
    const marker = bytes[at + 1]!;
    if (marker === 0xff) {
      at++; // fill byte
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) break; // the picture itself
    const next = at + 2 + num(bytes, at + 2, 2);
    if (next < at + 4 || next > bytes.length) break;
    const from = at + 4;
    const is = (name: string): boolean => ascii(bytes, from, Math.min(next, from + name.length)) === name;
    if (marker === 0xe2 && is(MPF)) {
      end ??= firstPictureEnd(bytes, from, next);
      found.push([from, next]);
    } else if (marker === 0xe2 && is(ISO_GAIN_MAP)) found.push([from, next]);
    else if (marker === 0xe1 && is(XMP) && XMP_GAIN_MAP.test(ascii(bytes, from, next))) found.push([from, next]);
    at = next;
  }
  if (!found.length) return null;
  const head = bytes.slice(0, found[found.length - 1]![1]);
  for (const [from, to] of found) head.fill(0, from, to);
  return { head, end };
}

// ——— Files ———

const read = async (photo: Blob, from: number, to: number): Promise<Uint8Array> => new Uint8Array(await photo.slice(from, to).arrayBuffer());

/** Enough of a photo's start to know what is in it. */
async function readHead(photo: Blob): Promise<Uint8Array> {
  let b = await read(photo, 0, HEIC_HEAD);
  if (b[0] === 0xff && b[1] === 0xd8) return photo.size > b.length ? read(photo, 0, JPEG_HEADER_BYTES) : b;
  const meta = heicHead(b)?.meta;
  if (meta && meta.end > b.length && meta.end <= Math.min(photo.size, HEIC_HEAD_MAX)) b = await read(photo, 0, meta.end);
  return b;
}

/** Size of a photo as displayed (its turn applied), read from its first bytes; null if unknown. */
export async function photoSize(photo: Blob): Promise<PhotoSize | null> {
  try {
    const b = await readHead(photo);
    const jpeg = parseJpegHeader(b);
    return jpeg ? { width: jpeg.displayWidth, height: jpeg.displayHeight } : heicSize(b);
  } catch {
    return null;
  }
}

/**
 * The same photo without its gain map, for createImageBitmap: the changed first bytes, then the rest of the file as it
 * is (only pointed to, not copied). A photo without one comes back as the same Blob. Never throws.
 */
export async function plainPhoto(photo: Blob): Promise<Blob> {
  try {
    const b = await readHead(photo);
    const jpeg = plainJpegHead(b);
    if (jpeg) {
      let { end } = jpeg;
      // Cut off after the first picture, if one ends and the next starts just there.
      const seam = end !== null && end > jpeg.head.length ? await read(photo, end - 2, end + 2) : null;
      if (!seam || num(seam, 0, 4) !== 0xffd9ffd8) end = photo.size;
      return new Blob([jpeg.head, photo.slice(jpeg.head.length, end!)], { type: photo.type });
    }
    const heic = plainHeicHead(b);
    return heic ? new Blob([heic, photo.slice(heic.length)], { type: photo.type }) : photo;
  } catch {
    return photo;
  }
}
