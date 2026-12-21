"""Which provision opens inside a chunk of an Act (legislation_sections.openings)."""
import unittest

import legislation_sections as sections

NI_ACT = "nich17_1881.htm"


class Openings(unittest.TestCase):
    def numbers(self, text):
        return [number for _, number in sections.openings(text, NI_ACT)]

    def test_heading_that_runs_into_an_amended_sub_section(self):
        self.assertEqual(self.numbers("Cognizance of offences 5[(1)] Notwithstanding anything contained in the Code"), ["142"])

    def test_sections_inserted_by_an_amendment(self):
        self.assertEqual(self.numbers("maintains the account.] 6[142A. Validation for transfer of pending cases. (1) Notwithstanding"), ["142A"])
        self.assertEqual(self.numbers("at all material times. 4[143. Power of Court to try cases summarily. (1) Notwithstanding"), ["143"])

    def test_a_phrase_or_a_schedule_item_is_not_a_heading(self):
        self.assertEqual(self.numbers("nothing about cognizance of offences (1) here"), [])
        self.assertEqual(self.numbers("12[900. Something else entirely"), [])


if __name__ == "__main__":
    unittest.main()
