"""Local-only cold recovery and application image switching for test-staging-minio.py."""
import base64
import hashlib
import hmac
import http.client
import json
import os
from pathlib import Path
import secrets
import ssl
import subprocess
import time
from urllib.parse import quote

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.exceptions import InvalidTag


ROLLBACK = "a5c62935b85d217725e6d594372dddb333fb420c"
TOOLS = "node:20.19.5-bookworm-slim"


def cold_restore(docker, host, directory, original, recovered, root, app):
    """Only stopped, small synthetic volumes. Never load a real archive or configuration."""
    src = Path(directory) / "config"
    dst = Path(directory) / "recovered"
    for folder in (src, dst):
        folder.mkdir(mode=0o700)
    for name, values in (("minio-root.env", root), (".env.staging", app)):
        path = src / name
        with path.open("x") as out:
            path.chmod(0o600)
            for k, v in values.items():
                out.write(f"{k}={v}\n")
    media = json.loads((Path(directory) / "media.json").read_text())

    def helper(volumes, folder, readonly, args, stdin=None):
        mode = ":ro" if readonly else ""
        mounts = []
        for name, volume in volumes.items():
            mounts += ["-v", f"{volume}:/fixture/{name}{mode}"]
        mounts += ["-v", f"{folder}:/fixture/config{mode}"]
        proc = subprocess.run(docker + ["run", "--pull=never", "--rm", "-i", "--network", "none",
                              *mounts, "-w", "/fixture", TOOLS, *args], env=host, input=stdin,
                              capture_output=True, timeout=120)
        if proc.returncode:
            raise RuntimeError("cold recovery helper failed")
        return proc.stdout

    # Copy credential bytes into the two distinct persistent volumes before capture.
    identity = Path(directory) / "identity"
    helper(original, identity, False, ["sh", "-ec",
           "cp -a config/users/. users/; cp -a config/server app/server; printf 'synthetic application' > app/marker"])
    (Path(directory) / "restored-identity").mkdir(mode=0o700)
    serialized = helper(original, src, True, ["tar", "-czf", "-", "db", "storage", "app", "users", "config"])
    # Keep the disposable key only in this process. Bind the whole tar to this rehearsal.
    cipher = AESGCM(AESGCM.generate_key(bit_length=256))
    nonce, aad = secrets.token_bytes(12), b"kamooni-disposable-cold-v1"
    archive = Path(directory) / "fixture.aes"
    with archive.open("xb") as out:
        archive.chmod(0o600)
        out.write(nonce + cipher.encrypt(nonce, serialized, aad))
    data = archive.read_bytes()
    try:
        cipher.decrypt(data[:12], data[12:-1] + bytes([data[-1] ^ 1]), aad)
    except InvalidTag:
        pass
    else:
        raise AssertionError("damaged archive accepted")
    restored = cipher.decrypt(data[:12], data[12:], aad)
    assert hashlib.sha256(restored).digest() == hashlib.sha256(serialized).digest()
    assert not set(original.values()).intersection(recovered.values())
    helper(recovered, dst, False, ["tar", "-xzf", "-"], restored)
    restored_identity = Path(directory) / "restored-identity"
    helper(recovered, restored_identity, False, ["sh", "-ec", "cp -a users app/server config/"])
    for name in ["server/privateKey.pem", "server/publicKey.pem"] + [
            "users/" + media["did"] + "/" + key for key in ("publicKey.pem", "salt.bin", "iv.bin", "privateKey.pem.enc")]:
        copy = restored_identity / name
        assert copy.is_file() and not copy.is_symlink() and copy.read_bytes() == (identity / name).read_bytes()
    assert helper(recovered, dst, True, ["cat", "app/marker"]) == b"synthetic application"

    def read_config(name):
        path = dst / name
        assert path.is_file() and not path.is_symlink() and path.stat().st_mode & 0o077 == 0
        assert path.read_bytes() == (src / name).read_bytes()
        return dict(line.split("=", 1) for line in path.read_text().splitlines())

    server = read_config("minio-root.env")
    runtime = read_config(".env.staging")
    assert set(server) == {"MINIO_ROOT_USER", "MINIO_ROOT_PASSWORD"}
    assert not set(server.values()).intersection(runtime.values())
    print("PASS coordinated encrypted restore, tamper denial, four fresh volumes, DID and separate inputs",
          len(data), "bytes", flush=True)
    return server, runtime


def cookie(did, secret):
    def encode(value):
        return base64.urlsafe_b64encode(value).rstrip(b"=")
    header = encode(b'{"alg":"HS256","typ":"JWT"}')
    claims = encode(json.dumps({"userDid": did, "exp": int(time.time()) + 180}).encode())
    value = header + b"." + claims
    return "token=" + (value + b"." + encode(hmac.digest(secret.encode(), value, "sha256"))).decode()


def verify_sensitive(port, ca, media, secret):
    """Direct authenticated success must precede optimizer denial for the very same bytes."""
    tls = ssl.create_default_context(cafile=str(ca))
    owner = cookie(media["did"], secret)

    def get(path, auth=None):
        conn = http.client.HTTPSConnection("127.0.0.1", port, context=tls, timeout=20)
        try:
            headers = {"Host": "staging.kamooni.org"}
            if auth:
                headers["Cookie"] = auth
            conn.request("GET", path, headers=headers)
            response = conn.getresponse()
            return response, response.read()
        finally:
            conn.close()

    for path in media["paths"]:
        direct, content = get(path, owner)
        assert direct.status == 200, ("authenticated media", path.split("/")[1], direct.status)
        assert hashlib.sha256(content).hexdigest() == media["checksum"]
        assert "no-store" in direct.getheader("Cache-Control", "")
        assert get(path)[0].status == 404
        for width, order in [(64, [owner, None]), (96, [None, owner])]:
            url = "/_next/image?url=" + quote(path, safe="") + f"&w={width}&q=75"
            for session in order:
                response, data = get(url, session)
                assert response.status in (400, 403, 404), ("sensitive derivative", response.status)
                assert not response.getheader("Content-Type", "").startswith("image/")
                assert not data.startswith(b"\x89PNG") and response.getheader("X-Nextjs-Cache") not in ("HIT", "STALE")
    print("PASS authenticated private + verification PNGs, anonymous direct denials, 8 optimizer denials", flush=True)
