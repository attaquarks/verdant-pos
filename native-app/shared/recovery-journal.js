// Fixture-only recovery prototype. No storage driver, UI or production wiring.
// The future native adapter must implement protected, crash-safe, atomic
// reserve and compare-and-remove, with one marker per authenticated scope.
// Never store passwords, tokens, customer details, amounts or request bodies here.
const UUID = /^[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;
const OPERATIONS = new Set(['post_sale', 'record_expense', 'collect_payment']);

function validMarker(value) {
  return value && typeof value === 'object' && Object.keys(value).length === 2 &&
    typeof value.requestId === 'string' && UUID.test(value.requestId) && OPERATIONS.has(value.operation);
}

export function createRecoveryJournal({ identity, adapter, lookup }) {
  if (!identity || typeof identity.user !== 'string' || typeof identity.shop !== 'string' ||
      !UUID.test(identity.user) || !UUID.test(identity.shop) || typeof lookup !== 'function' ||
      ['read','reserve','release'].some(method => typeof adapter?.[method] !== 'function')) {
    throw new Error('Recovery requires an authenticated shop and protected storage.');
  }
  // identity must come from the authenticated fixture catalog, never a form field.
  const scope = `${identity.user.toLowerCase()}:${identity.shop.toLowerCase()}`;
  return Object.freeze({
    // Await the durable reservation before sending a transaction. 'blocked'
    // means do not attempt a different write, even after sign-out or restart.
    async reserve(requestId, operation) {
      const marker = { requestId, operation };
      if (!validMarker(marker)) throw new Error('Invalid recovery reference.');
      return (await adapter.reserve(scope, Object.freeze(marker))) === true ? 'reserved' : 'blocked';
    },
    // Read-only server lookup. No automatic write, replay, deletion on logout,
    // or timeout-based forgetting. Errors and mismatches preserve the marker.
    async reconcile() {
      const stored = await adapter.read(scope);
      if (stored === null) return { status: 'clear' };
      if (!validMarker(stored)) throw new Error('The saved recovery reference could not be read.');
      const marker = Object.freeze({ requestId: stored.requestId, operation: stored.operation });
      const result = await lookup(marker.requestId);
      if (result?.status === 'unknown') return { status: 'unknown', operation: marker.operation };
      if (result?.status !== 'confirmed' || result.operation !== marker.operation ||
          typeof result.data?.id !== 'string' || !UUID.test(result.data.id)) {
        throw new Error('The saved transaction could not be confirmed.');
      }
      if ((await adapter.release(scope, marker)) !== true) return { status: 'recheck' };
      return { status: 'confirmed', operation: marker.operation, receiptId: result.data.id };
    },
  });
}
