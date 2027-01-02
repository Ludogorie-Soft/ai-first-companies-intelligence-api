import { completeLlm } from '../lib/llmClient';
import type { CrawledPage } from '../worker/crawl';

export interface ValidatedEmail {
  email: string;
  type: 'primary' | 'secondary' | 'personal';
  personal_domain: boolean;
  domain_match: boolean;
  confidence: number;
}

export interface EmailValidationResult {
  verified: string[];
  unverified: ValidatedEmail[];
  no_emails_found: boolean;
  notes?: string;
}

type CallFn = (systemPrompt: string, userContent: string) => Promise<string>;

const SYSTEM_PROMPT_TEMPLATE = `You are a B2B data assistant for Bulgarian companies.

Classify these already-extracted emails for {{companyName}} ({{domain}}).

For each email set: type (primary/secondary/personal), personal_domain (true if abv.bg/gmail/yahoo etc), domain_match (true if matches {{domain}}).

OUTPUT (JSON only):
{
  "emails": [
    { "email": "...", "type": "primary|secondary|personal", "personal_domain": false, "domain_match": true, "confidence": 0-100 }
  ],
  "no_emails_found": false
}`;

const CONFIDENCE_THRESHOLD = 70;

function buildSystemPrompt(companyName: string, domain: string): string {
  return SYSTEM_PROMPT_TEMPLATE
    .replace(/\{\{companyName\}\}/g, companyName)
    .replace(/\{\{domain\}\}/g, domain);
}

async function callGroqApi(systemPrompt: string, userContent: string): Promise<string> {
  return completeLlm({
    system: systemPrompt,
    user: userContent,
    tier: 'fast',
    maxTokens: 256,
    json: true,
    label: 'email-validation',
  });
}

function parseResponse(raw: string): EmailValidationResult {
  const cleaned = raw
    .replace(/^```(?:json)?\n?/, '')
    .replace(/\n?```$/, '')
    .match(/\{[\s\S]*\}/);

  if (!cleaned) {
    return { verified: [], unverified: [], no_emails_found: true };
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(cleaned[0]) as Record<string, unknown>;
  } catch {
    return { verified: [], unverified: [], no_emails_found: true };
  }

  const rawEmails = Array.isArray(parsed.emails) ? parsed.emails as unknown[] : [];
  const verified: string[] = [];
  const unverified: ValidatedEmail[] = [];

  for (const item of rawEmails) {
    if (!item || typeof item !== 'object') continue;
    const e = item as Record<string, unknown>;
    const email = typeof e.email === 'string' ? e.email.trim().toLowerCase() : '';
    if (!email || !email.includes('@')) continue;

    const validated: ValidatedEmail = {
      email,
      type: (e.type === 'primary' || e.type === 'secondary' || e.type === 'personal')
        ? e.type
        : 'secondary',
      personal_domain: Boolean(e.personal_domain),
      domain_match: e.domain_match !== false,
      confidence: typeof e.confidence === 'number' ? e.confidence : 0,
    };

    if (validated.confidence >= CONFIDENCE_THRESHOLD) {
      verified.push(email);
    } else {
      unverified.push(validated);
    }
  }

  return {
    verified,
    unverified,
    no_emails_found: Boolean(parsed.no_emails_found) || verified.length + unverified.length === 0,
    notes: typeof parsed.notes === 'string' ? parsed.notes : undefined,
  };
}

// Picks the best page to validate: prefers contact/about URLs, falls back to
// whichever page has the most email addresses.
export function selectPageForValidation(pages: CrawledPage[]): CrawledPage | undefined {
  const withHtml = pages.filter((p) => p.html && p.html.length > 100);
  if (withHtml.length === 0) return undefined;

  const contact = withHtml.find((p) =>
    /kontakt|contact|about|za-nas|about-us|\bcontacte?\b/i.test(p.url),
  );
  if (contact) return contact;

  return withHtml.sort((a, b) => b.emails.length - a.emails.length)[0];
}

export async function validateEmails(
  companyName: string,
  domain: string,
  emails: string[],
  callFn: CallFn = callGroqApi,
): Promise<EmailValidationResult> {
  const systemPrompt = buildSystemPrompt(companyName, domain);
  const userContent = `Emails found: ${emails.join(', ')}`;

  const raw = await callFn(systemPrompt, userContent);
  return parseResponse(raw);
}
