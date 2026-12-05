from collections import deque
from itertools import count
from threading import Lock
from time import monotonic

from fastapi import HTTPException, status


class InMemoryRateLimiter:
    def __init__(self):
        self._attempts: dict[str, deque[tuple[float, int]]] = {}
        self._windows: dict[str, float] = {}
        self._lock = Lock()
        self._last_cleanup = monotonic()
        self._attempt_ids = count()

    def check(
        self,
        keys: tuple[str, ...],
        limit: int,
        window_seconds: float,
        detail: str,
    ) -> int:
        now = monotonic()
        with self._lock:
            if now - self._last_cleanup >= 60:
                self._purge_expired(now)
                self._last_cleanup = now

            for key in keys:
                attempts = self._attempts.get(key)
                if attempts is None:
                    continue
                cutoff = now - window_seconds
                while attempts and attempts[0][0] <= cutoff:
                    attempts.popleft()
                if not attempts:
                    del self._attempts[key]
                    self._windows.pop(key, None)
                elif len(attempts) >= limit:
                    raise HTTPException(
                        status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                        detail=detail,
                    )

            attempt_id = next(self._attempt_ids)
            for key in keys:
                self._attempts.setdefault(key, deque()).append((now, attempt_id))
                self._windows[key] = window_seconds
        return attempt_id

    def release(self, keys: tuple[str, ...], attempt_id: int) -> None:
        with self._lock:
            for key in keys:
                attempts = self._attempts.get(key)
                if attempts is None:
                    continue
                remaining = deque(
                    attempt for attempt in attempts if attempt[1] != attempt_id
                )
                if len(remaining) == len(attempts):
                    continue
                self._attempts[key] = remaining
                if not remaining:
                    del self._attempts[key]
                    self._windows.pop(key, None)

    def _purge_expired(self, now: float) -> None:
        for key, attempts in list(self._attempts.items()):
            cutoff = now - self._windows[key]
            while attempts and attempts[0][0] <= cutoff:
                attempts.popleft()
            if not attempts:
                del self._attempts[key]
                del self._windows[key]


rate_limiter = InMemoryRateLimiter()
