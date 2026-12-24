#!/usr/bin/env python3
"""Fail-closed checks for the fully rendered staging Compose project."""

from __future__ import annotations

import json
import os
import re
import runpy
import sys
from pathlib import Path


environment_checks = runpy.run_path(str(Path(__file__).with_name("validate-staging-environment.py")))
validate_mongodb_uri = environment_checks["validate_mongodb_uri"]
valid_meeting_bridge = environment_checks["valid_meeting_bridge"]
FLAGS = ("REPOSITORY_BACKEND_ENABLED", "REPOSITORY_MAINTENANCE_ENABLED")


def migration_errors(services: dict, operator: bool) -> list[str]:
    app = services.get("circles", {}).get("environment", {})
    db = services.get("db", {}).get("environment", {})
    errors = []
    uri = app.get("MONGODB_URI") or ""
    user, secret = app.get("MONGO_ROOT_USERNAME"), app.get("MONGO_ROOT_PASSWORD")
    if (not user or not secret or app.get("CIRCLES_MONGODB_DATABASE") != "circles"
            or app.get("MONGO_HOST") != "db" or app.get("MONGO_PORT") != "27017"
            or db.get("MONGO_INITDB_DATABASE") != "circles"
            or db.get("MONGO_INITDB_ROOT_USERNAME") != user or db.get("MONGO_INITDB_ROOT_PASSWORD") != secret
            or not re.fullmatch(r"mongodb://(?:[A-Za-z0-9._~-]|%[a-fA-F0-9]{2})+:[a-fA-F0-9]{64}@db:27017/circles[?]authSource=admin", uri)
            or validate_mongodb_uri(uri, user, secret)):
        errors.append("invalid staging application MongoDB destination or credentials")
    if operator or "registration_ops" in services:
        ops = services.get("registration_ops", {}).get("environment", {})
        if (ops.get("MONGODB_URI") != uri or ops.get("CIRCLES_MONGODB_DATABASE") != "circles"
                or set(ops) - {"MONGODB_URI", "CIRCLES_MONGODB_DATABASE", "REGISTRATION_DEPLOYMENT_ID"}):
            errors.append("registration operator must use the validated application MongoDB destination")
    if (app.get("KAMOONI_MEETINGS_ENABLED") != "false" or app.get("KAMOONI_MEETING_BRIDGE") != ""
            or {"meeting-rtc", "meeting-gateway"} & services.keys()):
        errors.append("unexpected meeting configuration during migration")
    for name, service in services.items():
        env = service.get("environment", {})
        allowed = {"KAMOONI_MEETINGS_ENABLED", "KAMOONI_MEETING_BRIDGE"} if name == "circles" else set()
        if (any(k.startswith(("KAMOONI_MEETING", "KAMOONI_MAP_MEETING")) and k not in allowed for k in env)
                or env.get("COMPOSE_PROFILES") or "meetings" in service.get("profiles", [])
                or "meeting_media" in service.get("networks", {})
                or any(str(m.get("source", "")).endswith(("/meeting.keys", "/livekit.staging.yaml"))
                       for m in service.get("volumes", []))
                or any(str(p.get("published")) in {"7880", "7881", "7882", "8080"} for p in service.get("ports", []))):
            errors.append("unexpected meeting credential, profile, mount or port")
    if any(app.get(key) != "false" for key in FLAGS):
        errors.append("both Repository flags must be explicitly false during migration")
    return errors


RUNTIME = {"APP_DIR": "/circles", "ONBOARDING_USERS_DIR": "/circles/users", "IS_BUILD": "false",
           "CIRCLES_LOCAL_AUTH_DIR": "false", "CIRCLES_HOST": "circles", "NODE_ENV": "production"}
PERSISTENCE = {"circles": [("circles", "/circles"), ("circles_users", "/circles/users")],
               "db": [("db", "/data/db")], "minio": [("storage", "/data")],
               "registration_ops": [("circles_users", "/circles/users")]}


