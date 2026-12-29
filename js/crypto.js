
'use strict';

/* ---------- encoding ---------- */

const enc = new TextEncoder();
const dec = new TextDecoder();

export function b64(buffer) {
  const bytes = buffer instanceof Uint8Array
    ? buffer
    : new Uint8Array(buffer);

  let binary = '';
  const chunkSize = 0x8000;

  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(
      ...bytes.subarray(i, i + chunkSize)
    );
  }

  return btoa(binary);
}

export function unb64(value) {
  if (typeof value !== 'string' || !value) {
    throw new Error('Invalid Base64 value.');
  }

  try {
    return Uint8Array.from(
      atob(value),
      char => char.charCodeAt(0)
    );
  } catch {
    throw new Error('Invalid Base64 encoding.');
  }
}

export function rnd(length) {
  if (!Number.isInteger(length) || length < 1 || length > 65536) {
    throw new Error('Invalid random byte length.');
  }

  return crypto.getRandomValues(
    new Uint8Array(length)
  );
}

/* ---------- secure environment ---------- */

export function hasSecureCrypto() {
  return Boolean(
    globalThis.isSecureContext
    && globalThis.crypto?.subtle
  );
}

function requireSecureCrypto() {
  if (!hasSecureCrypto()) {
    throw new Error(
      'Secure encryption requires HTTPS or localhost.'
    );
  }
}

/* ---------- validation ---------- */

function requireAesKey(key) {
  if (
    !key
    || key.algorithm?.name !== 'AES-GCM'
    || !key.usages?.includes('encrypt')
    || !key.usages?.includes('decrypt')
  ) {
    throw new Error('A valid AES-GCM key is required.');
  }
}

function requirePin(pin) {
  if (
    typeof pin !== 'string'
    || !/^\d{4}(\d{2})?$/.test(pin)
  ) {
    throw new Error('PIN must contain 4 or 6 digits.');
  }
}

function requireDataKey(raw) {
  if (
    !(raw instanceof Uint8Array)
    || raw.length !== 32
  ) {
    throw new Error('AES-256 requires exactly 32 bytes.');
  }
}

/* ---------- PIN verification ---------- */

export async function hashPin(pin, salt) {
  requireSecureCrypto();
  requirePin(pin);

  const saltBytes = typeof salt === 'string'
    ? unb64(salt)
    : salt;

  if (
    !(saltBytes instanceof Uint8Array)
    || saltBytes.length < 16
  ) {
    throw new Error('Invalid PIN salt.');
  }

  const material = await crypto.subtle.importKey(
    'raw',
    enc.encode(pin),
    'PBKDF2',
    false,
    ['deriveBits']
  );

  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: saltBytes,
      iterations: 150000,
      hash: 'SHA-256'
    },
    material,
    256
  );

  return b64(bits);
}

/* ---------- data encryption key ---------- */

export async function generateDataKeyMaterial() {
  requireSecureCrypto();

  const raw = rnd(32);

  try {
    const key = await crypto.subtle.importKey(
      'raw',
      raw,
      { name: 'AES-GCM' },
      false,
      ['encrypt', 'decrypt']
    );

    return { key, raw };
  } catch (error) {
    raw.fill(0);
    throw error;
  }
}

export async function generateDataKey() {
  const material = await generateDataKeyMaterial();

  material.raw.fill(0);

  return material.key;
}

export async function importDataKey(rawKey) {
  requireSecureCrypto();

  const bytes = rawKey instanceof Uint8Array
    ? rawKey
    : unb64(rawKey);

  requireDataKey(bytes);

  return crypto.subtle.importKey(
    'raw',
    bytes,
    { name: 'AES-GCM' },
    false,
    ['encrypt', 'decrypt']
  );
}

/* ---------- authenticated encryption ---------- */

function normalizeAAD(aad) {
  if (aad === undefined || aad === null) {
    return undefined;
  }

  return enc.encode(
    typeof aad === 'string'
      ? aad
      : JSON.stringify(aad)
  );
}

