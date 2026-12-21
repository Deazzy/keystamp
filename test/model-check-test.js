'use strict';
// Model checking: every ordering of logins, heartbeats, releases, admin actions and the passing of
// time, up to a few steps deep, against the real code and database. See test/model/explore.js.
// The planted-bug check (npm run test:mutants) proves this file catches real mistakes.
require('./_tmpenv'); // must load first: throwaway DB + keys
const db = require('../src/db');
const { setClock } = require('../src/licensing');
const { runModels } = require('./model/explore');
const { models } = require('./model/core-models');

console.log('model check: core seats, floating seats, bans, expiry, trials, login challenges');
runModels(models(), { open: db.open, setClock });
