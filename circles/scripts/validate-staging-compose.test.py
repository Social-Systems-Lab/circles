#!/usr/bin/env python3
"""Regression tests for the fail-closed rendered staging Compose validator."""

from __future__ import annotations

import copy
import hashlib
import tempfile
import importlib.util
import unittest
from pathlib import Path


SCRIPT = Path(__file__).with_name("validate-staging-compose.py")
SPEC = importlib.util.spec_from_file_location("validate_staging_compose", SCRIPT)
assert SPEC and SPEC.loader
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


def configuration():
    password = hashlib.sha256(b"db").hexdigest()
    circles_env = {
        "MONGO_HOST": "db", "MONGO_PORT": "27017", "MONGO_ROOT_USERNAME": "synthetic_db",
        "MONGO_ROOT_PASSWORD": password, "CIRCLES_MONGODB_DATABASE": "circles",
        "MONGODB_URI": f"mongodb://synthetic_db:{password}@db:27017/circles?authSource=admin",
        "REPOSITORY_BACKEND_ENABLED": "false", "REPOSITORY_MAINTENANCE_ENABLED": "false",
        "MINIO_HOST": "minio", "MINIO_PORT": "9000", "MINIO_BUCKET": "circles",
        "MINIO_PRIVATE_BUCKET": "circles-private", "MINIO_VERIFICATION_BUCKET": "circles-verification",
        "MINIO_ROOT_USERNAME": "fixture_app_user",
        "MINIO_ROOT_PASSWORD": hashlib.sha256(b"app").hexdigest(),
        "HOSTNAME": "0.0.0.0",
        "CIRCLES_URL": "https://staging.kamooni.org",
        "EMAIL_TRANSPORT": "mailpit",
        "MAILPIT_SMTP_HOST": "mailpit",
        "MAILPIT_SMTP_PORT": "1025",
        "PAYMENTS_ENABLED": "false",
        "VDB_ENABLED": "false",
        "PENDING_REGISTRATION_ENABLED": "false",
        "PENDING_REGISTRATION_JOURNEY_READY": "false",
    }
    for key in (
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
    ):
        circles_env[key] = ""

    circles_env.update(MODULE.RUNTIME, KAMOONI_MEETINGS_ENABLED="false", KAMOONI_MEETING_BRIDGE="")
    services = {
        "circles": {
            "environment": circles_env,
            "build": {"args": {"KAMOONI_DEPLOYMENT_ROLE": "staging"}},
            "networks": {"webnet": {}, "mailpit_internal": {}},
            "volumes": [
                {"type": "volume", "source": "circles", "target": "/circles"},
                {"type": "volume", "source": "circles_users", "target": "/circles/users"},
            ],
        },
        "db": {"ports": [], "environment": {"MONGO_INITDB_DATABASE": "circles",
               "MONGO_INITDB_ROOT_USERNAME": "synthetic_db", "MONGO_INITDB_ROOT_PASSWORD": password}},
        "minio": {"ports": [], "environment": {"MINIO_ROOT_USER": "fixture_admin_user",
                 "MINIO_ROOT_PASSWORD": hashlib.sha256(b"admin").hexdigest()}},
        "nginx": {"ports": [{"published": "80", "target": 80}, {"published": "443", "target": 443}], "networks": {"webnet": {}}},
        "mailpit": {
            "image": "axllent/mailpit:v1.33.0",
            "ports": [],
            "networks": {"mailpit_internal": {}},
            "environment": {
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
            },
        },
        "mailpit_ui_proxy": {
            "image": "nginx:1.27.4-alpine@sha256:4ff102c5d78d254a6f0da062b3cf39eaf07f01eec0927fd21e219d0af8bc0591",
            "ports": [{"host_ip": "127.0.0.1", "published": "8025", "target": 8025, "protocol": "tcp"}],
            "networks": {"mailpit_internal": {"gw_priority": 0}, "mailpit_ui_loopback": {"gw_priority": 1}},
            "read_only": True,
            "user": "101:101",
            "tmpfs": ["/tmp"],
            "cap_drop": ["ALL"],
            "security_opt": ["no-new-privileges:true"],
            "volumes": [
                {
                    "type": "bind",
                    "source": "/staging/nginx/mailpit-ui.staging.conf",
                    "target": "/etc/nginx/nginx.conf",
                    "read_only": True,
                }
            ],
        },
        "qdrant": {"profiles": ["vdb"]},
        "cron": {"profiles": ["cron"], "environment": {"CRON_SECRET": "synthetic"}},
        "watchtower": {"profiles": ["watchtower"]},
        "minio_loopback": {"profiles": ["loopback"]},
        "nginx_loopback": {"profiles": ["loopback"]},
        "postgres": {"profiles": ["matrix"]},
        "synapse": {"profiles": ["matrix"]},
    }
    for service, source, target, image in [("db", "db", "/data/db", "mongo:7.0"),
                                           ("minio", "storage", "/data", "minio/minio:latest")]:
        services[service].update(image=image, pull_policy="never",
            volumes=[{"type": "volume", "source": source, "target": target}])
    services["minio"]["command"] = ["server", "/data", "--console-address", ":9001"]
    volumes = {
        name: {"name": f"kamooni_staging_{name}"}
        for name in ("db", "storage", "circles", "circles_users")
    }
    networks = {
        "webnet": {},
        "mailpit_internal": {"internal": True},
        "mailpit_ui_loopback": {
            "driver_opts": {"com.docker.network.bridge.enable_ip_masquerade": "false"}
        },
    }
    config = {
        "volumes": volumes,
        "name": "kamooni_staging",
        "services": {
            name: services[name]
            for name in ("circles", "db", "minio", "mailpit", "mailpit_ui_proxy", "nginx")
        },
    }
    all_config = {"name": "kamooni_staging", "services": services, "networks": networks, "volumes": volumes}
    return config, all_config


