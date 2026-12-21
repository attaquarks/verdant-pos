export type FixturePlatform = 'desktop-fixture' | 'android-emulator';
export type Product = { id: string; name: string; stock: string; price: string; version: string | null };
export type Catalog = { user: string; shop: string; today?: string; recovery_protocol?: 'scoped-v1'; items: Product[] };
export type DurableRecoveryAdapter = {
  read(scope: string): Promise<string | null>;
  compareAndSwap(scope: string, expected: string | null, replacement: string | null): Promise<boolean>;
};
export type RecoveryState = {status:'disabled'|'unavailable'|'clear'} |
  {status:'pending';kind:'sale'|'expense'|'collection'} |
  {status:'confirmed';kind:'sale'|'expense'|'collection';receiptId:string};
export type SaleResult = { ok: true; data: { id: string; [key: string]: unknown } };
export type SaleLine = { item: Product; quantity: string };
export type Credit = { id:string; reference:string; customer:string; balance:string; occurred_at:string };
export class VerdantError extends Error { code: string; constructor(code: string, message: string); }
export function saleTotal(lines: SaleLine[]): string;
export function createVerdantClient(options: {
  platform: FixturePlatform;
  fetcher?: typeof fetch;
  newId: () => string;
  onSessionEnd?: () => void;
  recoveryAdapter?: DurableRecoveryAdapter;
}): {
  signIn(email: string, password: string): Promise<Catalog>;
  catalog(): Promise<Catalog>;
  transactionStatus(requestId: string): Promise<{status:'unknown'} | {status:'confirmed'; operation:'post_sale'|'record_expense'|'collect_payment'; data: {id:string; [key:string]:unknown}}>;
  credits(page?:number): Promise<{page:number; has_more:boolean; items:Credit[]}>;
  recordSale(item: Product, quantity: string, payment?: 'cash' | 'digital' | 'credit', customerName?: string): Promise<SaleResult>;
  recordSaleItems(lines: SaleLine[], payment?: 'cash' | 'digital' | 'credit', customerName?: string): Promise<SaleResult>;
  recordExpense(description: string, category: string, amount: string, method?: 'cash' | 'digital'): Promise<SaleResult>;
  collectPayment(credit:Credit, amount:string, method?:'cash'|'digital'):Promise<SaleResult>;
  retrySale(): Promise<SaleResult>;
  retryAction(): Promise<SaleResult>;
  recoveryState(): RecoveryState;
  checkRecovery(): Promise<RecoveryState>;
  retryRecovery(): Promise<RecoveryState>;
  acknowledgeRecovery(): Promise<RecoveryState>;
  signOut(): void;
  hasPendingSale(): boolean;
  hasPendingAction(): boolean;
  pendingKind(): 'sale' | 'expense' | 'collection' | null;
};
