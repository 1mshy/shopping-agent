// For tests only: a view with state, drawn without a browser, so that a test can type into a field,
// press a button and let time pass. The hooks below stand in for React's (`vi.mock('react', …)`);
// a component keeps its state as React keeps it: by its place, its type and its `key`, so one given
// another key starts afresh. Markup alone is `renderToStaticMarkup`'s, which runs no press.
import type { ReactElement, ReactNode } from 'react';

type Props = Record<string, unknown> & { children?: ReactNode };
/**
 * An element of the page as it stands now: its tag, its attributes and handlers, and its text. One
 * drawn with another `key` than before is another element: the browser takes the old one out.
 */
export interface Drawn {
  readonly tag: string;
  readonly key: string | null;
  readonly props: Props;
  readonly text: string;
}
interface Effect {
  readonly run: () => unknown;
  readonly deps: readonly unknown[] | undefined;
  readonly due: boolean;
  readonly undo: unknown;
}
interface Place {
  readonly type: unknown;
  readonly hooks: unknown[];
}

/** Not React's own: this file stands in for part of it, and so cannot import it. */
const isElement = (node: unknown): node is ReactElement =>
  typeof node === 'object' && node !== null && '$$typeof' in node && 'props' in node;

let place: Place | null = null;
let hook = 0;
let changed = false;

function slot<T>(first: () => T): { readonly hooks: unknown[]; readonly at: number } {
  if (place === null) throw new Error('a hook outside a component');
  const at = hook++;
  if (at === place.hooks.length) place.hooks.push(first());
  return { hooks: place.hooks, at };
}
const same = (a: readonly unknown[] | undefined, b: readonly unknown[] | undefined) =>
  a !== undefined && b !== undefined && a.every((x, i) => Object.is(x, b[i]));

export const hooks = {
  useState<T>(first: T | (() => T)) {
    const { hooks: own, at } = slot(() =>
      typeof first === 'function' ? (first as () => T)() : first,
    );
    const set = (next: T | ((now: T) => T)) => {
      const value = typeof next === 'function' ? (next as (now: T) => T)(own[at] as T) : next;
      if (Object.is(value, own[at])) return;
      own[at] = value;
      changed = true;
    };
    return [own[at] as T, set] as const;
  },
  useRef<T>(first: T) {
    const { hooks: own, at } = slot(() => ({ current: first }));
    return own[at] as { current: T };
  },
  useCallback<T>(fn: T, deps: readonly unknown[]) {
    const { hooks: own, at } = slot(() => ({ fn, deps }));
    const held = own[at] as { fn: T; deps: readonly unknown[] };
    if (!same(held.deps, deps)) own[at] = { fn, deps };
    return (own[at] as { fn: T }).fn;
  },
  useEffect(run: () => unknown, deps?: readonly unknown[]) {
    const { hooks: own, at } = slot((): Effect => ({ run, deps, due: true, undo: undefined }));
    const held = own[at] as Effect;
    if (!held.due && !same(held.deps, deps)) own[at] = { run, deps, due: true, undo: held.undo };
  },
};

/** A press comes this long after what was before it: one sooner is left out (`Button`, ui.tsx). */
const PRESS_AFTER_MS = 500;

