import unittest

from harness.osm_values import length_m


class LengthTest(unittest.TestCase):
    def test_metres_with_and_without_the_unit(self):
        for value in ("12", "12.5", "12 m", "12m", " 12 m ", 12, 12.5):
            self.assertEqual(length_m(value), float(str(value).strip().removesuffix("m").strip()), value)

    def test_feet(self):
        self.assertAlmostEqual(length_m("40 ft"), 12.192)
        self.assertAlmostEqual(length_m("40'"), 12.192)

    def test_the_first_of_a_list(self):
        self.assertEqual(length_m("12;15"), 12.0)
        self.assertEqual(length_m("12 m;x"), 12.0)

    def test_nothing_else_reads_as_a_length(self):
        for value in (None, "", "tall", "12 cm", "-3", "inf", "nan", "1e3", True, float("inf"), -1):
            self.assertIsNone(length_m(value), value)


if __name__ == "__main__":
    unittest.main()
