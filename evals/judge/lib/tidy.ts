// What must not outlive the process: the temporary folder with the endpoint's key, and the lock file.
// A clean-up runs once, by its owner or, when the process ends first, here. Nothing can run on
// SIGKILL or a power cut: README.md says what is then left.
const pending = new Set<() => void>();

/** Runs `clean` when the process ends, or when the function returned is called, whichever is first. */
export function atEnd(clean: () => void): () => void {
  pending.add(clean);
  return () => {
    if (pending.delete(clean)) clean();
  };
}

function tidy(): void {
  for (const clean of [...pending]) {
    pending.delete(clean);
    try {
      clean();
    } catch (error) {
      console.error(`clean-up: ${error instanceof Error ? error.name : 'error'}`);
    }
  }
}

/** For the runner alone: a signal ends the process at once, clean-ups done. */
export function tidyOnSignals(): void {
  process.on('exit', tidy);
  const codes = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const;
  for (const [signal, code] of Object.entries(codes)) {
    process.on(signal, () => {
      tidy();
      process.exit(code);
    });
  }
}
