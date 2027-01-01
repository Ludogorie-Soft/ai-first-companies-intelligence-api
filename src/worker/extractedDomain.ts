import { createHash } from 'crypto';

/**
 * Synthetic domain for a candidate that has no website.
 *
 * The previous ID hex-encoded the first few characters of the name and then
 * cut the result to 16 hex digits — about four Cyrillic letters — so distinct
 * names such as "АДВОКАТ ДОНКА КОСТОВА" and "АДВОКАТ ПЛАМЕН МАНОЛОВ" collided
 * and `createMany({ skipDuplicates: true })` kept only one of them.
 *
 * SHA-256 over the identity fields keeps the `extracted-<hash>.local` shape
 * while making two different companies land on different IDs. The same
 * company always hashes to the same ID, so a repeated persist is a no-op.
 */
export function extractedLocalDomain(input: {
  name?: string | null;
  phone?: string | null;
  email?: string | null;
  sourceUrl?: string | null;
}): string {
  // NUL separators stop "ab"+"c" from hashing the same as "a"+"bc".
  const payload = [
    input.name ?? '',
    input.phone ?? '',
    input.email ?? '',
    input.sourceUrl ?? '',
  ].join('\0');
  const hash = createHash('sha256').update(payload, 'utf8').digest('hex').slice(0, 16);
  return `extracted-${hash}.local`;
}

/** True for the synthetic IDs assigned to candidates that have no website. */
export function isContactOnlyDomain(domain: string): boolean {
  return domain.toLowerCase().endsWith('.local');
}
