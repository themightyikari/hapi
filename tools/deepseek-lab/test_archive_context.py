import json
import unittest
from archive_context import project, registered_archive
from bridge import MODEL, translate


class ArchiveContextTests(unittest.TestCase):
    def test_unregistered_requests_do_not_get_the_archive_path(self):
        body = dict(prompt_cache_key='one', client_metadata={'thread_id': 'two'})
        self.assertIsNone(registered_archive(body, {'one': 'archive'}))
        body['client_metadata']['thread_id'] = 'one'
        self.assertEqual(registered_archive(body, {'one': 'archive'}), 'archive')

    def test_text_survives_and_internal_data_stays_local(self):
        image = dict(type='input_image', image_url='data:image/png;base64,' + 'A' * 8_100_000)
        text = dict(type='input_text', text='visible')
        body = dict(model=MODEL, input=[
            dict(type='additional_tools', tools=[dict(name='retired')]),
            dict(role='user', content=[text, image]),
            dict(type='agent_message', content=[text, dict(type='encrypted_content', data='PRIVATE')]),
            dict(type='compaction', encrypted_content='PRIVATE'),
            dict(type='custom_tool_call', call_id='a', name='exec', input='old'),
            dict(type='custom_tool_call_output', call_id='a', output=[image, text]),
            dict(type='function_call', call_id='b', name='wait', arguments='{}'),
            dict(type='function_call_output', call_id='b', output='prior'),
            dict(role='user', content='latest'),
            dict(type='function_call', call_id='c', name='exec_command', arguments='{}'),
            dict(type='function_call_output', call_id='c', output='new')
        ], tools=[dict(type='function', name='exec_command')])
        output = translate(project(body, 'archive'))
        data = json.dumps(output)
        self.assertLess(len(data), 3000)
        self.assertNotIn('PRIVATE', data)
        self.assertNotIn('base64', data)
        self.assertEqual(data.count('visible'), 3)
        self.assertEqual(data.count('Image omitted'), 2)
        self.assertEqual(output['messages'][-3]['content'], 'latest')
        self.assertEqual(output['messages'][-1]['tool_call_id'], 'c')
        self.assertEqual(len(body['input'][1]['content']), 2)

    def test_only_retired_tool_records_shrink(self):
        rows = [dict(role='user', content='first')]
        for i in range(6):
            rows.extend([dict(type='custom_tool_call', name='exec', input='example', call_id=str(i)),
                         dict(type='custom_tool_call_output', output='T' * 60000, call_id=str(i))])
        rows.append(dict(role='user', content='last'))
        result = translate(project(dict(model=MODEL, input=rows), 'archive'))['messages']
        self.assertEqual(result[1]['content'], 'first')
        self.assertIn('in archive', result[2]['content'])
        self.assertEqual(result[-1]['content'], 'last')
        self.assertIn('T' * 60000, result[-2]['content'])

    def test_unmatched_calls_fail_closed(self):
        with self.assertRaises(ValueError):
            project(dict(input=[dict(type='custom_tool_call', name='exec', input='x', call_id='x')]), 'archive')
