/** The app's emblem: a lit lantern. Decorative; pair it with text. */
export default function Lantern({ size = 26 }: { size?: number }) {
  return (
    <svg className="lantern" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d="M9 5a3 3 0 0 1 6 0" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <path d="M7 8l2-3h6l2 3ZM6.5 19h11v2.4h-11Z" fill="currentColor" />
      <path d="M7.6 8.8h8.8l.9 9.4H6.7Z" className="lantern-glass" stroke="currentColor" strokeWidth="1.4" />
      <path d="M12 10.6c1.7 1.9 2.3 2.9 2.3 4a2.3 2.3 0 0 1-4.6 0c0-1.1.6-2.1 2.3-4Z" className="lantern-flame" />
    </svg>
  );
}
