'use strict';
// OAuth app registrations for the cloud backends. These are *public* client
// IDs (installed-app / PKCE clients), safe to ship in an open-source app.
// See docs/cloud-setup.md for how to create them. Empty = provider disabled.
module.exports = {
  google: {
    clientId: '',
    // Google "Desktop app" clients get a secret that Google documents as not confidential.
    clientSecret: '',
  },
  onedrive: {
    clientId: '',
  },
  dropbox: {
    clientId: '', // the Dropbox "App key"
  },
};
