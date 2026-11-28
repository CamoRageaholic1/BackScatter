/**
 * What an ask or a review pins (ServiceCtx.pinned) is handed out only while the trace is still there, on the memory driver.
 * The tests are the shared suite test/suites/ask-pin-delete.ts (the database driver runs the same ones in
 * test/pg-trace-repo.test.ts). Simulated plant only.
 */
import { memoryKit } from './repo-kits.js';
import { askPinDeleteSuite } from './suites/ask-pin-delete.js';

askPinDeleteSuite(memoryKit);
