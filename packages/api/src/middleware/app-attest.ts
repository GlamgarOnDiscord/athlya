/**
 * Apple App Attest verification (issue #659), dependency-free.
 *
 * App Attest replaces DeviceCheck on iOS when the device supports it: the
 * app generates a key in the Secure Enclave, Apple attests it once, and
 * every sign-in then carries an assertion signed by that key over the
 * same request hash Play Integrity uses on Android. Unlike a DeviceCheck
 * token, an assertion is bound to the request and cannot be replayed.
 *
 *   • {@link verifyAppAttestation} checks the one-time attestation
 *     (Apple's "Validating apps that connect to your server", steps 1-9):
 *     the x5c chain up to the Apple App Attestation Root CA, the nonce
 *     extension, the key id, the App ID hash, a zero counter, the AAGUID
 *     of the expected environment and the credential id. It returns the
 *     public key to keep.
 *   • {@link verifyAppAssertion} checks one assertion against the kept
 *     key: the signature over SHA-256(authenticatorData ‖ clientDataHash),
 *     the App ID hash and a counter above the stored one.
 *
 * `clientDataHash` is SHA-256 of the UTF-8 challenge string, which is how
 * `@expo/app-integrity` calls `DCAppAttestService` on the device.
 *
 * Only the DER and CBOR shapes App Attest produces are parsed: definite
 * lengths, the certificate fields read below, and the CBOR major types
 * of an attestation or an assertion object.
 */

/** Apple App Attestation Root CA, valid until 2045-03-15. SHA-256 fingerprint
 * 1C:B9:82:3B:A2:8B:A6:AD:2D:33:A0:06:94:1D:E2:AE:4F:51:3E:F1:D4:E8:31:B9:F7:E0:FA:7B:62:42:C9:32. */
export const APPLE_APP_ATTEST_ROOT_CA_PEM = `-----BEGIN CERTIFICATE-----
MIICITCCAaegAwIBAgIQC/O+DvHN0uD7jG5yH2IXmDAKBggqhkjOPQQDAzBSMSYw
JAYDVQQDDB1BcHBsZSBBcHAgQXR0ZXN0YXRpb24gUm9vdCBDQTETMBEGA1UECgwK
QXBwbGUgSW5jLjETMBEGA1UECAwKQ2FsaWZvcm5pYTAeFw0yMDAzMTgxODMyNTNa
Fw00NTAzMTUwMDAwMDBaMFIxJjAkBgNVBAMMHUFwcGxlIEFwcCBBdHRlc3RhdGlv
biBSb290IENBMRMwEQYDVQQKDApBcHBsZSBJbmMuMRMwEQYDVQQIDApDYWxpZm9y
bmlhMHYwEAYHKoZIzj0CAQYFK4EEACIDYgAERTHhmLW07ATaFQIEVwTtT4dyctdh
NbJhFs/Ii2FdCgAHGbpphY3+d8qjuDngIN3WVhQUBHAoMeQ/cLiP1sOUtgjqK9au
Yen1mMEvRq9Sk3Jm5X8U62H+xTD3FE9TgS41o0IwQDAPBgNVHRMBAf8EBTADAQH/
MB0GA1UdDgQWBBSskRBTM72+aEH/pwyp5frq5eWKoTAOBgNVHQ8BAf8EBAMCAQYw
CgYIKoZIzj0EAwMDaAAwZQIwQgFGnByvsiVbpTKwSga0kP0e8EeDS4+sQmTvb7vn
53O5+FRXgeLhpJ06ysC5PrOyAjEAp5U4xDgEgllF7En3VcE3iexZZtKeYnpqtijV
oyFraWVIyd/dganmrduC1bmTBGwD
-----END CERTIFICATE-----`;

export type AppAttestEnvironment = 'production' | 'development';

/** AAGUID of an attestation: `appattest` + seven zero bytes, or `appattestdevelop`. */
const AAGUID: Record<AppAttestEnvironment, Uint8Array> = {
  production: concat(new TextEncoder().encode('appattest'), new Uint8Array(7)),
  development: new TextEncoder().encode('appattestdevelop'),
};

/** OID 1.2.840.113635.100.8.2, the App Attest nonce extension. */
const NONCE_EXTENSION_OID = '1.2.840.113635.100.8.2';

