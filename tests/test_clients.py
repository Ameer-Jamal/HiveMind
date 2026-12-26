import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import clients


class Clients(unittest.TestCase):
    entry = {"command": "/usr/bin/python3", "args": ["/app/start.py", "serve"]}

    def test_codex_rules_and_unrelated_sections(self):
        raw = """[mcp_servers.repoLens]
command = "repolens"
[marketplaces.store]
source = "path"
[mcp_servers.repoLens.tools.lookup]
approval_mode = "approve"
[projects."repo"]
trust_level = "trusted"
"""
        output = clients.render("codex", raw, ["repoLens"], self.entry)
        doc, table, _ = clients.decode("codex", output)
        self.assertNotIn("repoLens", table)
        self.assertEqual(table["hivemind"]["tools"]["lookup"]["approval_mode"], "approve")
        self.assertEqual(doc["projects"]["repo"]["trust_level"], "trusted")
        self.assertEqual(doc["marketplaces"]["store"]["source"], "path")

    def test_client_formats(self):
        for name in ("codex", "grok", "zed", "vscode", "cursor", "claude", "copilot",
                     "gemini", "agy-cli", "warp", "opencode", "claude-desktop"):
            with self.subTest(name=name):
                output = clients.render(name, "", [], self.entry)
                _, table, _ = clients.decode(name, output)
                value = clients.normalized(clients.servers(name, table)["hivemind"])
                for key in self.entry:
                    self.assertEqual(value[key], self.entry[key])

    def test_preserve_json(self):
        raw = '// settings\n{"context_servers":{"snooze":{},"other":{"url":"https://example.org"}},"a":1}'
        result = clients.render("zed", raw, ["snooze"], self.entry)
        self.assertTrue(result.startswith("// settings"))
        doc, table, _ = clients.decode("zed", result)
        self.assertEqual(doc["a"], 1)
        self.assertEqual(table["other"]["url"], "https://example.org")
        self.assertNotIn("snooze", table)
        with self.assertRaises(ValueError):
            clients.decode("cursor", '{"mcpServers":{},"mcpServers":{}}')

    def test_detection_in_isolated_home(self):
        with tempfile.TemporaryDirectory() as temp, patch.dict(os.environ, {
            "HOME": temp, "USERPROFILE": temp, "CODEX_HOME": temp+"/.codex",
            "XDG_CONFIG_HOME": temp+"/.config", "APPDATA": temp+"/appdata", "PATH": ""
        }):
            (Path(temp)/".cursor").mkdir()
            self.assertEqual(dict(clients.detect()), {"cursor": Path(temp)/".cursor/mcp.json"})
