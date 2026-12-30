// The chosen option speaks before the title (S§5.4, P2-V6). A shop sells several versions on one page:
// the title names them all, or only one, and the option says which one the price is for. The title
// rules look for the asked words anywhere in the title, so "P1S 3D Printer and P1S Combo" with the
// option "P1S" passed for the P1S Combo. This check only takes an `exact` away; it never gives one.
//
// Each reader below compares one thing the asked side states with what the options say of it. An
// option that says nothing of it changes nothing. Where one says something else:
// - it is refused when that is clearly another version: the option names the model itself, or the
//   title offers what the option says beside what is asked;
// - it is `unknown` otherwise, as the option may be about something else ("Adapter: 30W").
import { type AskedView, analyseListing, type ListingView } from './analyse.ts';
import { codeAgrees, codeShape, compareCodes } from './codes.ts';
import {
  attributeKey,
  coloursOf,
  connectorOf,
  KEYBOARD_LAYOUTS,
  TOOL_ONLY_RE,
  titleMeasures,
  WITH_BATTERY_RE,
} from './must-have.ts';
import { designatorIn, type Finding, packCount, slotClash } from './rules.ts';
import { isFormFactor, prepare, type Token, tokenForms, tokenise } from './text.ts';
import type { MatchAsked, MatchListing } from './types.ts';
import {
  COLOURS,
  EDITION_WORDS,
  FILLER,
  GENERIC,
  HEATSINK_RE,
  MATERIAL_LINES,
  MATERIALS,
  QUALIFIERS,
  WITHOUT_RE,
} from './vocabulary.ts';

interface Option {
  readonly name: string;
  readonly value: string;
  readonly tokens: readonly Token[];
  /** The value read as a title is: where its own words are, and which stand next to each other. */
  readonly view: ListingView;
  /** The value names the asked model: every designator, or, without any, every line word. */
  readonly named: boolean;
}

interface Sides {
  readonly a: AskedView;
  readonly l: ListingView;
  readonly asked: MatchAsked;
  readonly options: readonly Option[];
  /** The tokens of every option value. */
  readonly said: readonly Token[];
  /** The things a title names side by side: "P1S 3D Printer", "P1S Combo". */
  readonly pieces: readonly (readonly Token[])[];
  /** The same of the asked name: a watch on a link asks by a title, which may name both versions. */
  readonly askedPieces: readonly (readonly Token[])[];
}

type Say = (Omit<Finding, 'rule'> & { readonly clear: boolean }) | null;
type Relation = Finding['relation'];

const say = (relation: Relation, attr: string, clear: boolean): Say => ({
  relation,
  attrs: [attr],
  clear,
});

/** An option called so chooses the version, whatever its value is written like. */
const VERSION_NAME_RE =
  /^(?:version|model|modell|machine|maschine|device|product|ausführung|modèle|variant|variante|variation|style|type|title|edition|configuration|option ?\d*|generation|series)$/;
/**
 * Options that are about the sale or about something beside the product, never about which version it
 * is. Not read at all, unless the asked name has the word itself (a cable, a charger).
 */
const BESIDE_NAME_RE =
  /\b(?:condition|zustand|conditie|état|grade|warranty|garantie|protection|insurance|delivery|versand|shipping|ships?|warehouse|supplier|gift|engraving|language|sprache|carrier|network|sim|voltage|plug|region|country|adapter|charger|cable|filament|nozzle|build plate|operating system|os|compatibility|chip|processor|cpu|gross weight|bruttogewicht)\b/g;
const SIZE_NAME_RE =
  /\b(?:size|größe|screen|display|diameter|durchmesser|taille|length|länge|bildschirm\w*)\b/;
/** What an option is called whose value is an amount of the product itself. */
const AMOUNT_NAME_RE =
  /\b(?:storage|speicher|capacity|kapazität|weight|gewicht|power|leistung|wattage|volume|volumen|ram|memory)\b/;
