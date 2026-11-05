'use strict';

const { projectUi, compareUi } = require('../bin/shared-kernel/ui-view');

// Explicit baseline ownership: read()/wait() never advance this view. Only
// acknowledge a view actually received by its consumer (e.g. the Agent's answer
// to askAgent). A prepared but undelivered view cannot become a diff base.
function createUiView(command) {
  let baseline = null;
  let sequence = 0;
  return {
    present(value, scope) {
      const rawTreeId = `local-ui-${++sequence}`;
      const current = structuredClone(projectUi(command, value, { rawTreeId, scope }));
      const view = compareUi(current, baseline?.value, { base: baseline?.id, rawTreeId });
      return { view: structuredClone(view), acknowledge() { baseline = { id: rawTreeId, value: current }; } };
    },
    reset() { baseline = null; },
  };
}

exports.createUiView = createUiView;
