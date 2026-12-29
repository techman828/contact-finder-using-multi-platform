import type { ReactNode } from 'react';
import Scene from './Scene';

/** Title and introduction of an inner page, with a glimpse of the valley on the right. */
export default function PageHeader({ title, back, children }: { title: ReactNode; back?: ReactNode; children?: ReactNode }) {
  return (
    <header className="page-header">
      <Scene variant="band" />
      <div className="page-header-text">
        {back}
        <h1>{title}</h1>
        {children}
      </div>
    </header>
  );
}