/** Draws `root` and keeps it. `pass` lets this much time go by (of vitest's fake timers). */
export async function draw(root: () => ReactNode, pass: (ms: number) => Promise<unknown>) {
  let places = new Map<string, Place>();
  let page: Drawn[] = [];

  function render() {
    changed = false;
    const seen = new Map<string, Place>();
    page = [];
    const walk = (node: ReactNode, path: string): string => {
      if (typeof node === 'string' || typeof node === 'number') return String(node);
      if (Array.isArray(node)) {
        return node
          .map((n, i) => walk(n, `${path}/${isElement(n) && n.key !== null ? n.key : i}`))
          .join('');
      }
      if (!isElement(node)) return '';
      const { type } = node;
      const props = node.props as Props;
      const here = `${path}/${node.key ?? ''}`;
      if (typeof type === 'function') {
        const before = places.get(here);
        const own = before?.type === type ? before : { type, hooks: [] };
        seen.set(here, own);
        [place, hook] = [own, 0];
        const drawn = (type as (p: Props) => ReactNode)(props);
        place = null;
        return walk(drawn, `${here}/${type.name}`);
      }
      if (typeof type === 'string') {
        const at = page.length;
        const ref = props.ref as { current: unknown } | undefined;
        if (ref !== undefined) ref.current = { clientWidth: 600 };
        const { key } = node;
        page.push({ tag: type, key, props, text: '' });
        const text = walk(props.children, `${here}/${type}`);
        page[at] = { tag: type, key, props, text };
        return text;
      }
      // A fragment's children, and what is shown once a lazy part has come; the part itself is not.
      return typeof type === 'symbol' ? walk(props.children, here) : '';
    };
    walk(root(), '');
    places = seen;
    for (const { hooks: own } of seen.values()) {
      own.forEach((held, i) => {
        const effect = held as Effect | null;
        if (typeof effect !== 'object' || effect === null || effect.due !== true) return;
        if (typeof effect.undo === 'function') effect.undo();
        own[i] = { ...effect, due: false, undo: effect.run() };
      });
    }
  }
  /** Lets answers come in and draws again until nothing changes. */
  async function settle(ms = 0) {
    await pass(ms);
    for (let i = 0; changed && i < 50; i++) {
      render();
      await pass(0);
    }
  }
  render();
  changed = true;
  await settle();

  const all = (tag: string) => page.filter((e) => e.tag === tag);
  function one(tag: string, is: (e: Drawn) => boolean): Drawn {
    const found = all(tag).filter(is);
    if (found.length !== 1) throw new Error(`${found.length} such <${tag}> on the page`);
    return found[0] as Drawn;
  }
  const act = async (handler: unknown, event: unknown) => {
    void (handler as (e: unknown) => unknown)(event);
    await settle();
  };
  /** As a browser sends a form, by its button or by Enter: that is a press of its submit button first. */
  async function submit() {
    await settle(PRESS_AFTER_MS);
    let stopped = false;
    const button = one('button', (e) => e.props.type === 'submit');
    if (button.props.disabled === true) return;
    const press = button.props.onClick as ((e: object) => void) | undefined;
    press?.({
      preventDefault() {
        stopped = true;
      },
    });
    if (!stopped) await act(one('form', () => true).props.onSubmit, { preventDefault() {} });
  }
  /**
   * One edit of a field, as the browser tells it: what it then holds, and what the edit put in.
   * React calls `onChange` only when the text is another than before, `onInput` at every edit.
   */
  async function edited(id: string, value: string, inputType: string, data: string | null) {
    const { props } = one('input', (e) => e.props.id === id);
    const field = { value };
    const event = { target: field, currentTarget: field, nativeEvent: { inputType, data } };
    if (props.onInput !== undefined) await act(props.onInput, event);
    else if (props.value !== value) await act(props.onChange, event);
  }
  return {
    all,
    text: () => page[0]?.text ?? '',

    field: (id: string) => one('input', (e) => e.props.id === id).props.value,
    /** Types or pastes `value` over all that stood in the field. */
    type: (id: string, value: string, inputType = 'insertText') =>
      edited(id, value, inputType, value),
    /** Types `put` into what stands in the field, which makes it `value`; or, without it, deletes. */
    edit: (id: string, value: string, put?: string) =>
      put === undefined
        ? edited(id, value, 'deleteContentBackward', null)
        : edited(id, value, 'insertText', put),
    /** An edit that puts nothing of its own in: a cut, an undo or a redo that makes it `value`. */
    turn: (id: string, value: string, by: 'deleteByCut' | 'historyUndo' | 'historyRedo') =>
      edited(id, value, by, null),
    /** The one checkbox of the page. */
    ticked: () => one('input', (e) => e.props.type === 'checkbox').props.checked,
    tick: (checked: boolean) =>
      act(one('input', (e) => e.props.type === 'checkbox').props.onChange, { target: { checked } }),
    press: async (name: string) => {
      await settle(PRESS_AFTER_MS);
      await act(one('button', (e) => e.text === name && e.props.disabled !== true).props.onClick, {
        preventDefault() {},
      });
    },
    submit,
    after: settle,
  };
}
