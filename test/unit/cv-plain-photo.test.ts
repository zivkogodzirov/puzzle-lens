import { describe, expect, it } from 'vitest';
import { createCanvas } from '@napi-rs/canvas';
import { heicSize, photoSize, plainHeicHead, plainJpegHead, plainPhoto } from '../../src/cv/plainPhoto';
import { drawnHeic } from '../helpers/drawnHeic';
import { hdrJpeg, segment } from '../helpers/hdrJpeg';

const text = (s: string): number[] => [...s].map((c) => c.charCodeAt(0));
const u16 = (v: number): number[] => [(v >> 8) & 255, v & 255];
const u32 = (v: number): number[] => [...u16(Math.floor(v / 65536)), ...u16(v & 0xffff)];
const fileOf = (b: Uint8Array, type = ''): Blob => new Blob([Uint8Array.from(b)], { type });
const bytesOf = async (b: Blob): Promise<Uint8Array> => new Uint8Array(await b.arrayBuffer());
const has = (b: Uint8Array, s: string): boolean => Buffer.from(b).includes(s, 0, 'latin1');

// ——— JPEG ———

function jpeg(w: number, h: number, colour: string): Uint8Array {
  const canvas = createCanvas(w, h);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = colour;
  ctx.fillRect(0, 0, w, h);
  return new Uint8Array(canvas.toBuffer('image/jpeg', 90));
}

const PLAIN = jpeg(40, 24, 'rgb(200, 190, 170)');
const MAP = jpeg(20, 12, '#fff');

/** The same JPEG with more segments right after its start. */
const withSegments = (b: Uint8Array, ...segs: number[][]): Uint8Array => Uint8Array.from([...b.subarray(0, 2), ...segs.flat(), ...b.subarray(2)]);
const xmp = (inside: string): number[] => segment(0xe1, text(`http://ns.adobe.com/xap/1.0/\0<x:xmpmeta>${inside}</x:xmpmeta>`));
/** EXIF with nothing but "turned by a quarter" (orientation 6). */
const TURNED = segment(0xe1, [...text('Exif\0\0MM'), ...u16(42), ...u32(8), ...u16(1), ...u16(0x0112), ...u16(3), ...u32(1), ...u16(6), ...u16(0), ...u32(0)]);

describe('a JPEG without its gain map', () => {
  const hdr = hdrJpeg(PLAIN, MAP);
  const photo = fileOf(hdr, 'image/jpeg');

  it('ends after its first picture, and nothing announces a second one', async () => {
    const plain = await plainPhoto(photo);
    const b = await bytesOf(plain);
    expect(plain.type).toBe('image/jpeg');
    expect(hdr.length - b.length).toBeGreaterThan(MAP.length);
    expect([...b.subarray(-2)]).toEqual([0xff, 0xd9]);
    expect(has(hdr, 'MPF\0') && has(hdr, 'urn:iso:std:iso:ts:21496')).toBe(true);
    expect(has(b, 'MPF\0') || has(b, 'urn:iso:std:iso:ts:21496')).toBe(false);
    // The picture itself, from its first own segment on, is byte for byte what it was.
    expect(Buffer.from(b.subarray(b.length - PLAIN.length + 2)).equals(Buffer.from(PLAIN.subarray(2)))).toBe(true);
    expect(await photoSize(plain)).toEqual({ width: 40, height: 24 });
  });

  it('keeps its colour profile, its turn and its other notes', async () => {
    const icc = segment(0xe2, text('ICC_PROFILE\0\x01\x01a profile'));
    const note = xmp('<dc:title>Table</dc:title>');
    const b = await bytesOf(await plainPhoto(fileOf(withSegments(hdr, TURNED, icc, note))));
    for (const seg of [TURNED, icc, note]) expect(Buffer.from(b).includes(Buffer.from(seg))).toBe(true);
    expect(has(b, 'MPF\0')).toBe(false);
    expect(await photoSize(fileOf(b))).toEqual({ width: 24, height: 40 });
  });

  it('loses the note of an Android photo that tells of a gain map', async () => {
    const note = xmp('<rdf:Description xmlns:hdrgm="http://ns.adobe.com/hdr-gain-map/1.0/" hdrgm:Version="1.0"/>');
    const file = withSegments(PLAIN, note);
    const b = await bytesOf(await plainPhoto(fileOf(file)));
    expect(b.length).toBe(file.length);
    expect(has(b, 'hdr-gain-map')).toBe(false);
    expect(has(b, 'ICC_PROFILE')).toBe(has(file, 'ICC_PROFILE'));
  });

  it('is not cut where its list of pictures is wrong', async () => {
    const wrong = Uint8Array.from(hdr);
    // The first picture's length in the list, 6 bytes too long.
    const at = Buffer.from(wrong).indexOf(Buffer.from([0, 3, 0, 0])) + 4;
    wrong[at + 3]! += 6;
    const b = await bytesOf(await plainPhoto(fileOf(wrong)));
    expect(b.length).toBe(wrong.length);
    expect(has(b, 'MPF\0')).toBe(false);
  });

  it('is the very same Blob when it has none', async () => {
    const own = fileOf(withSegments(PLAIN, TURNED, xmp('<dc:title>Table</dc:title>')));
    expect(await plainPhoto(own)).toBe(own);
  });
});

