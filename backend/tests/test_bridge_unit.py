import asyncio

import httpx
import pytest

import server


def test_bridge_sends_internal_token(monkeypatch):
    seen = []
    transport = httpx.MockTransport(
        lambda request: (seen.append(request) or httpx.Response(200, json={"ok": True}))
    )
    client = httpx.AsyncClient
    monkeypatch.setattr(server.httpx, "AsyncClient", lambda timeout: client(transport=transport, timeout=timeout))
    monkeypatch.setenv("MINUTE_INTERNAL_TOKEN", "test-secret")

    result = asyncio.run(server._bridge("/internal/overview"))

    assert result == {"ok": True}
    assert seen[0].headers["authorization"] == "Bearer test-secret"


def test_bridge_raises_on_unauthorized_response(monkeypatch):
    transport = httpx.MockTransport(lambda request: httpx.Response(401, json={"ok": False}))
    client = httpx.AsyncClient
    monkeypatch.setattr(server.httpx, "AsyncClient", lambda timeout: client(transport=transport, timeout=timeout))
    monkeypatch.setenv("MINUTE_INTERNAL_TOKEN", "wrong-secret")

    with pytest.raises(httpx.HTTPStatusError, match="401 Unauthorized"):
        asyncio.run(server._bridge("/internal/overview"))
