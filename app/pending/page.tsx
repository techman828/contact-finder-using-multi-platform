import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import AuthShell from '@/components/AuthShell';
import LogoutButton from '@/components/LogoutButton';
import { currentUser } from '@/lib/session';

export const metadata: Metadata = { title: 'Waiting for approval · Contact Finder' };

/** Signed in, but not (or no longer) authorized by an admin. */
export default async function PendingPage() {
  const user = await currentUser();
  if (!user) redirect('/login');
  if (user.status === 'approved') redirect('/');
  const disabled = user.status === 'disabled';
  return (
    <AuthShell>
      <div className="card auth-card">
        <h1>{disabled ? 'Access removed' : 'Waiting for approval'}</h1>
        <p>
          {disabled
            ? 'An administrator has disabled your account. Contact them if you think this is a mistake.'
            : 'Your account has been created. An administrator needs to approve it before you can use Contact Finder. Check back later.'}
        </p>
        <p className="muted">Signed in as {user.email}</p>
        <LogoutButton className="btn" />
      </div>
    </AuthShell>
  );
}