// ——— HEIC ———

const box = (type: string, ...content: number[][]): number[] => [...u32(8 + content.flat().length), ...text(type), ...content.flat()];
const full = (type: string, version: number, flags: number, ...content: number[][]): number[] => box(type, [version, 0, 0, flags], ...content);
const APPLE = 'urn:com:apple:photo:2020:aux:hdrgainmap\0';

interface HeicOptions {
  /** Stored size, quarter turns, and what is in it besides the picture. */
  size?: [number, number];
  turns?: number;
  clap?: boolean;
  tmap?: boolean;
  aux?: string;
  /** Bytes put between `ftyp` and `meta`, and into `meta` itself. */
  before?: number;
  padding?: number;
  /** Item numbers of 4 bytes, property numbers of 2. */
  wide?: boolean;
}

/** The bones of a HEIC as an iPhone writes it: item 1 is the picture, 2 its gain map, 3 both put together. The picture data is made up. */
function heic(o: HeicOptions = {}): Uint8Array {
  const [w, h] = o.size ?? [5712, 3213];
  const id = (n: number): number[] => (o.wide ? u32(n) : u16(n));
  const infe = (n: number, type: string, hidden = 0): number[] => full('infe', o.wide ? 3 : 2, hidden, id(n), u16(0), text(`${type}\0`));
  const items = [infe(1, 'hvc1'), infe(2, 'hvc1', 1), ...(o.tmap === false ? [] : [infe(3, 'tmap')])];
  const props = [
    full('ispe', 0, 0, u32(w), u32(h)),
    box('irot', [o.turns ?? 0]),
    full('ispe', 0, 0, u32(w >> 1), u32(h >> 1)),
    full('auxC', 0, 0, text(o.aux ?? APPLE)),
    box('clap', u32(100), u32(1), u32(100), u32(1), u32(0), u32(1), u32(0), u32(1)),
  ];
  const of = (n: number, list: number[]): number[] => [...id(n), list.length, ...list.flatMap((p) => (o.wide ? u16(0x8000 | p) : [0x80 | p]))];
  const meta = full(
    'meta',
    0,
    0,
    full('hdlr', 0, 0, u32(0), text('pict'), u32(0), u32(0), u32(0), [0]),
    ...(o.padding ? [box('free', Array<number>(o.padding).fill(0))] : []),
    full('pitm', o.wide ? 1 : 0, 0, id(1)),
    full('iinf', 0, 0, u16(items.length), ...items),
    full('iref', o.wide ? 1 : 0, 0, box('auxl', id(2), u16(1), id(1)), box('dimg', id(3), u16(2), id(1), id(2))),
    box('iprp', box('ipco', ...props), full('ipma', o.wide ? 1 : 0, o.wide ? 1 : 0, u32(2), of(1, o.clap ? [1, 5, 2] : [1, 2]), of(2, [3, 4, 2]))),
    ...(o.tmap === false ? [] : [box('grpl', full('altr', 0, 0, u32(9), u32(2), u32(3), u32(1)))]),
  );
  const brands = o.tmap === false ? 'mif1heic' : 'mif1tmapheic';
  return Uint8Array.from([
    ...box('ftyp', text('heic'), u32(0), text(brands)),
    ...(o.before ? box('free', Array<number>(o.before).fill(0)) : []),
    ...meta,
    ...box('mdat', text('picture tmap altr '), text(APPLE)),
  ]);
}

/** Where two files of the same length differ, as text: what stands there after it. */
const changes = (a: Uint8Array, b: Uint8Array): string[] => {
  const out: string[] = [];
  for (let i = 0, last = -9; i < a.length; i++) {
    if (a[i] === b[i]) continue;
    if (i - last > 4) out.push('');
    out[out.length - 1] += String.fromCharCode(b[i]!);
    last = i;
  }
  return out;
};

