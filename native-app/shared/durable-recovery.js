// Fixture-only single pending transaction per authenticated user + shop.
// Never supply an unprotected adapter in an app. The store must compare and
// swap atomically across processes and report success only after durable commit.
export const UUID = /^[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;
export const routes = Object.freeze({ post_sale: '/sales', record_expense: '/expenses', collect_payment: '/credits' });
export const kinds = Object.freeze({ post_sale: 'sale', record_expense: 'expense', collect_payment: 'collection' });
export const scopeOf = value => typeof value?.user === 'string' && typeof value?.shop === 'string' && UUID.test(value.user) && UUID.test(value.shop)
  ? `${value.user.toLowerCase()}:${value.shop.toLowerCase()}` : null;

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const hasFields = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => hasOwn(value, key));
const text = (v, max) => typeof v === 'string' && v.length <= max;
const amount = (v, scale) => typeof v === 'string' && (scale === 3 ? /^(0|[1-9]\d{0,8})(\.\d{1,3})?$/ : /^(0|[1-9]\d{0,11})(\.\d{1,2})?$/).test(v);
const method = v => v === 'cash' || v === 'digital';
const base = ['version', 'state', 'requestId', 'operation'];
function valid(entry) {
  if (entry?.version !== 1 || typeof entry.requestId !== 'string' || !UUID.test(entry.requestId) || !hasOwn(routes, entry.operation)) return false;
  if (entry.state === 'confirmed') return hasFields(entry, [...base, 'receiptId']) && typeof entry.receiptId === 'string' && UUID.test(entry.receiptId);
  if (entry.state !== 'pending' || !hasFields(entry, [...base, 'body']) || !text(entry.body, 24000)) return false;
  const body = JSON.parse(entry.body);
  if (body?.request_id !== entry.requestId) return false;
  switch (entry.operation) {
    case 'post_sale':
      return hasFields(body, ['request_id','items','payment_method','customer_name','customer_contact','note']) &&
        (method(body.payment_method) || body.payment_method === 'credit') && body.customer_contact === null && body.note === null &&
        (body.payment_method === 'credit' ? text(body.customer_name, 160) && !!body.customer_name.trim() : body.customer_name === null) &&
        Array.isArray(body.items) && body.items.length > 0 && body.items.length <= 100 && body.items.every(i =>
          hasFields(i, ['product_id','quantity','unit_price','discount']) && typeof i.product_id === 'string' && UUID.test(i.product_id) &&
          amount(i.quantity, 3) && amount(i.unit_price, 2) && i.discount === '0');
    case 'record_expense':
      return hasFields(body, ['request_id','description','category','amount','method','occurred_on']) &&
        text(body.description, 240) && text(body.category, 80) && amount(body.amount, 2) && method(body.method) &&
        typeof body.occurred_on === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.occurred_on);
    case 'collect_payment':
      return hasFields(body, ['request_id','sale_id','amount','method','note']) && typeof body.sale_id === 'string' && UUID.test(body.sale_id) &&
        amount(body.amount, 2) && method(body.method) && body.note === null;
    default: return false;
  }
}

export function createDurableRecovery(adapter, scope) {
  const [user, shop, extra] = scope?.split(':') ?? [];
  if (extra !== undefined || scopeOf({user, shop}) !== scope || !scope || typeof adapter?.read !== 'function' || typeof adapter?.compareAndSwap !== 'function')
    throw new Error('Protected recovery storage is unavailable.');
  function wrap(value) {
    if (!valid(value)) throw new Error('The saved transaction could not be read.');
    return Object.freeze({ value: Object.freeze(value), raw: JSON.stringify(value) });
  }
  async function replace(expected, next) {
    if ((await adapter.compareAndSwap(scope, expected?.raw ?? null, next?.raw ?? null)) !== true)
      throw new Error('The saved transaction changed. Check its status again.');
    return next;
  }
  return Object.freeze({
    async read() {
      const raw = await adapter.read(scope);
      if (raw === null) return null;
      if (!text(raw, 96000)) throw new Error('The saved transaction could not be read.');
      const value = JSON.parse(raw);
      // Retain the exact storage representation for compare-and-swap, even if
      // a future adapter changes how the outer envelope is formatted.
      return Object.freeze({ value: wrap(value).value, raw });
    },
    reserve(requestId, operation, body) {
      return replace(null, wrap({version: 1, state: 'pending', requestId, operation, body}));
    },
    confirm(expected, receiptId) {
      if (expected?.value.state !== 'pending') throw new Error('No pending transaction.');
      const { requestId, operation } = expected.value;
      // Keep only the receipt marker after confirmation. It remains durable
      // until the operator acknowledges seeing it, including after a restart.
      return replace(expected, wrap({version: 1, state: 'confirmed', requestId, operation, receiptId}));
    },
    acknowledge(expected) {
      if (expected?.value.state !== 'confirmed') throw new Error('No confirmed receipt to acknowledge.');
      return replace(expected, null);
    },
  });
}
