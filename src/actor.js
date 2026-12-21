'use strict';
// Who is acting in the current web request, so db.log can add "by=<name>" to every audit line.
module.exports = new (require('node:async_hooks').AsyncLocalStorage)();
