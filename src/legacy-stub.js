'use strict';
// Stands in for libraries that cannot run on Node 0.12 (ssh2, megajs) in the
// webOS 4 build; those protocols are reported as unsupported (src/server/caps.js).
throw Object.assign(new Error('Not available on this TV'), { code: 'ENOTSUP' });
