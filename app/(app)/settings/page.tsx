import type { Metadata } from 'next';
import PageHeader from '@/components/PageHeader';
import SettingsView from '@/components/SettingsView';

export const metadata: Metadata = { title: 'Settings · Contact Finder' };

export default function SettingsPage() {
  return (
    <>
      <PageHeader title="Settings">
        <p>Choose which services look for contacts, in what order, and with which API keys.</p>
      </PageHeader>
      <SettingsView />
    </>
  );
}
