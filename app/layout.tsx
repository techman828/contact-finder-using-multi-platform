import type { Metadata } from 'next';
import { Almendra, Nunito } from 'next/font/google';
import './globals.css';

/** Storybook face for the brand and page titles only; everything else is set in Nunito, which stays clear at small sizes. */
const display = Almendra({ subsets: ['latin', 'latin-ext'], weight: '700', variable: '--font-display' });
const body = Nunito({ subsets: ['latin', 'latin-ext'], variable: '--font-body' });

export const metadata: Metadata = {
  title: 'Contact Finder',
  description: 'Find emails and phone numbers from a LinkedIn profile URL',
  icons: {
    icon: "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'><rect width='24' height='24' rx='5' fill='%232563eb'/><circle cx='10.5' cy='10.5' r='5.5' fill='none' stroke='%23fff' stroke-width='2.5'/><path d='M14.7 14.7l4.8 4.8' stroke='%23fff' stroke-width='2.8' stroke-linecap='round'/></svg>",
  },
  robots: { index: false, follow: false },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${display.variable} ${body.variable}`}>
      <body>{children}</body>
    </html>
  );
}
