import { videoTitle } from '../shared/titles';

export function pageTitle(): string {
  const headings = document.querySelectorAll('h1');
  return videoTitle(
    navigator.mediaSession?.metadata?.title,
    document.querySelector<HTMLMetaElement>('meta[property="og:title"]')?.content,
    document.querySelector<HTMLMetaElement>('meta[name="twitter:title"]')?.content,
    headings.length === 1 ? headings[0]?.textContent ?? undefined : undefined,
    document.title,
  );
}
