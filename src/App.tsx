import { useEffect } from 'react';
import { initAsphaltSquadRaces } from './game/engine.ts';

export default function App() {
  useEffect(() => {
    initAsphaltSquadRaces();
  }, []);

  return null;
}