const OID_EC_PUBLIC_KEY = '1.2.840.10045.2.1';
const OID_P256 = '1.2.840.10045.3.1.7';
const OID_P384 = '1.3.132.0.34';
const OID_ECDSA_SHA256 = '1.2.840.10045.4.3.2';
const OID_ECDSA_SHA384 = '1.2.840.10045.4.3.3';

/** Largest attestation or assertion accepted, base64 decoded. */
export const MAX_APP_ATTEST_BYTES = 12_288;

/** Why a verification failed; logged, never sent to the client. */
export class AppAttestError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'AppAttestError';
  }
}

/** The key kept after a valid attestation. */
export interface AppAttestKey {
  /** Uncompressed P-256 point (65 bytes), base64. */
  readonly publicKey: string;
  /** Last counter seen: 0 after the attestation. */
  readonly counter: number;
  /** Receipt Apple returned with the attestation, base64, for fraud-metric follow-ups. */
  readonly receipt: string;
}

export interface AppAttestConfig {
  /** `<Team ID>.<bundle id>`, the App ID Apple hashes into `rpIdHash`. */
  readonly appId: string;
  readonly environment: AppAttestEnvironment;
  /** Root to chain to. Defaults to {@link APPLE_APP_ATTEST_ROOT_CA_PEM}; tests inject their own. */
  readonly rootCaPem?: string;
}

/* ------------------------------------------------------------------ */
/*  Bytes                                                              */
/* ------------------------------------------------------------------ */

function concat(...parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

/** Decode standard or URL-safe base64, padded or not. */
export function base64ToBytes(value: string): Uint8Array<ArrayBuffer> {
  const normalized = value.trim().replace(/-/gu, '+').replace(/_/gu, '/');
  if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(normalized)) throw new AppAttestError('base64_invalid');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    throw new AppAttestError('base64_invalid');
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function sha256(...parts: readonly Uint8Array[]): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', concat(...parts)));
}

/** A view WebCrypto accepts as `BufferSource` under every TS lib setting. */
function buf(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer;
}

/* ------------------------------------------------------------------ */
/*  CBOR (RFC 8949), the subset App Attest emits                       */
/* ------------------------------------------------------------------ */

type CborValue =
  | number
  | string
  | boolean
  | null
  | Uint8Array
  | readonly CborValue[]
  | ReadonlyMap<CborValue, CborValue>;

const MAX_CBOR_DEPTH = 8;

export function decodeCbor(bytes: Uint8Array): CborValue {
  let offset = 0;

  const byte = (): number => {
    const value = bytes[offset];
    if (value === undefined) throw new AppAttestError('cbor_truncated');
    offset += 1;
    return value;
  };

  const take = (length: number): Uint8Array => {
    if (length < 0 || offset + length > bytes.length) throw new AppAttestError('cbor_truncated');
    const out = bytes.subarray(offset, offset + length);
    offset += length;
    return out;
  };

  const argument = (info: number): number => {
    if (info < 24) return info;
    if (info === 24) return byte();
    if (info === 25) return byte() * 0x100 + byte();
    if (info === 26) {
      let value = 0;
      for (let i = 0; i < 4; i += 1) value = value * 0x100 + byte();
      return value;
    }
    throw new AppAttestError('cbor_unsupported');
  };

  const item = (depth: number): CborValue => {
    if (depth > MAX_CBOR_DEPTH) throw new AppAttestError('cbor_too_deep');
    const initial = byte();
    const major = initial >> 5;
    const info = initial & 0x1f;
    switch (major) {
      case 0:
        return argument(info);
      case 1:
        return -1 - argument(info);
      case 2:
        return take(argument(info));
      case 3:
        try {
          return new TextDecoder('utf-8', { fatal: true }).decode(take(argument(info)));
        } catch (err) {
          if (err instanceof AppAttestError) throw err;
          throw new AppAttestError('cbor_text_invalid');
        }
      case 4: {
        const length = argument(info);
        const out: CborValue[] = [];
        for (let i = 0; i < length; i += 1) out.push(item(depth + 1));
        return out;
      }
      case 5: {
        const length = argument(info);
        const out = new Map<CborValue, CborValue>();
        for (let i = 0; i < length; i += 1) {
          const key = item(depth + 1);
          out.set(key, item(depth + 1));
        }
        return out;
      }
      case 7:
        if (info === 20) return false;
        if (info === 21) return true;
        if (info === 22) return null;
        throw new AppAttestError('cbor_unsupported');
      default:
        throw new AppAttestError('cbor_unsupported');
    }
  };

  const value = item(0);
  if (offset !== bytes.length) throw new AppAttestError('cbor_trailing_bytes');
  return value;
}

