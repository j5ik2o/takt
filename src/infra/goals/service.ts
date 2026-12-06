// Compatibility surface for legacy recovery callers and existing tests.
// Production goal registration goes through registrationBoundary.ts, which
// owns preparation and commit and is the only public registration gateway.
export * from './registrationService.js';
