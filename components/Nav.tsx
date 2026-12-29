'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import Lantern from './Lantern';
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
  const isCurrent = (href: string) => path === href || (href !== '/' && path.startsWith(`${href}/`));
  return (
    <header className="topbar">
      <Link href="/" className="brand"><Lantern /> Contact Finder</Link>
      <nav className="tabs" aria-label="Main">
        {links.map((l) => (
          <Link key={l.href} href={l.href} className="tab" aria-current={isCurrent(l.href) ? 'page' : undefined}>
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
