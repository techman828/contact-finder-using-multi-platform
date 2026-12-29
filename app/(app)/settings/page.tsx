import type { Metadata } from 'next';
import PageHeader from '@/components/PageHeader';
import SettingsView from '@/components/SettingsView';

export const metadata: Metadata = { title: 'Settings · Contact Finder' };

export default function SettingsPage() {
  return (
    <>
      <PageHeader title="Settings">
        <p>Choose who searches for contacts, and in what order. Changes save automatically.</p>
      </PageHeader>
      <SettingsView />
    </>
  );
}
