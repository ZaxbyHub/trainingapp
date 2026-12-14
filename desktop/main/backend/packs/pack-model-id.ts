/** Canonical embedding-model comparison: strip through the last '/', casefold. */
export function modelIdMatches(declared: string, expected: string): boolean {
  const canonical = (value: string): string => {
    const slash = value.lastIndexOf('/');
    return (slash >= 0 ? value.slice(slash + 1) : value).trim().toLowerCase();
  };
  const declaredCanonical = canonical(declared);
  const expectedCanonical = canonical(expected);
  return declaredCanonical.length > 0 && declaredCanonical === expectedCanonical;
}

/** Preserve basename aliases, but never collapse two distinct qualified
 * model identities when deciding whether stored vectors share a space. */
export function modelSpaceMatches(stored: string, incoming: string): boolean {
  if (!modelIdMatches(stored, incoming)) return false;
  if (!stored.includes('/') || !incoming.includes('/')) return true;
  return stored.trim().toLowerCase() === incoming.trim().toLowerCase();
}