export async function encryptData(value, key, aad) {
  requireSecureCrypto();
  requireAesKey(key);

  const iv = rnd(12);

  const plaintext = enc.encode(
    typeof value === 'string'
      ? value
      : JSON.stringify(value)
  );

  const additionalData = normalizeAAD(aad);

  const ciphertext = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv,
      tagLength: 128,
      ...(additionalData
        ? { additionalData }
        : {})
    },
    key,
    plaintext
  );

  return {
    version: 2,
    algorithm: 'AES-256-GCM',
    iv: b64(iv),
    ciphertext: b64(ciphertext),
    aad: additionalData ? b64(additionalData) : null
  };
}

export async function decryptData(
  encrypted,
  key,
  parseJSON = true,
  expectedAAD
) {
  requireSecureCrypto();
  requireAesKey(key);

  if (
    !encrypted
    || encrypted.algorithm !== 'AES-256-GCM'
    || ![1, 2].includes(encrypted.version)
    || typeof encrypted.iv !== 'string'
    || typeof encrypted.ciphertext !== 'string'
  ) {
    throw new Error('Unsupported encrypted data format.');
  }

  const iv = unb64(encrypted.iv);
  const ciphertext = unb64(encrypted.ciphertext);

  if (iv.length !== 12 || ciphertext.length < 16) {
    throw new Error('Invalid encrypted data.');
  }

  const additionalData = encrypted.version === 2
    ? (
        expectedAAD !== undefined
          ? normalizeAAD(expectedAAD)
          : encrypted.aad
            ? unb64(encrypted.aad)
            : undefined
      )
    : undefined;

  const plaintext = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv,
      tagLength: 128,
      ...(additionalData
        ? { additionalData }
        : {})
    },
    key,
    ciphertext
  );

  const decoded = dec.decode(plaintext);

  return parseJSON
    ? JSON.parse(decoded)
    : decoded;
}

/* ---------- local PIN key protection ---------- */

export async function wrapDataKeyWithPin(
  rawDataKey,
  pin
) {
  requireSecureCrypto();
  requirePin(pin);

  const raw = rawDataKey instanceof Uint8Array
    ? rawDataKey
    : unb64(rawDataKey);

  requireDataKey(raw);

  const salt = rnd(16);
  const iv = rnd(12);

  const material = await crypto.subtle.importKey(
    'raw',
    enc.encode(pin),
    'PBKDF2',
    false,
    ['deriveKey']
  );

  const wrappingKey = await crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt,
      iterations: 600000,
      hash: 'SHA-256'
    },
    material,
    {
      name: 'AES-GCM',
      length: 256
    },
    false,
    ['encrypt']
  );

  const ciphertext = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv,
      tagLength: 128
    },
    wrappingKey,
    raw
  );

  return {
    version: 1,
    type: 'pin-wrapped-dek',
    algorithm: 'PBKDF2-SHA256+AES-256-GCM',
    iterations: 600000,
    salt: b64(salt),
    iv: b64(iv),
    encryptedKey: b64(ciphertext)
  };
}

export async function unwrapDataKeyWithPin(
  envelope,
  pin
) {
  requireSecureCrypto();
  requirePin(pin);

  if (
    envelope?.version !== 1
    || envelope?.type !== 'pin-wrapped-dek'
    || envelope?.algorithm !== 'PBKDF2-SHA256+AES-256-GCM'
    || envelope?.iterations !== 600000
  ) {
    throw new Error('Unsupported local key envelope.');
  }

  const salt = unb64(envelope.salt);
  const iv = unb64(envelope.iv);
  const encryptedKey = unb64(envelope.encryptedKey);

  if (
    salt.length !== 16
    || iv.length !== 12
    || encryptedKey.length !== 48
  ) {
    throw new Error('Invalid local key envelope.');
  }

  const material = await crypto.subtle.importKey(
    'raw',
    enc.encode(pin),
    'PBKDF2',
    false,
    ['deriveKey']
  );

  const wrappingKey = await crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt,
      iterations: envelope.iterations,
      hash: 'SHA-256'
    },
    material,
    {
      name: 'AES-GCM',
      length: 256
    },
    false,
    ['decrypt']
  );

  const raw = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv,
      tagLength: 128
    },
    wrappingKey,
    encryptedKey
  );

  const bytes = new Uint8Array(raw);

  try {
    const key = await importDataKey(bytes);

    return {
      key,
      raw: bytes
    };
  } catch (error) {
    bytes.fill(0);
    throw error;
  }
}

