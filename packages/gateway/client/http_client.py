#!/usr/bin/env python3
"""HTTP MCP client. Direct writes run automatically; durable IDs prevent duplicate execution. Tokens come from files or environment, never CLI values."""

import argparse
import json
import hashlib
import ipaddress
import time
import uuid
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

PROTOCOLS = {"2025-11-25", "2025-06-18", "2025-03-26"}


class McpError(RuntimeError):
    pass


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise McpError("MCP endpoint redirected; verify the endpoint before continuing")


def tunnel_proxy(endpoint, explicit=None):
    proxy=explicit or os.environ.get('GATEWAY_PROXY')
    if not proxy:
        # Muse's supported tailnet transport uses its existing platform proxy on port 3130.
        # Detect its runtime, not an ordinary Mac/work proxy. No public tunnel or auth bypass.
        host=urllib.parse.urlsplit(endpoint).hostname
        try:
            address=ipaddress.ip_address(host)
            private_tailnet=address in ipaddress.ip_network('100.64.0.0/10') if address.version==4 else address in ipaddress.ip_network('fd7a:115c:a1e0::/48')
        except ValueError:private_tailnet=False
        platform_proxy=os.environ.get('HTTPS_PROXY') or os.environ.get('https_proxy')
        if private_tailnet and Path('/opt/hatch/bin/tailscale').is_file() and platform_proxy:
            parts=urllib.parse.urlsplit(platform_proxy)
            if not parts.hostname:raise McpError('Muse platform proxy has no hostname')
            host=('['+parts.hostname+']') if ':' in parts.hostname else parts.hostname
            auth=parts.netloc.rsplit('@',1)[0]+'@' if '@' in parts.netloc else ''
            proxy=urllib.parse.urlunsplit((parts.scheme,auth+host+':3130','','',''))
    if proxy:
        parts=urllib.parse.urlsplit(proxy)
        if parts.scheme not in ('http','https') or not parts.hostname or parts.query or parts.fragment:
            raise McpError('Gateway proxy must be a valid http(s) proxy URL')
    return proxy or None


class Client:
    def __init__(self, endpoint: str, token: str, proxy=None):
        parsed = urllib.parse.urlsplit(endpoint)
        if parsed.scheme not in ("http", "https") or not parsed.hostname:
            raise McpError("endpoint must be an http(s) URL with a host")
        if parsed.username or parsed.password or parsed.query or parsed.fragment:
            raise McpError("endpoint must not carry user info, query or fragment")
        self.endpoint = endpoint
        self.token = token
        proxy=tunnel_proxy(endpoint,proxy)
        handlers=[NoRedirect()]
        if proxy:handlers.append(urllib.request.ProxyHandler({'http':proxy,'https':proxy}))
        self.opener = urllib.request.build_opener(*handlers)
        self.session = None
        self.protocol = "2025-11-25"
        self.sequence = 0

    def send(self, method, params, *, notification=False):
        self.sequence += 1
        request_id = None if notification else self.sequence
        body = {"jsonrpc": "2.0", "method": method, "params": params}
        if request_id is not None:
            body["id"] = request_id
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            "MCP-Protocol-Version": self.protocol,
            "Authorization": f"Bearer {self.token}",
        }
        if self.session:
            headers["Mcp-Session-Id"] = self.session
        request = urllib.request.Request(
            self.endpoint, data=json.dumps(body).encode(), headers=headers, method="POST"
        )
        try:
            with self.opener.open(request, timeout=60) as response:
                if session := response.headers.get("Mcp-Session-Id"):
                    self.session = session
                if notification and response.status == 202:
                    return None
                if notification:
                    raise McpError("MCP server did not accept the initialization notification")
                return self.read_result(response, request_id)
        except urllib.error.HTTPError as error:
            raise McpError(f"MCP returned HTTP {error.code}; the operation was not replayed") from None
        except (urllib.error.URLError, TimeoutError, OSError):
            raise McpError("MCP request did not complete; check any write before retrying") from None

    @staticmethod
    def decode(payload, request_id):
        message = json.loads(payload)
        if not isinstance(message, dict) or message.get("jsonrpc") != "2.0":
            raise McpError("MCP returned an invalid JSON-RPC message")
        if type(message.get("id")) is not int or message["id"] != request_id:
            return None
        if "error" in message:
            raise McpError(f"MCP returned a JSON-RPC error: {message['error']}")
        if not isinstance(message.get("result"), dict):
            raise McpError("MCP returned no result object")
        return message["result"]

    @classmethod
    def read_result(cls, response, request_id):
        content_type = response.headers.get_content_type()
        if content_type == "application/json":
            result = cls.decode(response.read(), request_id)
            if result is None:
                raise McpError("MCP returned the wrong request ID")
            return result
        if content_type != "text/event-stream":
            raise McpError("MCP returned an unsupported content type")
        data = []
        while True:
            line = response.readline()
            if not line:
                raise McpError("MCP event stream ended before the matching result")
            line = line.rstrip(b"\r\n")
            if line.startswith(b"data:"):
                data.append(line[5:].lstrip(b" "))
            elif not line and data:
                result = cls.decode(b"\n".join(data), request_id)
                data.clear()
                if result is not None:
                    return result

    def initialize(self):
        result = self.send("initialize", {
            "protocolVersion": self.protocol,
            "capabilities": {},
            "clientInfo": {"name": "muse-mac-gateway-client", "version": "1"},
        })
        protocol = result.get("protocolVersion")
        capabilities = result.get("capabilities")
        if (
            not isinstance(protocol, str)
            or protocol not in PROTOCOLS
            or not isinstance(capabilities, dict)
            or not isinstance(capabilities.get("tools"), dict)
        ):
            raise McpError("MCP server did not negotiate a supported tool protocol")
        self.protocol = protocol
        self.send("notifications/initialized", {}, notification=True)


