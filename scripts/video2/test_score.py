import unittest
from score import diagnostic_pairs, score, valid


class TestScoring(unittest.TestCase):
    def test_endpoint_tolerance_and_duplicate(self):
        result = score([[.2,.28],[.2,.24],[.68,.8],[1.36,1.521]],'visual')
        self.assertEqual((result['tp'],result['fp'],result['fn']), (2,2,1))
        self.assertEqual(result['mae_ms'],10)
        self.assertEqual(score([[.38,.82]],'audio')['tp'],1)

    def test_abstention_and_invalid(self):
        self.assertIsNone(score([],'visual')['precision'])
        self.assertEqual(score([],'audio')['f1'],0)
        for events in ([[True,1]], [[.4,.2]], [[.1,float('nan')]], {'eventos':[[.2,.24]]}):
            self.assertFalse(valid(events))

    def test_post_hoc_preserves_numbers(self):
        data={'visual':[{'intervalos':[[.8575,.8575]]}]}
        self.assertFalse(valid(data['visual']))
        self.assertEqual(diagnostic_pairs(data,'visual'),[[.8575,.8575]])


if __name__=='__main__':
    unittest.main()
