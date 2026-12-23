"""Runtime configuration for outbound notification channels.

Every value here is optional and read straight from the environment, matching
the ``os.getenv`` style already used by ``app/core/database.py`` and
``app/main.py``. Nothing has a secret default: an unset variable simply leaves
that channel unconfigured, so the app boots and the dispatcher no-ops instead of
raising.

Settings are rebuilt on every ``get_notification_settings()`` call rather than
cached at import time, so a changed Render environment variable (or a test that
patches ``os.environ``) is picked up without restarting the interpreter.

A local ``backend/.env`` file is loaded when ``python-dotenv`` is installed. It
never overrides variables that are already set, so real platform variables win.
"""

import os
from dataclasses import dataclass
from pathlib import Path

DEFAULT_ALERT_COOLDOWN_MINUTES = 30
DEFAULT_ALERT_HTTP_TIMEOUT_SECONDS = 5.0
DEFAULT_TERMII_BASE_URL = "https://api.ng.termii.com"
DEFAULT_TWILIO_BASE_URL = "https://api.twilio.com"

#: Pond health statuses loud enough to leave the building.
DISPATCH_SEVERITIES = frozenset({"ALERT", "ENDANGERED"})

BACKEND_ENV_FILE = Path(__file__).resolve().parents[2] / ".env"

try:  # optional: lets a local backend/.env work without exporting variables
    from dotenv import load_dotenv
except ImportError:  # pragma: no cover - python-dotenv is in requirements.txt
    load_dotenv = None
else:
    load_dotenv(BACKEND_ENV_FILE, override=False)


def _text(name: str) -> str:
    return (os.getenv(name) or "").strip()


def _positive_number(name: str, default: float) -> float:
    raw = _text(name)
    if not raw:
        return default
    try:
        value = float(raw)
    except ValueError:
        return default
    return value if value > 0 else default


def _list(name: str) -> tuple[str, ...]:
    raw = _text(name).replace(";", ",")
    return tuple(part.strip() for part in raw.split(",") if part.strip())


@dataclass(frozen=True)
class NotificationSettings:
    """Outbound channel credentials and dispatch rules, all optional."""

    termii_api_key: str = ""
    termii_sender_id: str = ""
    termii_base_url: str = DEFAULT_TERMII_BASE_URL
    twilio_account_sid: str = ""
    twilio_auth_token: str = ""
    twilio_from_number: str = ""
    twilio_whatsapp_from: str = ""
    twilio_base_url: str = DEFAULT_TWILIO_BASE_URL
    webhook_url: str = ""
    webhook_signing_secret: str = ""
    alert_cooldown_minutes: int = DEFAULT_ALERT_COOLDOWN_MINUTES
    request_timeout_seconds: float = DEFAULT_ALERT_HTTP_TIMEOUT_SECONDS
    sms_recipients: tuple[str, ...] = ()
    whatsapp_recipients: tuple[str, ...] = ()
    extra_severities: frozenset = frozenset()

    @property
    def termii_ready(self) -> bool:
        return bool(self.termii_api_key and self.termii_sender_id)

    @property
    def twilio_ready(self) -> bool:
        return bool(self.twilio_account_sid and self.twilio_auth_token)

    @property
    def webhook_ready(self) -> bool:
        # A URL without the signing secret is deliberately not enough: an
        # unsigned webhook cannot be verified by the receiver.
        return bool(self.webhook_url and self.webhook_signing_secret)

    @property
    def sms_ready(self) -> bool:
        if not self.sms_recipients:
            return False
        return self.termii_ready or bool(self.twilio_ready and self.twilio_from_number)

    @property
    def whatsapp_ready(self) -> bool:
        if not self.whatsapp_recipients:
            return False
        return self.termii_ready or bool(self.twilio_ready and self.twilio_whatsapp_from)

    @property
    def dispatch_severities(self) -> frozenset:
        return DISPATCH_SEVERITIES | frozenset(self.extra_severities)

    @property
    def any_channel_ready(self) -> bool:
        return self.webhook_ready or self.sms_ready or self.whatsapp_ready


def get_notification_settings() -> NotificationSettings:
    return NotificationSettings(
        termii_api_key=_text("TERMII_API_KEY"),
        termii_sender_id=_text("TERMII_SENDER_ID"),
        termii_base_url=_text("TERMII_BASE_URL") or DEFAULT_TERMII_BASE_URL,
        twilio_account_sid=_text("TWILIO_ACCOUNT_SID"),
        twilio_auth_token=_text("TWILIO_AUTH_TOKEN"),
        twilio_from_number=_text("TWILIO_FROM_NUMBER"),
        twilio_whatsapp_from=_text("TWILIO_WHATSAPP_FROM"),
        twilio_base_url=_text("TWILIO_BASE_URL") or DEFAULT_TWILIO_BASE_URL,
        webhook_url=_text("WEBHOOK_URL"),
        webhook_signing_secret=_text("WEBHOOK_SIGNING_SECRET"),
        alert_cooldown_minutes=max(
            1,
            int(
                _positive_number(
                    "ALERT_COOLDOWN_MINUTES", DEFAULT_ALERT_COOLDOWN_MINUTES
                )
            ),
        ),
        request_timeout_seconds=_positive_number(
            "ALERT_HTTP_TIMEOUT_SECONDS", DEFAULT_ALERT_HTTP_TIMEOUT_SECONDS
        ),
        sms_recipients=_list("ALERT_SMS_RECIPIENTS"),
        whatsapp_recipients=_list("ALERT_WHATSAPP_RECIPIENTS"),
        extra_severities=frozenset(
            severity.upper() for severity in _list("ALERT_EXTRA_SEVERITIES")
        ),
    )
