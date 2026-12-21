// Native app foundation: fixture endpoints ONLY. Never point this code at a real shop.
// Only a platform-supplied protected adapter may persist fixture transactions.
// Auth tokens and credentials stay in memory; no real-shop use is supported.
import { createDurableRecovery, kinds, routes, scopeOf, UUID } from './durable-recovery.js';
const FIXTURE_KEY = 'sb_publishable_verdant_e2e_local_only';
const QUANTITY = /^(?:0|[1-9]\d{0,8})(?:\.\d{1,3})?$/;
const PRICE = /^(?:0|[1-9]\d{0,11})(?:\.\d{1,2})?$/;
const MAX_CENTS = BigInt('99999999999999');

export class VerdantError extends Error {
  constructor(code, message) { super(message); this.name = 'VerdantError'; this.code = code; }
}

// Match the existing ledger: round each line half-up to paisa, then sum.
// Integer arithmetic avoids floating-point rounding errors for large amounts.
export function saleTotal(lines) {
  if (!Array.isArray(lines) || !lines.length || lines.length > 100) throw new VerdantError('INVALID_SALE', 'Add at least one product.');
  let total = BigInt(0); const seen = new Set();
  const fixed = (value, scale) => { const [whole, fraction = ''] = String(value).split('.'); return BigInt(whole + fraction.padEnd(scale, '0')); };
  for (const line of lines) {
    const item = line?.item, quantity = String(line?.quantity ?? ''), price = String(item?.price ?? '');
    if (!item || !UUID.test(item.id || '') || seen.has(item.id) || !QUANTITY.test(quantity) ||
        !PRICE.test(price) || !/[1-9]/.test(quantity) || !QUANTITY.test(String(item.stock ?? '')))
      throw new VerdantError('INVALID_SALE', 'Check the products and quantities.');
    if (fixed(quantity, 3) > fixed(String(item.stock), 3))
      throw new VerdantError('INSUFFICIENT_STOCK', 'The quantity is greater than the available stock.');
    seen.add(item.id);
    const cents = (fixed(quantity, 3) * fixed(price, 2) + BigInt(500)) / BigInt(1000);
    if (cents > MAX_CENTS) throw new VerdantError('INVALID_SALE', 'Sale amount is too large.');
    total += cents;
    if (total > MAX_CENTS) throw new VerdantError('INVALID_SALE', 'Sale amount is too large.');
  }
  const raw = total.toString().padStart(3, '0');
  return raw.slice(0, -2) + '.' + raw.slice(-2);
}

