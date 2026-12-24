// The review queue's one route (S§5.16), loaded only when it is opened: the files to label, or a sitting
// at one of them. The app shell gives this a key per file, so each has a controller of its own.
import { useState } from 'react';
import { BROWSER_DEPS } from '../../review/deps.ts';
import { FilesController } from '../../review/files.ts';
import { SittingController } from '../../review/sitting.ts';
import { FileList } from './FileList.tsx';
import { Sitting } from './Sitting.tsx';
import './review.css';

export default function ReviewView({
  id,
  onOpen,
  onBack,
  onLeave,
}: {
  /** The file opened; null for the list. */
  id: string | null;
  onOpen: (id: string) => void;
  /** To the list. */
  onBack: () => void;
  /** Out of the queue. */
  onLeave: () => void;
}) {
  const [files] = useState(() => new FilesController(BROWSER_DEPS, onOpen));
  const [sitting] = useState(() => (id === null ? null : new SittingController(id, BROWSER_DEPS)));
  if (sitting === null) return <FileList controller={files} onOpen={onOpen} onBack={onLeave} />;
  return <Sitting controller={sitting} onBack={onBack} />;
}