function cborMap(value: CborValue, reason: string): ReadonlyMap<CborValue, CborValue> {
  if (!(value instanceof Map)) throw new AppAttestError(reason);
  return value;
}

function cborBytes(value: CborValue | undefined, reason: string): Uint8Array {
  if (!(value instanceof Uint8Array)) throw new AppAttestError(reason);
  return value;
}

/* ------------------------------------------------------------------ */
/*  DER (X.690), the subset an X.509 certificate needs                 */
/* ------------------------------------------------------------------ */

interface Der {
  readonly tag: number;
  /** The whole element, header included. */
  readonly raw: Uint8Array;
  /** The content octets. */
  readonly body: Uint8Array;
}

function readDer(bytes: Uint8Array, start: number): Der {
  const tag = bytes[start];
  const first = bytes[start + 1];
  if (tag === undefined || first === undefined) throw new AppAttestError('der_truncated');
  let length = first;
  let header = 2;
  if (first & 0x80) {
    const count = first & 0x7f;
    if (count === 0 || count > 3) throw new AppAttestError('der_length_unsupported');
    length = 0;
    for (let i = 0; i < count; i += 1) {
      const next = bytes[start + 2 + i];
      if (next === undefined) throw new AppAttestError('der_truncated');
      length = length * 0x100 + next;
    }
    header += count;
  }
  const end = start + header + length;
  if (end > bytes.length) throw new AppAttestError('der_truncated');
  return { tag, raw: bytes.subarray(start, end), body: bytes.subarray(start + header, end) };
}

function derChildren(parent: Der): Der[] {
  const out: Der[] = [];
  let offset = 0;
  while (offset < parent.body.length) {
    const child = readDer(parent.body, offset);
    out.push(child);
    offset += child.raw.length;
  }
  return out;
}

function derOid(element: Der): string {
  if (element.tag !== 0x06 || element.body.length === 0)
    throw new AppAttestError('der_oid_invalid');
  const first = element.body[0] ?? 0;
  const parts = [Math.floor(first / 40), first % 40];
  let value = 0;
  for (const byte of element.body.subarray(1)) {
    value = value * 128 + (byte & 0x7f);
    if (!(byte & 0x80)) {
      parts.push(value);
      value = 0;
    }
  }
  return parts.join('.');
}

function derTime(element: Der): number {
  const text = new TextDecoder().decode(element.body);
  const match =
    element.tag === 0x17
      ? /^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/u.exec(text)
      : element.tag === 0x18
        ? /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/u.exec(text)
        : null;
  if (match === null) throw new AppAttestError('der_time_invalid');
  let year = Number(match[1]);
  if (element.tag === 0x17) year += year < 50 ? 2000 : 1900;
  return Date.UTC(
    year,
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6]),
  );
}

interface Certificate {
  readonly tbs: Uint8Array;
  readonly signatureAlgorithm: string;
  /** DER `ECDSA-Sig-Value`. */
  readonly signature: Uint8Array;
  readonly notBefore: number;
  readonly notAfter: number;
  readonly curve: string;
  /** DER `SubjectPublicKeyInfo`. */
  readonly spki: Uint8Array;
  /** The uncompressed EC point of the subject key. */
  readonly publicPoint: Uint8Array;
  readonly extensions: ReadonlyMap<string, Uint8Array>;
  /** DER `Name` of the issuer and of the subject, compared byte for byte. */
  readonly issuer: Uint8Array;
  readonly subject: Uint8Array;
}

