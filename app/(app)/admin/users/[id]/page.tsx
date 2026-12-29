import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import IntegrationKeysView from '@/components/IntegrationKeysView';
import PageHeader from '@/components/PageHeader';
import SettingsView from '@/components/SettingsView';
import { approvedUserOrRedirect } from '@/lib/session';
import { getUser } from '@/lib/users';

export const metadata: Metadata = { title: 'Manage API keys · Contact Finder' };

/** Admins only: another user's provider API keys (with their provider settings) and integration keys. */
export default async function ManageUserKeysPage({ params }: { params: Promise<{ id: string }> }) {
  const admin = await approvedUserOrRedirect();
  if (admin.role !== 'admin') redirect('/');
  const { id } = await params;
  if (!/^[1-9]\d{0,8}$/.test(id)) notFound();
  if (Number(id) === admin.id) redirect('/settings');
  const user = await getUser(Number(id)).catch((e) => (e?.status === 404 ? notFound() : Promise.reject(e)));

  return (
    <>
      <PageHeader title={<>API keys of {user.name}</>} back={<Link href="/admin">← Users</Link>}>
        <p>{user.email} · You are editing this user&apos;s account. Changes apply to their searches right away.</p>
      </PageHeader>
      {user.status !== 'approved' && (
        <p className="hint">This account is {user.status === 'pending' ? 'waiting for approval' : 'disabled'}, so its keys can&apos;t be used right now.</p>
      )}
      <IntegrationKeysView managedUser={{ id: user.id, name: user.name }} />
      <h2 className="section-title">Provider API keys and settings</h2>
      <SettingsView endpoint={`/api/admin/users/${user.id}/settings`} />
    </>
  );
}