def persistence_errors(model):
    errors = []
    services = model.get("services", {})
    env = services.get("circles", {}).get("environment", {})
    if any(env.get(k) != v for k, v in RUNTIME.items()):
        errors.append("nonpersistent identity or build-mode runtime")
    for name, image in (("db", "mongo:7.0"), ("minio", "minio/minio:latest")):
        service = services.get(name, {})
        if (service.get("image") != image or service.get("pull_policy") != "never"
                or "build" in service or service.get("entrypoint") or service.get("platform")
                or service.get("command") != (["server", "/data", "--console-address", ":9001"]
                                               if name == "minio" else None)):
            errors.append("unexpected persistent service image or pull policy")
    protected = {"db", "storage", "circles", "circles_users"}
    for source in protected:
        volume = model.get("volumes", {}).get(source, {})
        if (volume.get("name") != "kamooni_staging_" + source or volume.get("external")
                or volume.get("driver", "local") != "local" or volume.get("driver_opts")):
            errors.append("unexpected backing volume")
    for name, definition in services.items():
        if name in PERSISTENCE and (definition.get("configs") or definition.get("secrets")):
            errors.append("unexpected persistence overlay")
        mounts = definition.get("volumes", [])
        if definition.get("volumes_from") or (name in PERSISTENCE and definition.get("tmpfs")
                and not (name == "registration_ops" and definition["tmpfs"] == ["/tmp"])):
            errors.append("unverified persistence overlay")
        if name not in PERSISTENCE:
            if any(m.get("source") in protected for m in mounts):
                errors.append("unexpected persistent data consumer")
            continue
        actual = []
        for m in mounts:
            if (m.get("type") != "volume" or m.get("read_only", False) is not (name == "registration_ops")
                    or m.get("volume", {}).get("subpath") or m.get("bind")):
                errors.append("unsafe persistent mount")
            actual.append((m.get("source"), m.get("target")))
        if len(actual) != len(PERSISTENCE[name]) or set(actual) != set(PERSISTENCE[name]):
            errors.append("persistent volumes must match the approved service paths")
    return errors


