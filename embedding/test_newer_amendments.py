"""python embedding/test_newer_amendments.py"""
import unittest
from datetime import date

from newer_amendments import find_newer, notified_on


def rec(title, published, printed=""):
    return {"t": "Notifications", "id": 1, "title": title, "date": published, "date_text": printed}


class FindNewer(unittest.TestCase):
    records = [rec("Example (Amendment) Rules, 2026", "2026-07-07", "1st July 2026"),
               rec("Example (Second Amendment) Rules, 2020", "2020-03-01"),
               rec("Example Rules, 2026", "2026-08-01")]

    def titles(self, title, last):
        return [r["title"] for r in find_newer([{"title": title, "last_amended": last}], self.records, date(2026, 12, 19))[title]]

    def test_printed_date_is_used(self):
        self.assertEqual(notified_on(self.records[0]), "2026-07-01")
        self.assertEqual(self.titles("Example Rules, 2014", "2026-07-01"), [])

    def test_newer_than_the_text(self):
        self.assertEqual(self.titles("Example Rules, 2014", "2024-01-01"), ["Example (Amendment) Rules, 2026"])

    def test_text_without_a_date_is_checked_for_two_years(self):
        self.assertEqual(self.titles("Example Rules, 2014", None), ["Example (Amendment) Rules, 2026"])

    def test_every_instrument_is_looked_up(self):
        many = [{"title": f"Other {i} Rules, 2014", "last_amended": None} for i in range(6)] + [{"title": "Example Rules, 2014", "last_amended": None}]
        self.assertEqual(len(find_newer(many, self.records, date(2026, 12, 19))["Example Rules, 2014"]), 1)


if __name__ == "__main__":
    unittest.main()
