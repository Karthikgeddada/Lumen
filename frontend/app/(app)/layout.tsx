'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '../../lib/auth';
import { Shell } from '../../components/Shell';

export default function AppLayout({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth();
  const router = useRouter();

  useEffect(() => {
    if (loading) return;
    if (!user) {
      router.replace('/sign-in');
      return;
    }
    // A fresh account that left onboarding before creating its workspace has
    // zero memberships — every page would 404 ("Workspace not found"). Send
    // them to onboarding's create-workspace step; existing users pass through.
    if (user.memberships && user.memberships.length === 0) {
      router.replace('/onboarding?create=1');
    }
  }, [user, loading, router]);

  if (loading || !user) {
    return (
      <div className="auth-wrap">
        <div className="spinner" />
      </div>
    );
  }

  return <Shell>{children}</Shell>;
}
