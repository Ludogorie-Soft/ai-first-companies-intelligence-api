import type { DirectoryLead } from './types';

const BASE = 'https://www.ngobg.info';

export interface NgoListingRow {
  name: string;
  profileUrl: string;
  oblast?: string;
  settlement?: string;
}

function decode(html: string): string {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

function fieldAfter(html: string, label: string): string | undefined {
  const pattern = new RegExp(`${label}:?</span>\\s*(?:<br\\s*/?>)?\\s*([\\s\\S]*?)(?:</div>|<div)`, 'i');
  const match = html.match(pattern);
  if (!match) return undefined;
  const value = decode(match[1]);
  return value || undefined;
}

function hrefOf(html: string): string | undefined {
  const match = html.match(/href="(https?:\/\/[^"]+)"/i);
  return match?.[1];
}

export function parseNgoListing(html: string): NgoListingRow[] {
  const rows: NgoListingRow[] = [];
  const blocks = html.split(/<div class="orgitem">/i).slice(1);
  for (const block of blocks) {
    const link = block.match(/<h4>\s*<a href="([^"]+)"[^>]*>\s*<strong>([\s\S]*?)<\/strong>/i);
    if (!link) continue;
    const href = link[1];
    const name = decode(link[2]);
    if (!name || !href.includes('/bg/organizations/')) continue;
    const oblast = block.match(/<strong>Област<\/strong>:\s*([^<]+)/i)?.[1]?.trim();
    const settlement = block.match(/<strong>Град\/Село<\/strong>:\s*([^<]+)/i)?.[1]?.trim();
    rows.push({
      name,
      profileUrl: href.startsWith('http') ? href : `${BASE}${href}`,
      oblast,
      settlement,
    });
  }
  return rows;
}

export function listingHasNextNgoPage(html: string, nextPath: string): boolean {
  return html.includes(nextPath);
}

export function parseNgoProfile(html: string, profileUrl: string, listUrl: string): DirectoryLead | null {
  const nameMatch = html.match(/<h4[^>]*class="title"[^>]*>([\s\S]*?)<\/h4>/i)
    ?? html.match(/<meta property="og:title" content="([^"]+)"/i)
    ?? html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)
    ?? html.match(/<title>([\s\S]*?)<\/title>/i);
  const name = nameMatch ? decode(nameMatch[1]) : undefined;
  if (!name) return null;

  const emailBlock = html.match(/Ел\. поща:<\/span>[\s\S]*?(?:mailto:([^"]+)|>([^<]+@[^<]+)<)/i);
  const email = (emailBlock?.[1] || emailBlock?.[2] || fieldAfter(html, 'Ел\\. поща'))?.trim();

  const websiteBlock = html.match(/Интернет страница:<\/span>[\s\S]*?<a href="(https?:\/\/[^"]+)"/i);
  let website = websiteBlock?.[1] || hrefOf(html.slice(html.indexOf('Интернет страница:')));
  if (website && website.includes('ngobg.info')) website = undefined;

  // Contact person is a named individual — never copy it onto the lead.
  return {
    source: 'ngobg',
    name,
    profileUrl,
    listUrl,
    email: email && email.includes('@') ? email : undefined,
    phone: fieldAfter(html, 'Телефони'),
    website,
    address: fieldAfter(html, 'Адрес'),
    settlement: fieldAfter(html, 'Град/Село') ?? fieldAfter(html, 'Област'),
  };
}

export function ngoRegionName(location: string): string {
  const key = location.toLowerCase();
  if (key.includes('софия')) return 'София';
  return location
    .replace(/^\s*(?:област|обл\.)\s+/i, '')
    .replace(/^софийска област$/i, 'София')
    .trim();
}
