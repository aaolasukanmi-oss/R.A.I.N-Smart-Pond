"""Outbound alert dispatch for pond health breaches.

``dispatch_alert()`` is the single entry point. It is synchronous on purpose:
the rest of the backend is sync SQLAlchemy with sync FastAPI handlers, and a
sync handler already runs in Starlette's threadpool, so blocking HTTP here does
not stall the event loop.

Every call ends in exactly one outcome, logged and returned:

    sent                  at least one configured channel accepted the alert
    suppressed_cooldown   the same (pond_id, alert_type) fired inside the window
    skipped_severity      severity is not ALERT / ENDANGERED (see config)
    skipped_unconfigured  no channel has complete credentials
    failed                every configured channel refused or errored

Channels are independent: a webhook failure does not stop the SMS, and a single
broken channel is reported in ``reason`` rather than raised. Nothing in this
module is allowed to propagate an exception into a request path.

Cooldown state lives in this process (``_LAST_SENT``). That is the right trade
for a single web instance: it needs no migration and cannot fail a write. A
failed send does not arm the cooldown, so a retry is still possible. If the API
is ever scaled past one process, move ``_LAST_SENT`` to a shared store.

Webhook receivers verify a delivery with::

    expected = hmac.new(secret.encode(), raw_body, hashlib.sha256).hexdigest()
    hmac.compare_digest(expected, request.headers["X-Signature"])

There is no delivery-log model in this app, so outcomes are logged only. Adding
one would mean a new table plus a schema upgrade step in
``app/core/schema_upgrade.py``; the dispatcher keeps that decision out of scope.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import logging
import threading
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any, Mapping

from app.core.config import NotificationSettings, get_notification_settings

logger = logging.getLogger(__name__)

try:  # the only outbound HTTP client this module needs
    import httpx
except ImportError:  # pragma: no cover - installed from requirements.txt
    httpx = None

OUTCOME_SENT = "sent"
OUTCOME_SUPPRESSED = "suppressed_cooldown"
OUTCOME_SKIPPED_SEVERITY = "skipped_severity"
OUTCOME_SKIPPED_UNCONFIGURED = "skipped_unconfigured"
OUTCOME_FAILED = "failed"

USER_AGENT = "RAIN-SmartPond/1.0 (+alert-dispatcher)"

_COOLDOWN_LOCK = threading.Lock()
_LAST_SENT: dict[tuple[str, str], datetime] = {}


@dataclass(frozen=True)
class DispatchResult:
    outcome: str
    pond_id: str
    alert_type: str
    severity: str
    channels_sent: tuple[str, ...] = ()
    reason: str = ""

    @property
    def sent(self) -> bool:
        return self.outcome == OUTCOME_SENT

    def as_dict(self) -> dict[str, Any]:
        return {
            "outcome": self.outcome,
            "pond_id": self.pond_id,
            "alert_type": self.alert_type,
            "severity": self.severity,
            "channels_sent": list(self.channels_sent),
            "reason": self.reason,
        }


def reset_dispatch_cooldowns() -> None:
    """Forget every cooldown window (tests, or a deliberate manual re-send)."""
    with _COOLDOWN_LOCK:
        _LAST_SENT.clear()


def dispatch_alert(
    pond_id: str | int,
    alert_type: str,
    severity: str,
    message: str,
    metadata: Mapping[str, Any] | None = None,
    *,
    settings: NotificationSettings | None = None,
    now: datetime | None = None,
) -> DispatchResult:
    """Send one alert to every configured channel, honouring severity + cooldown."""
    settings = settings or get_notification_settings()
    moment = _as_utc(now or datetime.now(timezone.utc))
    normalized_severity = str(severity or "").strip().upper()
    normalized_type = str(alert_type or "").strip() or "unknown"
    key = (str(pond_id), normalized_type.lower())

    def finish(
        outcome: str,
        *,
        channels_sent: tuple[str, ...] = (),
        reason: str = "",
    ) -> DispatchResult:
        result = DispatchResult(
            outcome=outcome,
            pond_id=key[0],
            alert_type=normalized_type,
            severity=normalized_severity,
            channels_sent=channels_sent,
            reason=reason,
        )
        _log_outcome(result)
        return result

    if normalized_severity not in settings.dispatch_severities:
        return finish(
            OUTCOME_SKIPPED_SEVERITY,
            reason=(
                f"severity {normalized_severity or 'UNKNOWN'} is below the "
                f"dispatch threshold "
                f"({'/'.join(sorted(settings.dispatch_severities))})"
            ),
        )

    if not settings.any_channel_ready:
        return finish(
            OUTCOME_SKIPPED_UNCONFIGURED,
            reason=_unconfigured_reason(settings),
        )

    cooldown = timedelta(minutes=settings.alert_cooldown_minutes)
    remaining = _cooldown_remaining(key, cooldown, moment)
    if remaining is not None:
        minutes = max(1, round(remaining.total_seconds() / 60))
        return finish(
            OUTCOME_SUPPRESSED,
            reason=(
                f"{normalized_type} for pond {key[0]} already sent, "
                f"{minutes} min of the {settings.alert_cooldown_minutes} min "
                f"cooldown left"
            ),
        )

    text = _plain_text(key[0], normalized_type, normalized_severity, message)
    payload = _build_payload(
        key[0], normalized_type, normalized_severity, message, metadata, moment
    )

    attempts: list[tuple[str, bool, str]] = []
    try:
        if settings.webhook_ready:
            attempts.append(("webhook", *_send_webhook(settings, payload)))
        if settings.sms_ready:
            attempts.append(("sms", *_send_sms(settings, text)))
        if settings.whatsapp_ready:
            attempts.append(("whatsapp", *_send_whatsapp(settings, text)))
    except Exception:  # never let an outbound channel break the caller
        logger.exception(
            "alert dispatch crashed pond_id=%s alert_type=%s severity=%s",
            key[0],
            normalized_type,
            normalized_severity,
        )
        return finish(OUTCOME_FAILED, reason="unexpected dispatcher error")

    channels_sent = tuple(name for name, ok, _detail in attempts if ok)
    failures = tuple(
        f"{name}: {detail}" for name, ok, detail in attempts if not ok
    )
    failure_reason = "; ".join(failures)

    if channels_sent:
        _mark_sent(key, moment)
        return finish(
            OUTCOME_SENT,
            channels_sent=channels_sent,
            reason=failure_reason,
        )

    return finish(
        OUTCOME_FAILED,
        reason=failure_reason or "no configured channel was attempted",
    )


# --- cooldown ---------------------------------------------------------------


def _as_utc(value: datetime) -> datetime:
    return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value


def _cooldown_remaining(
    key: tuple[str, str],
    cooldown: timedelta,
    now: datetime,
) -> timedelta | None:
    with _COOLDOWN_LOCK:
        last_sent = _LAST_SENT.get(key)
    if last_sent is None:
        return None
    remaining = cooldown - (now - last_sent)
    return remaining if remaining > timedelta(0) else None


def _mark_sent(key: tuple[str, str], now: datetime) -> None:
    with _COOLDOWN_LOCK:
        _LAST_SENT[key] = now


# --- payload ----------------------------------------------------------------


def _plain_text(
    pond_id: str,
    alert_type: str,
    severity: str,
    message: str,
) -> str:
    """Short, screen-sized text for SMS / WhatsApp."""
    body = " ".join(str(message or "").split())
    return f"[RAIN {severity}] pond {pond_id} - {alert_type}: {body}"[:480]


def _build_payload(
    pond_id: str,
    alert_type: str,
    severity: str,
    message: str,
    metadata: Mapping[str, Any] | None,
    moment: datetime,
) -> dict[str, Any]:
    return {
        "event": "pond.alert",
        "pond_id": pond_id,
        "alert_type": alert_type,
        "severity": severity,
        "message": message,
        "metadata": dict(metadata or {}),
        "dispatched_at": moment.isoformat(),
    }


def _unconfigured_reason(settings: NotificationSettings) -> str:
    hints = []
    if settings.webhook_url and not settings.webhook_signing_secret:
        hints.append("WEBHOOK_URL is set but WEBHOOK_SIGNING_SECRET is missing")
    if settings.termii_api_key and not settings.termii_sender_id:
        hints.append("TERMII_API_KEY is set but TERMII_SENDER_ID is missing")
    if settings.sms_recipients and not (
        settings.termii_ready or settings.twilio_ready
    ):
        hints.append("ALERT_SMS_RECIPIENTS is set but no SMS provider credentials are")
    if settings.whatsapp_recipients and not (
        settings.termii_ready or settings.twilio_ready
    ):
        hints.append(
            "ALERT_WHATSAPP_RECIPIENTS is set but no WhatsApp provider credentials are"
        )
    reason = "no webhook, SMS or WhatsApp channel is configured"
    return f"{reason} ({'; '.join(hints)})" if hints else reason


def _log_outcome(result: DispatchResult) -> None:
    log = logger.warning if result.outcome == OUTCOME_FAILED else logger.info
    log(
        "alert dispatch outcome=%s pond_id=%s alert_type=%s severity=%s "
        "channels=%s reason=%s",
        result.outcome,
        result.pond_id,
        result.alert_type,
        result.severity,
        ",".join(result.channels_sent) or "-",
        result.reason or "-",
    )


# --- channels ---------------------------------------------------------------


def _http_client(settings: NotificationSettings):
    if httpx is None:
        raise RuntimeError("httpx is not installed")
    return httpx.Client(timeout=settings.request_timeout_seconds)


def _mask(recipient: str) -> str:
    """Keep enough of a number to identify it in a log, not enough to leak it."""
    tail = recipient[-3:]
    return f"***{tail}"


def _send_webhook(
    settings: NotificationSettings,
    payload: dict[str, Any],
) -> tuple[bool, str]:
    body = json.dumps(payload, separators=(",", ":"), default=str).encode("utf-8")
    signature = hmac.new(
        settings.webhook_signing_secret.encode("utf-8"),
        body,
        hashlib.sha256,
    ).hexdigest()
    headers = {
        "Content-Type": "application/json",
        "X-Signature": signature,
        "User-Agent": USER_AGENT,
    }
    try:
        with _http_client(settings) as client:
            response = client.post(
                settings.webhook_url, content=body, headers=headers
            )
    except Exception as exc:
        return False, f"POST failed ({exc.__class__.__name__}: {exc})"
    if response.status_code >= 400:
        return False, f"HTTP {response.status_code}"
    return True, ""


def _send_sms(settings: NotificationSettings, text: str) -> tuple[bool, str]:
    if settings.termii_ready:
        return _send_termii(settings, "generic", settings.sms_recipients, text)
    if settings.twilio_ready and settings.twilio_from_number:
        return _send_twilio(
            settings, settings.twilio_from_number, settings.sms_recipients, text
        )
    return False, "no SMS provider is configured"


def _send_whatsapp(settings: NotificationSettings, text: str) -> tuple[bool, str]:
    if settings.termii_ready:
        return _send_termii(settings, "whatsapp", settings.whatsapp_recipients, text)
    if settings.twilio_ready and settings.twilio_whatsapp_from:
        sender = settings.twilio_whatsapp_from
        if not sender.startswith("whatsapp:"):
            sender = f"whatsapp:{sender}"
        return _send_twilio(settings, sender, settings.whatsapp_recipients, text)
    return False, "no WhatsApp provider is configured"


def _send_termii(
    settings: NotificationSettings,
    channel: str,
    recipients: tuple[str, ...],
    text: str,
) -> tuple[bool, str]:
    url = f"{settings.termii_base_url.rstrip('/')}/api/sms/send"
    delivered = 0
    failures = []
    try:
        with _http_client(settings) as client:
            for recipient in recipients:
                body = {
                    "to": recipient,
                    "from": settings.termii_sender_id,
                    "sms": text,
                    "type": "plain",
                    "channel": channel,
                    "api_key": settings.termii_api_key,
                }
                try:
                    response = client.post(url, json=body)
                except Exception as exc:
                    failures.append(
                        f"{_mask(recipient)} {exc.__class__.__name__}"
                    )
                    continue
                if response.status_code >= 400:
                    failures.append(f"{_mask(recipient)} HTTP {response.status_code}")
                    continue
                delivered += 1
    except Exception as exc:
        return False, f"termii {channel} failed ({exc.__class__.__name__})"
    if delivered:
        return True, ""
    return False, f"termii {channel} rejected every recipient ({'; '.join(failures)})"


def _send_twilio(
    settings: NotificationSettings,
    sender: str,
    recipients: tuple[str, ...],
    text: str,
) -> tuple[bool, str]:
    url = (
        f"{settings.twilio_base_url.rstrip('/')}/2010-04-01/Accounts/"
        f"{settings.twilio_account_sid}/Messages.json"
    )
    auth = (settings.twilio_account_sid, settings.twilio_auth_token)
    delivered = 0
    failures = []
    try:
        with _http_client(settings) as client:
            for recipient in recipients:
                try:
                    response = client.post(
                        url,
                        data={"To": recipient, "From": sender, "Body": text},
                        auth=auth,
                    )
                except Exception as exc:
                    failures.append(
                        f"{_mask(recipient)} {exc.__class__.__name__}"
                    )
                    continue
                if response.status_code >= 400:
                    failures.append(f"{_mask(recipient)} HTTP {response.status_code}")
                    continue
                delivered += 1
    except Exception as exc:
        return False, f"twilio send failed ({exc.__class__.__name__})"
    if delivered:
        return True, ""
    return False, f"twilio rejected every recipient ({'; '.join(failures)})"
