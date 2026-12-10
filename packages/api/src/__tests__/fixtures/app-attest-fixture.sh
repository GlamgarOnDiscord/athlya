#!/usr/bin/env bash
# Regenerates app-attest.json: a throwaway App Attest chain (P-384 root and
# intermediate, P-256 leaf with the nonce extension) and the attestation
# object built on it. Private keys live in a temp dir and are deleted.
# Usage: bash app-attest-fixture.sh > app-attest.json
set -euo pipefail
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"
APP_ID="ABCDE12345.app.athlya.mobile"
CHALLENGE="test-attestation-challenge"

openssl ecparam -name secp384r1 -genkey -noout -out root.key
openssl req -x509 -new -key root.key -subj "/CN=Test App Attestation Root CA" -days 7300 \
  -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign" -out root.pem 2>/dev/null
openssl ecparam -name secp384r1 -genkey -noout -out int.key
openssl req -new -key int.key -subj "/CN=Test App Attestation CA 1" -out int.csr
printf 'basicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign\n' > int.ext
openssl x509 -req -in int.csr -CA root.pem -CAkey root.key -CAcreateserial -days 7000 \
  -sha384 -extfile int.ext -out int.pem 2>/dev/null
openssl ecparam -name prime256v1 -genkey -noout -out leaf.key

python3 - "$APP_ID" "$CHALLENGE" <<'PY'
import hashlib, subprocess, sys
app_id, challenge = sys.argv[1], sys.argv[2]
der = subprocess.run(['openssl', 'ec', '-in', 'leaf.key', '-pubout', '-outform', 'DER'],
                     capture_output=True, check=True).stdout
point = der[-65:]
key_id = hashlib.sha256(point).digest()
cose = bytes.fromhex('a5010203262001215820') + point[1:33] + bytes.fromhex('225820') + point[33:]
auth = (hashlib.sha256(app_id.encode()).digest() + b'\x40' + (0).to_bytes(4, 'big')
        + b'appattestdevelop' + len(key_id).to_bytes(2, 'big') + key_id + cose)
nonce = hashlib.sha256(auth + hashlib.sha256(challenge.encode()).digest()).digest()
open('auth.bin', 'wb').write(auth)
open('keyid.bin', 'wb').write(key_id)
open('leaf.ext', 'w').write('1.2.840.113635.100.8.2=DER:3024a1220420' + nonce.hex() + '\n')
PY
openssl req -new -key leaf.key -subj "/CN=$(od -An -tx1 -v keyid.bin | tr -d " \n")" -out leaf.csr
openssl x509 -req -in leaf.csr -CA int.pem -CAkey int.key -CAcreateserial -days 3650 \
  -sha256 -extfile leaf.ext -out leaf.pem 2>/dev/null
# Same leaf key, issued by an intermediate the root signed without CA rights.
openssl ecparam -name secp384r1 -genkey -noout -out noca.key
openssl req -new -key noca.key -subj "/CN=Test App Attestation CA 1" -out noca.csr
printf 'basicConstraints=critical,CA:FALSE\n' > noca.ext
openssl x509 -req -in noca.csr -CA root.pem -CAkey root.key -CAcreateserial -days 7000 \
  -sha384 -extfile noca.ext -out noca.pem 2>/dev/null
openssl x509 -req -in leaf.csr -CA noca.pem -CAkey noca.key -CAcreateserial -days 3650 \
  -sha256 -extfile leaf.ext -out leaf-noca.pem 2>/dev/null

python3 - "$APP_ID" "$CHALLENGE" <<'PY'
import base64, json, subprocess, sys, datetime
app_id, challenge = sys.argv[1], sys.argv[2]
def der(path):
    return subprocess.run(['openssl', 'x509', '-in', path, '-outform', 'DER'],
                          capture_output=True, check=True).stdout
def head(major, n):
    if n < 24: return bytes([major << 5 | n])
    if n < 256: return bytes([major << 5 | 24, n])
    if n < 65536: return bytes([major << 5 | 25]) + n.to_bytes(2, 'big')
    return bytes([major << 5 | 26]) + n.to_bytes(4, 'big')
def cbor(v):
    if isinstance(v, bytes): return head(2, len(v)) + v
    if isinstance(v, str): b = v.encode(); return head(3, len(b)) + b
    if isinstance(v, list): return head(4, len(v)) + b''.join(cbor(x) for x in v)
    if isinstance(v, dict): return head(5, len(v)) + b''.join(cbor(k) + cbor(x) for k, x in v.items())
    raise TypeError(v)
def attestation(leaf, intermediate):
    obj = {'fmt': 'apple-appattest',
           'attStmt': {'x5c': [der(leaf), der(intermediate)], 'receipt': b'test-receipt'},
           'authData': open('auth.bin', 'rb').read()}
    return base64.b64encode(cbor(obj)).decode()
print(json.dumps({
    'generatedAt': datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'),
    'appId': app_id,
    'environment': 'development',
    'challenge': challenge,
    'keyId': base64.b64encode(open('keyid.bin', 'rb').read()).decode(),
    'rootCaPem': open('root.pem').read(),
    'attestation': attestation('leaf.pem', 'int.pem'),
    'attestationNonCaIntermediate': attestation('leaf-noca.pem', 'noca.pem'),
}, indent=2))
PY