const YEAR_RE = /^20[12]\d$/;
const BAND_NAME_RE = /\b(?:band|strap|armband|bracelet)\b/;
const CASE_NAME_RE = /\b(?:case|gehäuse|boîtier)\b/;
const STRAP_MEASURE_RE = /\b(?:width|length|breite|länge|largeur|longueur)\b/;
const COLOUR_NAME_RE = /\b(?:colou?rs?|farben?|couleurs?)\b/;
const RAM_NAME_RE = /\b(?:ram|memory|arbeitsspeicher)\b/;
/** Words of a value that say "the plain one". */
const PLAIN_WORDS: ReadonlySet<string> = new Set(
  'base basic standard only single solo alone package 3d printer drucker machine regular'.split(
    ' ',
  ),
);
/** The unit that makes a printer the Combo, named by itself. */
const COMBO_UNIT_RE =
  /\b(?:ams|ace|cfs|multi[- ]?colou?r|mehrfarb\w*|\d+[- ]?(?:colou?rs?|farben))\b/;
/** "US Edition" says where it is sold. */
const MARKETS = new Set(['us', 'usa', 'uk', 'eu', 'ca', 'de', 'global', 'international']);
const YES = new Set(['yes', 'ja', 'oui', 'with', 'mit', 'included']);
const NO = new Set(['no', 'none', 'nein', 'non', 'without', 'ohne', 'keine', 'kein']);

const has = (tokens: readonly Token[], word: string): boolean =>
  tokens.some((t) => t.key === word || t.parts.includes(word));

/** Every designator, or, without any, every line word (of the model field, when it has one). */
function namesModel(a: AskedView, asked: MatchAsked, tokens: readonly Token[]): boolean {
  if (a.designators.length > 0) return a.designators.every((d) => designatorIn(d, tokens));
  const model = tokenise(prepare(asked.model ?? ''));
  const inModel = a.lineWords.filter((w) => has(model, w));
  const words = inModel.length > 0 ? inModel : a.lineWords;
  return words.length > 0 && words.every((w) => has(tokens, w));
}

const PIECES_RE = /[,;:|()·•!?]|\s[/-]\s|\b(?:and|or|und|oder)\b/;
const piecesOf = (text: string): readonly (readonly Token[])[] =>
  text
    .split(PIECES_RE)
    .map((p) => tokenise(p))
    .filter((p) => p.length > 0);

/** The pieces name the model both with the word and without it. */
function offersBoth(
  { a, asked }: Sides,
  pieces: Sides['pieces'],
  word: (p: readonly Token[]) => boolean,
): boolean {
  const named = pieces.filter((p) => namesModel(a, asked, p));
  return named.some(word) && named.some((p) => !word(p));
}

// ── the version's name ───────────────────────────────────────────────────────────────────────

/** A code of the value begins as an asked one does: SN770 and SN850X. */
const head = (code: string) => /^[a-z]*/.exec(code)?.[0] ?? '';
const sharesFamily = (a: AskedView, view: ListingView): boolean =>
  view.own.some(
    (t) =>
      t.kind === 'code' &&
      a.codes.some(
        (c) => codeShape(c) === codeShape(t.key) || (head(c) !== '' && head(c) === head(t.key)),
      ),
  );

/** Another model code or number: "SN770" for the SN850X, "AirPods Pro 3" for the Pro 2. */
function modelSaid({ a, l, options }: Sides): Say {
  for (const o of options) {
    if (o.named) continue;
    // "Controller: DJI RC-N2": a code under another name, beside no word of the asked one.
    // "Size: EU 41" for the Pegasus 41: a size shares the number by chance.
    const byChance = (t: Token) => t.kind === 'number' && SIZE_NAME_RE.test(o.name);
    const mine = (t: Token) => a.words.has(t.key) && !a.brand.includes(t.key) && !byChance(t);
    if (!VERSION_NAME_RE.test(o.name) && !o.tokens.some(mine) && !sharesFamily(a, o.view)) continue;
    const codes = o.view.own.filter((t) => t.kind === 'code' && !isFormFactor(t));
    const agrees = codes.some((t) =>
      tokenForms(t).some((f) => a.codes.some((c) => codeAgrees(compareCodes(c, f)))),
    );
    if (!agrees) {
      for (const { key } of codes) {
        for (const c of a.codes) {
          const family = head(c) !== '' && head(c) === head(key);
          if (family || codeShape(c) === codeShape(key)) {
            const sibling = compareCodes(c, key) === 'sibling';
            return sibling
              ? say('variant', 'configuration', true)
              : say('other_model', 'model', true);
          }
        }
        if (a.codes.length > 0 && key.length <= 5 && l.ownForms.has(key) && !a.words.has(key)) {
          return say('other_model', 'model', false);
        }
      }
    }
    const slot = agrees ? null : slotClash(a, o.view);
    if (slot !== null) return { ...slot, clear: slot.rule !== 'anchor_substituted' };
    const [only, more] = o.tokens;
    if (only?.kind === 'number' && more === undefined && VERSION_NAME_RE.test(o.name)) {
      const numbered = a.designators.some((d) => d.kind === 'number');
      // "Model: 2024" adds nothing to a title that says 2024 and no other year.
      const years = new Set(l.own.filter((t) => YEAR_RE.test(t.key)).map((t) => t.key));
      const year = years.size === 1 && years.has(only.key);
      if (numbered && !year && !a.words.has(only.key)) {
        return say('other_model', 'model', l.ownForms.has(only.key));
      }
    }
  }
  return null;
}

