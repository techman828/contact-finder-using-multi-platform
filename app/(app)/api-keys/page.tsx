import type { Metadata } from 'next';
import IntegrationKeysView from '@/components/IntegrationKeysView';

export const metadata: Metadata = { title: 'API Keys · Contact Finder' };

export default function ApiKeysPage() {
  return <IntegrationKeysView />;
}
