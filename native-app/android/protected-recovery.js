import { requireNativeModule } from 'expo';

// Never substitute memory or web storage when the native module is missing.
export const protectedRecovery = {
  read: scope => requireNativeModule('VerdantRecovery').read(scope),
  compareAndSwap: (scope, expected, replacement) => requireNativeModule('VerdantRecovery').compareAndSwap(scope, expected, replacement),
};