/**
 * An option called "Model" or the like that starts the asked name and ends it otherwise: "Vertuo Pop"
 * for the Vertuo Next, "Switch OLED" for the Switch 2. The words are in no list here, so it is never
 * clear. Shops shorten a name from the front ("15 Pro Max"), so only a missing last word counts.
 */
function endingSaid({ a, asked, options, pieces }: Sides): Say {
  const names = (t: Token) =>
    (t.kind !== 'measure' || t.measure?.dim === 'k') &&
    ![GENERIC, FILLER, COLOURS].some((list) => list.has(t.key)) &&
    // The Combo has a reader of its own.
    t.key !== 'combo' &&
    !a.brand.includes(t.key);
  const model = tokenise(prepare(asked.model ?? asked.name));
  const last = model.findLast(names);
  if (last === undefined) return null;
  for (const o of options) {
    if (!VERSION_NAME_RE.test(o.name) || has(o.tokens, last.key)) continue;
    const words = o.tokens.filter(names);
    if (!words.some((t) => t.kind === 'word' && has(model, t.key))) continue;
    const all = (p: readonly Token[]) => words.every((t) => has(p, t.key));
    const ends = (p: readonly Token[]) => p.findLast(names)?.key === words.at(-1)?.key;
    // "Emberton", where the title offers "Emberton and Emberton II".
    const plainOffered =
      pieces.some((p) => all(p) && ends(p) && !has(p, last.key)) &&
      pieces.some((p) => all(p) && has(p, last.key));
    if (words.some((t) => !a.words.has(t.key)) || plainOffered) {
      return say('other_model', 'model', false);
    }
  }
  return null;
}

/** Pro, Max, mini: one the option adds to the asked name, or an asked one it leaves out. */
function qualifierSaid(s: Sides): Say {
  const { a, l, options, said } = s;
  for (const o of options) {
    for (const seg of o.view.segments) {
      for (let i = 1; i < seg.length; i++) {
        const [before, prev, t] = [seg[i - 2], seg[i - 1], seg[i]];
        if (prev === undefined || t === undefined || t.plus) continue;
        if (!QUALIFIERS.has(t.key) || a.qualifiers.has(t.key)) continue;
        if (prev.kind === 'measure' || !a.words.has(prev.key)) continue;
        if (GENERIC.has(prev.key) || FILLER.has(prev.key)) continue;
        // "ACE 2 Pro": the number is the unit's, not the asked model's.
        if (prev.kind !== 'word' && before?.kind === 'word' && !a.words.has(before.key)) continue;
        return say('other_model', 'model', o.named || has(l.own, t.key));
      }
    }
    // "Ultra White" is a colour, unless the title offers an Ultra.
    const spoken = (t: Token) => !COLOUR_NAME_RE.test(o.name) || has(l.own, t.key);
    const words = o.tokens.filter((t) => QUALIFIERS.has(t.key) && spoken(t)).map((t) => t.key);
    const alone = o.tokens.every(
      (t) => QUALIFIERS.has(t.key) || GENERIC.has(t.key) || FILLER.has(t.key) || COLOURS.has(t.key),
    );
    if (words.length > 0 && alone) {
      // "XL" beside a 305XL is the end of the asked code.
      const ofCode = (w: string) => a.codes.some((c) => c.endsWith(w));
      const extra = words.find((w) => !a.qualifiers.has(w) && !ofCode(w));
      if (extra !== undefined) return say('other_model', 'model', has(l.own, extra));
      // "Max" for the Pro Max says enough; "Pro" does not.
      const last = [...a.qualifiers].at(-1);
      if (last !== undefined && !has(said, last)) return say('other_model', 'model', false);
    }
    if (o.named) {
      for (const q of a.qualifiers) {
        const word = (p: readonly Token[]) => has(p, q);
        if (word(said) || offersBoth(s, s.askedPieces, word)) continue;
        return say('other_model', 'model', offersBoth(s, s.pieces, word));
      }
    }
  }
  return null;
}

