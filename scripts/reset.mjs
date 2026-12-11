import { openStore } from '../src/store.mjs';

const caseId = process.argv[2] || 'archived-y';
const store = openStore();
try {
  store.reset(caseId);
  console.log('Reset synthetic queue, evidence and memory for ' + caseId + '.');
} finally {
  store.close();
}
