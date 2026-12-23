// The refusal clause, on a scripted server: a model cannot be made to refuse on demand, so this is
// never reported as a live result. The stream's shape is the documented one; no refusal has been
// recorded (evals/wire). Each of the two model steps of a search is refused once.
import type { RefusalShot } from './adapter-checks.ts';
import type { Ledger } from './ledger.ts';
import { CARD_PRICES, openSession } from './live.ts';
import { answerTo, MODEL, SCRIPTED_KEY, startModelServer } from './model-server.ts';
import { asksOf } from './tap.ts';

/** Books nothing: no provider is asked. */
export const NO_MONEY: Ledger = {
  spentNanos: () => 0,
  leftNanos: () => 0,
  reserve: () => 0,
  settle: () => {},
  refused: () => false,
};

export async function runRefusals(): Promise<RefusalShot[]> {
  let refuse: RefusalShot['step'] | null = null;
  const server = await startModelServer((body) =>
    refuse !== null && asksOf(body) === refuse
      ? { text: '', stop: 'refusal' }
      : { text: answerTo(body) },
  );
  try {
    const session = await openSession({
      baseUrl: server.baseUrl,
      model: MODEL,
      keyText: SCRIPTED_KEY,
      ledger: NO_MONEY,
      prices: CARD_PRICES,
    });
    try {
      const shots: RefusalShot[] = [];
      for (const step of ['interpret', 'judge'] as const) {
        refuse = step;
        shots.push({ step, unit: await session.search(`refusal ${step}`) });
      }
      return shots;
    } finally {
      await session.close();
    }
  } finally {
    await server.close();
  }
}