/** The Combo asked for, and the model without it chosen. (The other way is the title rules' own.) */
function comboSaid(s: Sides): Say {
  const { a, options, said } = s;
  const combo = (p: readonly Token[]) => has(p, 'combo');
  if (!a.combo || combo(said)) return null;
  const unit = (o: Option) => /\b(?:combo|ams)\b/.test(o.name);
  const refused = options.some((o) => unit(o) && NO.has(o.value));
  if (refused) return say('variant', 'configuration', true);
  if (options.some((o) => COMBO_UNIT_RE.test(o.value))) return null;
  if (options.some((o) => unit(o) && YES.has(o.value))) return null;
  if (offersBoth(s, s.askedPieces, combo)) return null;
  const plain = (t: Token) =>
    a.words.has(t.key) || PLAIN_WORDS.has(t.key) || GENERIC.has(t.key) || COLOURS.has(t.key);
  const both = offersBoth(s, s.pieces, combo);
  const named = options.find((o) => o.named);
  if (named !== undefined)
    return say('variant', 'configuration', both && named.tokens.every(plain));
  // "Standard", "Printer only", where the title offers both.
  const bare = options.some(
    (o) => o.tokens.some((t) => PLAIN_WORDS.has(t.key)) && o.tokens.every(plain),
  );
  return both && bare ? say('variant', 'configuration', false) : null;
}

/** An edition or a heatsink on one side only. */
function extrasSaid(s: Sides): Say {
  const { a, l, options, said } = s;
  for (const w of [...EDITION_WORDS, 'edition']) {
    const word = (p: readonly Token[]) => has(p, w);
    if (a.words.has(w)) {
      const named = options.some((o) => o.named) && !word(said);
      if (named && !offersBoth(s, s.askedPieces, word)) {
        return say('variant', 'edition', offersBoth(s, s.pieces, word));
      }
      // "Disc Edition" for the Digital Edition.
      const which = said[said.findIndex((t) => t.key === 'edition') - 1]?.key;
      if (w === 'edition' && which !== undefined && !a.words.has(which)) {
        const about = !MARKETS.has(which) && !PLAIN_WORDS.has(which);
        if (about) return say('variant', 'edition', has(l.own, which));
      }
      continue;
    }
    for (const o of options) {
      // "PC / Mac" is what it works with, not an edition for the Mac.
      if (w === 'mac' && (has(o.tokens, 'pc') || has(o.tokens, 'windows'))) continue;
      const at = o.tokens.findIndex((t) => t.key === w);
      const before = o.tokens[at - 1]?.key ?? '';
      if (
        at < 0 ||
        (w === 'edition' && (MARKETS.has(before) || PLAIN_WORDS.has(before) || a.words.has(before)))
      )
        continue;
      return say('variant', 'edition', o.named || has(l.own, w) || has(l.tail, w));
    }
  }
  const asksSink = HEATSINK_RE.test(a.prepared) && !WITHOUT_RE.test(a.prepared);
  for (const o of options) {
    const yesOrNo = YES.has(o.value) || NO.has(o.value);
    const text = yesOrNo && HEATSINK_RE.test(o.name) ? `${o.value} ${o.name}` : o.value;
    if (HEATSINK_RE.test(text)) {
      const sink = !WITHOUT_RE.test(text) && !NO.has(o.value);
      if (sink !== asksSink) return say('variant', 'heatsink', true);
    } else if (asksSink && o.named) {
      const word = (p: readonly Token[]) => HEATSINK_RE.test(p.map((t) => t.key).join(' '));
      if (word(said) || offersBoth(s, s.askedPieces, word)) continue;
      return say('variant', 'heatsink', offersBoth(s, s.pieces, word));
    }
  }
  return null;
}

