// Imported for its effect, before any schema is made: zod then reads with plain functions and never
// asks whether it may make code from text. The web app's pages do not allow that (S§5.15), and the
// question alone counts as a breach of their policy.
import { z } from 'zod';

z.config({ jitless: true });
