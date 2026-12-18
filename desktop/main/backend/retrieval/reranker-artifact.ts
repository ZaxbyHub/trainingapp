// #413: this required tester.2 asset passes its manifest checksum but uses
// mean pooling and the wrong scoring head. This is a denylist, not a claim
// that an unknown export is trained or that its scores are calibrated.
const REJECTED_ETTIN_SHA256 = '7cc81f8a4892070370db3beb67b3c25bafd002c479074a656c48da060bfd2f59';

export function assertRerankerDigest(sha256: string): void {
  if (sha256.toLowerCase() === REJECTED_ETTIN_SHA256) {
    throw new Error('Rejected defective Ettin scoring graph (#413). Rebuild with desktop/scripts/export-ettin.py.');
  }
}
