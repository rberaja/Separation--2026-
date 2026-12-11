/**
 * Owner (filing entity) view filter. Every property belongs to exactly one of the
 * two partnerships; the owner name is read from the tax returns.
 */
export type OwnerId = 'bi' | 'bi2';
export type OwnerFilter = 'all' | OwnerId;

export const OWNER_FILTER_OPTIONS: readonly { value: OwnerFilter; label: string }[] = [
  { value: 'all', label: 'View Both' },
  { value: 'bi', label: 'Beraja Investments Ltd' },
  { value: 'bi2', label: 'Beraja Investments II Ltd' },
];

export const isOwnerFilter = (value: unknown): value is OwnerFilter => value === 'all' || value === 'bi' || value === 'bi2';

/** Map a tax-return entity name to one of the two owners ('' when it is neither). */
export function ownerOf(entity: string | undefined | null): OwnerId | '' {
  const key = (entity ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  if (!key.includes('beraja investments')) return '';
  return /\bberaja investments (ii|2)\b/.test(key) ? 'bi2' : 'bi';
}

/** True when an entity should be shown under the selected filter. */
export function ownerVisible(filter: OwnerFilter, entity: string | undefined | null): boolean {
  return filter === 'all' || ownerOf(entity) === filter;
}
