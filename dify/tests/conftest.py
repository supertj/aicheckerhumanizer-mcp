"""A local stand-in for the AI Checker Humanizer API, and the plugin loaded the way Dify loads it."""

import json
import os
import socket
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

PLUGIN_DIR = Path(__file__).resolve().parents[1]
KEY = "ach_live_" + "x" * 32


class FakeApi:
    def __init__(self):
        self.replies = []
        self.requests = []

    def reply(self, status, body, headers=None):
        self.replies.append((status, body, headers or {}))


def _handler(api):
    class Handler(BaseHTTPRequestHandler):
        def _serve(self):
            length = int(self.headers.get("Content-Length") or 0)
            raw = self.rfile.read(length) if length else b""
            api.requests.append({
                "method": self.command,
                "path": self.path,
                "headers": {key.lower(): value for key, value in self.headers.items()},
                "body": json.loads(raw) if raw else None,
            })
            status, body, headers = api.replies.pop(0) if api.replies else (500, {"error": "unexpected_request"}, {})
            data = body if isinstance(body, bytes) else json.dumps(body).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            for name, value in headers.items():
                self.send_header(name, value)
            self.end_headers()
            self.wfile.write(data)

        do_GET = _serve
        do_POST = _serve

        def log_message(self, *args):
            pass

    return Handler


@pytest.fixture
def client_module(monkeypatch):
    monkeypatch.chdir(PLUGIN_DIR)
    for name in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
        monkeypatch.delenv(name, raising=False)
    import client

    client._uncertain_keys.clear()
    return client


@pytest.fixture
def api(client_module, monkeypatch):
    fake = FakeApi()
    server = ThreadingHTTPServer(("127.0.0.1", 0), _handler(fake))
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    monkeypatch.setattr(client_module, "API_BASE", f"http://127.0.0.1:{server.server_address[1]}/api/v1")
    yield fake
    server.shutdown()
    server.server_close()


@pytest.fixture
def unreachable(client_module, monkeypatch):
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    monkeypatch.setattr(client_module, "API_BASE", f"http://127.0.0.1:{port}/api/v1")


@pytest.fixture
def clock(client_module, monkeypatch):
    class Clock:
        def __init__(self):
            self.seconds = 0.0
            self.sleeps = []

        def sleep(self, delay):
            self.sleeps.append(delay)
            self.seconds += delay

    fake = Clock()
    monkeypatch.setattr(client_module, "monotonic", lambda: fake.seconds)
    monkeypatch.setattr(client_module, "sleep", fake.sleep)
    return fake


@pytest.fixture(scope="session")
def registration():
    """The plugin's manifest, provider and tool classes, loaded by the Dify SDK."""
    from dify_plugin import DifyPluginEnv
    from dify_plugin.core.plugin_registration import PluginRegistration

    previous = os.getcwd()
    os.chdir(PLUGIN_DIR)
    try:
        return PluginRegistration(DifyPluginEnv())
    finally:
        os.chdir(previous)


@pytest.fixture
def run_tool(registration, client_module):
    from dify_plugin.entities.invoke_message import InvokeMessage

    def run(name, parameters, credentials=None):
        tool_cls = registration.get_tool_cls("aicheckerhumanizer", name)
        tool = tool_cls.from_credentials({"api_key": KEY} if credentials is None else credentials)
        messages = list(tool.invoke(parameters))
        result = {"text": [], "json": [], "variables": {}}
        for message in messages:
            if message.type == InvokeMessage.MessageType.TEXT:
                result["text"].append(message.message.text)
            elif message.type == InvokeMessage.MessageType.JSON:
                result["json"].append(message.message.json_object)
            elif message.type == InvokeMessage.MessageType.VARIABLE:
                result["variables"][message.message.variable_name] = message.message.variable_value
        return result

    return run
