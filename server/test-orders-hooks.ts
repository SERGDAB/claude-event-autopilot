// P2 H1: wiring for test-orders mode (server/test-orders.ts), imported once from server/plugins.ts. Kept apart because
// test-orders.ts is imported by purchase.ts inside the guard -> purchase import cycle and must not touch guard.ts at
// import time.
import { registerHooks } from './hooks.js';
import { addGuardAfter, addGuardCheck } from './guard.js';
import { testOrdersAfter, testOrdersCardCheck, testOrdersHooks } from './test-orders.js';

registerHooks(testOrdersHooks);
addGuardCheck(testOrdersCardCheck);
addGuardAfter(testOrdersAfter);

export {};