def minio_errors(model: dict, *, operator: bool = False) -> list[str]:
    """Validate the effective model. Never print any supplied key or value."""
    errors = []
    services = model.get("services", {})
    expected = {
        "circles": ("MINIO_ROOT_USERNAME", "MINIO_ROOT_PASSWORD"),
        "minio": ("MINIO_ROOT_USER", "MINIO_ROOT_PASSWORD"),
    }
    identities = {}
    for name, (user, secret) in expected.items():
        env = services.get(name, {}).get("environment", {})
        key, password = env.get(user) or "", env.get(secret) or ""
        if (not re.fullmatch(r"[A-Za-z0-9_-]{12,20}", key)
                or not re.fullmatch(r"[0-9a-fA-F]{64}", password)
                or any(password == password[:n] * (64 // n) for n in (1, 2, 4, 8, 16))):
            errors.append(f"invalid MinIO credentials for {name}")
        identities[name] = (key, password)
    if len(set(sum(identities.values(), ()))) != 4:
        errors.append("MinIO application and administrator credentials must be independent")
    app = services.get("circles", {}).get("environment", {})
    fixed = {"MINIO_HOST": "minio", "MINIO_PORT": "9000", "MINIO_BUCKET": "circles",
             "MINIO_PRIVATE_BUCKET": "circles-private", "MINIO_VERIFICATION_BUCKET": "circles-verification"}
    if any(str(app.get(k)) != v for k, v in fixed.items()):
        errors.append("incorrect MinIO endpoint or bucket mapping")
    errors.extend(migration_errors(services, operator))
    errors.extend(persistence_errors(model))
    if "cron" in services and not services["cron"].get("environment", {}).get("CRON_SECRET"):
        errors.append("missing cron secret")
    if set(services.get("minio", {}).get("environment", {})) != set(expected["minio"]):
        errors.append("MinIO must receive only the two server credential fields")
    for name, definition in services.items():
        for mount in definition.get("volumes", []):
            source = str(mount.get("source", ""))
            if (source.endswith(("/docker.sock", "/minio-root.env", "/.env.staging"))
                    or (source == "storage" and name != "minio")):
                errors.append("unsafe credential or object store mount")
        env = dict(definition.get("environment") or {})
        for k in expected.get(name, ()):
            env.pop(k, None)
        if name == "circles":
            for k in fixed:
                env.pop(k, None)
        remaining = json.dumps({**definition, "environment": env})
        if (any(k.startswith("MINIO_") for k in env)
                or any(value and value in remaining for pair in identities.values() for value in pair)):
            errors.append("MinIO credentials outside their allowed service fields")
    return errors


def verify_sources(model: dict, app_path: Path, root_path: Path) -> None:
    """Reject shared credentials, insecure files and host interpolation overrides."""
    for name, path, user in (("circles", app_path, "MINIO_ROOT_USERNAME"),
                            ("minio", root_path, "MINIO_ROOT_USER")):
        if (path.is_symlink() or not path.is_file() or path.stat().st_mode & 0o077
                or path.stat().st_uid != os.geteuid()):
            raise SystemExit("MinIO inputs must be owner-only regular files")
        keys = (user, "MINIO_ROOT_PASSWORD")
        if name == "circles":
            keys += ("MONGODB_URI", "MONGO_ROOT_USERNAME", "MONGO_ROOT_PASSWORD")
        values = {}
        for line in path.read_text().splitlines():
            line = line.strip()
            if not line or line.startswith("#"):
                continue
            key, _, value = line.removeprefix("export ").partition("=")
            key = key.strip()
            if key in keys:
                if key in values:
                    raise SystemExit("duplicate staging credential")
                values[key] = value.strip().strip("'\"")
            elif name == "minio":
                raise SystemExit("unexpected field in MinIO root file")
        env = model["services"][name]["environment"]
        if any(not values.get(k) or values[k] != env.get(k) for k in keys):
            raise SystemExit("rendered staging credentials differ from their protected source")


def verify_ingress(config: dict, path: Path) -> None:
    mounts = [m for m in config["services"]["nginx"].get("volumes", [])
              if m.get("target") == "/etc/nginx/nginx.conf"]
    if (len(mounts) != 1 or mounts[0].get("type") != "bind" or not mounts[0].get("read_only")
            or mounts[0].get("source") != str(path) or path.is_symlink() or not path.is_file()):
        raise SystemExit("Staging NGINX must mount the guarded infrastructure configuration read-only")
    content = path.read_text()
    denial = "location ~ ^/(dev/meeting|meet(-api)?(/|$)) { access_log off; return 404; }"
    if (content.count(denial) != 2 or "meeting-gateway" in content
            or content != (Path(__file__).resolve().parent.parent / "nginx/nginx.staging.conf").read_text()):
        raise SystemExit("Staging meeting ingress must remain disabled")
    storage = re.search(r"location\s+/storage/\s*\{([^{}]*)\}", content)
    if (not storage or 'set $circles_upstream "circles:3000";' not in storage[1]
            or "proxy_pass http://$circles_upstream;" not in storage[1]
            or re.search(r"(?i)\bminio\b|:9000\b", content)):
        raise SystemExit("Staging media delivery must go through the guarded application routes")


def check_sources(config: dict) -> None:
    if not os.environ.get("STAGING_INFRA_APP_DIR"):
        raise SystemExit("Missing staging credential source directory")
    verify_ingress(config, Path(os.environ["STAGING_INFRA_APP_DIR"]) / "nginx/nginx.staging.conf")
    verify_sources(config, Path(os.environ["STAGING_INFRA_APP_DIR"]) / ".env.staging",
                   Path(os.environ.get("STAGING_MINIO_ROOT_FILE", "/home/ubuntu/.config/kamooni-staging/minio-root.env")))


def pilot_errors(all_config: dict) -> list[str]:
    """Extra pilot checks only. This cannot authorize a migration or enable a profile."""
    services = all_config.get("services", {})
    errors = []
    meeting_services = {"meeting-rtc", "meeting-gateway"}
    meetings = services.get("circles", {}).get("environment", {})
    enabled = meetings.get("KAMOONI_MEETINGS_ENABLED") == "true"
    has_profile = bool(set(services) & meeting_services)
    if not enabled or not has_profile:
        errors.append("pilot requires explicit opt-in and both services")
    if has_profile:
        rtc = services.get("meeting-rtc", {})
        gateway = services.get("meeting-gateway", {})
        ports = [(str(p.get("published")), p.get("target"), p.get("protocol")) for p in rtc.get("ports", [])]
        if sorted(ports, key=str) != [("7881", 7881, "tcp"), ("7882", 7882, "udp")]:
            errors.append("only the two fixed media ports may be published")
        if rtc.get("image") != "livekit/livekit-server:v1.14.1@sha256:d5156d09b1053fd51a11d4cb568031185813044ea6a93a19363705fa270b1b3c":
            errors.append("unexpected LiveKit image")
        if gateway.get("ports") or any(v.get("security_opt") != ["no-new-privileges:true"] for v in (gateway, rtc)):
            errors.append("unsafe meeting port or security options")
        if rtc.get("command") != ["--config", "/etc/livekit.yaml"] or rtc.get("entrypoint"):
            errors.append("unexpected LiveKit startup command")
        if gateway.get("command") or gateway.get("entrypoint") or gateway.get("cap_drop") != ["ALL"]:
            errors.append("unexpected meeting gateway override")
        if set(rtc.get("networks", {})) != {"meeting_media"} or rtc.get("environment"):
            errors.append("meeting-rtc network or environment is unsafe")
        if set(gateway.get("networks", {})) != {"webnet", "meeting_media"}:
            errors.append("meeting gateway network mismatch")
        gw_env = gateway.get("environment", {})
        if set(gw_env) != {"KAMOONI_MEETINGS_ENABLED", "KAMOONI_MEETING_BRIDGE"} or any(
            gw_env.get(key) != meetings.get(key) for key in gw_env
        ):
            errors.append("gateway must receive only the matching meeting settings")
        if enabled and not valid_meeting_bridge(gw_env.get("KAMOONI_MEETING_BRIDGE") or ""):
            errors.append("missing, invalid or weak bridge secret")
        for name, service in (("meeting-rtc", rtc), ("meeting-gateway", gateway)):
            if service.get("profiles") != ["meetings"] or not service.get("read_only") or service.get("privileged"):
                errors.append(f"{name} must be a read-only optional service")
            expected = {"/run/secrets/meeting.keys": "meeting.keys"}
            if name == "meeting-rtc":
                expected["/etc/livekit.yaml"] = "livekit.staging.yaml"
            mounts = service.get("volumes", [])
            if len(mounts) != len(expected) or any(
                v.get("type") != "bind" or not v.get("read_only") or v.get("target") not in expected or
                not str(v.get("source", "")).replace(chr(92), "/").endswith("/" + expected[v["target"]])
                for v in mounts
            ):
                errors.append(f"{name} has unexpected file mounts")
    network = all_config.get("networks", {}).get("meeting_media")
    if not network or network.get("external"):
        errors.append("meeting media network must belong to this staging project")
    bridge = meetings.get("KAMOONI_MEETING_BRIDGE")
    for name, service in services.items():
        if name not in {"circles", "meeting-gateway"} and bridge and bridge in json.dumps(service):
            errors.append("meeting bridge leaked outside the app and gateway")
        if name not in {"circles", "meeting-gateway"} and service.get("environment", {}).get("KAMOONI_MEETING_BRIDGE"):
            errors.append("unexpected meeting credential")
        if name not in meeting_services and "meeting_media" in service.get("networks", {}):
            errors.append("unexpected media network participant")
    if bridge and any(bridge in str(v) for k, v in meetings.items() if k != "KAMOONI_MEETING_BRIDGE"):
        errors.append("meeting bridge must be independent")
    for name in ("minio", "circles"):
        for k, v in services.get(name, {}).get("environment", {}).items():
            if k.startswith("MINIO_ROOT_") and v and any(v in json.dumps(services.get(m)) for m in meeting_services):
                errors.append("storage credential in meeting service")
    return errors


def validate(
    config: dict,
    all_config: dict,
    project: str,
    nginx: str,
    mailpit_proxy: str,
    mode: str = "default",
) -> list[str]:
    errors = minio_errors(config) + minio_errors(all_config)
    for name in ("circles", "minio"):
        if config.get("services", {}).get(name, {}).get("environment") != all_config.get("services", {}).get(name, {}).get("environment"):
            errors.append("inconsistent environments across profiles")
    if config.get("name") != project or all_config.get("name") != project:
        errors.append("Compose project name is not kamooni_staging")

    rendered = json.dumps(all_config, sort_keys=True)
    patterns = {
        "production volume": r"circles_(?:mongo|minio|qdrant|postgres|synapse)(?:[^A-Za-z0-9_]|$)",
        "production certificate": r"/etc/letsencrypt/live/kamooni[.]org(?:/|\\\")",
        "production URL": r"https?://kamooni[.]org(?:[/\\\":]|$)",
        "production alias": r'(?<![A-Za-z0-9.-])(?:www[.])?kamooni[.]org(?:[^A-Za-z0-9.-]|$)',
    }
    for label, pattern in patterns.items():
        if re.search(pattern, rendered):
            errors.append(f"rendered config contains {label}")

    nginx_patterns = {
        "production server_name": r"(?m)^\s*server_name\s+(?:www[.]kamooni[.]org|kamooni[.]org)(?:\s|;)",
        "production URL": r"https?://kamooni[.]org(?:[/\s;]|$)",
        "production certificate": r"/etc/letsencrypt/live/kamooni[.]org(?:/|\s|$)",
        "production volume": r"circles_(?:mongo|minio|qdrant|postgres|synapse)(?:[^A-Za-z0-9_]|$)",
    }
    for label, pattern in nginx_patterns.items():
        if re.search(pattern, nginx):
            errors.append(f"staging NGINX contains {label}")

    default_services = config.get("services", {})
    expected_default = {"circles", "db", "minio", "mailpit", "mailpit_ui_proxy", "nginx"}
    if set(default_services) != expected_default:
        errors.append(f"default services are {sorted(default_services)!r}")

    services = all_config.get("services", {})
    expected_all = expected_default | {
        "qdrant",
        "cron",
        "watchtower",
        "minio_loopback",
        "nginx_loopback",
        "postgres",
        "synapse",
    }
    if set(services) != expected_all:
        errors.append(f"all services are {sorted(services)!r}")
    profiles = {
        "qdrant": "vdb",
        "cron": "cron",
        "watchtower": "watchtower",
        "minio_loopback": "loopback",
        "nginx_loopback": "loopback",
        "postgres": "matrix",
        "synapse": "matrix",
    }
    for service, profile in profiles.items():
        if profile not in services.get(service, {}).get("profiles", []):
            errors.append(f"{service} lacks profile {profile}")

    for service, definition in services.items():
        if service not in {"nginx", "mailpit_ui_proxy"} and definition.get("ports"):
            errors.append(f"{service} publishes host ports")
    nginx_ports = sorted(
        (int(port["published"]), int(port["target"])) for port in services.get("nginx", {}).get("ports", [])
    )
    if nginx_ports != [(80, 80), (443, 443)]:
        errors.append(f"NGINX ports are {nginx_ports!r}")

    if services.get("mailpit", {}).get("ports"):
        errors.append("Mailpit publishes host ports directly")

    mailpit_ports = services.get("mailpit_ui_proxy", {}).get("ports", [])
    try:
        mailpit_ui_ports = [
            (port.get("host_ip"), int(port["published"]), int(port["target"]), port.get("protocol", "tcp"))
            for port in mailpit_ports
        ]
    except (KeyError, TypeError, ValueError):
        mailpit_ui_ports = []
    if mailpit_ui_ports != [("127.0.0.1", 8025, 8025, "tcp")]:
        errors.append(f"Mailpit UI proxy ports are {mailpit_ui_ports!r}")

    env = default_services.get("circles", {}).get("environment", {})
    if env.get("HOSTNAME") != "0.0.0.0":
        errors.append("staging application is not bound to all container interfaces")
    for key in ("PAYMENTS_ENABLED", "VDB_ENABLED"):
        if str(env.get(key, "")).lower() != "false":
            errors.append(f"{key} is not forced false")
    if env.get("EMAIL_TRANSPORT") != "mailpit":
        errors.append("staging email transport is not mailpit")
    if env.get("MAILPIT_SMTP_HOST") != "mailpit" or str(env.get("MAILPIT_SMTP_PORT")) != "1025":
        errors.append("staging SMTP destination is not the internal Mailpit service")
    if env.get("CIRCLES_URL") != "https://staging.kamooni.org":
        errors.append("staging URL is not fixed to staging.kamooni.org")
    if str(env.get("POSTMARK_API_TOKEN", "")) or str(env.get("POSTMARK_SENDER_EMAIL", "")):
        errors.append("Postmark credentials are not forced empty")
    expected_pending_value = "true" if mode == "activation" else "false"
    for key in ("PENDING_REGISTRATION_ENABLED", "PENDING_REGISTRATION_JOURNEY_READY"):
        if str(env.get(key, "")).lower() != expected_pending_value:
            errors.append(f"{key} is not forced {expected_pending_value}")
    if mode == "default":
        for key in ("PENDING_REGISTRATION_TOKEN_HMAC_KEY", "REGISTRATION_DEPLOYMENT_ID"):
            if env.get(key) not in (None, ""):
                errors.append(f"default staging unexpectedly contains {key}")
    build_args = default_services.get("circles", {}).get("build", {}).get("args", {})
    if build_args.get("KAMOONI_DEPLOYMENT_ROLE") != "staging":
        errors.append("circles image is not marked as a staging build")
    if set(default_services.get("circles", {}).get("networks", {})) != {"webnet", "mailpit_internal"}:
        errors.append("circles has unexpected staging network attachments")
    circles_mounts = {
        (mount.get("source"), mount.get("target"), mount.get("type"))
        for mount in default_services.get("circles", {}).get("volumes", [])
        if isinstance(mount, dict)
    }
    expected_circles_mounts = {
        ("circles", "/circles", "volume"),
        ("circles_users", "/circles/users", "volume"),
    }
    if circles_mounts != expected_circles_mounts:
        errors.append(f"application and credential mounts are {sorted(circles_mounts)!r}")

    mailpit = services.get("mailpit", {})
    if mailpit.get("image") != "axllent/mailpit:v1.33.0":
        errors.append("Mailpit image is not pinned to the reviewed version")
    mailpit_environment = mailpit.get("environment", {})
    expected_mailpit_environment = {
        "MP_UI_BIND_ADDR": "0.0.0.0:8025",
        "MP_SMTP_BIND_ADDR": "0.0.0.0:1025",
        "MP_ALLOWED_HOSTS": "localhost,127.0.0.1",
        "MP_MAX_MESSAGES": "100",
        "MP_MAX_AGE": "72h",
        "MP_MAX_MESSAGE_SIZE": "2",
        "MP_DISABLE_VERSION_CHECK": "true",
        "MP_SMTP_RELAY_ALL": "false",
        "MP_SMTP_RELAY_MATCHING": "",
        "MP_SMTP_RELAY_CONFIG": "",
        "MP_SMTP_FORWARD_CONFIG": "",
    }
    for key, expected_value in expected_mailpit_environment.items():
        if str(mailpit_environment.get(key, "")) != expected_value:
            errors.append(f"Mailpit {key} is not safely configured")
    if set(mailpit_environment) != set(expected_mailpit_environment):
        errors.append("Mailpit has unexpected environment settings")
    if mailpit.get("command") or mailpit.get("entrypoint"):
        errors.append("Mailpit command or entrypoint overrides are not permitted")
    if mailpit.get("configs") or mailpit.get("secrets"):
        errors.append("Mailpit external configuration and secrets are not permitted")
    if mailpit.get("volumes"):
        errors.append("Mailpit must not have persistent volumes")
    if set(mailpit.get("networks", {})) != {"mailpit_internal"}:
        errors.append("Mailpit is attached to an unexpected network")
    mailpit_ui_proxy = services.get("mailpit_ui_proxy", {})
    if mailpit_ui_proxy.get("image") != (
        "nginx:1.27.4-alpine@sha256:4ff102c5d78d254a6f0da062b3cf39eaf07f01eec0927fd21e219d0af8bc0591"
    ):
        errors.append("Mailpit UI proxy image is not pinned to the reviewed version")
    if set(mailpit_ui_proxy.get("networks", {})) != {"mailpit_internal", "mailpit_ui_loopback"}:
        errors.append("Mailpit UI proxy has unexpected network attachments")
    if mailpit_ui_proxy.get("networks", {}).get("mailpit_ui_loopback", {}).get("gw_priority") != 1:
        errors.append("Mailpit UI proxy does not prefer its publishable loopback gateway")
    if mailpit_ui_proxy.get("environment") or mailpit_ui_proxy.get("secrets") or mailpit_ui_proxy.get("configs"):
        errors.append("Mailpit UI proxy must not receive environment, secrets, or external configs")
    if mailpit_ui_proxy.get("read_only") is not True:
        errors.append("Mailpit UI proxy root filesystem is not read-only")
    if str(mailpit_ui_proxy.get("user")) != "101:101":
        errors.append("Mailpit UI proxy does not run as the unprivileged nginx user")
    if mailpit_ui_proxy.get("tmpfs") != ["/tmp"]:
        errors.append("Mailpit UI proxy has unexpected writable temporary filesystems")
    if mailpit_ui_proxy.get("cap_drop") != ["ALL"]:
        errors.append("Mailpit UI proxy does not drop all capabilities")
    if mailpit_ui_proxy.get("security_opt") != ["no-new-privileges:true"]:
        errors.append("Mailpit UI proxy does not enforce no-new-privileges")
    proxy_mounts = mailpit_ui_proxy.get("volumes", [])
    if len(proxy_mounts) != 1 or not isinstance(proxy_mounts[0], dict) or (
        proxy_mounts[0].get("type"), proxy_mounts[0].get("target"), proxy_mounts[0].get("read_only")
    ) != ("bind", "/etc/nginx/nginx.conf", True) or not str(proxy_mounts[0].get("source", "")).endswith(
        "/nginx/mailpit-ui.staging.conf"
    ):
        errors.append("Mailpit UI proxy configuration mount is unsafe")
    if "listen 8025;" not in mailpit_proxy or "proxy_pass http://mailpit:8025;" not in mailpit_proxy:
        errors.append("Mailpit UI proxy does not target the internal Mailpit UI")
    if "proxy_set_header Host localhost;" not in mailpit_proxy:
        errors.append("Mailpit UI proxy does not force the reviewed Host header")
    proxy_targets = re.findall(r"(?m)^\s*proxy_pass\s+([^;]+);", mailpit_proxy)
    if proxy_targets != ["http://mailpit:8025"]:
        errors.append("Mailpit UI proxy has unexpected upstream targets")
    if set(services.get("nginx", {}).get("networks", {})) != {"webnet"}:
        errors.append("NGINX is attached to an unexpected network")
    networks = all_config.get("networks", {})
    expected_networks = {"webnet", "mailpit_internal", "mailpit_ui_loopback"}
    if set(networks) != expected_networks:
        errors.append(f"staging networks are {sorted(networks)!r}")
    if networks.get("mailpit_internal", {}).get("internal") is not True:
        errors.append("Mailpit network is not internal")
    if networks.get("mailpit_ui_loopback", {}).get("internal") is True:
        errors.append("Mailpit UI loopback network cannot publish a host port")
    if networks.get("mailpit_ui_loopback", {}).get("driver_opts") != {
        "com.docker.network.bridge.enable_ip_masquerade": "false"
    }:
        errors.append("Mailpit UI loopback network permits unrestricted masquerading")

    forced_empty = (
        "CIRCLES_REGISTRY_URL",
        "OPENAI_API_KEY",
        "MAPBOX_API_KEY",
        "NEXT_PUBLIC_MAPBOX_TOKEN",
        "POSTMARK_API_TOKEN",
        "POSTMARK_SENDER_EMAIL",
        "TELEGRAM_BOT_TOKEN",
        "TELEGRAM_BOT_USERNAME",
        "DONORBOX_EMAIL",
        "DONORBOX_API_USER",
        "DONORBOX_API_KEY",
        "DONORBOX_WEBHOOK_SECRET",
        "STRIPE_SECRET_KEY",
        "STRIPE_WEBHOOK_SECRET",
        "STRIPE_PRICE_MONTHLY",
        "STRIPE_PRICE_YEARLY",
        "STRIPE_PRICE_MONTHLY_1",
        "STRIPE_PRICE_MONTHLY_2",
        "STRIPE_PRICE_MONTHLY_5",
        "STRIPE_PRICE_MONTHLY_10",
        "VIBE_ID_CREDENTIAL_ISSUER_PRIVATE_JWK",
        "KAMOONI_VIBE_ID_ISSUER_PRIVATE_JWK",
        "VIBE_ID_CREDENTIAL_ISSUER_DID",
    )
    for key in forced_empty:
        if env.get(key) not in (None, ""):
            errors.append(f"{key} is not forced empty")

    for name, volume in all_config.get("volumes", {}).items():
        if not volume.get("name", "").startswith(project + "_"):
            errors.append(f"volume {name} is outside staging")
        if volume.get("external"):
            errors.append(f"volume {name} is external")
    return errors


def main() -> None:
    if sys.argv[1:] == ["--minio-ops"]:
        model = json.load(sys.stdin)
        if minio_errors(model, operator=True):
            raise SystemExit("Unsafe MinIO credential distribution in operator model")
        check_sources(model)
        print("Staging operator credential isolation passed.")
        return
    if len(sys.argv) not in {6, 7}:
        print(
            "usage: validate-staging-compose.py DEFAULT_JSON ALL_JSON PROJECT NGINX_CONFIG MAILPIT_PROXY_CONFIG [default|activation]",
            file=sys.stderr,
        )
        raise SystemExit(2)
    default_path, all_path, project, nginx_path, mailpit_proxy_path = sys.argv[1:6]
    mode = sys.argv[6] if len(sys.argv) == 7 else "default"
    if mode not in {"default", "activation"}:
        raise SystemExit("mode must be default or activation")
    config = json.loads(Path(default_path).read_text(encoding="utf-8"))
    all_config = json.loads(Path(all_path).read_text(encoding="utf-8"))
    nginx = Path(nginx_path).read_text(encoding="utf-8")
    mailpit_proxy = Path(mailpit_proxy_path).read_text(encoding="utf-8")
    errors = validate(config, all_config, project, nginx, mailpit_proxy, mode)
    if errors:
        print("Error: unsafe staging Compose configuration:", file=sys.stderr)
        for error in errors:
            print(f"  - {error}", file=sys.stderr)
        raise SystemExit(1)
    check_sources(config)
    check_sources(all_config)
    print("Staging Compose validation passed.")


if __name__ == "__main__":
    main()
