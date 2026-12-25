'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import LogoutButton from './LogoutButton';

const LINKS = [
  { href: '/', label: 'Search' },
  { href: '/settings', label: 'Settings' },
  { href: '/api-keys', label: 'API Keys' },
  { href: '/api-docs', label: 'API Docs' },
];

export default function Nav({ user }: { user: { name: string; email: string; isAdmin: boolean } }) {
  const path = usePathname();
  const links = user.isAdmin ? [...LINKS, { href: '/admin', label: 'Users' }] : LINKS;
  return (
    <header className="topbar">
      <Link href="/" className="brand">Contact Finder</Link>
      <nav className="tabs">
        {links.map((l) => (
          <Link key={l.href} href={l.href} className={`tab ${path === l.href || (l.href !== '/' && path.startsWith(`${l.href}/`)) ? 'active' : ''}`}>
            {l.label}
          </Link>
        ))}
      </nav>
      <div className="account">
        <span className="account-name" title={user.email}>{user.name}</span>
        <LogoutButton />
      </div>
    </header>
  );
}