export function parseCertificate(der: Uint8Array): Certificate {
  const cert = readDer(der, 0);
  if (cert.tag !== 0x30 || cert.raw.length !== der.length) throw new AppAttestError('cert_invalid');
  const [tbs, sigAlg, sigValue] = derChildren(cert);
  if (tbs?.tag !== 0x30 || sigAlg?.tag !== 0x30 || sigValue?.tag !== 0x03) {
    throw new AppAttestError('cert_invalid');
  }
  const fields = derChildren(tbs);
  // [0] version is present on every v3 certificate App Attest uses.
  const offset = fields[0]?.tag === 0xa0 ? 1 : 0;
  const issuer = fields[offset + 2];
  const validity = fields[offset + 3];
  const subject = fields[offset + 4];
  const spki = fields[offset + 5];
  if (
    issuer?.tag !== 0x30 ||
    validity?.tag !== 0x30 ||
    subject?.tag !== 0x30 ||
    spki?.tag !== 0x30
  ) {
    throw new AppAttestError('cert_invalid');
  }
  const [notBefore, notAfter] = derChildren(validity);
  const [spkiAlg, spkiKey] = derChildren(spki);
  if (notBefore === undefined || notAfter === undefined || spkiAlg === undefined) {
    throw new AppAttestError('cert_invalid');
  }
  const [keyAlg, curve] = derChildren(spkiAlg);
  if (keyAlg === undefined || derOid(keyAlg) !== OID_EC_PUBLIC_KEY || curve === undefined) {
    throw new AppAttestError('cert_key_unsupported');
  }
  if (spkiKey?.tag !== 0x03 || spkiKey.body[0] !== 0) throw new AppAttestError('cert_invalid');

  const extensions = new Map<string, Uint8Array>();
  const extWrapper = fields.find((field) => field.tag === 0xa3);
  if (extWrapper !== undefined) {
    const [list] = derChildren(extWrapper);
    for (const ext of list === undefined ? [] : derChildren(list)) {
      const parts = derChildren(ext);
      const id = parts[0];
      const value = parts[parts.length - 1];
      if (id !== undefined && value?.tag === 0x04) extensions.set(derOid(id), value.body);
    }
  }

  const [sigOid] = derChildren(sigAlg);
  if (sigOid === undefined || sigValue.body[0] !== 0) throw new AppAttestError('cert_invalid');
  return {
    tbs: tbs.raw,
    signatureAlgorithm: derOid(sigOid),
    signature: sigValue.body.subarray(1),
    notBefore: derTime(notBefore),
    notAfter: derTime(notAfter),
    curve: derOid(curve),
    spki: spki.raw,
    publicPoint: spkiKey.body.subarray(1),
    extensions,
    issuer: issuer.raw,
    subject: subject.raw,
  };
}

/** OID 2.5.29.19, basic constraints. */
const BASIC_CONSTRAINTS_OID = '2.5.29.19';
/** OID 2.5.29.15, key usage. */
const KEY_USAGE_OID = '2.5.29.15';

/** `cA` of the basic constraints, `false` when the extension is absent. */
function isCa(cert: Certificate): boolean {
  const value = cert.extensions.get(BASIC_CONSTRAINTS_OID);
  if (value === undefined) return false;
  const sequence = readDer(value, 0);
  if (sequence.tag !== 0x30) throw new AppAttestError('cert_invalid');
  const [first] = derChildren(sequence);
  return first?.tag === 0x01 && first.body.length === 1 && first.body[0] !== 0;
}

/** Whether the key usage, when present, allows signing certificates (bit 5). */
function mayIssueCertificates(cert: Certificate): boolean {
  const value = cert.extensions.get(KEY_USAGE_OID);
  if (value === undefined) return true;
  const bits = readDer(value, 0);
  if (bits.tag !== 0x03 || bits.body.length < 2) throw new AppAttestError('cert_invalid');
  return ((bits.body[1] ?? 0) & 0x04) !== 0;
}

/** `child` names `parent` as its issuer and `parent` may issue certificates. */
function issuedBy(child: Certificate, parent: Certificate): boolean {
  return equalBytes(child.issuer, parent.subject) && isCa(parent) && mayIssueCertificates(parent);
}

function pemToDer(pem: string): Uint8Array {
  return base64ToBytes(
    pem
      .replace(/-----BEGIN CERTIFICATE-----/u, '')
      .replace(/-----END CERTIFICATE-----/u, '')
      .replace(/\s+/gu, ''),
  );
}

/** DER `ECDSA-Sig-Value` → the fixed-size `r ‖ s` WebCrypto expects. */
export function ecdsaDerToRaw(signature: Uint8Array, size: number): Uint8Array {
  const sequence = readDer(signature, 0);
  if (sequence.tag !== 0x30 || sequence.raw.length !== signature.length) {
    throw new AppAttestError('signature_invalid');
  }
  const [r, s] = derChildren(sequence);
  if (r?.tag !== 0x02 || s?.tag !== 0x02) throw new AppAttestError('signature_invalid');
  const fixed = (integer: Uint8Array): Uint8Array => {
    let start = 0;
    while (start < integer.length - 1 && integer[start] === 0) start += 1;
    const trimmed = integer.subarray(start);
    if (trimmed.length > size) throw new AppAttestError('signature_invalid');
    const out = new Uint8Array(size);
    out.set(trimmed, size - trimmed.length);
    return out;
  };
  return concat(fixed(r.body), fixed(s.body));
}