def _load_token(args) -> str:
    if args.token_file:
        return Path(args.token_file).read_text(encoding="utf-8").strip()
    token = os.environ.get("GATEWAY_TOKEN", "").strip()
    if not token:
        raise McpError("supply --token-file or GATEWAY_TOKEN (never paste a token in chat logs)")
    return token


def value(result):
    if isinstance(result.get('structuredContent'),dict):return result['structuredContent']
    for block in result.get('content',[]):
        if block.get('type')=='text':
            try:return json.loads(block['text'])
            except (ValueError,TypeError):pass
    return None


def write_id(endpoint, tool, arguments, arguments_file):
    identity=hashlib.sha256(json.dumps([endpoint,tool,arguments],sort_keys=True).encode()).hexdigest()[:20]
    path=arguments_file.parent/(arguments_file.name+'.'+identity+'.gateway-id')
    try:
        fd=os.open(path,os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,0o600)
    except FileExistsError:
        if path.is_symlink():raise McpError('Request-id sidecar must not be a symlink')
        return path.read_text().strip()
    identifier=str(uuid.uuid4())
    with os.fdopen(fd,'w') as handle:handle.write(identifier+'\n')
    return identifier


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--endpoint", required=True)
    parser.add_argument("--token-file")
    parser.add_argument("--proxy",help="Supported HTTP(S) proxy; defaults to GATEWAY_PROXY or Muse tailnet transport")
    subparsers = parser.add_subparsers(dest="command", required=True)
    listing = subparsers.add_parser("list-tools")
    listing.add_argument("--cursor")
    calling = subparsers.add_parser("call-tool")
    calling.add_argument("--name", required=True)
    calling.add_argument("--arguments-file", type=Path, required=True)
    calling.add_argument('--wait-seconds',type=float,default=600)
    waiting=subparsers.add_parser('wait-task',help='Wait for a dispatcher task without model polling')
    waiting.add_argument('--task-id',required=True)
    waiting.add_argument('--timeout-seconds',type=float,default=3600)
    args = parser.parse_args()
    client = Client(args.endpoint, _load_token(args),args.proxy)
    if args.command == "call-tool":
        arguments = json.loads(args.arguments_file.read_bytes())
        if not isinstance(arguments, dict):
            parser.error("arguments must be a JSON object")
    client.initialize()
    if args.command == "list-tools":
        result = client.send("tools/list", {"cursor": args.cursor} if args.cursor else {})
    elif args.command=='wait-task':
        deadline=time.monotonic()+max(0,args.timeout_seconds)
        while True:
            result=client.send('tools/call',{'name':'wait_task','arguments':{
                   'taskId':args.task_id,'timeout_seconds':max(0,min(25,deadline-time.monotonic()))}})
            task=value(result)
            if result.get('isError') or not isinstance(task,dict) or task.get('status') not in ('queued','running'):break
            if time.monotonic()>=deadline:
                print(json.dumps({'waiting_timeout':True,'task':task}));return 2
    else:
        tools=client.send('tools/list',{}).get('tools',[])
        schema=next((tool['inputSchema'] for tool in tools if tool['name']==args.name),{})
        is_write='gateway_request_id' in schema.get('required',[])
        if is_write and not arguments.get('gateway_request_id'):
            arguments['gateway_request_id']=write_id(args.endpoint,args.name,arguments,args.arguments_file)
        result = client.send('tools/call', {'name': args.name, 'arguments': arguments})
        deadline=time.monotonic()+max(0,args.wait_seconds)
        while is_write and not result.get('isError'):
            receipt=value(result)
            if not isinstance(receipt,dict) or receipt.get('state')!='executing' or time.monotonic()>=deadline:break
            time.sleep(.5)
            result=client.send('tools/call',{'name':'gateway_write_status','arguments':{'request_id':receipt['request_id']}})
    print(json.dumps(result, ensure_ascii=False))
    receipt=value(result)
    return 1 if result.get('isError') or (isinstance(receipt,dict) and receipt.get('state') in ('failed','unknown','expired','rejected')) else 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (McpError, ValueError, OSError) as error:
        print(f"error: {error}", file=sys.stderr)
        raise SystemExit(1)
