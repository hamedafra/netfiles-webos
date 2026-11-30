'use strict';
// Small runtime fills for the older Node versions on webOS 5/6 (Node 8.12):
// globals that libraries expect (megajs uses globalThis, URL, URLSearchParams).
/* global globalThis */
if (typeof globalThis === 'undefined') global.globalThis = global;
const url = require('url');
if (typeof global.URL === 'undefined' && url.URL) global.URL = url.URL;
if (typeof global.URLSearchParams === 'undefined' && url.URLSearchParams) global.URLSearchParams = url.URLSearchParams;
const util = require('util');
if (typeof global.TextDecoder === 'undefined' && util.TextDecoder) global.TextDecoder = util.TextDecoder;
if (typeof global.TextEncoder === 'undefined' && util.TextEncoder) global.TextEncoder = util.TextEncoder;
