// Compile-time: the recorder's `secrets` must be written out, even when empty (a keyless local
// endpoint), so no caller stores a key by forgetting it.
import { recordRun } from '../src/index.ts';
import { MemoryRunStore } from '../src/testing.ts';

const store = new MemoryRunStore();
// @ts-expect-error: secrets is required
recordRun({ store, profileId: 1 });
recordRun({ store, profileId: 1, secrets: [] });
recordRun({ store, profileId: 1, secrets: [null] });
