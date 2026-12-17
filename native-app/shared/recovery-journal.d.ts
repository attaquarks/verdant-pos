type Operation = 'post_sale' | 'record_expense' | 'collect_payment';
export type RecoveryMarker = Readonly<{ requestId: string; operation: Operation }>;
export type RecoveryStorage = {
  read(scope: string): Promise<RecoveryMarker | null>;
  reserve(scope: string, marker: RecoveryMarker): Promise<boolean>;
  release(scope: string, marker: RecoveryMarker): Promise<boolean>;
};
export type RecoveryStatus = { status: 'clear' | 'recheck' } |
  { status: 'unknown'; operation: Operation } |
  { status: 'confirmed'; operation: Operation; receiptId: string };
export function createRecoveryJournal(options: {
  identity: { user: string; shop: string };
  adapter: RecoveryStorage;
  lookup(requestId: string): Promise<unknown>;
}): Readonly<{
  reserve(requestId: string, operation: Operation): Promise<'reserved' | 'blocked'>;
  reconcile(): Promise<RecoveryStatus>;
}>;
