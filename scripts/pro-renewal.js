'use strict';
// The Pro renewal rule now lives in src/pro-sign.js.
// Kept so older notes and commands that require this file still work.
const { renewal, DAY, YEAR, WINDOW } = require('../src/pro-sign');

module.exports = { renewal, DAY, YEAR, WINDOW };
