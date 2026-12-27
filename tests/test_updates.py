import copy
import unittest
from unittest.mock import Mock, patch

from scripts import check_pins
import updates


class SyncTests(unittest.TestCase):
    def test_only_latest_matching_success(self):
        sha = "a" * 40
        run = dict(id=1, name="CI", head_branch="main", head_sha=sha,
                   event="push", conclusion="success")
        def select(runs):
            with patch.object(check_pins, "api", side_effect=[
                {"default_branch": "main"}, {"sha": sha}, {"workflow_runs": runs}
            ]):
                return check_pins.candidate("owner/test", "CI", "b" * 40)
        self.assertEqual(select([run]), sha)
        for bad in (dict(head_branch="dev"), dict(head_sha="other"), dict(event="pull_request"),
                    dict(name="unrelated"), dict(conclusion="failure")):
            self.assertIsNone(select([{**run, **bad}]))
        self.assertIsNone(select([run, dict(run, id=2, conclusion=None)]))

    def setUp(self):
        self.record = {"current": {"commit": "good"}}
        self.saved = []

    def save(self):
        self.saved.append(copy.deepcopy(self.record))

    def advance(self, test):
        return updates.advance(self.record, "new", lambda ref: {"commit": ref}, test, self.save)

    def test_managed_node_profile_keeps_options_and_absolute_command(self):
        manager = Mock()
        manager.command.return_value = ["node", "/app/agent-memory.mjs"]
        with patch("updates.shutil.which", return_value="/bin/node"):
            spec = updates.native_spec(manager, "memory", {}, {
                "args": ["/old/agent-memory.mjs", "mcp", "--allow-write"]})
        self.assertEqual(spec["command"], "/bin/node")
        self.assertEqual(spec["args"], ["/app/agent-memory.mjs", "mcp", "--allow-write"])

    def test_rejected_before_activation(self):
        with self.assertRaises(ValueError):
            self.advance(Mock(side_effect=ValueError))
        self.assertEqual(self.record["current"]["commit"], "good")
        self.assertFalse(self.saved)

    def test_rollback_and_quarantine(self):
        with self.assertRaises(ValueError):
            self.advance(Mock(side_effect=[None, ValueError]))
        self.assertEqual([s["current"]["commit"] for s in self.saved], ["new", "good"])
        self.assertEqual(self.advance(Mock()), "quarantined")

    def test_later_failure_requires_healthy_fallback(self):
        self.advance(Mock())
        with self.assertRaises(ValueError):
            updates.health_check(self.record, Mock(side_effect=ValueError), self.save)
        self.assertEqual(self.record["current"]["commit"], "new")
        with self.assertRaises(ValueError):
            updates.health_check(self.record, Mock(side_effect=[ValueError, None]), self.save)
        self.assertEqual(self.record["current"]["commit"], "good")
        self.assertEqual(self.advance(Mock()), "quarantined")
