import { CHAT_ENDINGS, type ConversationMessage } from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';
import { t } from '../strings.ts';
import { answered, asGiven, asked, price, words } from './fixtures.ts';
import { messageViews, suggestionLetters, unanswered } from './messages.ts';

const c = t.chat;
type Ending = Extract<ConversationMessage, { author: 'assistant' }>['ending'];

const view = (message: ConversationMessage) => {
  const [one] = messageViews([message], [], asGiven).messages;
  if (one === undefined) throw new Error('no message');
  return one;
};

describe('whose words (requirements 2 and 10)', () => {
  it('only a null ending is the assistant’s own', () => {
    expect(view(answered(2)).by).toBe('assistant');
    for (const ending of CHAT_ENDINGS) expect(view(answered(2, { ending })).by).toBe('app');
    expect(view(answered(2, { ending: 'not_recorded' })).by).toBe('unknown');
    expect(view(answered(2, { ending: 'of_a_newer_server' as Ending })).by).toBe('app');
    // A field that was not sent says nothing.
    const { ending: _, ...without } = answered(2);
    expect(view(without as ConversationMessage).by).toBe('unknown');
    expect(view(asked(1)).by).toBe('you');
  });

  it('the text decides nothing: the same words are the assistant’s or the app’s by the ending', () => {
    const segments = [words('You stopped this answer.')];
    expect(view(answered(2, { segments })).by).toBe('assistant');
    expect(view(answered(2, { segments, ending: 'cancelled' })).by).toBe('app');
  });

  it('offers a new conversation beside Settings when it was too dear, and Settings where it helps', () => {
    const offered = (ending: Ending) => view(answered(2, { ending })).offer;
    expect(offered('too_dear')).toEqual({ settings: true, newConversation: true });
    for (const ending of ['no_endpoint', 'key_unreadable', 'no_tools'] as const) {
      expect(offered(ending)).toEqual({ settings: true, newConversation: false });
    }
    for (const ending of [null, 'not_recorded', 'cancelled', 'model_failed'] as const) {
      expect(offered(ending)).toEqual({ settings: false, newConversation: false });
    }
  });
});

describe('an answer that shows nothing', () => {
  const nothing = [
    [],
    [words('')],
    [words(' \n\t')],
    [words('\0')],
    [words('\u200b')],
    [words('\u3164')],
    [words('\u00ad\u2800')],
    // A format character that Unicode does not call ignorable.
    [words('\ufff9')],
  ];

  it('is the app saying so, never an empty box of the assistant’s', () => {
    for (const segments of nothing) {
      const shown = view(answered(2, { segments }));
      expect([shown.by, shown.segments, shown.note]).toEqual(['app', [], c.emptyReply]);
    }
  });

  it('is not said to be the assistant’s when whose it was is not known', () => {
    const shown = view(answered(2, { segments: [], ending: 'not_recorded' }));
    expect([shown.by, shown.note]).toEqual(['unknown', c.emptyUnknown]);
  });

  it('is not one that holds a reference and no words', () => {
    const shown = view(answered(2, { segments: [words(' '), price()] }));
    expect([shown.by, shown.note, shown.segments.length]).toEqual(['assistant', null, 2]);
  });
});

describe('the person’s message (requirement 7)', () => {
  it('that shows nothing keeps its place and says so', () => {
    const shown = view(asked(1, { text: '\u2060' }));
    expect([shown.by, shown.segments, shown.note]).toEqual(['you', [], c.nothingVisible]);
  });

  it('stands unanswered only when nothing answers it', () => {
    expect(unanswered(asked(1, { reply: 'none' }))).toBe(true);
    expect(unanswered(asked(1, { reply: 'running' }))).toBe(false);
    expect(unanswered(asked(1))).toBe(false);
    expect(unanswered(answered(2))).toBe(false);
  });
});

describe('where a suggestion’s card stands (requirement 11)', () => {
  const names = (id: number) =>
    ({ kind: 'proposal', proposalId: id, change: 'create_watch', state: 'pending' }) as const;
  const refs = (...proposalIds: number[]) => ({ searchRunIds: [], proposalIds });
  const pending = (...ids: number[]) => ids.map((id) => ({ id, state: 'pending' as const }));

  it('goes by a letter, in the order made, that stays as more are made', () => {
    const letters = (...ids: number[]) => [...suggestionLetters(pending(...ids))];
    expect(letters(800, 12)).toEqual([
      [12, 'A'],
      [800, 'B'],
    ]);
    expect(letters(800, 12, 900).slice(0, 2)).toEqual(letters(800, 12));
    const many = suggestionLetters(pending(...Array.from({ length: 703 }, (_, i) => i + 1)));
    expect([26, 27, 52, 53, 702, 703].map((id) => many.get(id))).toEqual([
      'Z',
      'AA',
      'AZ',
      'BA',
      'ZZ',
      'AAA',
    ]);
    expect(new Set(many.values()).size).toBe(703);
  });

  it('once, at the answer whose run made it, though another names it first', () => {
    const { messages, loose } = messageViews(
      [
        answered(2, { segments: [names(8), names(9), names(9)] }),
        answered(4, { refs: refs(8) }),
        answered(6, { segments: [names(8)], refs: refs() }),
      ],
      pending(8, 9),
      asGiven,
    );
    expect(messages.map((m) => m.proposalIds)).toEqual([[9], [8], []]);
    expect(loose).toEqual([]);
  });

  it('apart, when no message holds or names it: a fixed sentence can have empty refs', () => {
    const { messages, loose } = messageViews(
      [asked(1), answered(2, { ending: 'crashed', refs: refs() })],
      pending(8),
      asGiven,
    );
    expect(messages.map((m) => m.proposalIds)).toEqual([[], []]);
    expect(loose).toEqual([8]);
  });
});
