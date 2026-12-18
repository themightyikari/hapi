import unittest

from bridge import trusted_origin


class OriginTests(unittest.TestCase):
    def test_private_endpoints(self):
        self.assertEqual(trusted_origin('https://spark.example/'), 'https://spark.example')
        self.assertEqual(trusted_origin('http://[::1]:18888'), 'http://[::1]:18888')

    def test_invalid_origin_fails_closed(self):
        for value in (None, '', 1, 'file:///tmp', 'https://', 'https://user:password@example',
                      'https://@example', 'https://example/path', 'http://example:65536',
                      'https://example:0', 'https://example:', 'https://example?a=b',
                      'https://example#fragment', 'https://example\n', 'https://example\\bad'):
            with self.subTest(value=value), self.assertRaises(ValueError):
                trusted_origin(value)
