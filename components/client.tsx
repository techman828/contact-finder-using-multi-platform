'use client';

import { useCallback, useRef, useState } from 'react';

/** fetch JSON with error messages from the API's { error } body (the whole body is on the error's `data`). */
export async function api<T = any>(path: string, opts: { method?: string; body?: unknown; token?: string } = {}): Promise<T> {
  const res = await fetch(path, {
    method: opts.method,
    headers: {
      ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    cache: 'no-store',
  });
  if (res.status === 204) return null as T;
  const data = await res.json().catch(() => ({}));
  // Session expired or access removed while the page was open: go back through sign-in.
  if (res.status === 401 && !path.startsWith('/api/auth/') && typeof window !== 'undefined') window.location.assign('/login');
  if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status, data });
  return data as T;
}

export function useToast() {
  const [msg, setMsg] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const show = useCallback((m: string) => {
    setMsg(m);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setMsg(null), 1800);
  }, []);
  const node = msg ? <div className="toast">{msg}</div> : null;
  return [node, show] as const;
}
