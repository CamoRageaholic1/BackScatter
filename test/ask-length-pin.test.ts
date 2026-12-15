/**
 * One ask, one length, on the memory driver. The tests are the shared suite test/suites/ask-length-pin.ts (the database
 * driver runs the same ones in test/pg-trace-repo.test.ts). Simulated plant only.
 */
import { memoryKit } from './repo-kits.js';
import { askLengthPinSuite } from './suites/ask-length-pin.js';

askLengthPinSuite(memoryKit);