const CURVES: Record<string, { name: 'P-256' | 'P-384'; size: number }> = {
  [OID_P256]: { name: 'P-256', size: 32 },
  [OID_P384]: { name: 'P-384', size: 48 },
};

const HASHES: Record<string, 'SHA-256' | 'SHA-384'> = {
  [OID_ECDSA_SHA256]: 'SHA-256',
  [OID_ECDSA_SHA384]: 'SHA-384',
};

/** Whether `issuer` signed `subject`. */
async function signedBy(subject: Certificate, issuer: Certificate): Promise<boolean> {
  const curve = CURVES[issuer.curve];
  const hash = HASHES[subject.signatureAlgorithm];
  if (curve === undefined || hash === undefined) throw new AppAttestError('cert_alg_unsupported');
  const key = await crypto.subtle.importKey(
    'spki',
    buf(issuer.spki),
    { name: 'ECDSA', namedCurve: curve.name },
    false,
    ['verify'],
  );
  return crypto.subtle.verify(
    { name: 'ECDSA', hash },
    key,
    buf(ecdsaDerToRaw(subject.signature, curve.size)),
    buf(subject.tbs),
  );
}

/** The nonce inside the extension: SEQUENCE { [1] EXPLICIT OCTET STRING }. */
function nonceOf(extension: Uint8Array): Uint8Array {
  const sequence = readDer(extension, 0);
  const tagged = derChildren(sequence).find((child) => child.tag === 0xa1);
  const [octets] = tagged === undefined ? [] : derChildren(tagged);
  if (sequence.tag !== 0x30 || octets?.tag !== 0x04) throw new AppAttestError('nonce_invalid');
  return octets.body;
}

/* ------------------------------------------------------------------ */
/*  Authenticator data                                                 */
/* ------------------------------------------------------------------ */

interface AuthenticatorData {
  readonly rpIdHash: Uint8Array;
  readonly counter: number;
  readonly aaguid?: Uint8Array;
  readonly credentialId?: Uint8Array;
}

function parseAuthenticatorData(data: Uint8Array, attested: boolean): AuthenticatorData {
  if (data.length < 37) throw new AppAttestError('auth_data_truncated');
  const counter = new DataView(data.buffer, data.byteOffset + 33, 4).getUint32(0);
  const rpIdHash = data.subarray(0, 32);
  if (!attested) return { rpIdHash, counter };
  if (data.length < 55) throw new AppAttestError('auth_data_truncated');
  const credentialLength = new DataView(data.buffer, data.byteOffset + 53, 2).getUint16(0);
  if (data.length < 55 + credentialLength) throw new AppAttestError('auth_data_truncated');
  return {
    rpIdHash,
    counter,
    aaguid: data.subarray(37, 53),
    credentialId: data.subarray(55, 55 + credentialLength),
  };
}

/* ------------------------------------------------------------------ */
/*  Attestation and assertion                                          */
/* ------------------------------------------------------------------ */

/**
 * Verify the attestation of `keyId` for `challenge` and return the key to
 * keep. Throws {@link AppAttestError} with the failed check.
 */
