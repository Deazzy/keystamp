'use strict';
// Builds the C++ SDK's self-check, or uses the one named by SDK_CPP_SELFTEST (GitHub builds it with
// CMake on Windows; not a KEYSTAMP_ name, because _tmpenv.js clears those). Returns its path, or null
// without a C++17 compiler, libcurl and OpenSSL. A self-check that should build but doesn't prints why,
// and the tests that run it fail.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

module.exports = function buildCpp(dir, src = path.join(__dirname, '..', 'sdk', 'cpp', 'selftest', 'selftest.cpp')) {
  if (process.env.SDK_CPP_SELFTEST) return path.resolve(process.env.SDK_CPP_SELFTEST);
  const works = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 180_000, killSignal: 'SIGKILL' });
  const cxx = ['c++', 'g++', 'clang++'].find((c) => works(c, ['--version']).status === 0);
  if (!cxx) return null;
  const inc = ['/opt/homebrew/opt/openssl@3', '/usr/local/opt/openssl@3'].flatMap((d) => (fs.existsSync(d) ? [`-I${d}/include`, `-L${d}/lib`] : []));
  const cc = (src, exe) => works(cxx, ['-std=c++17', '-O1', ...inc, '-o', exe, src, '-lcurl', '-lcrypto', '-lpthread']);
  const probe = path.join(dir, 'probe.cpp'), exe = path.join(dir, 'cpp-selftest');
  fs.writeFileSync(probe, '#include <curl/curl.h>\n#include <openssl/evp.h>\nint main() { curl_global_init(0); EVP_MD_CTX_free(EVP_MD_CTX_new()); }\n');
  if (cc(probe, path.join(dir, 'probe')).status !== 0) return null;
  const b = cc(src, exe);
  if (b.status !== 0) console.log(b.stderr, b.error || '');
  return exe;
};