export function createVerdantClient({ platform, fetcher = fetch, newId, onSessionEnd = () => {}, recoveryAdapter = null }) {
  // Android tests use adb reverse so loopback reaches the isolated test host.
  // No domain names, live URLs or caller-selected URLs can enter this test-only version.
  const host = ['android-emulator', 'desktop-fixture'].includes(platform) ? '127.0.0.1' : null;
  if (!host || typeof fetcher !== 'function' || typeof newId !== 'function') throw new Error('Fixture configuration required.');
  const api = `http://${host}:3000/api/native/v1`;
  const auth = `http://${host}:54321/auth/v1/token?grant_type=password`;
  let token = null, generation = 0, controller = new AbortController(), pending = null, sending = false, shopToday = null;
  let scope = null, store = null, saved = null, storageReady = false;
  function reset(notify = false) {
    controller.abort(); controller = new AbortController(); generation++; token = null; pending = null; sending = false; shopToday = null;
    scope = null; store = null; saved = null; storageReady = false;
    if (notify) onSessionEnd();
  }
  function check(snapshot) {
    if (snapshot !== generation) throw new VerdantError('SESSION_CHANGED', 'The session changed.');
  }
  async function readJSON(response) {
    try { return await response.json(); } catch { throw new VerdantError('INVALID_RESPONSE', 'The server response could not be read.'); }
  }
  async function signIn(email, password) {
    reset();
    const snapshot = generation;
    if (typeof email !== 'string' || typeof password !== 'string' || !email || !password)
      throw new VerdantError('LOGIN_REQUIRED', 'Enter the test email and password.');
    // Auth test accepts only the explicitly synthetic fixture domain.
    if (!email.toLowerCase().endsWith('@verdant-fixture.test'))
      throw new VerdantError('FIXTURE_ONLY', 'Only synthetic test accounts can sign in here.');
    const response = await fetcher(auth, { method: 'POST', headers: { apikey: FIXTURE_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }), signal: controller.signal, credentials: 'omit', cache: 'no-store', redirect: 'error' });
    check(snapshot);
    if (!response.ok) throw new VerdantError('LOGIN_FAILED', 'Could not sign in to the test shop.');
    const body = await readJSON(response);
    check(snapshot);
    if (typeof body.access_token !== 'string' || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(body.access_token) || body.access_token.length > 8192)
      throw new VerdantError('INVALID_RESPONSE', 'The sign-in response was invalid.');
    token = body.access_token;
    try {
      const result = await catalog();
      if (recoveryAdapter && result.recovery_protocol === 'scoped-v1') {
        store = createDurableRecovery(recoveryAdapter, scope);
        try { await loadSaved(snapshot); } catch { check(snapshot); /* allow reads; no writes */ }
      }
      check(snapshot);
      return result;
    } catch (error) { if (snapshot === generation) reset(true); throw error; }
  }
  async function request(path, init = {}) {
    const snapshot = generation;
    if (!token) throw new VerdantError('SIGNED_OUT', 'Sign in to continue.');
    const headers = { ...(init.headers || {}), Authorization: `Bearer ${token}` };
    const response = await fetcher(api + path, { ...init, headers, signal: controller.signal,
      credentials: 'omit', cache: 'no-store', redirect: 'error' });
    check(snapshot);
    if (response.status === 401 || response.status === 403) {
      reset(true);
      throw new VerdantError('ACCESS_ENDED', 'Shop access ended. Sign in again.');
    }
    if (!response.ok) throw new VerdantError('REQUEST_FAILED', `Request could not be confirmed (${response.status}).`);
    return { response, snapshot };
  }
  async function catalog() {
    const { response, snapshot } = await request('/catalog');
    const result = await readJSON(response); check(snapshot);
    if (!result || typeof result.user !== 'string' || typeof result.shop !== 'string' || !Array.isArray(result.items) ||
        result.items.some(item => !UUID.test(item.id || '') || typeof item.name !== 'string' ||
          !QUANTITY.test(String(item.stock)) || !PRICE.test(String(item.price))))
      throw new VerdantError('INVALID_RESPONSE', 'The stock response was invalid.');
    const currentScope = scopeOf(result);
    if (!currentScope) throw new VerdantError('INVALID_RESPONSE', 'The shop identity could not be read.');
    if (scope !== null && currentScope !== scope) {
      reset(true);
      throw new VerdantError('SHOP_CHANGED', 'The active shop changed. Sign in again.');
    }
    scope = currentScope;
    shopToday = typeof result.today === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(result.today) ? result.today : null;
    return result;
  }
  const scopeHeaders = () => recoveryAdapter ? { 'X-Verdant-Fixture-Scope': scope } : {};
  async function transactionStatus(requestId) {
    if (!UUID.test(requestId || '')) throw new VerdantError('INVALID_REQUEST_ID', 'Invalid transaction reference.');
    const {response, snapshot} = await request(`/${recoveryAdapter ? 'recovery' : 'transactions'}/${requestId}`, {headers: scopeHeaders()});
    const result = await readJSON(response); check(snapshot);
    if (result?.status === 'unknown') return {status:'unknown'};
    if (result?.status !== 'confirmed' || !['post_sale','record_expense','collect_payment'].includes(result.operation) ||
        typeof result.data?.id !== 'string' || !UUID.test(result.data.id))
      throw new VerdantError('INVALID_RESPONSE', 'The transaction status could not be read.');
    return result;
  }
  async function credits(page = 1) {
    if (!Number.isInteger(page) || page < 1 || page > 1000) throw new VerdantError('INVALID_PAGE', 'Invalid page.');
    const {response,snapshot}=await request(`/credits?page=${page}`);
    const result=await readJSON(response);check(snapshot);
    if (!result || result.page!==page || typeof result.has_more!=='boolean' || !Array.isArray(result.items) ||
      result.items.some(item=>!UUID.test(item.id||'') || typeof item.reference!=='string' ||
        typeof item.customer!=='string' || !PRICE.test(String(item.balance)) || !/[1-9]/.test(String(item.balance))))
      throw new VerdantError('INVALID_RESPONSE','The udhaar list could not be read.');
    return result;
  }
  function ensureNew() {
    if (!token) throw new VerdantError('SIGNED_OUT', 'Sign in to continue.');
    if (sending || pending || saved || (recoveryAdapter && !storageReady))
      throw new VerdantError('SALE_PENDING', 'Check the previous transaction or recovery storage before starting another.');
  }
  function recoveryState() {
    if (!recoveryAdapter) return {status:'disabled'};
    if (!storageReady) return {status:'unavailable'};
    if (!saved) return {status:'clear'};
    const {state, operation, receiptId} = saved.value;
    return state === 'confirmed' ? {status:state, kind:kinds[operation], receiptId} : {status:state, kind:kinds[operation]};
  }
  async function storageOperation(snapshot, action) {
    try {
      const entry = await action(); check(snapshot);
      saved = entry; storageReady = true;
      return entry;
    } catch (error) {
      if (snapshot !== generation) throw new VerdantError('SESSION_CHANGED', 'The session changed.');
      saved = null; storageReady = false;
      throw new VerdantError('RECOVERY_STORAGE', 'Protected recovery was not confirmed. Check recovery before starting another transaction.');
    }
  }
  async function loadSaved(snapshot) {
    if (!store) throw new VerdantError('RECOVERY_UNSUPPORTED', 'This fixture server does not support protected recovery.');
    return storageOperation(snapshot, () => store.read());
  }
  async function sendSaved(entry, snapshot) {
    check(snapshot);
    const { body, operation } = entry.value;
    const { response } = await request(`/recovery${routes[operation]}`, {method:'POST', headers:{'Content-Type':'application/json', ...scopeHeaders()}, body});
    const result = await readJSON(response); check(snapshot);
    if (result?.ok !== true || typeof result.data?.id !== 'string' || !UUID.test(result.data.id))
      throw new VerdantError('SALE_UNCONFIRMED', 'The transaction could not be confirmed. Check its status.');
    await storageOperation(snapshot, () => store.confirm(entry, result.data.id));
    return result;
  }
  async function start(action, snapshot) {
    if (!recoveryAdapter) { pending = action; return sendPending(); }
    sending = true;
    try {
      const {request_id} = JSON.parse(action.body);
      const operation = Object.keys(routes).find(key => routes[key] === action.route);
      const entry = await storageOperation(snapshot, () => store.reserve(request_id, operation, action.body));
      return await sendSaved(entry, snapshot);
    } finally { if (snapshot === generation) sending = false; }
  }
  // Sign-in reads only local state. Check performs a GET; Retry first checks
  // the receipt and only explicitly resends when the result is still unknown.
  async function runRecovery(mode) {
    if (!token) throw new VerdantError('SIGNED_OUT', 'Sign in to continue.');
    if (sending) throw new VerdantError('SALE_IN_PROGRESS', 'Please wait for the transaction to finish.');
    const snapshot = generation;
    sending = true;
    try {
      if (mode === 'ack') {
        // Acknowledge only the exact receipt already displayed, never a newly
        // read one that could have been written by another process.
        if (!saved || saved.value.state !== 'confirmed') throw new VerdantError('NO_RECEIPT', 'There is no confirmed receipt to acknowledge.');
        const displayed = saved;
        await storageOperation(snapshot, () => store.acknowledge(displayed));
        return recoveryState();
      }
      const displayed = saved;
      const entry = await loadSaved(snapshot); check(snapshot);
      if (mode === 'retry' && (displayed?.value.state !== 'pending' || entry?.raw !== displayed.raw))
        throw new VerdantError('RECOVERY_CHANGED', 'The saved transaction changed. Check it again before retrying.');
      if (!entry || entry.value.state === 'confirmed') return recoveryState();
      const result = await transactionStatus(entry.value.requestId); check(snapshot);
      if (result.status === 'confirmed') {
        if (result.operation !== entry.value.operation)
          throw new VerdantError('INVALID_RESPONSE', 'The saved transaction could not be confirmed.');
        await storageOperation(snapshot, () => store.confirm(entry, result.data.id));
      } else if (mode === 'retry') {
        await sendSaved(entry, snapshot);
      }
      return recoveryState();
    } finally { if (snapshot === generation) sending = false; }
  }
  async function sendPending() {
    if (sending) throw new VerdantError('SALE_IN_PROGRESS', 'Please wait for the transaction to finish.');
    if (!pending) throw new VerdantError('NO_PENDING_SALE', 'There is no transaction to retry.');
    const { body, route } = pending, snapshot = generation; sending = true;
    try {
      const { response } = await request(route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
      const result = await readJSON(response); check(snapshot);
      if (result?.ok !== true || typeof result.data?.id !== 'string')
        throw new VerdantError('SALE_UNCONFIRMED', 'The transaction could not be confirmed. Retry the same request.');
      pending = null; return result;
    } finally { if (snapshot === generation) sending = false; }
  }
  async function recordSaleItems(lines, payment = 'cash', customerName = '') {
    ensureNew();
    saleTotal(lines);
    if (!['cash', 'digital', 'credit'].includes(payment)) throw new VerdantError('INVALID_SALE', 'Check the payment method.');
    if (payment === 'credit' && (typeof customerName !== 'string' || !customerName.trim() || customerName.trim().length > 160))
      throw new VerdantError('CUSTOMER_REQUIRED', 'Enter a customer name for udhaar.');
    const customer = payment === 'credit' ? customerName.trim() : null;
    // Freeze the draft before awaiting the current catalog, so a UI change cannot
    // modify the request after review. Only the server chooses the active shop.
    const draft = lines.map(({item, quantity}) => ({item:{...item}, quantity:String(quantity)}));
    const snapshot = generation; sending = true;
    let action;
    try {
      const latest = await catalog(); check(snapshot);
      const checked = draft.map(line => {
        const current = latest.items.find(item => item.id === line.item.id);
        if (!current || current.price !== line.item.price)
          throw new VerdantError('PRODUCT_CHANGED', 'A product or price changed. Refresh and review the sale.');
        return {item:current, quantity:line.quantity};
      });
      saleTotal(checked); // Verify current stock, using exact integer arithmetic.
      const requestId = newId();
      if (!UUID.test(requestId || '')) throw new VerdantError('NO_SALE_ID', 'Could not safely start the sale.');
      // Preserve this exact request until confirmed. No offline sales queue.
      action = { route: '/sales', body: JSON.stringify({ request_id: requestId,
        items: checked.map(({item, quantity}) => ({product_id:item.id, quantity,unit_price:String(item.price),discount:'0'})),
        payment_method: payment, customer_name: customer, customer_contact: null, note: null }) };
    } finally { if (snapshot === generation) sending = false; }
    return start(action, snapshot);
  }
  async function recordSale(item, quantity, payment = 'cash', customerName = '') {
    return recordSaleItems([{item, quantity}], payment, customerName);
  }
  async function recordExpense(description, category, amount, method = 'cash') {
    ensureNew();
    if (!shopToday) throw new VerdantError('DATE_UNAVAILABLE', 'Refresh the shop before recording an expense.');
    if (typeof description !== 'string' || description.trim().length < 3 || description.trim().length > 240 ||
        typeof category !== 'string' || !category.trim() || category.trim().length > 80 ||
        !/^(?:0|[1-9]\d{0,11})(?:\.\d{1,2})?$/.test(String(amount)) || Number(amount) <= 0 ||
        !['cash', 'digital'].includes(method))
      throw new VerdantError('INVALID_EXPENSE', 'Check the expense details.');
    const requestId = newId();
    if (!UUID.test(requestId || '')) throw new VerdantError('NO_SALE_ID', 'Could not safely start the expense.');
    return start({ route: '/expenses', body: JSON.stringify({ request_id: requestId, description: description.trim(),
      category: category.trim(), amount: String(amount), method, occurred_on: shopToday }) }, generation);
  }
  async function collectPayment(credit, amount, method='cash') {
    ensureNew();
    const value=String(amount), due=String(credit?.balance ?? '');
    const cents=v=>{const [whole,fraction='']=v.split('.');return BigInt(whole+fraction.padEnd(2,'0'));};
    if (!credit || !UUID.test(credit.id||'') || !PRICE.test(due) || !PRICE.test(value) || !/[1-9]/.test(value) ||
        cents(value)>cents(due) || !['cash','digital'].includes(method))
      throw new VerdantError('INVALID_COLLECTION','Check the amount and balance due.');
    const requestId=newId();
    if(!UUID.test(requestId||''))throw new VerdantError('NO_SALE_ID','Could not safely start the collection.');
    return start({route:'/credits',body:JSON.stringify({request_id:requestId,sale_id:credit.id,amount:value,method,note:null})}, generation);
  }
  const actionBlocked = () => pending !== null || !!(recoveryAdapter && token && (saved || !storageReady));
  const requireMemoryRetry = () => recoveryAdapter ? Promise.reject(new VerdantError('RECOVERY_REQUIRED', 'Use the protected recovery controls.')) : sendPending();
  return Object.freeze({ signIn, catalog, credits, transactionStatus, recordSale, recordSaleItems, recordExpense, collectPayment, retrySale: requireMemoryRetry, retryAction: requireMemoryRetry,
    recoveryState, checkRecovery: () => runRecovery('check'), retryRecovery: () => runRecovery('retry'), acknowledgeRecovery: () => runRecovery('ack'),
    signOut: () => reset(true), hasPendingSale: actionBlocked, hasPendingAction: actionBlocked,
    pendingKind: () => saved ? kinds[saved.value.operation] : pending ? (pending.route === '/expenses' ? 'expense' : pending.route === '/credits' ? 'collection' : 'sale') : null });
}