export async function verifyAppAttestation(
  config: AppAttestConfig,
  input: { readonly keyId: string; readonly attestation: string; readonly challenge: string },
  now: number,
): Promise<AppAttestKey> {
  const raw = base64ToBytes(input.attestation);
  if (raw.length === 0 || raw.length > MAX_APP_ATTEST_BYTES) {
    throw new AppAttestError('attestation_size');
  }
  const object = cborMap(decodeCbor(raw), 'attestation_invalid');
  if (object.get('fmt') !== 'apple-appattest') throw new AppAttestError('attestation_format');
  const statement = cborMap(object.get('attStmt') ?? null, 'attestation_invalid');
  const authData = cborBytes(object.get('authData'), 'attestation_invalid');
  const x5c = statement.get('x5c');
  if (!Array.isArray(x5c) || x5c.length !== 2) throw new AppAttestError('attestation_chain');
  const chain: readonly CborValue[] = x5c;
  const receipt = statement.get('receipt');

  // 1. Chain: leaf ← intermediate ← root, each valid now.
  const leaf = parseCertificate(cborBytes(chain[0], 'attestation_chain'));
  const intermediate = parseCertificate(cborBytes(chain[1], 'attestation_chain'));
  const root = parseCertificate(pemToDer(config.rootCaPem ?? APPLE_APP_ATTEST_ROOT_CA_PEM));
  for (const cert of [leaf, intermediate, root]) {
    if (now < cert.notBefore || now > cert.notAfter) throw new AppAttestError('cert_expired');
  }
  if (
    !issuedBy(intermediate, root) ||
    !issuedBy(leaf, intermediate) ||
    isCa(leaf) ||
    !(await signedBy(intermediate, root)) ||
    !(await signedBy(leaf, intermediate))
  ) {
    throw new AppAttestError('chain_untrusted');
  }

  // 2-4. nonce = SHA-256(authData ‖ SHA-256(challenge)) in the leaf extension.
  const clientDataHash = await sha256(new TextEncoder().encode(input.challenge));
  const nonce = await sha256(authData, clientDataHash);
  const extension = leaf.extensions.get(NONCE_EXTENSION_OID);
  if (extension === undefined || !equalBytes(nonceOf(extension), nonce)) {
    throw new AppAttestError('nonce_mismatch');
  }

  // 5. The key id is SHA-256 of the leaf's public key.
  if (leaf.curve !== OID_P256 || leaf.publicPoint.length !== 65) {
    throw new AppAttestError('key_unsupported');
  }
  const keyId = base64ToBytes(input.keyId);
  if (!equalBytes(await sha256(leaf.publicPoint), keyId))
    throw new AppAttestError('key_id_mismatch');

  // 6-9. App ID, zero counter, environment, credential id.
  const parsed = parseAuthenticatorData(authData, true);
  if (!equalBytes(parsed.rpIdHash, await sha256(new TextEncoder().encode(config.appId)))) {
    throw new AppAttestError('app_id_mismatch');
  }
  if (parsed.counter !== 0) throw new AppAttestError('counter_not_zero');
  if (parsed.aaguid === undefined || !equalBytes(parsed.aaguid, AAGUID[config.environment])) {
    throw new AppAttestError('environment_mismatch');
  }
  if (parsed.credentialId === undefined || !equalBytes(parsed.credentialId, keyId)) {
    throw new AppAttestError('credential_id_mismatch');
  }

  return {
    publicKey: bytesToBase64(leaf.publicPoint),
    counter: 0,
    receipt: receipt instanceof Uint8Array ? bytesToBase64(receipt) : '',
  };
}

/**
 * Verify an assertion over `clientData` with a kept key and return its
 * counter, which the caller stores only if it is above the kept one.
 */
export async function verifyAppAssertion(
  config: Pick<AppAttestConfig, 'appId'>,
  key: Pick<AppAttestKey, 'publicKey' | 'counter'>,
  input: { readonly assertion: string; readonly clientData: string },
): Promise<number> {
  const raw = base64ToBytes(input.assertion);
  if (raw.length === 0 || raw.length > MAX_APP_ATTEST_BYTES) {
    throw new AppAttestError('assertion_size');
  }
  const object = cborMap(decodeCbor(raw), 'assertion_invalid');
  const signature = cborBytes(object.get('signature'), 'assertion_invalid');
  const authData = cborBytes(object.get('authenticatorData'), 'assertion_invalid');

  const clientDataHash = await sha256(new TextEncoder().encode(input.clientData));
  const nonce = await sha256(authData, clientDataHash);
  const publicKey = await crypto.subtle.importKey(
    'raw',
    buf(base64ToBytes(key.publicKey)),
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['verify'],
  );
  const valid = await crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    publicKey,
    buf(ecdsaDerToRaw(signature, 32)),
    buf(nonce),
  );
  if (!valid) throw new AppAttestError('signature_mismatch');

  const parsed = parseAuthenticatorData(authData, false);
  if (!equalBytes(parsed.rpIdHash, await sha256(new TextEncoder().encode(config.appId)))) {
    throw new AppAttestError('app_id_mismatch');
  }
  if (parsed.counter <= key.counter) throw new AppAttestError('counter_replayed');
  return parsed.counter;
}
