'use strict';
// Offline license files: for machines that can't reach the server (air-gapped labs, planes,
// factory floors). The server signs a small JSON document naming the key, the machine and a
// "valid until" date. The app checks the signature with the product public key, exactly like an
// online reply, so the file can't be edited or moved to another machine. No network needed.
const kc = require('./crypto');
const db = require('./db');
const cfg = require('./config');

// Build the signed file for an already-validated key + machine. `days` caps how long it lasts;
// it never outlives the key itself.
function issue(product, row, hwid, days) {
  row = db.startKeyClock(row); // a first-use key starts its clock here too, so the file can't outlive it
  const issued = db.now();
  // The key's own offline_days is capped, so a customer always gets a file. Days typed by an admin
  // are refused when out of range.
  let validUntil = days === row.offline_days ? Math.min(issued + Math.round(days * 86_400), db.MAX_EXPIRY) : db.expiryAt(issued, days);
  if (row.expires != null) validUntil = Math.min(validUntil, row.expires);
  const data = JSON.stringify({
    v: cfg.proto,
    t: 'offline',
    product: product.id,
    key: row.key,
    hwid,
    plan: row.plan,
    kind: db.keyKind(row),
    features: db.parseFeatures(row.features),
    meta: db.metaOf(row),
    expires: row.expires == null ? 0 : row.expires,
    issued,
    valid_until: validUntil,
  });
  const sig = kc.sign(product, data).toString('base64');
  db.noteOfflineIssue(row.key, hwid, validUntil); // here, so files made by an admin hold the seat too
  return { file: JSON.stringify({ format: 'keystamp-license-v1', data, sig }, null, 2) + '\n', validUntil };
}

module.exports = { issue };
