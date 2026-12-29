import type { ReactNode } from 'react';
import Lantern from './Lantern';
import Scene from './Scene';

/** Full-page valley with one card: sign in, register, waiting for approval. */
export default function AuthShell({ children }: { children: ReactNode }) {
  return (
    <main className="auth-page">
      <Scene variant="full" />
      <div className="auth-panel">
        <div className="brand"><Lantern size={32} /> Contact Finder</div>
        {children}
      </div>
    </main>
  );
}
