/**
 * Minimal, bounded property-list parser supporting XML and binary (bplist00) formats.
 * Only used to read Contents/Info.plist; never executes or launches anything.
 */

export type PlistValue = string | number | bigint | boolean | Date | Uint8Array | null | PlistValue[] | PlistDict;
export interface PlistDict {
  [key: string]: PlistValue;
}

export class PlistError extends Error {}

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_DEPTH = 32;
const MAX_OBJECTS = 200_000;

export function parsePlist(buf: Uint8Array): PlistValue {
  if (buf.length > MAX_BYTES) throw new PlistError('too_large');
  const magic = Buffer.from(buf.subarray(0, 8)).toString('latin1');
  if (magic === 'bplist00') return parseBinary(Buffer.from(buf));
  return parseXml(Buffer.from(buf).toString('utf8'));
}

// ----------------------------------------------------------------------------- binary

function parseBinary(buf: Buffer): PlistValue {
  if (buf.length < 40) throw new PlistError('truncated');
  const trailer = buf.subarray(buf.length - 32);
  const offsetSize = trailer[6]!;
  const refSize = trailer[7]!;
  const numObjects = Number(trailer.readBigUInt64BE(8));
  const topObject = Number(trailer.readBigUInt64BE(16));
  const tableOffset = Number(trailer.readBigUInt64BE(24));
  if (![1, 2, 4, 8].includes(offsetSize) || ![1, 2, 4, 8].includes(refSize)) throw new PlistError('bad_trailer');
  if (numObjects > MAX_OBJECTS || topObject >= numObjects) throw new PlistError('bad_trailer');
  if (tableOffset + numObjects * offsetSize > buf.length - 32) throw new PlistError('bad_trailer');

  const readUInt = (pos: number, size: number): number => {
    if (pos + size > buf.length) throw new PlistError('out_of_bounds');
    let v = 0;
    for (let i = 0; i < size; i++) v = v * 256 + buf[pos + i]!;
    return v;
  };
  const offsets: number[] = [];
  for (let i = 0; i < numObjects; i++) offsets.push(readUInt(tableOffset + i * offsetSize, offsetSize));

  const visiting = new Set<number>();
  const readObject = (ref: number, depth: number): PlistValue => {
    if (depth > MAX_DEPTH) throw new PlistError('too_deep');
    if (ref >= numObjects) throw new PlistError('bad_ref');
    if (visiting.has(ref)) throw new PlistError('cycle');
    const pos = offsets[ref]!;
    if (pos >= tableOffset) throw new PlistError('bad_offset');
    const marker = buf[pos]!;
    const type = marker >> 4;
    const info = marker & 0x0f;
    const lengthAndStart = (): [number, number] => {
      if (info !== 0x0f) return [info, pos + 1];
      const intMarker = buf[pos + 1]!;
      if (intMarker >> 4 !== 0x1) throw new PlistError('bad_length');
      const size = 1 << (intMarker & 0x0f);
      return [readUInt(pos + 2, size), pos + 2 + size];
    };
    switch (type) {
      case 0x0:
        if (marker === 0x00) return null;
        if (marker === 0x08) return false;
        if (marker === 0x09) return true;
        throw new PlistError('bad_marker');
      case 0x1: {
        const size = 1 << info;
        if (size > 16 || pos + 1 + size > buf.length) throw new PlistError('bad_int');
        if (size === 8) return buf.readBigInt64BE(pos + 1);
        if (size === 16) return buf.readBigInt64BE(pos + 9);
        return readUInt(pos + 1, size);
      }
      case 0x2: {
        if (info === 2) return buf.readFloatBE(pos + 1);
        if (info === 3) return buf.readDoubleBE(pos + 1);
        throw new PlistError('bad_real');
      }
      case 0x3:
        if (marker !== 0x33) throw new PlistError('bad_date');
        return new Date((buf.readDoubleBE(pos + 1) + 978307200) * 1000);
      case 0x4: {
        const [len, start] = lengthAndStart();
        if (start + len > buf.length) throw new PlistError('out_of_bounds');
        return new Uint8Array(buf.subarray(start, start + len));
      }
      case 0x5: {
        const [len, start] = lengthAndStart();
        if (start + len > buf.length) throw new PlistError('out_of_bounds');
        return buf.toString('latin1', start, start + len);
      }
      case 0x6: {
        const [len, start] = lengthAndStart();
        if (start + len * 2 > buf.length) throw new PlistError('out_of_bounds');
        const swapped = Buffer.from(buf.subarray(start, start + len * 2));
        swapped.swap16();
        return swapped.toString('utf16le');
      }
      case 0x8:
        return readUInt(pos + 1, info + 1);
      case 0xa:
      case 0xc: {
        const [len, start] = lengthAndStart();
        visiting.add(ref);
        const arr: PlistValue[] = [];
        for (let i = 0; i < len; i++) arr.push(readObject(readUInt(start + i * refSize, refSize), depth + 1));
        visiting.delete(ref);
        return arr;
      }
      case 0xd: {
        const [len, start] = lengthAndStart();
        visiting.add(ref);
        const dict: PlistDict = Object.create(null) as PlistDict;
        for (let i = 0; i < len; i++) {
          const key = readObject(readUInt(start + i * refSize, refSize), depth + 1);
          if (typeof key !== 'string') throw new PlistError('bad_key');
          dict[key] = readObject(readUInt(start + (len + i) * refSize, refSize), depth + 1);
        }
        visiting.delete(ref);
        return dict;
      }
      default:
        throw new PlistError('bad_marker');
    }
  };
  return readObject(topObject, 0);
}