// ── amounts, colours, materials, what is in the box ──────────────────────────────────────────

interface Amount {
  readonly dim: string;
  readonly value: number;
}

/** Shops round a screen: 13.6 inches is the 13, but 54.6 the 55 and 26.96 the 27. */
const inchesOf = (x: number): number => (x < 20 ? Math.floor(x) : Math.round(x));

/** A quantity by its dimension; inches and millimetres, which no title rule compares, by unit. */
function amountOf(t: Token): Amount | null {
  if (t.measure !== undefined) return t.measure;
  const m =
    t.kind === 'measure' ? /^(\d+(?:\.\d+)?)(inch|inches|in|mm|cm|m|ft|oz)$/.exec(t.key) : null;
  if (m === null) return null;
  const unit = m[2] ?? '';
  if (unit.startsWith('in')) return { dim: 'inch', value: inchesOf(Number(m[1])) };
  if (unit === 'ft' || unit === 'oz') return { dim: unit, value: Number(m[1]) };
  return { dim: 'length', value: Number(m[1]) * (unit === 'm' ? 1000 : unit === 'cm' ? 10 : 1) };
}

const amounts = (tokens: readonly Token[]): Amount[] =>
  tokens.map(amountOf).filter((x): x is Amount => x !== null);

/** Tokens of a text to read amounts in: inches written out (65", 65 Zoll), "20.000 mAh" as 20000. */
const amountTokens = (text: string): Token[] =>
  tokenise(
    text
      .replace(/(?<![\d.])([1-9]\d{0,2})\.(\d{3})(?=\s*(?:mah|mwh|w|g|ml)\b)/g, '$1$2')
      .replace(/(\d)[\s-]*(?:zoll\b|")/g, '$1 inch '),
  );

const thousands = (x: number): number => Math.round(x / 1000) * 1000;

/** A thousand-count ("20K") is also a charge ("20000mAh"). */
const sameDim = (x: string, y: string): boolean =>
  x === y || (x === 'k' && y === 'charge') || (x === 'charge' && y === 'k');

const ATTRIBUTE: Readonly<Record<string, string>> = {
  mass: 'weight',
  mass_us: 'weight',
  power: 'power',
  k: 'model',
  inch: 'size',
  length: 'size',
  ft: 'size',
};

/** 128GB, 20000mAh, 1kg, 13 inch: the option gives another amount than the asked one. */
function amountSaid({ a, l, asked, options }: Sides): Say {
  const wanted = [
    { tokens: amountTokens(a.prepared), ram: null as boolean | null, attribute: 'capacity' },
    ...asked.mustHave.map((m) => {
      const attribute = attributeKey(m.attribute);
      return {
        tokens: amountTokens(prepare(m.value)),
        ram: RAM_NAME_RE.test(attribute),
        attribute,
      };
    }),
  ];
  const inTitle = amounts(amountTokens(l.prepared));
  for (const { tokens, ram, attribute } of wanted) {
    const want = amounts(tokens);
    for (const dim of new Set(want.map((w) => w.dim))) {
      const mine = want.filter((w) => w.dim === dim).map((w) => w.value);
      const theirs = options.flatMap((o) => {
        // A band's option says its width (22mm) and the wrists it fits (140-190mm) too: only what can be
        // a watch's case counts, and not where the asked size stands beside it ("44/45/46/49mm").
        const band =
          dim === 'length' && BAND_NAME_RE.test(o.name) && !BAND_NAME_RE.test(a.prepared);
        const cased = CASE_NAME_RE.test(o.name);
        if (band && !cased && STRAP_MEASURE_RE.test(o.name)) return [];
        if (band && o.tokens.some((t) => mine.includes(Number(t.key)))) return [];
        // "Strap: 38mm wide" with a 50mm lens: where its name says no size, only what the title offers.
        const sized = cased || SIZE_NAME_RE.test(o.name);
        const caseSize = (x: Amount) =>
          x.value >= 30 &&
          x.value <= 60 &&
          (sized || inTitle.some((i) => i.dim === dim && i.value === x.value));
        const optionRam = RAM_NAME_RE.test(o.name);
        const optionStorage = /\b(?:storage|ssd|speicher)\b/.test(o.name);
        if (dim === 'storage' && ram === true && optionStorage) return [];
        if (dim === 'storage' && ram === false && optionRam) return [];
        const stated = amountTokens(o.value);
        const read = ram === null ? stated : titleMeasures(ram ? 'ram' : 'capacity', stated);
        const inches =
          dim === 'inch' && SIZE_NAME_RE.test(o.name)
            ? o.tokens.filter((t) => t.kind === 'number').map((t) => inchesOf(Number(t.key)))
            : [];
        return [
          ...amounts(read)
            .filter((x) => sameDim(x.dim, dim))
            .filter((x) => !band || caseSize(x))
            // "330m" of a 1.75mm filament is no other diameter.
            .filter((x) => !(dim === 'length' && x.value >= 1000 && mine.every((v) => v < 10)))
            // "20,100mAh" is sold as the 20K.
            .map((x) => (mine.includes(x.value) || dim !== 'k' ? x.value : thousands(x.value))),
          ...inches,
        ]
          .filter(Number.isFinite)
          .map((value) => ({ value, o, optionRam }));
      });
      const other = theirs.find((t) => !mine.includes(t.value));
      const met = theirs.some((t) => mine.includes(t.value));
      // Several amounts asked and as many chosen (8GB RAM, 512GB): each has to be there.
      const all = mine.every((v) => theirs.some((t) => t.value === v));
      if (other === undefined || (met && (all || theirs.length < mine.length))) continue;
      const { value, o, optionRam } = other;
      const offered = inTitle.some((x) => sameDim(x.dim, dim) && x.value === value);
      const stated = inTitle.some((x) => sameDim(x.dim, dim) && mine.includes(x.value));
      // 16GB beside 512GB is memory beside storage, unless a label says which.
      const alike =
        dim !== 'storage' ||
        ram !== null ||
        (!optionRam && mine.every((v) => v >= 128 === value >= 128));
      if (dim === 'storage' && ram === null && optionRam && mine.every((v) => v >= 128)) continue;
      const ownAmount = AMOUNT_NAME_RE.test(o.name) || SIZE_NAME_RE.test(o.name);
      const about = ownAmount || VERSION_NAME_RE.test(o.name) || o.named;
      const clear = alike && about && (offered || !stated || ownAmount || o.named);
      return say(
        dim === 'k' ? 'other_model' : 'variant',
        ram === null ? (ATTRIBUTE[dim] ?? 'capacity') : attribute,
        clear,
      );
    }
  }
  return null;
}

/** The colour of the asked name. A must-have colour is compared by the must-have check. */
function colourSaid({ a, l, asked, said }: Sides): Say {
  if (asked.mustHave.some((m) => coloursOf(tokenise(prepare(m.value))).base.size > 0)) return null;
  const want = coloursOf(a.tokens.filter((t) => !a.brand.includes(t.key)));
  const have = coloursOf(said);
  if (want.base.size === 0 || have.base.size === 0) return null;
  const title = coloursOf(l.own);
  const met = [...want.base].some((c) => have.base.has(c));
  if (!met) {
    // "WD Red" in black: a colour word can be the line's name, so only a title offering both is clear.
    const both =
      [...want.base].some((c) => title.base.has(c)) &&
      [...have.base].some((c) => title.base.has(c));
    return say('variant', 'colour', both);
  }
  if (want.shades.size === 0 || have.shades.size === 0) return null;
  if ([...want.shades].some((x) => have.shades.has(x))) return null;
  return say(
    'variant',
    'colour',
    [...have.shades].some((x) => title.shades.has(x)),
  );
}

/** "1 pc" is a piece, not polycarbonate. */
const materialsIn = (tokens: readonly Token[]): ReadonlySet<string> =>
  new Set(
    tokens
      .filter((t) => t.kind !== 'measure')
      .flatMap((t) => [t.key, ...t.parts])
      .filter((k) => MATERIALS.has(k)),
  );

/** Another material, or another grade of it (PLA+, matte PLA). */
function materialSaid(s: Sides): Say {
  const { a, l, asked, options, said } = s;
  const musts = asked.mustHave
    .filter((m) => attributeKey(m.attribute) === 'material')
    .flatMap((m) => tokenise(prepare(m.value)));
  const wanted = [...a.tokens, ...musts];
  const want = materialsIn(wanted);
  if (want.size === 0) return null;
  const have = materialsIn(said);
  const own = materialsIn(l.own);
  const about = options.some(
    (o) => materialsIn(o.tokens).size > 0 && (/\bmaterial\b/.test(o.name) || o.named),
  );
  if (have.size > 0 && ![...want].some((m) => have.has(m))) {
    return say('other_model', 'material', about || [...have].some((m) => own.has(m)));
  }
  const plus = (tokens: readonly Token[], m: string) => tokens.some((t) => t.key === m && t.plus);
  for (const m of want) {
    if (have.has(m) && plus(said, m) !== plus(wanted, m)) return say('variant', 'material', true);
  }
  const lines = (tokens: readonly Token[]) =>
    tokens
      .flatMap((t) => [t.key, ...t.parts])
      .filter((k) => MATERIAL_LINES.has(k))
      .map((k) => (k === 'matt' ? 'matte' : k));
  // "Galaxy Black", "Neon Green": in a colour the word is the colour's, unless the title has it too.
  const colour = (o: Option) => COLOUR_NAME_RE.test(o.name) && materialsIn(o.tokens).size === 0;
  const titled = lines(l.own);
  const spoken = options.flatMap((o) =>
    lines(o.tokens).filter((w) => !colour(o) || titled.includes(w)),
  );
  const extra = spoken.find((w) => !lines(wanted).includes(w) && !a.words.has(w));
  if (extra !== undefined)
    return say('variant', 'material', have.size > 0 || titled.includes(extra));
  const missing = lines(wanted).find((w) => !lines(said).includes(w));
  if (missing === undefined || have.size === 0) return null;
  const plain = s.pieces.some((p) => materialsIn(p).size > 0 && !lines(p).includes(missing));
  return say('variant', 'material', plain && s.pieces.some((p) => lines(p).includes(missing)));
}

/** The bare tool, or the kit with its batteries. */
function batterySaid({ a, asked, options }: Sides): Say {
  const kit = (text: string) => WITH_BATTERY_RE.test(text.replace(TOOL_ONLY_RE, ' '));
  const values = options.map((o) => o.value.replace(/-/g, ' ')).join(' | ');
  const [bareChosen, kitChosen] = [TOOL_ONLY_RE.test(values), kit(values)];
  if (bareChosen === kitChosen) return null;
  for (const text of [a.prepared, ...asked.mustHave.map((m) => prepare(m.value))]) {
    const bare = TOOL_ONLY_RE.test(text);
    if (bare ? kitChosen : kit(text) && bareChosen) return say('variant', 'configuration', true);
  }
  return null;
}

/** Fewer in the pack than asked. (More is the title rules' own.) */
function packSaid({ a, l, asked }: Sides): Say {
  const chosen = packCount(l.variantText);
  const musts = asked.mustHave.map((m) => packCount(prepare(m.value))).find((n) => n !== null);
  const want = asked.packQuantity ?? packCount(a.prepared) ?? musts ?? null;
  return chosen !== null && want !== null && chosen !== want
    ? say('variant', 'pack_count', true)
    : null;
}

/** A connector or a keyboard layout, which an option called "Version" can say too. */
function plugSaid({ a, l, asked, options, said }: Sides): Say {
  const joined = (text: string) => text.replace(/[\s-]+/g, '');
  const values = options.map((o) => o.value).join(' | ');
  const connector = connectorOf(values);
  const layouts = said.filter((t) => KEYBOARD_LAYOUTS.has(t.key));
  const wants = [
    { text: a.prepared, attribute: null },
    ...asked.mustHave.map((m) => ({
      text: prepare(m.value),
      attribute: attributeKey(m.attribute),
    })),
  ];
  for (const { text, attribute } of wants) {
    const want = connectorOf(text);
    if (want !== null && connector !== null && !joined(values).includes(want)) {
      // A cable has two ends: what is asked may name both.
      if (!joined(text).includes(connector)) {
        const offered = joined(l.prepared).includes(connector);
        return say('variant', attribute ?? 'connector', offered);
      }
    }
    const layout = tokenise(text).find((t) => KEYBOARD_LAYOUTS.has(t.key));
    if (layout !== undefined && layouts.length > 0 && !has(layouts, layout.key)) {
      return say('variant', attribute ?? 'layout', true);
    }
  }
  return null;
}

const LETTER_SIZE_RE = /^(?:\d?x{0,3}[sl]|m)$/;
const SIZE_WORDS: Readonly<Record<string, string>> = { small: 's', medium: 'm', large: 'l' };

/**
 * A letter size: of a must-have, or of the asked name, behind its numbers ("Pegasus 41 S Shoe"). In a
 * name one letter against a name's is never clear: it can be the model's.
 */
function sizeSaid({ a, asked, options }: Sides): Say {
  // Split by hand: the tokeniser reads "Pegasus 41 L" as 41 litres.
  const words = (text: string) =>
    text
      .replace(/'s\b/g, ' ')
      .split(/[^a-z0-9]+/)
      .filter((w) => w !== '')
      .map((w) => SIZE_WORDS[w] ?? w);
  const isSize = (w: string) => LETTER_SIZE_RE.test(w);
  const name = words(a.prepared);
  const at = name.findLastIndex(isSize);
  const last = at > 0 && !name.slice(at).some((w) => /\d/.test(w) && !isSize(w));
  const model = (last ? name.slice(0, at) : name).filter((w) => !isSize(w) && !a.brand.includes(w));
  const wants = [
    { letters: last ? name.slice(at, at + 1) : [], must: false },
    ...asked.mustHave
      .filter((m) => attributeKey(m.attribute) === 'size')
      .map((m) => ({ letters: words(prepare(m.value)).filter(isSize), must: true })),
  ];
  for (const { letters, must } of wants) {
    if (letters.length === 0) continue;
    for (const o of options) {
      const value = words(o.value);
      const named = o.named || (model.length > 0 && model.every((w) => value.includes(w)));
      const theirs = named || value.length === 1 ? value.filter(isSize) : [];
      if (theirs.length === 0 || theirs.some((x) => letters.includes(x))) continue;
      const about = SIZE_NAME_RE.test(o.name) || VERSION_NAME_RE.test(o.name);
      return say('variant', 'size', named || (must && about));
    }
  }
  return null;
}

const READERS = [
  modelSaid,
  endingSaid,
  qualifierSaid,
  comboSaid,
  extrasSaid,
  amountSaid,
  colourSaid,
  materialSaid,
  batterySaid,
  packSaid,
  plugSaid,
  sizeSaid,
];

/**
 * What the chosen options say against an `exact`: another version (rule `option_other`), or something
 * that may be one (`unknown`, rule `option_open`). Null when they say nothing against it. In the
 * lenient reading only the first counts: that reading's `exact` opens a rejection for a search's judge,
 * and an option that is not clear must not close it again.
 */
export function chosenAgainst(
  a: AskedView,
  l: ListingView,
  asked: MatchAsked,
  listing: MatchListing,
): Finding | null {
  const beside = (name: string) => {
    const words = prepare(name).match(BESIDE_NAME_RE) ?? [];
    return words.some((w) => !a.words.has(w) && !(w === 'filament' && a.materials.size > 0));
  };
  const options = Object.entries(listing.variant)
    .filter(([name, value]) => value.trim() !== '' && value !== 'Default Title' && !beside(name))
    .map(([key, raw]): Option => {
      const value = prepare(raw);
      const view = analyseListing({ ...listing, title: raw, variant: {} }, a.reading);
      const tokens = tokenise(value, a.reading);
      return { name: prepare(key), value, tokens, view, named: namesModel(a, asked, tokens) };
    });
  if (options.length === 0) return null;
  const said = options.flatMap((o) => o.tokens);
  const sides: Sides = {
    a,
    l,
    asked,
    options,
    said,
    pieces: piecesOf(l.prepared),
    askedPieces: piecesOf(a.prepared),
  };
  const found = READERS.map((read) => read(sides)).filter((x) => x !== null);
  const other = found.find((x) => x.clear);
  if (other !== undefined) {
    return { relation: other.relation, attrs: other.attrs, rule: 'option_other' };
  }
  return found.length > 0 && a.reading === 'strict'
    ? { relation: 'unknown', attrs: [], rule: 'option_open' }
    : null;
}
