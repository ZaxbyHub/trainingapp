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
