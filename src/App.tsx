import { useEffect } from 'react';
import { initAsphaltSquadRaces } from './game/engine.ts';

export default function App() {
  useEffect(() => {
    const cleanup = initAsphaltSquadRaces();
    return () => {
      if (typeof cleanup === 'function') cleanup();
    };
  }, []);

  return null;
}
