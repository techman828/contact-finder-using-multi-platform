import type { Metadata } from 'next';
import { Alegreya_Sans, Almendra } from 'next/font/google';
import './globals.css';

/** Storybook face for titles only; everything people read or copy is set in Alegreya Sans. */
const display = Almendra({ subsets: ['latin', 'latin-ext'], weight: '700', variable: '--font-display' });
const body = Alegreya_Sans({ subsets: ['latin', 'latin-ext'], weight: ['400', '500', '700'], variable: '--font-body' });

export const metadata: Metadata = {
  title: 'Contact Finder',
  description: 'Find emails and phone numbers from a LinkedIn profile URL',
  icons: {
    icon: "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'><rect width='24' height='24' rx='5' fill='%2312454a'/><path d='M9.5 6a2.5 2.5 0 0 1 5 0M8 8.5h8l.8 8.5H7.2Z' fill='none' stroke='%23fff' stroke-width='1.5'/><path d='M7 18h10v2H7Z' fill='%23fff'/><path d='M12 9.8c1.5 1.7 2 2.6 2 3.6a2 2 0 0 1-4 0c0-1 .5-1.9 2-3.6Z' fill='%23f5b83d'/></svg>",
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