class StagingComposeValidationTests(unittest.TestCase):
    def errors(self, mutate):
        config, all_config = configuration()
        mutate(config, all_config)
        return MODULE.validate(
            config,
            all_config,
            "kamooni_staging",
            "server { server_name staging.kamooni.org; }",
            """server {
                listen 8025;
                proxy_pass http://mailpit:8025;
                proxy_set_header Host localhost;
            }""",
        )

    def test_meeting_isolation_in_every_service(self):
        config, model = configuration()
        for name in [*model["services"], "registration_ops"]:
            for key in ("KAMOONI_MEETING_BRIDGE", "KAMOONI_MEETINGS_ENABLED", "KAMOONI_MAP_MEETING", "COMPOSE_PROFILES"):
                with self.subTest(service=name, key=key):
                    bad = copy.deepcopy(model)
                    service = bad["services"].setdefault(name, {})
                    service.setdefault("environment", {})[key] = "synthetic-override"
                    errors = MODULE.minio_errors(bad)
                    self.assertTrue(errors)
                    self.assertNotIn("synthetic-override", str(errors))
        for name in ("meeting-gateway", "meeting-rtc"):
            self.assertTrue(self.errors(lambda c, _: c["services"].update({name: {"profiles":["meetings"]}})))
        for port in (7880, 7881, 7882, 8080):
            self.assertTrue(self.errors(lambda c, _: c["services"]["nginx"]["ports"].append(
                {"published":str(port), "target":port})))

    def test_persistence_boundaries(self):
        for key, value in [("APP_DIR", "/tmp"), ("ONBOARDING_USERS_DIR", "/app/users"),
                           ("CIRCLES_LOCAL_AUTH_DIR", "true"), ("IS_BUILD", "true"), ("NODE_ENV", "test")]:
            self.assertTrue(self.errors(lambda c, _: c["services"]["circles"]["environment"].update({key:value})))
        for service in ("db", "minio", "circles"):
            for mutation in ({"read_only": True}, {"type": "bind"}, {"volume": {"subpath": "other"}},
                             {"source": "circles_users"}, {"target": "/tmp"}):
                self.assertTrue(self.errors(lambda c, _: c["services"][service]["volumes"][0].update(mutation)))
            self.assertTrue(self.errors(lambda c, _: c["services"][service].update(volumes=[])))
            self.assertTrue(self.errors(lambda c, _: c["services"][service].update(tmpfs=["/circles/server"])))
        for service in ("db", "minio"):
            for mutation in ({"image": "other:latest"}, {"pull_policy": "always"}, {"build": {}}, {"command": ["server", "/tmp"]}):
                self.assertTrue(self.errors(lambda c, _: c["services"][service].update(mutation)))
        for name in ("db", "storage", "circles_users", "circles"):
            for mutation in ({"name": "kamooni_staging_other"}, {"driver_opts": {"device": "/tmp"}}):
                self.assertTrue(self.errors(lambda c, _: c["volumes"][name].update(mutation)))

    def test_minio_credentials_cannot_be_shared(self):
        for key, target in (("MINIO_ROOT_USER", "MINIO_ROOT_USERNAME"), ("MINIO_ROOT_PASSWORD", "MINIO_ROOT_PASSWORD")):
            config, _ = configuration()
            services = config["services"]
            services["circles"]["environment"][target] = services["minio"]["environment"][key]
            self.assertTrue(MODULE.minio_errors(config))

    def test_minio_leak_by_alias_in_any_profile(self):
        _, model = configuration()
        for service in [*model["services"], "registration_ops"]:
            for owner in ("circles", "minio"):
                with self.subTest(service=service, owner=owner):
                    bad = copy.deepcopy(model)
                    password = bad["services"][owner]["environment"]["MINIO_ROOT_PASSWORD"]
                    bad["services"].setdefault(service, {}).setdefault("environment", {})["ALIAS"] = "x:" + password
                    errors = MODULE.minio_errors(bad)
                    self.assertTrue(errors)
                    self.assertNotIn(password, str(errors))

    def test_profile_only_leak_and_bad_buckets(self):
        self.assertTrue(self.errors(lambda _, all_: all_["services"]["cron"]["environment"].update(MINIO_HOST="minio")))
        for key in ("MINIO_PRIVATE_BUCKET", "MINIO_VERIFICATION_BUCKET", "MINIO_HOST", "MINIO_ROOT_PASSWORD"):
            self.assertTrue(self.errors(lambda c, _: c["services"]["circles"]["environment"].update({key: ""})))

    def test_operator_needs_database_and_no_storage_credentials(self):
        _, config = configuration()
        self.assertTrue(MODULE.minio_errors(config, operator=True))
        env = {"MONGODB_URI": config["services"]["circles"]["environment"]["MONGODB_URI"],
               "CIRCLES_MONGODB_DATABASE": "circles"}
        config["services"]["registration_ops"] = {"environment": env, "volumes": [
            {"type": "volume", "source": "circles_users", "target": "/circles/users", "read_only": True}]}
        self.assertFalse(MODULE.minio_errors(config, operator=True))
        env["APP_DIR"] = "/tmp"
        self.assertTrue(MODULE.minio_errors(config, operator=True))
        del env["APP_DIR"]
        env["MINIO_ROOT_USER"] = "other"
        self.assertTrue(MODULE.minio_errors(config, operator=True))

    def test_operator_database_must_match_even_if_both_are_overridden(self):
        config, _ = configuration()
        services = config["services"]
        app = services["circles"]["environment"]
        uri = app["MONGODB_URI"]
        ops = {"MONGODB_URI": uri, "CIRCLES_MONGODB_DATABASE": "circles"}
        services["registration_ops"] = {"environment": ops}
        for bad in (uri.replace("@db:", "@foreign:"), uri.replace("/circles", "/other"),
                    uri.replace("@db:", "@other:27017,db:"), uri + "&replicaSet=test",
                    uri.replace("synthetic_db", "another_user"), uri.replace("27017", "27018")):
            ops["MONGODB_URI"] = bad
            self.assertTrue(MODULE.migration_errors(services, True))
            app["MONGODB_URI"] = bad
            self.assertTrue(MODULE.migration_errors(services, True))
            app["MONGODB_URI"] = uri
        ops["MONGODB_URI"] = uri
        ops["CIRCLES_MONGODB_DATABASE"] = "other"
        self.assertTrue(MODULE.migration_errors(services, True))

    def test_repository_migration_flags_must_be_explicit(self):
        for flag in MODULE.FLAGS:
            for value in ("true", "", None, "1", "False"):
                self.assertTrue(self.errors(lambda c, _: c["services"]["circles"]["environment"].update({flag: value})))

    def test_secret_file_boundary(self):
        config, _ = configuration()
        with tempfile.TemporaryDirectory() as directory:
            app, root = Path(directory) / "app", Path(directory) / "root"
            for path, service in ((app, "circles"), (root, "minio")):
                path.write_text("".join(f"{k}={v}\n" for k, v in config["services"][service]["environment"].items()))
                path.chmod(0o600)
            MODULE.verify_sources(config, app, root)
            original = root.read_text()
            for bad in [original + "EXTRA=1\n", original * 2, original.replace("fixture", "another")]:
                root.write_text(bad)
                with self.assertRaises(SystemExit):
                    MODULE.verify_sources(config, app, root)
            root.write_text(original)
            root.chmod(0o644)
            with self.assertRaises(SystemExit):
                MODULE.verify_sources(config, app, root)
            root.chmod(0o600)
            link = Path(directory) / "link"
            link.symlink_to(app)
            with self.assertRaises(SystemExit):
                MODULE.verify_sources(config, link, root)

    def test_profile_cannot_mount_docker_or_storage(self):
        for source in ("/var/run/docker.sock", "/path/minio-root.env", "/path/.env.staging", "storage"):
            self.assertTrue(self.errors(lambda _, all_: all_["services"]["watchtower"].update(volumes=[{"source": source}])))

    def test_minio_cannot_inherit_unrelated_configuration(self):
        self.assertTrue(self.errors(lambda c, _: c["services"]["minio"]["environment"].update(MONGODB_URI="unexpected")))

    def test_ingress_requires_guarded_application_and_correct_mount(self):
        config, _ = configuration()
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "nginx.staging.conf"
            content = (SCRIPT.parent.parent / "nginx/nginx.staging.conf").read_text()
            path.write_text(content)
            mount = {"type": "bind", "read_only": True, "source": str(path), "target": "/etc/nginx/nginx.conf"}
            config["services"]["nginx"]["volumes"] = [mount]
            MODULE.verify_ingress(config, path)
            for replacement in ("proxy_pass http://meeting-gateway:8080;", "return 301 /;"):
                path.write_text(content.replace("return 404;", replacement, 1))
                with self.assertRaises(SystemExit):
                    MODULE.verify_ingress(config, path)
            path.write_text(content.replace("http://$circles_upstream;", "http://minio:9000/circles/;"))
            with self.assertRaises(SystemExit):
                MODULE.verify_ingress(config, path)
            path.write_text(content)
            for field, value in (("source", "/other/nginx.conf"), ("read_only", False)):
                config["services"]["nginx"]["volumes"] = [{**mount, field: value}]
                with self.assertRaises(SystemExit):
                    MODULE.verify_ingress(config, path)

    def test_policy_has_no_implicit_expansion(self):
        import json
        policy = json.loads(SCRIPT.with_name("staging-minio-policy.json").read_text())
        allowed = {}
        for statement in policy["Statement"]:
            self.assertEqual(set(statement), {"Action", "Resource", "Sid", "Effect"})
            self.assertEqual(statement["Effect"], "Allow")
            for resource in statement["Resource"]:
                allowed.setdefault(resource.removeprefix("arn:aws:s3:::"), set()).update(statement["Action"])
        probe = {"s3:HeadBucket", "s3:GetBucketLocation"}
        objects = {"s3:GetObject", "s3:PutObject", "s3:DeleteObject"}
        self.assertEqual(allowed, {
            "circles": probe, "circles-verification": probe | {"s3:GetBucketPolicy"},
            "circles-private": probe | {"s3:GetBucketPolicy", "s3:GetBucketVersioning"},
            "circles/*": objects, "circles-private/circle/*": objects,
            "circles-private/conversation/*": objects,
            "circles-verification/*": {"s3:GetObject", "s3:PutObject"},
        })

    def test_safe_staging_configuration_passes(self):
        self.assertEqual(self.errors(lambda _config, _all: None), [])

    def test_container_hostname_binding_is_rejected(self):
        errors = self.errors(lambda config, _all: config["services"]["circles"]["environment"].pop("HOSTNAME"))
        self.assertTrue(any("all container interfaces" in error for error in errors))

    def test_postmark_transport_is_rejected(self):
        errors = self.errors(lambda config, _all: config["services"]["circles"]["environment"].update(EMAIL_TRANSPORT="postmark"))
        self.assertTrue(any("transport is not mailpit" in error for error in errors))

    def test_nonempty_postmark_credentials_are_rejected(self):
        errors = self.errors(lambda config, _all: config["services"]["circles"]["environment"].update(POSTMARK_API_TOKEN="secret"))
        self.assertTrue(any("POSTMARK_API_TOKEN" in error for error in errors))

    def test_published_smtp_port_is_rejected(self):
        def mutate(_config, all_config):
            all_config["services"]["mailpit"]["ports"].append(
                {"host_ip": "127.0.0.1", "published": "1025", "target": 1025, "protocol": "tcp"}
            )

        errors = self.errors(mutate)
        self.assertTrue(any("Mailpit publishes host ports directly" in error for error in errors))

    def test_public_mailpit_ui_binding_is_rejected(self):
        def mutate(_config, all_config):
            all_config["services"]["mailpit_ui_proxy"]["ports"][0]["host_ip"] = "0.0.0.0"

        errors = self.errors(mutate)
        self.assertTrue(any("Mailpit UI proxy ports" in error for error in errors))

    def test_external_relay_and_forwarding_are_rejected(self):
        def mutate(_config, all_config):
            all_config["services"]["mailpit"]["environment"]["MP_SMTP_RELAY_ALL"] = "true"
            all_config["services"]["mailpit"]["environment"]["MP_SMTP_FORWARD_CONFIG"] = "/etc/forward.yml"

        errors = self.errors(mutate)
        self.assertTrue(any("MP_SMTP_RELAY_ALL" in error for error in errors))
        self.assertTrue(any("MP_SMTP_FORWARD_CONFIG" in error for error in errors))

    def test_mailpit_command_cannot_enable_unreviewed_relay_options(self):
        def mutate(_config, all_config):
            all_config["services"]["mailpit"]["command"] = ["--smtp-relay-all"]

        errors = self.errors(mutate)
        self.assertTrue(any("command or entrypoint" in error for error in errors))

    def test_unexpected_mailpit_environment_is_rejected(self):
        def mutate(_config, all_config):
            all_config["services"]["mailpit"]["environment"]["MP_SMTP_RELAY_HOST"] = "smtp.example.com"

        errors = self.errors(mutate)
        self.assertTrue(any("unexpected environment" in error for error in errors))

    def test_unexpected_service_is_rejected(self):
        errors = self.errors(lambda _config, all_config: all_config["services"].update(attacker={}))
        self.assertTrue(any("all services" in error for error in errors))

    def test_mailpit_cannot_attach_to_public_web_network(self):
        errors = self.errors(lambda _config, all_config: all_config["services"]["mailpit"]["networks"].update(webnet={}))
        self.assertTrue(any("Mailpit is attached" in error for error in errors))

    def test_mailpit_network_must_be_internal(self):
        errors = self.errors(lambda _config, all_config: all_config["networks"]["mailpit_internal"].update(internal=False))
        self.assertTrue(any("network is not internal" in error for error in errors))

    def test_mailpit_cannot_attach_directly_to_loopback_network(self):
        errors = self.errors(
            lambda _config, all_config: all_config["services"]["mailpit"]["networks"].update(
                mailpit_ui_loopback={}
            )
        )
        self.assertTrue(any("Mailpit is attached" in error for error in errors))

    def test_ui_proxy_hardening_is_required(self):
        def mutate(_config, all_config):
            proxy = all_config["services"]["mailpit_ui_proxy"]
            proxy["read_only"] = False
            proxy["cap_drop"] = []
            proxy["security_opt"] = []

        errors = self.errors(mutate)
        self.assertTrue(any("read-only" in error for error in errors))
        self.assertTrue(any("drop all capabilities" in error for error in errors))
        self.assertTrue(any("no-new-privileges" in error for error in errors))

    def test_ui_proxy_network_masquerading_is_rejected(self):
        errors = self.errors(
            lambda _config, all_config: all_config["networks"]["mailpit_ui_loopback"]["driver_opts"].update(
                {"com.docker.network.bridge.enable_ip_masquerade": "true"}
            )
        )
        self.assertTrue(any("unrestricted masquerading" in error for error in errors))

    def test_production_role_is_rejected(self):
        errors = self.errors(
            lambda config, _all: config["services"]["circles"]["build"]["args"].update(KAMOONI_DEPLOYMENT_ROLE="production")
        )
        self.assertTrue(any("not marked as a staging build" in error for error in errors))

    def test_pending_registration_flags_must_remain_disabled(self):
        for key in ("PENDING_REGISTRATION_ENABLED", "PENDING_REGISTRATION_JOURNEY_READY"):
            with self.subTest(key=key):
                errors = self.errors(
                    lambda config, _all, key=key: config["services"]["circles"]["environment"].update({key: "true"})
                )
                self.assertTrue(any(key in error for error in errors))

    def test_default_configuration_rejects_activation_credentials(self):
        for key in ("PENDING_REGISTRATION_TOKEN_HMAC_KEY", "REGISTRATION_DEPLOYMENT_ID"):
            with self.subTest(key=key):
                errors = self.errors(
                    lambda config, _all, key=key: config["services"]["circles"]["environment"].update({key: "unexpected"})
                )
                self.assertTrue(any(key in error for error in errors))

    def test_activation_mode_requires_both_flags(self):
        config, all_config = configuration()
        env = config["services"]["circles"]["environment"]
        env["PENDING_REGISTRATION_ENABLED"] = "true"
        env["PENDING_REGISTRATION_JOURNEY_READY"] = "true"
        errors = MODULE.validate(
            config,
            all_config,
            "kamooni_staging",
            "server { server_name staging.kamooni.org; }",
            """server {
                listen 8025;
                proxy_pass http://mailpit:8025;
                proxy_set_header Host localhost;
            }""",
            "activation",
        )
        self.assertEqual(errors, [])
        env["PENDING_REGISTRATION_JOURNEY_READY"] = "false"
        errors = MODULE.validate(
            config,
            all_config,
            "kamooni_staging",
            "server { server_name staging.kamooni.org; }",
            """server {
                listen 8025;
                proxy_pass http://mailpit:8025;
                proxy_set_header Host localhost;
            }""",
            "activation",
        )
        self.assertTrue(any("JOURNEY_READY" in error for error in errors))

    def test_application_and_credential_mounts_must_use_staging_volumes(self):
        def mutate(config, _all):
            config["services"]["circles"]["volumes"][1]["source"] = "production_users"

        errors = self.errors(mutate)
        self.assertTrue(any("application and credential mounts" in error for error in errors))


if __name__ == "__main__":
    unittest.main()
