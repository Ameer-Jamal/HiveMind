"""Supported proxy route tests with a local synthetic HTTP proxy."""
import http.server
import importlib.util
import json
import os
from pathlib import Path
import sys
import threading
import unittest
from unittest.mock import patch
ROOT=Path(__file__).resolve().parents[1]
spec=importlib.util.spec_from_file_location('proxy_client',ROOT/'client/http_client.py')
client=importlib.util.module_from_spec(spec);spec.loader.exec_module(client)


class ProxyTests(unittest.TestCase):
    def test_muse_tailnet_auto_route_keeps_platform_proxy_auth_private(self):
        with patch.dict(os.environ,{'HTTPS_PROXY':'http://synthetic-user:synthetic-secret@proxy.example:3128','GATEWAY_PROXY':''},clear=True),patch.object(client.Path,'is_file',return_value=True):
            self.assertEqual(client.tunnel_proxy('http://100.64.1.2:8765/mcp/snooze'),'http://synthetic-user:synthetic-secret@proxy.example:3130')
            self.assertIsNone(client.tunnel_proxy('https://public.example/mcp'))
            self.assertEqual(client.tunnel_proxy('http://100.64.1.2:8765','http://explicit.example:9999'),'http://explicit.example:9999')

    def test_ordinary_mac_proxy_configuration_is_not_rewritten(self):
        with patch.dict(os.environ,{'HTTPS_PROXY':'http://work.example:3128'},clear=True),patch.object(client.Path,'is_file',return_value=False):
            self.assertIsNone(client.tunnel_proxy('http://100.64.1.2:8765'))
        with patch.dict(os.environ,{'GATEWAY_PROXY':'http://configured.example:3130'},clear=True):
            self.assertEqual(client.tunnel_proxy('http://100.64.1.2:8765'),'http://configured.example:3130')

    def test_actual_mcp_post_uses_explicit_supported_proxy(self):
        captured=[]
        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                body=json.loads(self.rfile.read(int(self.headers['Content-Length'])))
                captured.append((self.path,self.headers.get('Authorization'),body['method']))
                result=json.dumps({'jsonrpc':'2.0','id':body['id'],'result':{'tools':[]}}).encode()
                self.send_response(200);self.send_header('Content-Type','application/json');self.send_header('Content-Length',str(len(result)));self.end_headers();self.wfile.write(result)
            def log_message(self,*_):pass
        server=http.server.ThreadingHTTPServer(('127.0.0.1',0),Handler)
        thread=threading.Thread(target=server.serve_forever,daemon=True);thread.start()
        try:
            endpoint='http://100.64.1.2:8765/mcp/snooze'
            with patch.dict(os.environ,{'NO_PROXY':'','no_proxy':''},clear=True):
                c=client.Client(endpoint,'synthetic-token',proxy='http://127.0.0.1:'+str(server.server_port))
                self.assertEqual(c.send('tools/list',{}),{'tools':[]})
            self.assertEqual(captured,[(endpoint,'Bearer synthetic-token','tools/list')])
        finally:server.shutdown();server.server_close();thread.join(timeout=2)
