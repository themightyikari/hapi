import json
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4

from archive_context import fit_request, wire, MAX_TEXT, TARGET_TEXT
from fork_history import lookup


def message(role, content):
    return dict(role=role, content=content)


def exchange(i, value):
    cid = str(i)
    return [dict(role='assistant', content=None, tool_calls=[dict(id=cid)]),
            dict(role='tool', content=value, tool_call_id=cid)]


class BudgetTests(unittest.TestCase):
    def setUp(self):
        self.thread = str(uuid4())
        self.start = [message('system', 'policy'), message('user', 'first')]

    def test_no_change_for_short_history(self):
        data = dict(messages=self.start)
        self.assertIs(fit_request(data, self.thread), data)

    def test_multi_megabyte_and_unicode(self):
        rows = self.start + [message('user', 'latest')]
        for i in range(180):
            rows.extend(exchange(i, '🐠' * 7000))
        out = fit_request(dict(messages=rows), self.thread)
        self.assertLessEqual(len(wire(out)), TARGET_TEXT)
        self.assertTrue(out['messages'][0]['content'].startswith('policy'))
        self.assertEqual(out['messages'][1:3], rows[1:3])
        self.assertEqual(out['messages'][-2:], rows[-2:])
        self.assertEqual(len(rows), 363)
        for r, s in zip(out['messages'][3::2], out['messages'][4::2]):
            self.assertEqual(r['tool_calls'][0]['id'], s['tool_call_id'])

    def test_many_old_turns_preserve_instructions_and_entire_latest_prompt(self):
        rows = self.start + [message('user', 'abc' * 4000) for _ in range(50)]
        rows.insert(3, message('system', 'important guard'))
        rows.append(message('user', 'current' * 8000))
        out = fit_request(dict(messages=rows), self.thread)
        self.assertLessEqual(len(wire(out)), TARGET_TEXT)
        self.assertIn(rows[3], out['messages'])
        self.assertEqual(out['messages'][-1], rows[-1])

    def test_huge_live_parallel_results_remain_paired(self):
        rows = self.start + [
            dict(role='assistant', content=None, tool_calls=[dict(id='1'), dict(id='2')]),
            dict(role='tool', content='first' + 'x' * 600000 + 'last', tool_call_id='2'),
            dict(role='tool', content='ok', tool_call_id='1')]
        result = fit_request(dict(messages=rows), self.thread)
        self.assertLess(len(wire(result)), MAX_TEXT)
        self.assertEqual(result['messages'][-3], rows[-3])
        self.assertTrue(result['messages'][-2]['content'].startswith('first'))
        self.assertTrue(result['messages'][-2]['content'].endswith('last'))
        self.assertEqual(rows[-2]['content'].count('x'), 600000)

    def test_single_oversized_user_prompt_is_not_silently_truncated(self):
        rows = self.start + [message('user', 'z' * MAX_TEXT)]
        data = fit_request(dict(messages=rows), self.thread)
        self.assertGreater(len(wire(data)), MAX_TEXT)
        self.assertEqual(data['messages'][-1], rows[-1])

    def test_live_lookup_ignores_internal_data_and_partial_records(self):
        rows = [dict(type='session_meta', payload=dict(id=self.thread)),
                dict(type='response_item', payload=dict(type='reasoning', content='fish')),
                dict(type='response_item', payload=dict(type='function_call_output', output='fish data'))]
        with TemporaryDirectory() as folder:
            path = Path(folder)/'sample'
            path.write_text(''.join(json.dumps(row)+'\n' for row in rows)+'{')
            self.assertEqual(lookup(path, self.thread, ['search', 'fish']), [[3, 'function_call_output', 0, 9, 'fish data']])
            self.assertEqual(lookup(path, self.thread, ['read', '3', '5'])[0][-1], 'data')
            with self.assertRaises(ValueError):
                lookup(path, str(uuid4()), ['search', 'fish'])
