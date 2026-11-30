import Nav from '@/components/Nav';
import { approvedUserOrRedirect } from '@/lib/session';

/** Everything in this group requires a signed-in user that an admin has approved. */
export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const user = await approvedUserOrRedirect();
  return (
    <>
      <Nav user={{ name: user.name, email: user.email, isAdmin: user.role === 'admin' }} />
      <main>{children}</main>
    </>
  );
}
