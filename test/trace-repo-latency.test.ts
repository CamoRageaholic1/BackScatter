/**
 * Two requests at once over HTTP on the memory driver, every repo call atomic but after a seeded round trip of 0 to 3
 * event loop turns. The tests are the shared suite test/suites/repo-latency.ts (the database driver runs the same ones in
 * test/pg-trace-repo.test.ts). Simulated plant only (src/multi/sim.ts).
 */
import { memoryKit } from './repo-kits.js';
import { latencySuite } from './suites/repo-latency.js';

latencySuite(memoryKit);
