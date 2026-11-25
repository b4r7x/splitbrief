const fs = require('node:fs');
const { syncBuiltinESMExports } = require('node:module');

const { openSync, closeSync, fsyncSync } = fs;
const stateTemps = new Map();
const timestamp = 1_700_000_000;
let verifyDecision;

fs.openSync = (path, ...args) => {
  const fd = openSync(path, ...args);
  if (typeof path === 'string' && path.includes('/.state.json.tmp.')) stateTemps.set(fd, path);
  return fd;
};

fs.closeSync = (fd) => {
  stateTemps.delete(fd);
  return closeSync(fd);
};

fs.fsyncSync = (fd) => {
  const path = stateTemps.get(fd);
  if (path !== undefined) {
    const state = JSON.parse(fs.readFileSync(path, 'utf8'));
    const consult = state.lineages?.T001?.consultRecords.at(-1);
    if (state.phase === 'escalating' && consult?.action === 'verify' && consult.revision === 2) {
      if (verifyDecision === undefined) {
        fs.futimesSync(fd, timestamp, timestamp);
        verifyDecision = publication(fd, state.stateRevision);
      } else if (state.stateRevision === verifyDecision.revision + 1) {
        fs.futimesSync(fd, timestamp, timestamp);
        fs.writeFileSync(
          process.env.SPLITBRIEF_TEST_REWRITE_DISPATCH,
          JSON.stringify({ verifyDecision, nextSave: publication(fd, state.stateRevision) }),
        );
      }
    }
  }
  return fsyncSync(fd);
};

function publication(fd, revision) {
  const { size, mtimeNs } = fs.fstatSync(fd, { bigint: true });
  return { revision, size: Number(size), mtimeNs: mtimeNs.toString() };
}

syncBuiltinESMExports();
