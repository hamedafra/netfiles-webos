'use strict';

const CMD = {
  NEGOTIATE: 0, SESSION_SETUP: 1, LOGOFF: 2, TREE_CONNECT: 3, TREE_DISCONNECT: 4,
  CREATE: 5, CLOSE: 6, FLUSH: 7, READ: 8, WRITE: 9, LOCK: 10, IOCTL: 11, CANCEL: 12,
  ECHO: 13, QUERY_DIRECTORY: 14, CHANGE_NOTIFY: 15, QUERY_INFO: 16, SET_INFO: 17,
};

const STATUS = {
  SUCCESS: 0x00000000,
  PENDING: 0x00000103,
  BUFFER_OVERFLOW: 0x80000005,
  NO_MORE_FILES: 0x80000006,
  MORE_PROCESSING_REQUIRED: 0xc0000016,
  END_OF_FILE: 0xc0000011,
};

// status -> [code, message]
const NAMES = {
  0xc0000022: ['EACCES', 'Access denied'],
  0xc000006d: ['EAUTH', 'Wrong user name or password'],
  0xc000006e: ['EAUTH', 'Account restriction'],
  0xc0000071: ['EAUTH', 'Password expired'],
  0xc0000072: ['EAUTH', 'Account disabled'],
  0xc0000234: ['EAUTH', 'Account locked out'],
  0xc000015b: ['EAUTH', 'Logon type not granted'],
  0xc0000034: ['ENOENT', 'File not found'],
  0xc000003a: ['ENOENT', 'Path not found'],
  0xc0000033: ['EINVAL', 'Invalid file name'],
  0xc00000cc: ['ENOENT', 'Share not found'],
  0xc0000035: ['EEXIST', 'Already exists'],
  0xc0000101: ['ENOTEMPTY', 'Folder is not empty'],
  0xc0000043: ['EBUSY', 'File is in use'],
  0xc0000103: ['ENOTDIR', 'Not a folder'],
  0xc00000ba: ['EISDIR', 'Is a folder'],
  0xc0000056: ['EBUSY', 'Delete pending'],
  0xc000007f: ['ENOSPC', 'Disk full'],
  0xc00000bb: ['ENOTSUP', 'Not supported'],
  0xc000000d: ['EINVAL', 'Invalid parameter'],
  0xc0000010: ['EINVAL', 'Invalid request'],
  0xc0000203: ['ESESSION', 'Session deleted'],
  0xc000035c: ['ESESSION', 'Session expired'],
  0xc00000c9: ['ESESSION', 'Share disconnected'],
  0xc0000128: ['ESESSION', 'File closed'],
  0xc0000008: ['ESESSION', 'Invalid handle'],
  0xc00000b5: ['ETIMEDOUT', 'I/O timeout'],
  0xc0000257: ['EHOSTUNREACH', 'Path not covered (DFS)'],
  0xc0000064: ['EAUTH', 'No such user'],
  0xc00000c3: ['EPROTO', 'Invalid network response'],
  0xc000019c: ['EINVAL', 'File corrupt'],
  0xc0000120: ['ECANCELED', 'Cancelled'],
  0xc000009a: ['ENOMEM', 'Server out of resources'],
  0xc0000017: ['ENOMEM', 'Server out of memory'],
  0xc00000d0: ['EXDEV', 'Cannot rename across shares'],
  0xc0000466: ['EBUSY', 'Server unavailable'],
  0xc000a100: ['EAUTH', 'Server requires signing or encryption'],
};

class SMBError extends Error {
  constructor(message, status) {
    let code = typeof status === 'string' ? status : 'EIO';
    let text = message;
    if (typeof status === 'number') {
      const n = NAMES[status];
      if (n) { code = n[0]; text = text || n[1]; }
      text = text || 'SMB error 0x' + (status >>> 0).toString(16);
    }
    super(text || 'SMB error');
    this.code = code;
    if (typeof status === 'number') this.status = status;
  }
}

module.exports = { CMD, STATUS, SMBError };
