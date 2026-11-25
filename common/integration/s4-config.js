'use strict';

const cds = require('@sap/cds');

const config = () => cds.env.aaml?.s4 || {};

const readMode = () => config().readMode || config().mode || 'mock';
const postingMode = () => config().postingMode || config().mode || 'mock';
const casePostingMode = () => config().casePostingMode || postingMode();
const sharedNursingPostingMode = () =>
  config().sharedNursingPostingMode || postingMode();

const remoteReadsEnabled = () => readMode() === 'remote';

const remotePostingEnabled = scenario => {
  if (scenario === 'NursingShared') {
    return sharedNursingPostingMode() === 'remote';
  }

  const isCase = ['Normal', 'NuclearConsumption', 'NuclearWaste'].includes(scenario);
  return (isCase ? casePostingMode() : postingMode()) === 'remote';
};

module.exports = {
  readMode,
  postingMode,
  casePostingMode,
  sharedNursingPostingMode,
  remoteReadsEnabled,
  remotePostingEnabled
};