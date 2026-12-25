/**
 * An HDR JPEG as an iPhone's camera makes it, built from two drawn pictures: the plain picture, then after its end a
 * second, grey JPEG (the gain map: how much brighter than the plain picture each place may shine), announced by a list of
 * pictures (MPF, CIPA DC-007) and by the standard's mark (ISO 21496-1). No photo is in it.
 */

const text = (s: string): number[] => [...s].map((c) => c.charCodeAt(0));
const u16 = (v: number): number[] => [(v >> 8) & 255, v & 255];
const u32 = (v: number): number[] => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];

/** A JPEG segment: its mark, its length, its content. */
export const segment = (marker: number, content: number[]): number[] => [0xff, marker, ...u16(content.length + 2), ...content];

/** The list of pictures: `first` and `second` are the pictures' lengths, `offset` is where the second one starts, counted from the list's "MM". */
export const mpfSegment = (first: number, second: number, offset: number): number[] =>
  segment(0xe2, [
    ...text('MPF\0'),
    ...[...text('MM'), ...u16(42), ...u32(8)],
    ...u16(3),
    ...[...u16(0xb000), ...u16(7), ...u32(4), ...text('0100')],
    ...[...u16(0xb001), ...u16(4), ...u32(1), ...u32(2)],
    ...[...u16(0xb002), ...u16(7), ...u32(32), ...u32(50)],
    ...u32(0),
    ...[...u32(0x030000), ...u32(first), ...u32(0), ...u32(0)],
    ...[...u32(0), ...u32(second), ...u32(offset), ...u32(0)],
  ]);

const ISO = 'urn:iso:std:iso:ts:21496:-1\0';

/** The standard's numbers for a gain map that shines up to 2^`stops` times as bright as white. */
const isoNumbers = (stops: number): number[] => {
  const of = (v: number): number[] => [...u32(Math.round(v * 1000)), ...u32(1000)];
  // Versions, one channel in the plain picture's colours; how bright the plain and the bright picture get;
  // then the map's least and greatest value, its curve, and what is added before and after.
  return [...u16(0), ...u16(0), 0x40, ...of(0), ...of(stops), ...of(0), ...of(stops), ...of(1), ...of(0), ...of(0)];
};

/** `plain` and `map` are finished JPEG files; the new segments go in right after the plain picture's start. */
export function hdrJpeg(plain: Uint8Array, map: Uint8Array, stops = 2): Buffer {
  const second = [0xff, 0xd8, ...segment(0xe2, [...text(ISO), ...isoNumbers(stops)])];
  const secondLength = second.length + map.length - 2;
  const mark = segment(0xe2, [...text(ISO), ...u32(0)]);
  const firstLength = plain.length + mpfSegment(0, 0, 0).length + mark.length;
  // The list stands right after the picture's start: its "MM" is 10 bytes in.
  const mpf = mpfSegment(firstLength, secondLength, firstLength - 10);
  return Buffer.concat([plain.subarray(0, 2), Uint8Array.from([...mpf, ...mark]), plain.subarray(2), Uint8Array.from(second), map.subarray(2)]);
}
