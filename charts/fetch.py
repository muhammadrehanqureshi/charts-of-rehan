"""Reading a page or a JSON route with nothing but the standard library.

The backend installs nothing, on purpose (``pyproject.toml`` keeps its
dependency list empty so the service runs on a machine with nothing but
Python), so a feed reader may not reach for a third-party HTTP client: the
import would fail at the first chart, on exactly the machine the promise is
about. This module is the whole client both feeds share: a session-shaped
object with a default header map, a ``get()`` and a form-encoding ``post()``,
and a reply shaped like the one the callers already read (``status_code``,
``text``, ``json()``).

An HTTP error status is a reply, not an exception: a 404 and a 429 mean
different things to the callers here, and they inspect the code themselves. A
feed that never answered is the exception, ``Transport``, and it is an
``OSError`` so a caller can treat "the source is unreachable" as one case.
"""

from __future__ import annotations

import http.client
import json
import urllib.error
import urllib.parse
import urllib.request

#: What a caller gets as ``User-Agent`` when it does not name its own.
DEFAULT_USER_AGENT = "charts-of-rehan/0.1 (+read-only market data reader)"


class Transport(OSError):
    """The feed could not be reached at all: no reply, and so no status."""


class Reply:
    """One answer, with the three attributes the callers read."""

    def __init__(self, status_code: int, body: bytes, headers) -> None:
        self.status_code = status_code
        self.content = body
        self.headers = headers
        try:
            self.text = body.decode("utf-8")
        except UnicodeDecodeError:
            self.text = body.decode("utf-8", "replace")

    def json(self):
        """The body as JSON. A body that is not JSON raises ``ValueError``."""
        return json.loads(self.text)


class Session:
    """One reusable reader, so a process keeps one connection pool."""

    #: The connect/read pair the feeds pass, in the shape this object wants.
    def __init__(self, headers: dict[str, str] | None = None,
                 timeout: float = 20.0) -> None:
        self.headers = {"User-Agent": DEFAULT_USER_AGENT}
        self.headers.update(headers or {})
        self.timeout = timeout

    def get(self, url: str, *, headers: dict[str, str] | None = None,
            params: dict[str, object] | None = None,
            timeout=None) -> Reply:
        """One read-only request, answered as a ``Reply``."""
        if params:
            joiner = "&" if "?" in url else "?"
            url = url + joiner + urllib.parse.urlencode(params)
        merged = dict(self.headers)
        merged.update(headers or {})
        request = urllib.request.Request(url, headers=merged, method="GET")
        return self._open(request, timeout)

    def post(self, url: str, *, data: dict[str, object] | bytes | None = None,
             headers: dict[str, str] | None = None,
             timeout=None) -> Reply:
        """One form submission, answered as a ``Reply``.

        The portal's history endpoint takes a form body plus a signed header,
        so a plain mapping is encoded here. Bytes pass through untouched for
        a caller that already has a body.
        """
        merged = dict(self.headers)
        merged.setdefault("Content-Type",
                          "application/x-www-form-urlencoded; charset=UTF-8")
        merged.update(headers or {})
        if data is None:
            body = b""
        elif isinstance(data, (bytes, bytearray)):
            body = bytes(data)
        else:
            body = urllib.parse.urlencode(data).encode("utf-8")
        request = urllib.request.Request(url, data=body, headers=merged,
                                         method="POST")
        return self._open(request, timeout)

    def _open(self, request: urllib.request.Request, timeout) -> Reply:
        if timeout is None:
            timeout = self.timeout
        if isinstance(timeout, (tuple, list)):
            # urllib takes one timeout; the feeds hand it (connect, read), so
            # the read budget, which is the longer half, is the one kept.
            timeout = max(float(part) for part in timeout)
        try:
            with urllib.request.urlopen(request,
                                        timeout=float(timeout)) as answer:
                return Reply(answer.status, answer.read(), dict(answer.headers))
        except urllib.error.HTTPError as error:
            # A 404 or a 429 is the source answering. It is the caller's own
            # decision what that means, so it is a reply with its status.
            return Reply(error.code, error.read() or b"",
                         dict(error.headers or {}))
        except (urllib.error.URLError, http.client.HTTPException,
                OSError) as error:
            reason = getattr(error, "reason", error)
            raise Transport(f"{type(error).__name__}: {reason}") from error
