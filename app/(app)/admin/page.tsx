import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import AdminUsersView from '@/components/AdminUsersView';
import { approvedUserOrRedirect } from '@/lib/session';

export const metadata: Metadata = { title: 'Users · Contact Finder' };

export default async function AdminPage() {
  const user = await approvedUserOrRedirect();
  if (user.role !== 'admin') redirect('/');
  return <AdminUsersView currentUserId={user.id} />;
}