describe('a HEIC without its gain map', () => {
  it('has neither of the two ways to it, and nothing in the file has moved', async () => {
    for (const wide of [false, true]) {
      const file = heic({ wide });
      const plain = await plainPhoto(fileOf(file, 'image/heic'));
      const b = await bytesOf(plain);
      expect(plain.type).toBe('image/heic');
      expect(b.length).toBe(file.length);
      const picture = Buffer.from(file).indexOf('mdat') - 4;
      const [head, was] = [b.subarray(0, picture), file.subarray(0, picture)];
      expect(has(was, 'tmap') && has(was, 'altr') && has(was, APPLE)).toBe(true);
      expect(has(head, 'tmap') || has(head, 'altr') || has(head, APPLE)).toBe(false);
      expect(has(head, 'mif1heicheic')).toBe(true);
      expect(changes(was, head)).toHaveLength(4);
      // The picture's own bytes, where the same words stand by chance, are left alone.
      expect(Buffer.from(b.subarray(picture)).equals(Buffer.from(file.subarray(picture)))).toBe(true);
      expect(heicSize(b)).toEqual({ width: 5712, height: 3213 });
      expect(await plainPhoto(plain)).toBe(plain);
    }
  });

  it('works for each of the two ways alone, also in files of Apple’s own encoder', async () => {
    expect(has(plainHeicHead(heic({ tmap: false }))!, APPLE)).toBe(false);
    const onlyIso = plainHeicHead(heic({ aux: 'urn:mpeg:hevc:2015:auxid:2\0' }))!;
    expect(has(onlyIso, 'tmap')).toBe(false);
    expect(has(onlyIso, 'urn:mpeg:hevc:2015:auxid:2')).toBe(true); // a depth map is no gain map
    for (const file of [drawnHeic.iso(), drawnHeic.apple()]) {
      const b = plainHeicHead(file)!;
      expect(has(b, 'tmap') || has(b, 'hdrgainmap')).toBe(false);
      expect(heicSize(b)).toEqual({ width: 640, height: 448 });
    }
  });

  it('is found behind a long list of contents, too', async () => {
    const file = heic({ padding: 90_000 });
    const b = await bytesOf(await plainPhoto(fileOf(file)));
    expect(b.length).toBe(file.length);
    expect(has(b.subarray(0, Buffer.from(b).indexOf('mdat')), 'tmap')).toBe(false);
    expect(await photoSize(fileOf(file))).toEqual({ width: 5712, height: 3213 });
    expect(heicSize(heic({ before: 500 }))).toEqual({ width: 5712, height: 3213 });
  });

  it('is the very same Blob when it has none', async () => {
    const own = fileOf(heic({ tmap: false, aux: 'urn:mpeg:hevc:2015:auxid:2\0' }));
    expect(await plainPhoto(own)).toBe(own);
  });
});

describe('the size of a HEIC', () => {
  it('is the one displayed: a quarter turn swaps width and height', async () => {
    expect(await photoSize(fileOf(heic()))).toEqual({ width: 5712, height: 3213 });
    for (const [turns, width, height] of [
      [1, 3213, 5712],
      [2, 5712, 3213],
      [3, 3213, 5712],
    ] as const)
      expect(heicSize(heic({ turns }))).toEqual({ width, height });
    expect(heicSize(heic({ turns: 1, wide: true }))).toEqual({ width: 3213, height: 5712 });
  });

  it('is unknown where only a part of the picture is shown', () => {
    expect(heicSize(heic({ clap: true }))).toBeNull();
  });
});

describe('a file that isn’t understood', () => {
  it('comes back as it is, and nothing is thrown', async () => {
    const whole = [heic(), Uint8Array.from(hdrJpeg(PLAIN, MAP))];
    const files = [
      new Uint8Array(0),
      Uint8Array.from(text('GIF89a and so on, long enough')),
      heic().subarray(0, 300),
      Uint8Array.from([0xff, 0xd8, 0xff, 0xe2, 0xff]),
    ];
    for (const f of files) {
      const b = fileOf(f);
      expect(await plainPhoto(b)).toBe(b);
      expect(await photoSize(b)).toBeNull();
    }
    // Cut off anywhere, or with a wrong byte anywhere: never an error, and never another length than before (a JPEG may lose its second picture).
    for (const f of whole) {
      for (let i = 0; i < f.length; i += 7) {
        const cut = f.slice(0, i);
        const wrong = Uint8Array.from(f);
        wrong[i] = 255 - wrong[i]!;
        for (const b of [cut, wrong]) {
          expect(() => [plainHeicHead(b), plainJpegHead(b), heicSize(b)]).not.toThrow();
          const p = await plainPhoto(fileOf(b));
          if (f === whole[0]) expect(p.size).toBe(b.length);
          else expect(p.size).toBeGreaterThanOrEqual(Math.min(b.length, f.length - MAP.length - 200));
        }
      }
    }
  });

  it('comes back as it is when it can’t be read', async () => {
    const broken = { size: 9, type: 'image/jpeg', slice: () => ({ arrayBuffer: () => Promise.reject(new Error('gone')) }) } as unknown as Blob;
    expect(await plainPhoto(broken)).toBe(broken);
    expect(await photoSize(broken)).toBeNull();
  });
});
