import sys
from pathlib import Path
import unittest
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from supervise import AddressTracker

class SupervisorTests(unittest.TestCase):
    def test_transient_address_failure_does_not_rebind(self):
        t=AddressTracker()
        self.assertEqual(t.update({'100.64.1.2'}),'100.64.1.2')
        self.assertEqual(t.update(set()),'100.64.1.2')
        self.assertEqual(t.update(set()),'100.64.1.2')
        self.assertEqual(t.update(set()),'127.0.0.1')
        self.assertEqual(t.update({'100.64.1.2'}),'100.64.1.2')
        self.assertEqual(t.update(set()),'100.64.1.2')

    def test_initial_offline_and_address_change(self):
        t=AddressTracker()
        self.assertEqual(t.update(set()),'127.0.0.1')
        self.assertEqual(t.update({'100.100.100.1'}),'100.100.100.1')
        self.assertEqual(t.update({'100.100.100.2'}),'100.100.100.2')