/* ---------- recovery public-key wrapping ---------- */

export async function wrapDataKeyForRecovery(
  rawDataKey,
  publicKeySpkiBase64,
  keyId
) {
  requireSecureCrypto();

  const raw = rawDataKey instanceof Uint8Array
    ? rawDataKey
    : unb64(rawDataKey);

  requireDataKey(raw);

  if (
    typeof publicKeySpkiBase64 !== 'string'
    || !publicKeySpkiBase64
  ) {
    throw new Error('Recovery public key is unavailable.');
  }

  const publicKey = await crypto.subtle.importKey(
    'spki',
    unb64(publicKeySpkiBase64),
    {
      name: 'RSA-OAEP',
      hash: 'SHA-256'
    },
    false,
    ['encrypt']
  );

  if (publicKey.algorithm.modulusLength < 3072) {
    throw new Error(
      'Recovery RSA key must be at least 3072 bits.'
    );
  }

  const encryptedKey = await crypto.subtle.encrypt(
    { name: 'RSA-OAEP' },
    publicKey,
    raw
  );

  return {
    version: 1,
    type: 'recovery-wrapped-dek',
    algorithm: 'RSA-OAEP-SHA256',
    keyId: String(keyId || ''),
    encryptedKey: b64(encryptedKey)
  };
}

/* ---------- WebAuthn biometric key protection ---------- */

function webAuthnBytes(value) {
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }

  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }

  throw new Error('The authenticator returned invalid key material.');
}

function biometricPrfResult(credential) {
  const result = credential
    ?.getClientExtensionResults?.()
    ?.prf
    ?.results
    ?.first;

  if (!result) {
    throw new Error(
      'This authenticator does not provide the secure key feature required for biometric unlock. Your PIN is still available.'
    );
  }

  const bytes = webAuthnBytes(result);

  if (bytes.length !== 32) {
    throw new Error('The authenticator returned an invalid biometric key.');
  }

  return bytes;
}

function biometricCredentialId(value) {
  const bytes = unb64(value);

  if (bytes.length < 16 || bytes.length > 1024) {
    throw new Error('The saved biometric credential is invalid.');
  }

  return bytes;
}

export async function bioSupported() {
  if (
    !globalThis.isSecureContext
    || !navigator.credentials?.create
    || !navigator.credentials?.get
    || !globalThis.PublicKeyCredential
    || typeof PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable !== 'function'
  ) {
    return false;
  }

  try {
    return await PublicKeyCredential
      .isUserVerifyingPlatformAuthenticatorAvailable();
  } catch {
    return false;
  }
}

/*
 * Register a platform authenticator and use its WebAuthn PRF output
 * to encrypt the existing device DEK. The DEK itself is never stored
 * in the credential record or localStorage.
 */
