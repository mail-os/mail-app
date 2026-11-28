#!/usr/bin/env python3
"""Run the hosted signup flow with Stacks, two Mail daemons, and the installed SDK."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager, ExitStack, nullcontext
from datetime import datetime, timedelta, timezone
from email import policy
from email.parser import BytesParser
import http.client
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import runpy
import secrets
import socket
import smtplib
import sqlite3
import ssl
import subprocess
import tempfile
from threading import Thread
import time
import urllib.error
import urllib.parse
import urllib.request
from xml.etree import ElementTree

ROOT = Path(__file__).resolve().parents[1]


def ports(count):
    listeners = [socket.socket() for _ in range(count)]
    try:
        for listener in listeners:
            listener.bind(("127.0.0.1", 0))
        return [str(listener.getsockname()[1]) for listener in listeners]
    finally:
        for listener in listeners:
            listener.close()


def request(url, payload=None, headers=None, *, context=None):
    data = json.dumps(payload).encode() if payload is not None else None
    headers = dict(headers or {})
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=12, context=context) as response:
            return response.status, response.headers, response.read()
    except urllib.error.HTTPError as error:
        return error.code, error.headers, error.read()


@contextmanager
def process(command, cwd, env, log_path):
    with log_path.open("w", encoding="utf8") as log:
        child = subprocess.Popen(command, cwd=cwd, env=env, stdout=log, stderr=log, start_new_session=True)
        try:
            yield child
        except BaseException:
            print(log_path.read_text(encoding="utf8", errors="replace")[-6000:])
            raise
        finally:
            try:
                os.killpg(child.pid, 15)
            except ProcessLookupError:
                pass
            try:
                child.wait(timeout=5)
            except subprocess.TimeoutExpired:
                try:
                    os.killpg(child.pid, 9)
                except ProcessLookupError:
                    pass
                child.wait()


def ready(child, url, expected=200, *, context=None):
    for _ in range(120):
        if child.poll() is not None:
            raise AssertionError(f"Process stopped before serving {url}.")
        try:
            if request(url, context=context)[0] == expected:
                return
        except OSError:
            pass
        time.sleep(0.15)
    raise AssertionError(f"Process never served {url}.")


@contextmanager
def fixture_proxy(port, upstream_port, *, tls=None, drop_reply=None):
    """Forward loopback requests and optionally drop the first committed provisioning reply."""
    class Proxy(BaseHTTPRequestHandler):
        def do_GET(self):
            self.forward()

        def do_POST(self):
            self.forward()

        def log_message(self, *_args):
            pass

        def forward(self):
            length = int(self.headers.get("Content-Length", "0"))
            headers = {name: value for name, value in self.headers.items()
                       if name.lower() not in {"host", "connection", "accept-encoding"}}
            if tls:
                headers["X-Forwarded-Proto"] = "https"
                headers["X-Forwarded-Host"] = self.headers["Host"]
            with closing(http.client.HTTPConnection("127.0.0.1", upstream_port, timeout=12)) as upstream:
                upstream.request(self.command, self.path, self.rfile.read(length) if length else None, headers)
                response = upstream.getresponse()
                if response.headers.get("Content-Type", "").startswith("text/event-stream"):
                    self.send_response(204)
                    self.end_headers()
                    return
                data = response.read()
                if (drop_reply and self.command == "POST" and self.path == "/provisioning/v1/mailbox"
                        and response.status == 200 and not drop_reply.exists()):
                    drop_reply.write_text("committed")
                    self.close_connection = True
                    return
                self.send_response(response.status)
                for name, value in response.getheaders():
                    if name.lower() not in {"connection", "content-length", "transfer-encoding"}:
                        self.send_header(name, value)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                try:
                    self.wfile.write(data)
                except (BrokenPipeError, ConnectionResetError):
                    pass  # The browser can cancel an asset request when it leaves a page.

    with ThreadingHTTPServer(("127.0.0.1", int(port)), Proxy) as server:
        if tls:
            context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            context.load_cert_chain(*tls)
            server.socket = context.wrap_socket(server.socket, server_side=True)
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield
        finally:
            server.shutdown()
            thread.join()


def copy_fixture_database(source, destination):
    with (closing(sqlite3.connect(source.as_uri() + "?mode=ro", uri=True)) as original,
          closing(sqlite3.connect(destination)) as restored):
        original.backup(restored)
        assert restored.execute("PRAGMA quick_check").fetchone() == ("ok",)


def scan_accessibility(page, axe_script):
    if not page.evaluate("Boolean(window.axe)"):
        page.add_script_tag(path=axe_script)
    return page.evaluate("""async () => {
        const report = await window.axe.run({
            runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] },
        })
        const findings = rules => rules.map(({ id, impact, helpUrl, nodes }) => ({
            id, impact, helpUrl, targets: nodes.map(node => node.target),
        }))
        return { version: report.testEngine.version, rulesPassed: report.passes.length,
                 violations: findings(report.violations), manualReview: findings(report.incomplete) }
    }""")


def verify_in_browser(origin, inbox, domain, verification_code, output, axe_script=None):
    from playwright.sync_api import expect, sync_playwright

    output.mkdir(parents=True, exist_ok=True)
    layouts = [
        ("chromium", 1440, "light"),
        ("firefox", 1440, "dark"),
        ("webkit", 320, "dark"),
    ]
    if axe_script:
        # Scan both schemes on each state before advancing the same signup.
        layouts = [(engine, width, "light") for engine in ("chromium", "firefox", "webkit")
                   for width in (320, 1440)]
    failed_scans = []
    with sync_playwright() as playwright:
        for engine, width, theme in layouts:
            touch = width == 320
            label = f"{engine}-{width}" if axe_script else engine
            name = f"launch-{label}"
            recovery = f"{name}@recovery.example.test"
            mailbox = f"{name}@{domain}"
            scans = {"light": {}, "dark": {}} if axe_script else {}
            browser = getattr(playwright, engine).launch()
            try:
                page = browser.new_page(ignore_https_errors=True, viewport={"width": width, "height": 900},
                                        color_scheme=theme, has_touch=touch, is_mobile=touch and engine != "firefox")
                page.set_default_timeout(12000)
                errors = []
                page.on("pageerror", lambda error: errors.append(str(error)))

                def capture(name):
                    page.screenshot(path=output / f"{name}.png", full_page=True, animations="disabled")
                    (output / f"{name}.yml").write_text(main.aria_snapshot())

                def scan(state, screenshot=None, inspect=None):
                    if not axe_script:
                        if screenshot:
                            capture(f"{label}-{screenshot}")
                        return
                    for appearance, states in scans.items():
                        page.emulate_media(color_scheme=appearance)
                        assert page.evaluate("document.documentElement.scrollWidth") <= width, (label, appearance, state)
                        if inspect:
                            inspect(appearance)
                        page.evaluate("""() => Promise.allSettled(document.getAnimations()
                            .filter(animation => animation.playState === 'running' && Number.isFinite(animation.effect?.getTiming().iterations))
                            .map(animation => animation.finished))""")
                        if state in ("signup-code", "signup-invalid-code"):
                            kind = "status" if state == "signup-code" else "alert"
                            notice = main.get_by_role(kind).locator("p")
                            border = notice.evaluate("(node) => getComputedStyle(node).borderTopColor")
                            shared = page.get_by_role("banner").evaluate("(node) => getComputedStyle(node).borderBottomColor")
                            assert border == shared, (label, appearance, state, border, shared)
                        report = scan_accessibility(page, axe_script)
                        assert report["rulesPassed"] > 0, (label, appearance, state)
                        states[state] = report
                        if report["violations"]:
                            failed_scans.append((label, appearance, state, report["violations"]))
                        if screenshot:
                            capture(f"{label}-{appearance}-{screenshot}")
                    page.emulate_media(color_scheme=theme)

                def activate(control):
                    control.tap() if touch else control.press("Enter")

                def inspect_sign_in(appearance):
                    submit.focus()
                    page.keyboard.press("Shift+Tab")
                    page.keyboard.press("Tab")
                    expect(submit).to_be_focused()
                    styles = submit.evaluate("""button => {
                        const style = getComputedStyle(button)
                        return { opacity: style.opacity, transition: style.transitionProperty,
                                 fill: style.backgroundColor, border: style.borderTopColor,
                                 outline: style.outlineStyle, outlineWidth: style.outlineWidth }
                    }""")
                    assert styles["opacity"] == "1", (label, appearance, styles)
                    assert not {"all", "opacity"}.intersection(styles["transition"].replace(" ", "").split(",")), (label, appearance, styles)
                    assert styles["fill"] == styles["border"], (label, appearance, styles)
                    assert (styles["outline"], styles["outlineWidth"]) == ("solid", "2px"), (label, appearance, styles)

                page.goto(origin + "/")
                expect(page.locator("script[data-stx-hmr]")).to_have_count(0)
                main = page.get_by_role("main")
                expect(main.get_by_role("heading", level=1)).to_have_text("Email & calendar for your domain")
                if axe_script and engine == "chromium":
                    page.keyboard.press("Tab")
                    expect(page.get_by_role("link", name="Skip to content")).to_be_focused()
                    page.keyboard.press("Enter")
                    expect(main).to_be_focused()
                    page.keyboard.press("Tab")
                    expect(main.get_by_role("link", name="Read the self-hosting guide")).to_be_focused()
                scan("product")
                activate(main.get_by_role("link", name="Read the self-hosting guide"))
                expect(main.get_by_role("heading", level=1)).to_have_text("Self-host Mail")
                scan("self-host")

                if axe_script:
                    page.goto(origin + "/help")
                    expect(main.get_by_role("heading", level=1)).to_be_visible()
                    scan("help", screenshot="help")

                page.goto(origin + "/plans")
                expect(main.get_by_role("heading", level=1)).to_have_text("Hosting options")
                for offer in ("Self-hosted", "Free hosted", "Paid hosted"):
                    expect(main.locator("dt").filter(has_text=re.compile(f"^{offer}"))).to_be_visible()
                expect(main.get_by_text(f"@{domain}", exact=True)).to_be_visible()
                expect(main.get_by_text("Up to 7 mailboxes per subscription in the billing preview.")).to_be_visible()
                expect(main.get_by_text("The preview bills per mailbox, monthly or annually.", exact=False)).to_be_visible()
                expect(main.get_by_text("or cancel renewal.", exact=False)).to_be_visible()
                scan("plans", screenshot="plans" if axe_script else None)
                activate(main.get_by_role("link", name="Open billing preview"))
                sign_in = main.get_by_role("link", name="Sign in to manage billing")
                expect(sign_in).to_be_visible()
                scan("billing-sign-in-gate")

                if axe_script:
                    activate(sign_in)
                    submit = main.get_by_role("button", name="Sign in", exact=True)
                    expect(submit).to_be_disabled()
                    main.get_by_role("textbox", name="Email address").fill(recovery)
                    main.get_by_label("Password", exact=True).fill(secrets.token_hex(18))
                    expect(submit).to_be_enabled()
                    scan("hosted-sign-in", screenshot="sign-in", inspect=inspect_sign_in)

                    activate(main.get_by_role("link", name="Sign up"))
                    expect(main.get_by_role("button", name="Create account")).to_be_visible()
                    scan("hosted-registration", screenshot="register")

                    page.goto(origin + "/forgot-password")
                    expect(main.get_by_role("button", name="Send reset link")).to_be_visible()
                    expect(main.locator('a[href="/login"]')).to_have_count(1)
                    expect(main.get_by_role("link", name="Back to sign in")).to_be_visible()
                    scan("hosted-password-recovery", screenshot="forgot-password")

                page.goto(origin + "/plans")
                activate(main.get_by_role("link", name="Create a free mailbox"))
                expect(main.get_by_role("heading", level=1)).to_have_text("Create a free mailbox")
                name_input = main.get_by_role("textbox", name="Mailbox name")
                code_input = main.get_by_role("textbox", name="Verification code")
                expect(name_input).to_have_accessible_description(f"@{domain}")
                scan("signup-address")
                activate(main.get_by_role("button", name="I already have a code"))
                expect(code_input).to_be_focused()
                activate(main.get_by_role("button", name="Change address or request a new code"))
                expect(name_input).to_be_focused()

                name_input.fill(name)
                main.get_by_role("textbox", name="Recovery email").fill(recovery)
                activate(main.get_by_role("button", name="Email me a verification code"))
                expect(code_input).to_be_focused()
                expect(main.get_by_role("status")).to_contain_text("verification")
                scan("signup-code", screenshot="verify")

                password = secrets.token_hex(18)
                code_input.fill("x" * 43)
                password_input = main.get_by_label("Mail password")
                password_input.fill(password)
                create = main.get_by_role("button", name="Create my mailbox")
                activate(create)
                expect(main.get_by_role("alert")).to_contain_text("code")
                scan("signup-invalid-code", screenshot="invalid-code" if axe_script else None)
                code_input.fill(verification_code(recovery))
                activate(create)
                ready_heading = main.get_by_role("heading", name="Your mailbox is ready")
                expect(ready_heading).to_be_focused()
                expect(main.get_by_text(mailbox, exact=True)).to_be_visible()
                assert page.evaluate("document.documentElement.scrollWidth") == width
                scan("signup-ready", screenshot="ready")

                open_webmail = main.get_by_role("button", name="Open webmail")
                if not touch:
                    page.keyboard.press("Tab")
                    expect(open_webmail).to_be_focused()
                activate(open_webmail)
                page.wait_for_url(inbox + "/")
                session = page.request.get(inbox + "/webmail/auth/me")
                assert session.ok and session.json()["user"]["username"] == mailbox
                activate(page.get_by_role("button", name="Compose", exact=True))
                composer = page.get_by_role("dialog", name="Compose message")
                to = composer.get_by_role("combobox", name="To", exact=True)
                to.fill(mailbox)
                to.press("Enter")
                subject = f"First message from {engine}"
                composer.get_by_label("Subject", exact=True).fill(subject)
                composer.get_by_label("Message body").fill("Hello from a newly activated mailbox.")
                composer.get_by_label("Undo Send delay", exact=True).select_option("0")
                with page.expect_response(lambda response: urllib.parse.urlsplit(response.url).path == "/webmail/api/compose"
                                          and response.request.method == "POST") as sent:
                    activate(composer.get_by_role("button", name="Send", exact=True))
                assert sent.value.ok, f"Compose returned HTTP {sent.value.status}"
                expect(composer).to_be_hidden()
                pending_folders = {"INBOX", "Sent"}
                deadline = time.monotonic() + 12
                while pending_folders and time.monotonic() < deadline:
                    for folder in list(pending_folders):
                        listing = page.request.get(inbox + f"/webmail/api/messages?folder={folder}")
                        assert listing.ok, f"{folder} returned HTTP {listing.status}"
                        if any(message["subject"] == subject for message in listing.json()["items"]):
                            pending_folders.remove(folder)
                    if pending_folders:
                        time.sleep(0.25)
                assert not pending_folders, f"First message missing from {pending_folders}"
                assert not errors, errors
                appearance = "light and dark" if axe_script else theme
                print(f"Verified {engine} {width}px {appearance} offer routes, signup focus, native handoff, and first mail.")
            finally:
                for appearance, states in scans.items():
                    (output / f"{label}-{appearance}-wcag.json").write_text(json.dumps(states, indent=2) + "\n")
                browser.close()
    assert not failed_scans, json.dumps(failed_scans, indent=2)


def verify(binary, sdk, sandbox, *, handoff=False, measure=False, watchdog=None, restore_signup=False,
           browser_output=None, axe_script=None):
    mail_smtp, inbox_port, private_port, submission, catch_smtp, catch_submission, front_port, api_port, backend_port, proxy_port, smtps_port, private_proxy_port = ports(12)
    front = f"http://127.0.0.1:{front_port}"
    inbox = f"https://localhost:{inbox_port}" if handoff else f"http://127.0.0.1:{inbox_port}"
    private = f"http://127.0.0.1:{private_port}"
    origin = f"https://127.0.0.1:{proxy_port}" if handoff else front
    token = secrets.token_hex(32)
    domain = "mailboxes.example.test"
    recovery = "owner@recovery.example.test"
    mailbox = f"reader@{domain}"
    password = secrets.token_hex(18)
    mail_work, catch_work = sandbox / "mail", sandbox / "trap"
    mail_work.mkdir()
    catch_work.mkdir()
    common = dict(PATH=os.environ["PATH"], SMTP_ANTISPAM_CHECK="false", SMTP_SPAM_FILTER="false",
                  SMTP_ENABLE_DNSBL="false", SMTP_ENABLE_GREYLIST="false", IMAP_ENABLED="false", CALDAV_ENABLED="false")
    mail_env = dict(common, SMTP_DB_PATH=str(mail_work / "smtp.db"), SMTP_HOSTNAME=f"mail.{domain}",
                    SMTP_LOCAL_DOMAINS=domain, SMTP_ENABLE_WEBMAIL="true", SMTP_WEBMAIL_PORT=inbox_port,
                    SMTP_WEBMAIL_TLS="false", SMTP_WEBMAIL_SECURE_COOKIES="false", SUBMISSION_PORT=submission,
                    SMTP_PROVISIONING_PORT=private_port, SMTP_PROVISIONING_TOKEN=token, SMTP_PROVISIONING_DOMAIN=domain)
    ca = None
    proxy = nullcontext()
    if handoff:
        certificate, key = sandbox / "test.pem", sandbox / "test.key"
        subprocess.run(
            ["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost",
             "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1", "-keyout", str(key), "-out", str(certificate)],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True,
        )
        ca = ssl.create_default_context(cafile=str(certificate))
        proxy = fixture_proxy(proxy_port, front_port, tls=(certificate, key))
        mail_env.update(SMTP_ENABLE_TLS="true", SMTP_TLS_CERT=str(certificate), SMTP_TLS_KEY=str(key),
                        SMTP_WEBMAIL_TLS="true", SMTP_WEBMAIL_SECURE_COOKIES="true", SMTP_REQUIRE_TLS_FOR_AUTH="false",
                        SMTP_HOSTED_SIGN_IN_ORIGIN=origin, SMTPS_PORT=smtps_port)
    catch_env = dict(common, SMTP_HOSTNAME="localhost", SMTP_CATCH_ALL="true", SMTP_CATCH_ALL_MAILBOX="dev",
                     SMTP_ENABLE_WEBMAIL="false", SUBMISSION_PORT=catch_submission)
    lost_reply = sandbox / "lost-provisioning-reply"
    signup_database = sandbox / "signups.db"
    signup_checkpoint = sandbox / "signup-checkpoint.db"
    private_proxy = fixture_proxy(private_proxy_port, private_port, drop_reply=None if browser_output else lost_reply)
    app_env = dict(os.environ, APP_ENV="development", APP_URL=origin, APP_KEY=secrets.token_hex(32),
                   PORT=front_port, PORT_API=api_port, PORT_BACKEND=backend_port,
                   DB_CONNECTION="sqlite", DB_DATABASE_PATH=str(sandbox / "stacks.sqlite"),
                   DB_QUERY_LOGGING_ENABLED="false",
                   STACKS_DEFAULT_ROUTES="none", MAIL_FREE_SIGNUP_ENABLED="true",
                   MAIL_PRODUCT_PATH="/",
                   MAIL_FREE_SIGNUP_DOMAIN=domain, MAIL_FREE_SIGNUP_ORIGIN=origin,
                   MAIL_FREE_SIGNUP_DB=str(signup_database), MAIL_FREE_SIGNUP_QUOTA_BYTES="10485760",
                   MAIL_FREE_SIGNUP_SEND_RECIPIENTS_PER_DAY="1",
                   MAIL_PROVISIONING_URL=f"http://127.0.0.1:{private_proxy_port}", MAIL_PROVISIONING_TOKEN=token,
                   MAIL_WEBMAIL_ORIGIN=inbox,
                   MAIL_HOSTED_WEBMAIL_SIGN_IN_ENABLED="true" if handoff else "false",
                   MAIL_MAILER="smtp", MAIL_HOST="127.0.0.1", MAIL_PORT=catch_smtp,
                   MAIL_ENCRYPTION="null", MAIL_USERNAME="", MAIL_PASSWORD="",
                   MAIL_FROM_ADDRESS=f"no-reply@{domain}")
    if browser_output:
        # Match the packaged staging renderer behind the fixture's HTTPS proxy.
        app_env.update(APP_ENV="staging", NODE_ENV="production", BUN_ENV="production")
        if axe_script:
            app_env["STACKS_DEFAULT_ROUTES"] = "auth"
    app_env["MAIL_PROVISIONING_SDK_CANDIDATE"] = str(sdk) if sdk else ""
    if not watchdog:
        app_env.update(MAIL_HOSTED_BILLING_ENABLED="true", STRIPE_SECRET_KEY="sk_test_mailfixture",
                       MAIL_HOSTED_BILLING_DB=str(sandbox / "billing.db"), MAIL_HOSTED_BILLING_MAX_SEATS="7",
                       MAIL_HOSTED_BILLING_MONTHLY_PRICE="price_MailFixtureMonthly",
                       MAIL_HOSTED_BILLING_ANNUAL_PRICE="price_MailFixtureAnnual",
                       MAIL_HOSTED_BILLING_PORTAL="bpc_MailFixture",
                       MAIL_HOSTED_PAID_MAILBOXES_ENABLED="true", MAIL_HOSTED_PAID_MAILBOX_DOMAIN=domain,
                       MAIL_HOSTED_PAID_MAILBOX_QUOTA_BYTES="26214400", MAIL_HOSTED_PAID_MAILBOX_SEND_RECIPIENTS_PER_DAY="18")
    if measure:
        app_env.update(MAIL_PRODUCT_METRICS_DB=str(sandbox / "metrics.db"), MAIL_PRODUCT_METRICS_ORIGIN=origin,
                       MAIL_HOSTED_BILLING_DB=str(sandbox / "billing.db"))
    if watchdog:
        app_env.update(MAIL_OPERATIONS_TOKEN=secrets.token_hex(32), MAIL_HOSTED_BILLING_ENABLED="false",
                       MAIL_HOSTED_PAID_MAILBOXES_ENABLED="false")
    serve = [str(binary), "serve", "--host", "127.0.0.1"]
    client_headers = {"Origin": origin}
    private_headers = {"Authorization": f"Bearer {token}"}
    app_command = ["./buddy", "dev", "--with-localhost", "--no-interaction"]

    def call(url, payload=None, headers=None):
        return request(url, payload, headers, context=ca)

    def check_crawl_metadata(home):
        status, _, body = call(origin + "/sitemap.xml")
        assert status == 200
        locations = [entry.text for entry in ElementTree.fromstring(body).findall(".//{*}loc")]
        expected = {origin + path for path in (home, "/help", "/plans", "/self-host")}
        assert len(locations) == len(expected) and set(locations) == expected, locations
        status, _, robots = call(origin + "/robots.txt")
        assert status == 200 and f"Sitemap: {origin}/sitemap.xml".encode() in robots
        status, _, landing = call(origin + "/")
        assert status == 200 and f'<link rel="canonical" href="{origin}{home}">'.encode() in landing
        icon = "/assets/mail/mail-icon-192.png"
        assert f'<link rel="icon" type="image/png" href="{icon}">'.encode() in landing
        status, headers, image = call(origin + icon)
        assert status == 200 and headers.get_content_type() == "image/png" and image.startswith(b"\x89PNG\r\n\x1a\n")

    def measure_free_activity(expected):
        subprocess.run(
            ["bun", "-e", "import { reconcileFreeSignupActivity } from './app/Signup/activity'; "
             "if (await reconcileFreeSignupActivity()) process.exitCode = 1;"],
            env=app_env, cwd=ROOT, check=True,
        )
        day = datetime.now(timezone.utc).date()
        report = subprocess.check_output(
            ["bun", "scripts/report-product-activation.ts", str(day - timedelta(days=1)), str(day + timedelta(days=1))],
            env=app_env, cwd=ROOT, text=True,
        )
        assert json.loads(report)["totals"] == {
            "self_host_guide_opened": 1, "free_mailbox_activated": expected,
            "paid_checkout_verified": 0, "domain_dns_ready": 0,
        }, report

    def exchange(proof):
        host = urllib.parse.urlsplit(inbox)
        with closing(http.client.HTTPSConnection(host.hostname, host.port, context=ca, timeout=12)) as client:
            client.request("POST", "/webmail/auth/hosted", urllib.parse.urlencode({"proof": proof}),
                           {"Origin": origin, "Content-Type": "application/x-www-form-urlencoded"})
            response = client.getresponse()
            return response.status, response.headers, response.read()

    def signup_headers():
        status, headers, _ = call(origin + "/api/signup")
        assert status == 204, status
        cookies = SimpleCookie()
        for value in headers.get_all("Set-Cookie", []):
            cookies.load(value)
        csrf = cookies["X-CSRF-Token"].value
        return client_headers | {"X-CSRF-Token": csrf, "Cookie": f"X-CSRF-Token={csrf}"}

    def verification_code(address):
        messages = (BytesParser(policy=policy.default).parsebytes(message.read_bytes())
                    for message in (catch_work / "mail/dev/new").glob("*"))
        verification, = (message for message in messages if address in message["To"])
        text = verification.get_body(preferencelist=("plain",)).get_content()
        return next(line for line in text.splitlines() if re.fullmatch(r"[\w-]{43}", line, flags=re.ASCII))

    native_args = [] if handoff else ["--disable-tls"]
    with ExitStack() as stack, proxy, private_proxy, process(serve + native_args + ["--port", mail_smtp, "--enable-auth"], mail_work, mail_env, sandbox / "engine.log") as engine:
        ready(engine, inbox + "/login", context=ca)
        assert call(inbox + "/provisioning/v1/status", headers=private_headers)[0] == 404
        assert call(private + "/provisioning/v1/status")[0] == 401
        assert call(private + "/provisioning/v1/status", headers=private_headers | client_headers)[0] == 401
        status, _, result = call(private + "/provisioning/v1/status", headers=private_headers)
        assert status == 200 and json.loads(result) == {"version": 1, "domain": domain}, (status, result)
        assert call(private + f"/provisioning/v1/domain?name={domain}", headers=private_headers)[0] == 200
        assert call(private + "/provisioning/v1/domain?name=other.example.test", headers=private_headers)[0] == 404

        if restore_signup:
            older_native = sandbox / "older-native"
            older_native.mkdir()
            older_database = older_native / "smtp.db"
            copy_fixture_database(mail_work / "smtp.db", older_database)

        if watchdog:
            alert_fixture = runpy.run_path(str(watchdog))
            sink = stack.enter_context(alert_fixture["receiver"]())
            sink.failing = False
            check_health = stack.enter_context(alert_fixture["monitor"](sandbox, mail_work / "smtp.db", sink))
            backup = sandbox / "last-success"
            with (sandbox / "mail.env").open("a") as settings:
                settings.write(f"MAIL_APP_OPERATIONS_URL={front}/api/operations/health\n"
                               f"MAIL_OPERATIONS_TOKEN={app_env['MAIL_OPERATIONS_TOKEN']}\n"
                               f"MAIL_RESTIC_STATUS_FILE={backup}\n")
            now = int(time.time())
            backup.write_text(f"timestamp={now}\nrepository=disposable-private-repository\n")
            free_check = "Free mailbox provisioning backlog"
            backup_check = "Verified off-host backup freshness"

        with process(serve + ["--disable-tls", "--port", catch_smtp, "--disable-auth"], catch_work, catch_env, sandbox / "catcher.log"):
            with process(app_command, ROOT, app_env, sandbox / "app.log") as app:
                ready(app, front + "/api/hello")
                if browser_output:
                    verify_in_browser(origin, inbox, domain, verification_code, browser_output, axe_script)
                    return
                check_crawl_metadata("/")
                status, _, home = call(origin + "/")
                assert status == 200 and b'href="/self-host"' in home
                assert re.search(rb'<a\b[^>]*\shref="/signup"[^>]*>\s*Create a free mailbox\s*</a>', home)
                status, _, help_page = call(origin + "/help")
                assert status == 200 and domain.encode() in help_page
                assert token.encode() not in help_page
                for link in ("/signup", "/self-host#try-locally", inbox + "/forgot", inbox + "/status"):
                    assert f'href="{link}"'.encode() in help_page, link
                for path, heading in (("/forgot", b"Forgot your password?"), ("/status", b"Mail delivery")):
                    status, _, destination = call(inbox + path)
                    assert status == 200 and heading in destination, (path, status)
                if measure:
                    endpoint = origin + "/api/measurement/self-host-guide"
                    status, _, guide = call(origin + "/self-host")
                    assert status == 200 and b"/api/measurement/self-host-guide" in guide
                    assert call(endpoint, {}, {"Origin": "https://example.invalid"})[0] == 403
                    assert call(endpoint, {}, client_headers | {"Sec-GPC": "1"})[0] == 204
                    assert call(endpoint, {}, client_headers | {"DNT": "1"})[0] == 204
                    assert call(endpoint, {}, client_headers)[0] == 204
                app_headers = signup_headers()
                status, _, page = call(origin + "/signup")
                assert status == 200 and b"Create a free mailbox" in page and domain.encode() in page, (status, page[:200])
                assert b'name="robots" content="noindex"' in page
                assert f'<span id="mailbox-domain">@{domain}</span>'.encode() in page
                assert token.encode() not in page
                signup = {"name": "reader", "recovery": recovery}
                assert call(origin + "/api/signup", signup, {"Origin": "https://example.invalid"})[0] == 403
                status, _, result = call(origin + "/api/signup", signup, app_headers)
                assert status == 202, (status, result)
                path = catch_work / "mail/dev/new"
                messages = sorted(path.glob("*"))
                assert len(messages) == 1, messages
                code = verification_code(recovery)
                if restore_signup:
                    copy_fixture_database(signup_database, signup_checkpoint)
                    with closing(sqlite3.connect(signup_checkpoint)) as restored:
                        signup_operation, state = restored.execute(
                            "SELECT id, state FROM free_signups WHERE mailbox=?", (mailbox,),
                        ).fetchone()
                    assert state == "pending"
                assert call(origin + "/api/signup", signup, app_headers)[0] == 202
                assert call(origin + "/api/signup", {"name": "another", "recovery": recovery}, app_headers)[0] == 202
                assert len(list(path.glob("*"))) == 1
                assert call(origin + "/api/signup/activate", {"code": "x" * 43, "password": password}, app_headers)[0] == 400
                assert call(inbox + "/webmail/auth/login", {"username": mailbox, "password": password}, {"Origin": inbox})[0] == 401
                status, _, result = call(origin + "/api/signup/activate", {"code": code, "password": password}, app_headers)
                assert status == 503 and lost_reply.is_file(), (status, result)
                if watchdog:
                    checks = check_health()
                    assert checks["Hosted provisioning listener"]["ok"] and checks[free_check]["ok"] and checks[backup_check]["ok"], checks
                    assert call(front + "/api/operations/health")[0] == 401
                    with sqlite3.connect(app_env["MAIL_FREE_SIGNUP_DB"]) as db:
                        db.execute("UPDATE free_signups SET provisioning_started_at = ?", (int(time.time()) - 960,))
                    backup.write_text(f"timestamp={int(time.time()) - 90005}\n")
                    checks = check_health()
                    assert checks[free_check] == {"name": free_check, "ok": False}, checks
                    assert not checks[backup_check]["ok"]
                    assert free_check in sink.messages[-1]["content"] and backup_check in sink.messages[-1]["content"], sink.messages
                    sent = len(sink.messages)
                    check_health()
                    assert len(sink.messages) == sent, "Repeated failures should not create duplicate alerts"

        if watchdog:
            checks = check_health()
            assert not checks["Hosted operations monitor"]["ok"] and not checks[free_check]["ok"], checks

        # A fresh Stacks process must observe the committed account from the
        # private API and complete activation without starting a second operation.
        activate = origin + "/api/signup/activate"
        app_env["MAIL_PRODUCT_PATH"] = "/product"
        if restore_signup:
            restored_signup = sandbox / "restored-signup.db"
            copy_fixture_database(signup_checkpoint, restored_signup)
            app_env["MAIL_FREE_SIGNUP_DB"] = str(restored_signup)
        with (process(serve + ["--disable-tls", "--port", catch_smtp, "--disable-auth"], catch_work, catch_env, sandbox / "catcher-restarted.log"),
              process(app_command, ROOT, app_env, sandbox / "app-restarted.log") as app):
            ready(app, front + "/api/hello")
            check_crawl_metadata("/product")
            for view in ["/plans", "/signup"]:
                status, _, page = call(origin + view)
                assert status == 200 and b"10 MiB" in page and b"1 recipient per day" in page, (view, status)
                assert domain.encode() in page, (view, page[:200])
                assert token.encode() not in page
                if view == "/plans" and not watchdog:
                    assert b"Up to 7 mailboxes" in page and b"25 MiB" in page and b"18 recipients per day" in page
                    assert b"sk_test_mailfixture" not in page
                else:
                    assert b"18 recipients per day" not in page
            app_headers = signup_headers()
            def resume_signup(_):
                status, headers, result = call(activate, {"code": code, "password": password}, app_headers)
                assert status == 200 and headers["Cache-Control"] == "no-store", (status, result)
                result = json.loads(result)
                assert result["mailbox"] == mailbox
                return result

            with ThreadPoolExecutor(max_workers=2) as pool:
                results = list(pool.map(resume_signup, range(2)))
            available = [result["handoff"] for result in results if "handoff" in result]
            assert len(available) == int(handoff), results
            assert "handoff" not in resume_signup(None)

            if watchdog:
                backup.write_text(f"timestamp={int(time.time())}\n")
                checks = check_health()
                assert checks[free_check]["ok"] and checks[backup_check]["ok"] and checks["Hosted operations monitor"]["ok"], checks
                assert "checks recovered" in sink.messages[-1]["content"], sink.messages
                assert not any(recovery in note["content"] or app_env["MAIL_OPERATIONS_TOKEN"] in note["content"] for note in sink.messages)
                print("Verified hosted watchdog incidents, monitoring outage, deduplication and recovery with a disposable receiver.")

            if handoff:
                launch, = available
                assert launch["exchange"] == inbox + "/webmail/auth/hosted"
                status, headers, _ = exchange(launch["proof"])
                assert status == 303 and headers["Location"] == "/"
                cookie, *attributes = headers["Set-Cookie"].split("; ")
                assert {"HttpOnly", "Secure", "SameSite=Lax", "Path=/"} <= set(attributes)
                session = {"Origin": inbox, "Cookie": cookie}
                status, _, result = call(inbox + "/webmail/auth/me", headers=session)
                assert status == 200 and json.loads(result)["user"]["username"] == mailbox
                assert exchange(launch["proof"])[0] == 401

                # A lost create reply is recoverable even if the user retries
                # with a different password. The retry does not open the Inbox.
                other_recovery = "second-owner@recovery.example.test"
                lost_reply.unlink()
                assert call(origin + "/api/signup", {"name": "second-reader", "recovery": other_recovery}, app_headers)[0] == 202
                other_code = verification_code(other_recovery)
                assert call(activate, {"code": other_code, "password": password}, app_headers)[0] == 503
                status, _, result = call(activate, {"code": other_code, "password": secrets.token_hex(18)}, app_headers)
                assert status == 200 and "handoff" not in json.loads(result), (status, result)
                status, _, result = call(activate, {"code": other_code, "password": password}, app_headers)
                assert status == 200 and "handoff" not in json.loads(result), (status, result)
                assert call(inbox + "/webmail/auth/login", {"username": f"second-reader@{domain}", "password": password}, {"Origin": inbox})[0] == 200

        status, headers, _ = call(inbox + "/webmail/auth/login", {"username": mailbox, "password": password}, {"Origin": inbox})
        assert status == 200, status
        if not handoff:
            session = {"Origin": inbox, "Cookie": headers["Set-Cookie"].split(";")[0]}
        if measure:
            measure_free_activity(0)
            with sqlite3.connect(app_env["MAIL_FREE_SIGNUP_DB"]) as db:
                assert db.execute("SELECT count(*) FROM free_signup_activity WHERE activated_at IS NULL").fetchone() == (2 if handoff else 1,)
                db.execute("UPDATE free_signup_activity SET checked_at = 0")
        status, _, delivery = call(inbox + "/webmail/api/compose", {"to": [mailbox], "subject": "First mail", "text": "Loopback round trip"}, session)
        assert status == 200 and json.loads(delivery)["delivered"] == 1, (status, delivery)
        if measure:
            measure_free_activity(1)
            measure_free_activity(1)
            print("Verified guide measurement, privacy headers, and durable free send/receive activation via the Stacks report.")
        for folder in ["INBOX", "Sent"]:
            status, _, listing = call(inbox + f"/webmail/api/messages?folder={folder}", headers=session)
            assert status == 200 and any(item["subject"] == "First mail" for item in json.loads(listing)["items"])
        with sqlite3.connect(mail_work / "smtp.db") as db:
            assert db.execute("SELECT count(*) FROM users").fetchone() == (2 if handoff else 1,)
            actor, = db.execute("SELECT actor FROM provisioned_mailboxes WHERE mailbox=?", (mailbox,)).fetchone()
            if restore_signup:
                assert actor == signup_operation
                assert db.execute(
                    "SELECT operation_id, revision FROM provisioning_operations WHERE mailbox=?", (mailbox,),
                ).fetchall() == [(signup_operation, 1)]
        if restore_signup:
            with closing(sqlite3.connect(restored_signup)) as ledger:
                assert ledger.execute(
                    "SELECT state FROM free_signups WHERE id=?", (signup_operation,),
                ).fetchone() == ("active",)
        status, _, seen = call(private + f"/provisioning/v1/mailbox?mailbox={mailbox}&actor={actor}", headers=private_headers)
        assert status == 200 and json.loads(seen).get("quota_bytes") == 10485760
        assert json.loads(seen)["send_recipients_per_day"] == 1
        with smtplib.SMTP("127.0.0.1", int(mail_smtp), timeout=10) as client:
            client.login(mailbox, password)
            try:
                client.sendmail(mailbox, [mailbox], f"From: {mailbox}\r\nSubject: Over free plan\r\n\r\nLimit check")
            except smtplib.SMTPDataError as error:
                assert error.smtp_code == 452 and b"4.7.0" in error.smtp_error, error
            else:
                raise AssertionError("The Stacks free mailbox exceeded its daily recipient allowance through SMTP")
        suspend = {"mailbox": mailbox, "actor": actor, "operation_id": secrets.token_hex(16), "revision": 2,
                   "quota_bytes": 10485760, "send_recipients_per_day": 1, "enabled": False}
        assert call(private + "/provisioning/v1/mailbox", suspend, private_headers)[0] == 200
        assert call(inbox + "/webmail/auth/me", headers=session)[0] == 401
        assert call(inbox + "/webmail/auth/login", {"username": mailbox, "password": password}, {"Origin": inbox})[0] == 401
        if restore_signup:
            suspended_signup = sandbox / "restored-after-suspension.db"
            copy_fixture_database(signup_checkpoint, suspended_signup)
            app_env["MAIL_FREE_SIGNUP_DB"] = str(suspended_signup)
            with process(app_command, ROOT, app_env, sandbox / "app-suspended-restore.log") as app:
                ready(app, front + "/api/hello")
                status, _, result = call(activate, {"code": code, "password": password}, signup_headers())
                assert status == 409 and b"This mailbox is paused." in result, (status, result)
            assert call(inbox + "/webmail/auth/login", {"username": mailbox, "password": password}, {"Origin": inbox})[0] == 401
            with closing(sqlite3.connect(mail_work / "smtp.db")) as db:
                assert db.execute(
                    "SELECT operation_id, revision FROM provisioning_operations WHERE mailbox=? ORDER BY revision", (mailbox,),
                ).fetchall() == [(signup_operation, 1), (suspend["operation_id"], 2)]
            print("Verified older signup checkpoint replay kept one native assignment and respected a later suspension.")

            old_smtp, old_webmail, old_private, old_submission, old_smtps = ports(5)
            older_inbox = f"https://localhost:{old_webmail}" if handoff else f"http://127.0.0.1:{old_webmail}"
            older_private = f"http://127.0.0.1:{old_private}"
            older_mail_env = mail_env | {
                "SMTP_DB_PATH": str(older_database), "SMTP_WEBMAIL_PORT": old_webmail,
                "SMTP_PROVISIONING_PORT": old_private, "SUBMISSION_PORT": old_submission, "SMTPS_PORT": old_smtps,
            }
            older_app_env = app_env | {
                "MAIL_FREE_SIGNUP_DB": str(restored_signup),
                "MAIL_WEBMAIL_ORIGIN": older_inbox, "MAIL_PROVISIONING_URL": older_private,
            }
            with (process(serve + native_args + ["--port", old_smtp, "--enable-auth"], older_native,
                          older_mail_env, sandbox / "older-native.log") as old_engine,
                  process(app_command, ROOT, older_app_env, sandbox / "app-against-older-native.log") as old_app):
                ready(old_engine, older_inbox + "/login", context=ca)
                ready(old_app, front + "/api/hello")
                lookup = older_private + f"/provisioning/v1/mailbox?mailbox={mailbox}&actor={actor}"
                assert call(lookup, headers=private_headers)[0] == 404
                status, _, result = call(activate, {"code": code, "password": password}, signup_headers())
                assert status == 409 and "handoff" not in json.loads(result), (status, result)
                assert call(lookup, headers=private_headers)[0] == 404
                assert call(older_inbox + "/webmail/auth/login", {"username": mailbox, "password": password},
                            {"Origin": older_inbox})[0] == 401
            print("Verified an active signup ledger reports a missing native assignment and never recreates it.")

        if handoff:
            print("Verified single-use HTTPS signup handoff, concurrent activation recovery, and password fallback.")
        print("Verified email delivery, code validation, signup limits, lost provisioning reply, restart recovery and mailbox send/receive.")


def installed_binary():
    path = subprocess.check_output(
        ["bun", "-e", "import { getBinaryPath } from '@stacksjs/mail'; process.stdout.write(getBinaryPath() ?? '')"],
        cwd=ROOT, text=True,
    ).strip()
    if not path:
        raise RuntimeError("The installed Mail SDK has no native executable for this platform.")
    return Path(path).resolve(strict=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, help="Override the native executable packaged with the installed SDK")
    parser.add_argument("--sdk", type=Path, help="Override the installed Mail SDK with a local build")
    parser.add_argument("--handoff", action="store_true", help="Exercise the HTTPS webmail sign-in handoff")
    parser.add_argument("--measure", action="store_true", help="Verify first-party activation")
    parser.add_argument("--ops-watchdog", type=Path, help="Path to native Mail scripts/test-mail-delivery-alerts.py")
    parser.add_argument("--restore-signup", action="store_true", help="Replay a signup checkpoint against newer native state")
    parser.add_argument("--browser-output", type=Path, help="Run the hosted browser journey and save its captures")
    parser.add_argument("--axe-script", type=Path, help="Run WCAG-tagged scans using a pinned local axe.min.js")
    args = parser.parse_args()
    if args.axe_script and not args.browser_output:
        parser.error("--axe-script requires --browser-output")
    if args.browser_output and not args.handoff:
        parser.error("--browser-output requires --handoff")
    binary = args.binary.resolve(strict=True) if args.binary else installed_binary()
    with tempfile.TemporaryDirectory(prefix="mail-free-signup-") as directory:
        verify(binary, args.sdk.resolve(strict=True) if args.sdk else None, Path(directory),
               handoff=args.handoff, measure=args.measure, watchdog=args.ops_watchdog, restore_signup=args.restore_signup,
               browser_output=args.browser_output,
               axe_script=args.axe_script.resolve(strict=True) if args.axe_script else None)


if __name__ == "__main__":
    main()
