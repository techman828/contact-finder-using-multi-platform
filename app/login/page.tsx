import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import AuthForm from '@/components/AuthForm';
import { currentUser } from '@/lib/session';

export const metadata: Metadata = { title: 'Sign in · Contact Finder' };

export default async function LoginPage() {
  const user = await currentUser();
  if (user) redirect(user.status === 'approved' ? '/' : '/pending');
  return <AuthForm mode="login" />;
}
