import json
import unittest
from unittest.mock import Mock, patch
from bridge import Bridge, MODEL, translate, events


class Tests(unittest.TestCase):
    def test_preserves_messages_and_native_tool_order(self):
        history = [
            {'role': 'user', 'content': 'A'},
            {'role': 'assistant', 'content': [{'type': 'output_text', 'text': 'B'}]},
            {'type': 'function_call', 'call_id': 'x', 'name': 'exec_command', 'arguments': '{}'},
            {'type': 'function_call_output', 'call_id': 'x', 'output': 'C'},
            {'role': 'user', 'content': 'D'},
        ]
        data = translate(dict(model=MODEL, input=history, instructions='system prompt'))
        self.assertEqual([m['content'] for m in data['messages']], ['system prompt', 'A', 'B', None, 'C', 'D'])
        self.assertEqual(data['messages'][3]['tool_calls'][0]['id'], data['messages'][4]['tool_call_id'])

    def test_rejects_partial_history_and_foreign_model(self):
        for item in [{'type': 'compaction'}, {'role': 'user', 'content': [{'type': 'input_image'}]},
                     {'type': 'function_call_output', 'output': 'no call', 'call_id': 'a'},
                     {'type': 'function_call', 'call_id': 'a', 'name': 'exec_command', 'arguments': '{}'}]:
            with self.assertRaises(ValueError):
                translate(dict(model=MODEL, input=[item]))
        for body in [dict(model='other'), dict(model=MODEL, previous_response_id='stale')]:
            with self.assertRaises(ValueError):
                translate(body)

    def test_tool_allow_list_and_final_message(self):
        call = dict(id='a', function=dict(name='exec_command', arguments='{}'))
        reply = dict(choices=[dict(finish_reason='tool_calls', message=dict(tool_calls=[call]))])
        with self.assertRaises(ValueError):
            list(events(reply, set()))
        tool = list(events(reply, {'exec_command'}))[1]['item']
        self.assertEqual(tool['call_id'], 'a')
        self.assertEqual(tool['type'], 'function_call')
        reply = dict(choices=[dict(finish_reason='stop', message=dict(content='done'))])
        self.assertEqual(list(events(reply, set()))[1]['item']['content'][0]['text'], 'done')

    @patch('bridge.time.sleep')
    def test_busy_spark_never_receives_a_completion(self, sleep):
        with Bridge('http://127.0.0.1:1') as adapter:
            adapter.opener = Mock()
            reply = Mock()
            reply.read.return_value = json.dumps(dict(model=MODEL, status='ok', warming=False,
                                                       live=dict(connections=1, waiting=0)))
            from contextlib import nullcontext
            adapter.opener.open.side_effect = lambda *a, **k: nullcontext(reply)
            with self.assertRaisesRegex(ValueError, 'busy'):
                adapter.complete({})
            self.assertTrue(all(c.args[0].endswith('/health') for c in adapter.opener.open.call_args_list))


if __name__ == '__main__':
    unittest.main()