export async function bioRegister(email, rawDataKey) {
  requireSecureCrypto();

  if (!(await bioSupported())) {
    throw new Error('A supported device authenticator is not available.');
  }

  requireDataKey(rawDataKey);

  if (typeof email !== 'string' || !email.trim()) {
    throw new Error('The cloud account email is unavailable.');
  }

  const challenge = rnd(32);
  const userId = rnd(32);
  const prfSalt = rnd(32);
  let prfBytes = null;

  try {
    const credential = await navigator.credentials.create({
      publicKey: {
        challenge,
        rp: {
          name: 'ExpenseTracker',
          id: location.hostname
        },
        user: {
          id: userId,
          name: email.trim().toLowerCase(),
          displayName: 'ExpenseTracker'
        },
        pubKeyCredParams: [
          { type: 'public-key', alg: -7 },
          { type: 'public-key', alg: -257 }
        ],
        timeout: 60000,
        attestation: 'none',
        authenticatorSelection: {
          authenticatorAttachment: 'platform',
          residentKey: 'preferred',
          userVerification: 'required'
        },
        extensions: {
          prf: {
            eval: { first: prfSalt }
          }
        }
      }
    });

    if (!credential?.rawId) {
      throw new Error('The device did not create a biometric credential.');
    }

    const creationPrf = credential.getClientExtensionResults?.()?.prf;

    if (creationPrf?.enabled !== true) {
      throw new Error(
        'Your device authenticator does not support secure biometric key protection (WebAuthn PRF). Use your PIN on this device.'
      );
    }

    // Verify that this exact credential can release its PRF output.
    const assertion = await navigator.credentials.get({
      publicKey: {
        challenge: rnd(32),
        allowCredentials: [{
          type: 'public-key',
          id: credential.rawId
        }],
        userVerification: 'required',
        timeout: 60000,
        extensions: {
          prf: {
            eval: { first: prfSalt }
          }
        }
      }
    });

    prfBytes = biometricPrfResult(assertion);
    const wrappingKey = await crypto.subtle.importKey(
      'raw',
      prfBytes,
      { name: 'AES-GCM' },
      false,
      ['encrypt']
    );
    const iv = rnd(12);
    const encryptedKey = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, tagLength: 128 },
      wrappingKey,
      rawDataKey
    );

    return {
      version: 1,
      type: 'webauthn-prf-wrapped-dek',
      credentialId: b64(new Uint8Array(credential.rawId)),
      prfSalt: b64(prfSalt),
      iv: b64(iv),
      encryptedKey: b64(encryptedKey),
      rpId: location.hostname,
      createdAt: new Date().toISOString()
    };
  } catch (error) {
    if (error?.name === 'NotAllowedError') {
      throw new Error('Biometric setup was cancelled. Your PIN remains unchanged.');
    }
    throw error;
  } finally {
    challenge.fill(0);
    userId.fill(0);
    prfSalt.fill(0);
    prfBytes?.fill(0);
  }
}

/*
 * Require a fresh user-verifying WebAuthn assertion, derive the same
 * credential-scoped PRF output, and decrypt the local DEK envelope.
 */
export async function bioAuth(envelope) {
  requireSecureCrypto();

  if (
    envelope?.version !== 1
    || envelope?.type !== 'webauthn-prf-wrapped-dek'
    || typeof envelope.rpId !== 'string'
    || envelope.rpId !== location.hostname
    || typeof envelope.prfSalt !== 'string'
    || typeof envelope.iv !== 'string'
    || typeof envelope.encryptedKey !== 'string'
  ) {
    throw new Error('The saved biometric key envelope is invalid for this site.');
  }

  const credentialId = biometricCredentialId(envelope.credentialId);
  const prfSalt = unb64(envelope.prfSalt);
  const iv = unb64(envelope.iv);
  const encryptedKey = unb64(envelope.encryptedKey);

  if (
    prfSalt.length !== 32
    || iv.length !== 12
    || encryptedKey.length !== 48
  ) {
    throw new Error('The saved biometric key envelope is damaged.');
  }

  let prfBytes = null;
  let raw = null;

  try {
    const assertion = await navigator.credentials.get({
      publicKey: {
        challenge: rnd(32),
        allowCredentials: [{
          type: 'public-key',
          id: credentialId
        }],
        userVerification: 'required',
        timeout: 60000,
        extensions: {
          prf: {
            eval: { first: prfSalt }
          }
        }
      }
    });

    prfBytes = biometricPrfResult(assertion);
    const wrappingKey = await crypto.subtle.importKey(
      'raw',
      prfBytes,
      { name: 'AES-GCM' },
      false,
      ['decrypt']
    );
    raw = new Uint8Array(await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, tagLength: 128 },
      wrappingKey,
      encryptedKey
    ));

    requireDataKey(raw);
    return raw;
  } catch (error) {
    raw?.fill(0);
    if (error?.name === 'NotAllowedError') {
      throw new Error('Biometric authentication was cancelled or not completed. You can unlock with your PIN.');
    }
    if (error?.name === 'OperationError') {
      throw new Error('Biometric key verification failed. Use your device PIN to unlock.');
    }
    throw error;
  } finally {
    prfBytes?.fill(0);
    prfSalt.fill(0);
  }
}
