import json
import unittest
from unittest.mock import Mock

from agent_tools import prepare_agents
from bridge import BridgeError, MODEL, checked_reply, events, translate


LEAK = ('I will investigate.\n\n<｜DSML｜ calls> <｜DSML｜ invoke name="spawn_agent"> '
        '<｜DSML｜ parameter name="fork_turns" string="true">all</｜DSML｜ parameter> '
        '<｜DSML｜ parameter name="message" string="true">never-replay-me</｜DSML｜ parameter> '
        '</｜DSML｜ invoke> </｜DSML｜ calls>')
ROUTES = {'spawn_agent': 'multi_agent_v1'}


def response(text=None, calls=None, reason='stop'):
    return dict(choices=[dict(finish_reason=reason, message=dict(content=text, tool_calls=calls))])


def spawn(**args):
    return dict(id='fresh', function=dict(name='spawn_agent', arguments=json.dumps(args)))


def request():
    return dict(messages=[dict(role='user', content='original')], parallel_tool_calls=True,
                tools=[dict(type='function', function=dict(name='spawn_agent'))])


class FormatTests(unittest.TestCase):
    def test_regenerate_once_before_emitting_any_tool(self):
        first = response(LEAK, [spawn(message='mixed-invalid')])
        valid = response(calls=[spawn(message='new response')], reason='tool_calls')
        generate = Mock(side_effect=[first, valid])
        data = request()
        result, stream = checked_reply(data, generate, 'id', ROUTES)
        self.assertIs(result, valid)
        self.assertEqual(len(stream), 3)
        self.assertEqual(stream[1]['item']['namespace'], 'multi_agent_v1')
        self.assertEqual(json.loads(stream[1]['item']['arguments']), {'message': 'new response'})
        self.assertEqual(generate.call_count, 2)
        second = generate.call_args.args[0]
        self.assertNotIn('never-replay-me', str(second))
        self.assertNotIn('mixed-invalid', str(second))
        self.assertFalse(second['parallel_tool_calls'])
        self.assertEqual(data, request())

    def test_repeat_or_unavailable_tools_reject_without_execution(self):
        for tools, count in [(request()['tools'], 2), ([], 1)]:
            generate = Mock(return_value=response(LEAK))
            with self.assertRaises(BridgeError) as error:
                checked_reply(dict(request(), tools=tools), generate, 'id', ROUTES)
            self.assertEqual(error.exception.code, 'printed_call')
            self.assertEqual(generate.call_count, count)

    def test_typed_but_unsupported_spawn_requires_fresh_reply(self):
        invalid = response(calls=[spawn(fork_turns='all', message='text')], reason='tool_calls')
        generate = Mock(side_effect=[invalid, response('plain answer')])
        _, stream = checked_reply(request(), generate, 'id', ROUTES)
        self.assertEqual(stream[1]['item']['type'], 'message')
        self.assertEqual(generate.call_count, 2)

    def test_no_retry_for_other_errors_or_partial_output(self):
        for failure in [TimeoutError(), response(LEAK, reason='length')]:
            generate = Mock(side_effect=[failure])
            with self.assertRaises((TimeoutError, BridgeError)):
                checked_reply(request(), generate, 'id', ROUTES)
            self.assertEqual(generate.call_count, 1)

    def test_conversation_projection_never_modifies_user_text_or_saved_input(self):
        body = dict(model=MODEL, input=[dict(role='user', content=LEAK),
                                        dict(role='assistant', content=LEAK)])
        data = translate(body)
        self.assertEqual(data['messages'][0]['content'], LEAK)
        self.assertNotIn('DSML', data['messages'][1]['content'])
        self.assertIn('Unexecuted', data['messages'][1]['content'])
        self.assertEqual(body['input'][1]['content'], LEAK)
        for example in ('```\n' + LEAK + '\n```', 'Markup example: `<|DSML| calls>`'):
            self.assertEqual(list(events(response(example), set()))[1]['item']['type'], 'message')

    def test_self_contained_message_schema_only(self):
        props = {'message': {'type': 'string'}, 'fork_context': {'type': 'boolean'}}
        spawn_tool = dict(type='function', name='spawn_agent', parameters={'properties': props})
        body = dict(client_metadata=dict(turn_id='t', root_turn_id='t'),
                    tools=[dict(type='namespace', name='multi_agent_v1', tools=[spawn_tool])])
        prepared, routes = prepare_agents(body)
        schema = prepared['tools'][0]['parameters']
        self.assertEqual(routes, ROUTES)
        self.assertEqual(list(schema['properties']), ['message'])
        self.assertFalse(schema['additionalProperties'])
        self.assertIn('fork_context', props)
