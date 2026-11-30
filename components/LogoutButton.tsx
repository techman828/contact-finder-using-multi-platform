'use client';

import { useState } from 'react';

export default function LogoutButton({ className = 'btn small ghost' }: { className?: string }) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      className={className}
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        await fetch('/api/auth/logout', { method: 'POST' }).catch(() => {});
        window.location.assign('/login');
      }}
    >
      Sign out
    </button>
  );
}
