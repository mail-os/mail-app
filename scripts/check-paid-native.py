#!/usr/bin/env python3
"""Run all paid mailbox and domain tests against the installed native Mail package."""

import json
import os
from pathlib import Path
import runpy
import secrets
import ssl
import subprocess
import tempfile
import xml.etree.ElementTree as ET


def verify():
    fixtures = runpy.run_path(str(Path(__file__).with_name("check-free-signup.py")))
    binary = fixtures["installed_binary"]()
    smtp, submission, smtps, web, private = fixtures["ports"](5)
    origin = "https://app.mail-qa.example.test"
    inbox = f"https://127.0.0.1:{web}"
    domain = "hosted.example.test"
    custom = "one.example.test,two.example.test,handoff.example.test"
    token = secrets.token_hex(32)

    with tempfile.TemporaryDirectory(prefix="mail-app-paid-native-") as temporary:
        root = Path(temporary)
        cert, key = root / "fixture.pem", root / "fixture.key"
        subprocess.run(
            ["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
             "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1",
             "-keyout", str(key), "-out", str(cert)],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True,
        )
        native_env = dict(
            PATH=os.environ["PATH"], SMTP_PROFILE="staging",
            SMTP_DB_PATH=str(root / "smtp.db"), SMTP_HOSTNAME=f"mail.{domain}",
            SMTP_LOCAL_DOMAINS=f"{domain},local.example.test,{custom}", SMTP_EXACT_MAILBOX_DOMAINS=custom,
            SMTP_PROVISIONING_DOMAIN=domain, SMTP_PROVISIONING_ADDITIONAL_DOMAINS=custom,
            SMTP_PROVISIONING_PORT=private, SMTP_PROVISIONING_TOKEN=token,
            SMTP_ENABLE_TLS="true", SMTP_TLS_CERT=str(cert), SMTP_TLS_KEY=str(key),
            SMTP_ENABLE_WEBMAIL="true", SMTP_WEBMAIL_PORT=web, SMTP_WEBMAIL_TLS="true",
            SMTP_WEBMAIL_SECURE_COOKIES="true", SMTP_HOSTED_SIGN_IN_ORIGIN=origin,
            SUBMISSION_PORT=submission, SMTPS_PORT=smtps, IMAP_ENABLED="false", CALDAV_ENABLED="false",
            SMTP_ENABLE_DNSBL="false", SMTP_ENABLE_GREYLIST="false", SMTP_ANTISPAM_CHECK="false", SMTP_SPAM_FILTER="false",
        )
        cert_context = ssl.create_default_context(cafile=str(cert))
        with fixtures["process"]([str(binary), "serve", "--host", "127.0.0.1", "--port", smtp, "--enable-auth"],
                                 root, native_env, root / "native.log") as engine:
            fixtures["ready"](engine, inbox + "/login", context=cert_context)
            subprocess.run(
                [binary, "user:local", "create", f"occupied@{domain}"], cwd=root, env=native_env,
                input=(secrets.token_hex(18) + "\n").encode(), capture_output=True, check=True,
            )
            test_env = dict(
                PATH=os.environ["PATH"], APP_ENV="test", APP_URL=origin, APP_KEY=secrets.token_hex(32),
                MAIL_TEST_PAID_SIGN_IN_ORIGIN=origin, MAIL_TEST_PAID_WEBMAIL_ORIGIN=inbox,
                MAIL_TEST_PAID_WEBMAIL_CA=str(cert), MAIL_TEST_PAID_PROVISIONING_URL=f"http://127.0.0.1:{private}",
                MAIL_TEST_PAID_PROVISIONING_TOKEN=token, MAIL_TEST_CUSTOM_MAILBOX_DOMAINS="true",
                MAIL_TEST_INVENTORY_NATIVE=str(binary), MAIL_TEST_INVENTORY_SMTP_PORT=smtp,
                MAIL_TEST_INVENTORY_RUNTIME=json.dumps({"cwd": str(root), "env": native_env}),
            )
            report = root / "paid-native.xml"
            subprocess.run(
                ["bun", "test", "--timeout", "30000", "--reporter=junit", f"--reporter-outfile={report}",
                 "tests/feature/hosted-paid-mailboxes.test.ts",
                 "tests/feature/hosted-custom-mailboxes.test.ts",
                 "tests/feature/hosted-occupied-transfer.test.ts"],
                cwd=fixtures["ROOT"], env=test_env, check=True, timeout=120,
            )
            cases = list(ET.parse(report).iter("testcase"))
            if len(cases) != 3 or any(case.find("skipped") is not None for case in cases):
                raise AssertionError("All three paid native tests must run.")
            print("Verified paid mailbox retry, custom-domain provisioning, and occupied-domain transfer and retirement.")


if __name__ == "__main__":
    verify()
