import json
import unittest
from unittest.mock import Mock

from agent_tools import prepare_agents
from archive_context import project
from bridge import BridgeError, MODEL, checked_reply, events, translate


def tool(name, **properties):
    return dict(type='function', name=name, parameters=dict(type='object', properties=properties))


def group(name='collaboration'):
    return dict(type='namespace', name=name, tools=[
        tool('spawn_agent', message={'type': 'string'}, task_name={'type': 'string'},
             model={'type': 'string'}, fork_turns={'type': 'string'}),
        tool('wait_agent', timeout_ms={'type': 'number'}),
        tool('list_agents'), tool('followup_task'), tool('send_message'), tool('interrupt_agent'),
        tool('close_agent'), tool('unrelated')])


def request():
    return dict(model=MODEL, instructions='Existing instructions',
                client_metadata=dict(turn_id='root', root_turn_id='root'),
                input=[dict(role='user', content='Request')], tools=[group()])


def reply(*calls):
    return dict(choices=[dict(finish_reason='tool_calls', message=dict(tool_calls=[
        dict(id=str(i), function=dict(name=name, arguments=json.dumps(args)))
        for i, (name, args) in enumerate(calls)]))])


class CollaborationTests(unittest.TestCase):
    def setUp(self):
        self.body, self.routes = prepare_agents(request())
        self.allowed = set(self.routes)
        self.spawn = ('spawn_agent', dict(task_name='test_1', message='Check the tests.'))

    def stream(self, *calls):
        return events(reply(*calls), self.allowed, routes=self.routes)

    def test_v2_inventory_and_opaque_namespaces(self):
        self.assertEqual(self.allowed, {'spawn_agent', 'wait_agent', 'followup_task',
                                       'list_agents', 'send_message', 'interrupt_agent'})
        self.assertTrue(self.body['instructions'].startswith('Existing instructions'))
        self.assertNotIn('close_agent', self.allowed)
        self.assertEqual(self.body['tools'][0]['parameters']['required'], ['task_name', 'message'])
        self.assertFalse(prepare_agents(dict(request(), tools=[group('other')]))[1])
        for meta in ({}, dict(turn_id='child', root_turn_id='root')):
            self.assertEqual(prepare_agents(dict(request(), client_metadata=meta))[0]['tools'], [])

    def test_v2_parallel_and_plaintext_delivery(self):
        second = ('spawn_agent', dict(task_name='test_2', message='Read docs', fork_turns='none'))
        stream = list(self.stream(self.spawn, second))
        for event, call in zip(stream[1:3], (self.spawn, second)):
            item = event['item']
            self.assertEqual(item['namespace'], 'collaboration')
            self.assertEqual(item['encrypted_function_args'], [])
            self.assertEqual(json.loads(item['arguments']), dict(call[1], fork_turns='none'))
        for name in ['send_message', 'followup_task']:
            event = list(self.stream((name, dict(target='test_1', message='Check again'))))[1]
            self.assertEqual(event['item']['encrypted_function_args'], [])
        wait = list(self.stream(('wait_agent', {})))[1]['item']
        self.assertNotIn('encrypted_function_args', wait)
        self.assertEqual(wait['namespace'], 'collaboration')

    def test_v2_invalid_calls_are_never_partially_emitted(self):
        for override in [dict(task_name=''), dict(task_name='../other'), dict(task_name='A'),
                         dict(fork_turns='all'), dict(fork_context=True), dict(model='other'),
                         dict(message=' ')]:
            bad = ('spawn_agent', dict(self.spawn[1], **override))
            with self.subTest(override=override), self.assertRaises(BridgeError):
                next(self.stream(bad))
        for bad in [self.spawn, ('wait_agent', dict(targets=['id'])), ('wait_agent', dict(timeout_ms=-1)),
                    ('wait_agent', dict(timeout_ms=True)), ('close_agent', {})]:
            with self.subTest(bad=bad), self.assertRaises(BridgeError):
                next(self.stream(self.spawn, bad))

    def test_retry_uses_correct_schema(self):
        generate = Mock(side_effect=[reply(('spawn_agent', {'message': 'missing name'})), reply(self.spawn)])
        checked_reply(translate(self.body), generate, 'r', self.routes)
        hint = generate.call_args.args[0]['messages'][0]['content']
        self.assertIn('task_name', hint)
        self.assertNotIn('use wait_agent with targets', hint.lower())

    def test_v2_wait_is_explicit_and_retry_cannot_duplicate_workers(self):
        data = translate(self.body)
        wait = next(t['function'] for t in data['tools'] if t['function']['name'] == 'wait_agent')
        schema = wait['parameters']
        self.assertFalse(schema['additionalProperties'])
        self.assertEqual(schema['properties']['timeout_ms'],
                         dict(type='integer', minimum=10000, maximum=3600000))
        for args in [dict(targets=['private-id']), dict(timeout_ms=5000)]:
            generate = Mock(side_effect=[reply(('wait_agent', args)), reply(('wait_agent', {}))])
            _, stream = checked_reply(data, generate, 'r', self.routes)
            retry = generate.call_args.args[0]
            self.assertIn('wait_agent with {}', retry['messages'][0]['content'])
            self.assertNotIn('private-id', str(retry))
            self.assertNotIn('spawn_agent', [t['function']['name'] for t in retry['tools']])
            self.assertEqual(stream[1]['item']['name'], 'wait_agent')
            self.assertEqual(stream[1]['item']['arguments'], '{}')
            self.assertEqual(generate.call_count, 2)
        self.assertEqual(data, translate(self.body))

    def test_wait_rejection_is_specific_and_fails_closed(self):
        bad = reply(('wait_agent', dict(ids=['private-id'])))
        for retry, code in [(bad, 'wait_format'), (reply(self.spawn), 'unknown_tool')]:
            generate = Mock(side_effect=[bad, retry])
            with self.assertRaises(BridgeError) as caught:
                checked_reply(translate(self.body), generate, 'r', self.routes)
            self.assertEqual(caught.exception.code, code)
            self.assertNotIn('private-id', str(caught.exception))
            self.assertEqual(generate.call_count, 2)

    def test_v2_wait_does_not_override_required_or_v1_arguments(self):
        body = request()
        body['tools'][0]['tools'][1]['parameters']['required'] = ['targets']
        self.assertNotIn('wait_agent', prepare_agents(body)[1])
        v1 = tool('wait_agent', targets={'type': 'array'})
        prepared, routes = prepare_agents(dict(request(), tools=[v1]))
        self.assertEqual(prepared['tools'], [v1])
        call = reply(('wait_agent', dict(targets=['child'])))
        self.assertEqual(list(events(call, set(routes), routes=routes))[1]['item']['name'], 'wait_agent')

    def test_agent_reports_preserved_for_native_and_archive(self):
        body = dict(self.body, input=[
            dict(role='user', content='check'),
            dict(type='function_call', name='wait_agent', namespace='collaboration',
                 call_id='wait', arguments='{}'),
            dict(type='agent_message', author='/root/test_1', recipient='/root', content=[
                dict(type='input_text', text='result 77'),
                dict(type='encrypted_content', encrypted_content='PRIVATE')]),
            dict(type='function_call_output', call_id='wait', output='done')])
        for data in [body, project(body, 'snapshot')]:
            messages = translate(data)['messages']
            self.assertEqual([m['role'] for m in messages[-3:]], ['assistant', 'tool', 'assistant'])
            self.assertIn('/root/test_1', messages[-1]['content'])
            self.assertIn('result 77', messages[-1]['content'])
            self.assertNotIn('PRIVATE', str(messages))