// ----------------------------------------------------------------------------- XML

const ENTITY: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-z]+);/g, (m, e: string) => {
    if (e.startsWith('#x')) return safeCodePoint(parseInt(e.slice(2), 16), m);
    if (e.startsWith('#')) return safeCodePoint(parseInt(e.slice(1), 10), m);
    return ENTITY[e] ?? m;
  });
}

function safeCodePoint(cp: number, fallback: string): string {
  return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : fallback;
}

interface Tok {
  kind: 'open' | 'close' | 'empty' | 'text';
  name: string;
}

function tokenize(xml: string): Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  while (i < xml.length) {
    if (xml.startsWith('<!--', i)) {
      const end = xml.indexOf('-->', i + 4);
      if (end < 0) throw new PlistError('bad_comment');
      i = end + 3;
    } else if (xml.startsWith('<![CDATA[', i)) {
      const end = xml.indexOf(']]>', i + 9);
      if (end < 0) throw new PlistError('bad_cdata');
      toks.push({ kind: 'text', name: xml.slice(i + 9, end) });
      i = end + 3;
    } else if (xml.startsWith('<?', i) || xml.startsWith('<!', i)) {
      const end = xml.indexOf('>', i);
      if (end < 0) throw new PlistError('bad_decl');
      i = end + 1;
    } else if (xml[i] === '<') {
      const end = xml.indexOf('>', i);
      if (end < 0) throw new PlistError('bad_tag');
      const body = xml.slice(i + 1, end).trim();
      if (body.startsWith('/')) toks.push({ kind: 'close', name: body.slice(1).trim() });
      else if (body.endsWith('/')) toks.push({ kind: 'empty', name: body.slice(0, -1).trim().split(/\s/)[0]! });
      else toks.push({ kind: 'open', name: body.split(/\s/)[0]! });
      i = end + 1;
    } else {
      const end = xml.indexOf('<', i);
      const stop = end < 0 ? xml.length : end;
      toks.push({ kind: 'text', name: decodeEntities(xml.slice(i, stop)) });
      i = stop;
    }
    if (toks.length > MAX_OBJECTS * 3) throw new PlistError('too_many_tokens');
  }
  return toks;
}

function parseXml(xml: string): PlistValue {
  const toks = tokenize(xml).filter((t) => !(t.kind === 'text' && t.name.trim() === ''));
  let p = 0;
  const next = (): Tok => {
    const t = toks[p++];
    if (!t) throw new PlistError('unexpected_end');
    return t;
  };
  const readText = (tag: string): string => {
    let text = '';
    for (;;) {
      const t = next();
      if (t.kind === 'text') text += t.name;
      else if (t.kind === 'close' && t.name === tag) return text;
      else throw new PlistError('bad_text');
    }
  };
  const readValue = (depth: number): PlistValue => {
    if (depth > MAX_DEPTH) throw new PlistError('too_deep');
    const t = next();
    if (t.kind === 'empty') {
      switch (t.name) {
        case 'true':
          return true;
        case 'false':
          return false;
        case 'string':
          return '';
        case 'dict':
          return Object.create(null) as PlistDict;
        case 'array':
          return [];
        case 'data':
          return new Uint8Array();
        default:
          throw new PlistError('bad_empty');
      }
    }
    if (t.kind !== 'open') throw new PlistError('expected_value');
    switch (t.name) {
      case 'string':
        return readText('string');
      case 'integer': {
        const s = readText('integer').trim();
        if (!/^[+-]?\d+$/.test(s)) throw new PlistError('bad_int');
        const n = Number(s);
        return Number.isSafeInteger(n) ? n : BigInt(s);
      }
      case 'real': {
        const n = Number(readText('real').trim());
        if (Number.isNaN(n)) throw new PlistError('bad_real');
        return n;
      }
      case 'date':
        return new Date(readText('date').trim());
      case 'data':
        return new Uint8Array(Buffer.from(readText('data').replace(/\s/g, ''), 'base64'));
      case 'true':
        readText('true');
        return true;
      case 'false':
        readText('false');
        return false;
      case 'array': {
        const arr: PlistValue[] = [];
        while (toks[p] && !(toks[p]!.kind === 'close' && toks[p]!.name === 'array')) arr.push(readValue(depth + 1));
        next();
        return arr;
      }
      case 'dict': {
        const dict: PlistDict = Object.create(null) as PlistDict;
        for (;;) {
          const k = next();
          if (k.kind === 'close' && k.name === 'dict') return dict;
          if (k.kind === 'empty' && k.name === 'key') {
            dict[''] = readValue(depth + 1);
            continue;
          }
          if (k.kind !== 'open' || k.name !== 'key') throw new PlistError('expected_key');
          const key = readText('key');
          dict[key] = readValue(depth + 1);
        }
      }
      default:
        throw new PlistError('unknown_tag');
    }
  };
  const first = next();
  if (first.kind === 'open' && first.name === 'plist') {
    const v = readValue(0);
    return v;
  }
  throw new PlistError('not_plist');
}

export function plistString(dict: PlistDict, key: string): string | undefined {
  const v = dict[key];
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'bigint') return String(v);
  return undefined;
}

export function isDict(v: PlistValue): v is PlistDict {
  return typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Date) && !(v instanceof Uint8Array);
}
