// Unit tests are 100% offline: any network attempt fails the test run.
const blocked = () => {
  throw new Error('network access is forbidden in unit tests');
};
globalThis.fetch = blocked as unknown as typeof fetch;
