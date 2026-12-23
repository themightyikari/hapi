"""Translate only advertised Codex agent tools, preserving the native protocol."""
import re

V1 = {'spawn_agent', 'wait_agent', 'send_input', 'close_agent', 'resume_agent'}
V2 = {'spawn_agent', 'wait_agent', 'send_message', 'followup_task', 'list_agents', 'interrupt_agent'}
V2_NAMESPACES = {'collaboration', 'multi_agent_v2'}
GUIDE = (
    'This DeepSeek bridge shares up to three inference lanes across chats. '
    'When delegation is allowed and independent work would help, use spawn_agent for up to two '
    'bounded read-only research or verification tasks while you work on a separate part. '
    'Use the native function call interface only. Never print tool markup in the answer. '
    'Give each child a self-contained assignment, including the project path. '
    'Do not copy parent history or override the model. Respect approval and sandbox rules. '
    'Avoid duplicate work, concurrent changes to shared files, and delegation on simple tasks. '
    'Never delegate against a user or project restriction. '
)
V1_HINT = ('For spawn_agent pass only message. Use wait_agent with targets containing child IDs. '
           'Collect all results and close finished agents.')
V2_WAIT_HINT = 'Use wait_agent with {} to wait for the next report. Never pass targets or IDs.'
V2_HINT = ('For spawn_agent pass only task_name (a unique lowercase name with digits or underscores) '
           'and message. ' + V2_WAIT_HINT + ' Read incoming agent messages and '
           'wait again until both results arrive. Do not use V1 IDs or close_agent.')
WAIT_MIN_MS, WAIT_MAX_MS = 10000, 3600000


class AgentRoutes(dict):
    """Flat providers omit the namespace, so remember the schema separately."""
    def __init__(self, v2):
        super().__init__()
        self.v2 = v2


def is_v2(routes):
    return getattr(routes, 'v2', False) or (routes or {}).get('spawn_agent') in V2_NAMESPACES


def prepare_agents(body):
    meta = body.get('client_metadata') or {}
    root = bool(meta.get('turn_id')) and meta.get('root_turn_id') == meta['turn_id']
    advertised = body.get('tools', [])
    v2 = any((t.get('type') == 'namespace' and t.get('name') in V2_NAMESPACES) or
             (t.get('type') == 'function' and t.get('name') == 'spawn_agent' and
              'task_name' in (t.get('parameters') or {}).get('properties', {}))
             for t in advertised)
    routes, tools = AgentRoutes(v2), []
    allowed = V2 if v2 else V1
    namespaces = V2_NAMESPACES if v2 else {'multi_agent_v1'}
    for tool in advertised:
        namespace = tool.get('name') if tool.get('type') == 'namespace' else None
        if namespace and namespace not in namespaces:
            continue
        for entry in (tool.get('tools', []) if namespace else [tool]):
            name = entry.get('name')
            if entry.get('type') != 'function' or (namespace and name not in allowed):
                continue
            if name in V1 or name in V2:
                if not root or name not in allowed or name in routes:
                    continue
                if name == 'spawn_agent':
                    schema = entry.get('parameters') or {}
                    props = schema.get('properties', {})
                    keys = ['task_name', 'message'] if v2 else ['message']
                    if set(schema.get('required', [])) - set(keys):
                        continue
                    if props:
                        if not all(k in props for k in keys):
                            continue
                        entry = dict(entry, description='Start an independent subagent with a self-contained message.',
                                     parameters=dict(type='object', properties={k: props[k] for k in keys},
                                                     required=keys, additionalProperties=False))
                elif v2 and name == 'wait_agent':
                    schema = entry.get('parameters') or {}
                    if schema.get('required'):
                        continue
                    props = {}
                    if 'timeout_ms' in (schema.get('properties') or {}):
                        props['timeout_ms'] = dict(type='integer', minimum=WAIT_MIN_MS, maximum=WAIT_MAX_MS)
                    entry = dict(entry, description=V2_WAIT_HINT,
                                 parameters=dict(type='object', properties=props, additionalProperties=False))
                routes[name] = namespace
            tools.append(entry)
    instructions = body.get('instructions') or ''
    if 'spawn_agent' in routes and 'wait_agent' in routes:
        instructions += '\n\n' + GUIDE + (V2_HINT if v2 else V1_HINT)
    return dict(body, tools=tools, instructions=instructions), routes


def spawn_arguments(args, routes, used_names):
    message = args.get('message')
    if not isinstance(message, str) or not message.strip():
        raise ValueError
    if is_v2(routes):
        name = args.get('task_name')
        if (set(args) - {'task_name', 'message', 'fork_turns'} or args.get('fork_turns', 'none') != 'none'
                or not isinstance(name, str) or not re.fullmatch('[a-z0-9_]+', name) or name in used_names):
            raise ValueError
        used_names.add(name)
        # Codex V2 defaults to copying all turns, including very large archived chats.
        return dict(task_name=name, message=message, fork_turns='none')
    if set(args) - {'message', 'fork_context'} or args.get('fork_context', False) is not False:
        raise ValueError
    return dict(message=message)


def validate_v2_wait(args):
    timeout = args.get('timeout_ms', 30000)
    if set(args) - {'timeout_ms'} or type(timeout) is not int or not WAIT_MIN_MS <= timeout <= WAIT_MAX_MS:
        raise ValueError
